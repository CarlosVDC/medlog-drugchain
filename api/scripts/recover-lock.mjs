import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const [configPath] = process.argv.slice(2);
if (!configPath || process.argv.length !== 3) throw new Error('Uso: node scripts/recover-lock.mjs /caminho/config.json');
const config = JSON.parse(await readFile(configPath, 'utf8'));
const recoveryPath = join(config.operationStorePath, 'recovery.lock');
const lockPath = join(config.operationStorePath, 'api.lock');
const recovery = await open(recoveryPath, 'wx', 0o600);
try {
  const pidText = await readFile(lockPath, 'utf8');
  if (!/^[1-9][0-9]*$/.test(pidText)) throw new Error('Lock sem PID válido: revisão manual necessária.');
  const pid = Number(pidText);
  try {
    process.kill(pid, 0);
    throw new Error('Processo do lock ainda existe. Recuperação recusada.');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  // Não excluir diário ou transações. Só o lock de um PID comprovadamente inexistente.
  await unlink(lockPath);
  process.stdout.write('Lock obsoleto removido; diário preservado.\n');
} finally {
  await recovery.close();
  await unlink(recoveryPath);
}
