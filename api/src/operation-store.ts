import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResourceType } from './validation.js';

/** Tipos de recurso com escrita idempotente pela API: cadastros do catálogo e eventos. */
export type OperationResourceType = ResourceType | 'event';

/** Resumo público do evento pedido, usado para conferir o recibo do ledger na reconciliação. */
export interface EventSummary {
  envelope: Record<string, unknown>;
  payloadHash: string;
  nucleoHash: string;
}

export interface OperationRecord {
  operatorId: string;
  operationId: string;
  digest: string;
  transactionId: string;
  resourceType: OperationResourceType;
  resourceId: string;
  event?: EventSummary;
  state: 'UNKNOWN' | 'VALID' | 'INVALID';
  validationCode?: number;
  commitBytes?: string;
}

/** Diário privado de reconciliação. O ledger continua responsável pela idempotência de negócio. */
export class OperationStore {
  // Define o diretório do diário de operações.
  private constructor(private readonly directory: string) {}

  // Prepara o diário e adquire o bloqueio exclusivo.
  static async open(directory: string): Promise<OperationStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await stat(directory);
    if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error('Diretório do diário deve ser privado (0700).');
    const lock = await open(join(directory, 'api.lock'), 'wx', 0o600);
    await lock.writeFile(String(process.pid));
    await lock.close();
    return new OperationStore(directory);
  }

  // Libera o bloqueio da API.
  async close(): Promise<void> { await unlink(join(this.directory, 'api.lock')); }

  // Deriva o caminho do registro por operador e operação.
  private filename(operatorId: string, operationId: string): string {
    return join(this.directory, createHash('sha256').update(`${operatorId}\0${operationId}`).digest('hex') + '.json');
  }

  // Lê o registro local se existir.
  async get(operatorId: string, operationId: string): Promise<OperationRecord | undefined> {
    try { return JSON.parse(await readFile(this.filename(operatorId, operationId), 'utf8')) as OperationRecord; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // Persiste o estado da operação no diário.
  async put(record: OperationRecord): Promise<void> {
    const target = this.filename(record.operatorId, record.operationId);
    const temporary = target + '.' + randomBytes(8).toString('hex');
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(record));
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, target);
    const directory = await open(this.directory, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
}
