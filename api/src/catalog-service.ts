import { createHash } from 'node:crypto';
import { ApiError, gatewayError } from './errors.js';
import { OperationStore, type OperationRecord } from './operation-store.js';
import { idempotencyConflict, OperationRunner, type OperationLedger, type PreparedWrite, type WriteOutcome } from './operation-runner.js';
import { catalogFields, type CatalogInput, type Pagination, type ResourceType } from './validation.js';

export type { CommittedOperation, PreparedWrite, WriteOutcome } from './operation-runner.js';

export interface CatalogLedger extends OperationLedger {
  list(operatorId: string, type: ResourceType, pagination: Pagination): Promise<unknown>;
  getInventory(operatorId: string, location: string): Promise<unknown>;
  get(operatorId: string, type: ResourceType, id: string): Promise<unknown>;
  prepare(operatorId: string, type: ResourceType, operationId: string, input: CatalogInput): Promise<PreparedWrite>;
}

// Calcula o resumo que identifica o conteúdo do cadastro.
function catalogDigest(type: ResourceType, id: unknown, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify({ type, id, payload })).digest('hex');
}

export class CatalogService {
  readonly operations: OperationRunner;
  // Associa os verificadores de recibos ao catálogo.
  constructor(private readonly ledger: CatalogLedger, store: OperationStore, operations = new OperationRunner(ledger, store)) {
    this.operations = operations;
    for (const type of ['medication', 'unit'] as const) operations.register(type, (operatorId, record) => this.verifyReceipt(operatorId, record));
  }

  // Busca um cadastro por tipo e identificador.
  async get(operatorId: string, type: ResourceType, id: string): Promise<unknown> {
    try { return await this.ledger.get(operatorId, type, id); }
    catch (error) { throw error instanceof ApiError ? error : gatewayError(error); }
  }

  // Consulta uma página do catálogo.
  async list(operatorId: string, type: ResourceType, pagination: Pagination): Promise<unknown> {
    try { return await this.ledger.list(operatorId, type, pagination); }
    catch (error) { throw error instanceof ApiError ? error : gatewayError(error); }
  }

  // Consulta o estoque da localização.
  async getInventory(operatorId: string, location: string): Promise<unknown> {
    try { return await this.ledger.getInventory(operatorId, location); }
    catch (error) { throw error instanceof ApiError ? error : gatewayError(error); }
  }

  // Confere o cadastro gravado contra a operação local.
  private async verifyReceipt(operatorId: string, record: OperationRecord): Promise<void> {
    const type = record.resourceType as ResourceType;
    const resource = await this.ledger.get(operatorId, type, record.resourceId) as Record<string, unknown>;
    const payload: Record<string, unknown> = {};
    for (const field of catalogFields[type]) payload[field] = resource[field];
    if (catalogDigest(type, resource.id, payload) !== record.digest) throw idempotencyConflict();
  }

  // Registra o cadastro com controle de repetição.
  async create(operatorId: string, type: ResourceType, operationId: string, input: CatalogInput): Promise<WriteOutcome> {
    const request = { operationId, digest: catalogDigest(type, input.id, input.payload), resourceType: type, resourceId: input.id };
    return this.operations.write(operatorId, request, () => this.ledger.prepare(operatorId, type, operationId, input));
  }

  /** Reconcilia qualquer operação registrada no executor compartilhado (catálogo ou evento). */
  async reconcile(operatorId: string, operationId: string, replayed = false): Promise<WriteOutcome> {
    return this.operations.reconcile(operatorId, operationId, replayed);
  }
}
