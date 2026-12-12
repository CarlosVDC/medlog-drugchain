import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const [manifestPath, outputDirectory] = process.argv.slice(2);
if (!manifestPath || !outputDirectory || process.argv.length !== 4) {
  process.stderr.write('Uso: npm run provision -- /caminho/manifest.json /caminho/runtime/api\n');
  process.exit(1);
}
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const directory = resolve(outputDirectory);
await mkdir(directory, { recursive: true, mode: 0o700 });
if (((await stat(directory)).mode & 0o077) !== 0) throw new Error('Diretório de saída precisa ser privado (0700).');
if (!manifest.identities?.length) throw new Error('Manifesto sem identidades.');
const credentials = [];
const identities = manifest.identities.map((identity) => {
  const token = randomBytes(32).toString('base64url');
  for (const field of ['certificatePath', 'privateKeyPath', 'tlsCertificatePath']) {
    if (!isAbsolute(identity[field])) throw new Error('Manifesto requer caminhos absolutos.');
  }
  credentials.push({ id: identity.id, token });
  return { ...identity, tokenSha256: createHash('sha256').update(token).digest('hex') };
});
const config = { host: '127.0.0.1', port: 3000, channelName: manifest.channelName, chaincodeName: manifest.chaincodeName,
  operationStorePath: join(directory, 'operations'), identities };
for (const [name, value] of [['config.json', config], ['tokens.json', credentials]]) {
  const file = await open(join(directory, name), 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
  finally { await file.close(); }
}
process.stdout.write('Configuração e credenciais criadas no diretório privado informado. Valores não exibidos.\n');
