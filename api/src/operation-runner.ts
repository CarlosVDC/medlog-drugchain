import { ApiError, gatewayError } from './errors.js';
import { OperationStore, type OperationRecord, type OperationResourceType } from './operation-store.js';

export interface CommittedOperation {
  operationId: string;
  transactionId: string;
  resourceType: string;
  resourceId: string;
}
export interface PreparedWrite {
  transactionId: string;
  submit(): Promise<{ commitBytes: string; status(): Promise<{ successful: boolean; code: number }> }>;
}
/** Parte do ledger usada para confirmar e reconciliar qualquer escrita idempotente. */
export interface OperationLedger {
  getOperation(operatorId: string, operationId: string): Promise<CommittedOperation>;
  status(operatorId: string, commitBytes: string): Promise<{ successful: boolean; code: number }>;
}
export interface WriteOutcome {
  operationId: string;
  transactionId: string;
  status: 'UNKNOWN' | 'VALID' | 'INVALID';
  resource: { type: string; id: string };
  validationCode?: number;
  replayed?: boolean;
}
/** Confere, no estado confirmado, que o recurso do recibo corresponde ao conteúdo pedido; diverge → IDEMPOTENCY_CONFLICT. */
export type ReceiptVerifier = (operatorId: string, record: OperationRecord) => Promise<void>;
export type WriteRequest = Pick<OperationRecord, 'operationId' | 'digest' | 'resourceType' | 'resourceId' | 'event'>;

// Sinaliza reutilização incompatível da chave de operação.
export function idempotencyConflict(): ApiError {
  return new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'O ledger associa a chave a outro conteúdo.');
}

/**
 * Fluxo comum de escrita: diário antes de submit, endorse → submit → commit status, recibo conferido
 * e reconciliação de UNKNOWN sem reenvio. Compartilhado por catálogo e eventos para que a mesma chave
 * seja serializada e reconciliada em `/v1/operations/:id` independentemente do tipo de recurso.
 */
export class OperationRunner {
  private readonly running = new Map<string, Promise<void>>();
  private readonly verifiers = new Map<OperationResourceType, ReceiptVerifier>();
  // Vincula o diário local ao ledger.
  constructor(private readonly ledger: OperationLedger, private readonly store: OperationStore) {}

  // Associa o tipo de recurso ao verificador de recibos.
  register(type: OperationResourceType, verifier: ReceiptVerifier): void { this.verifiers.set(type, verifier); }

  // Monta a resposta com o estado registrado e a indicação de repetição.
  private outcome(record: OperationRecord, replayed = false): WriteOutcome {
    return { operationId: record.operationId, transactionId: record.transactionId, status: record.state,
      resource: { type: record.resourceType, id: record.resourceId },
      ...(record.validationCode !== undefined ? { validationCode: record.validationCode } : {}), replayed };
  }

  // Confere se o recibo corresponde à escrita solicitada.
  private async assertMatchingReceipt(operatorId: string, record: OperationRecord, committed: CommittedOperation): Promise<void> {
    if (committed.resourceType !== record.resourceType || committed.resourceId !== record.resourceId || committed.operationId !== record.operationId) {
      throw idempotencyConflict();
    }
    const verifier = this.verifiers.get(record.resourceType);
    if (!verifier) throw new Error('Tipo de recurso sem verificação de recibo.');
    await verifier(operatorId, record);
  }

  // Coordena escritas concorrentes da mesma operação.
  async write(operatorId: string, request: WriteRequest, prepare: () => Promise<PreparedWrite>): Promise<WriteOutcome> {
    const key = `${operatorId}\0${request.operationId}`;
    // O único processo autorizado a abrir o diário serializa a mesma operação, inclusive pedidos concorrentes.
    const previous = this.running.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.running.set(key, current);
    await previous;
    try { return await this.writeOnce(operatorId, request, prepare); }
    finally { release(); if (this.running.get(key) === current) this.running.delete(key); }
  }

  // Registra a intenção antes do envio e acompanha a confirmação.
  private async writeOnce(operatorId: string, request: WriteRequest, prepare: () => Promise<PreparedWrite>): Promise<WriteOutcome> {
    const existing = await this.store.get(operatorId, request.operationId);
    if (existing) {
      if (existing.digest !== request.digest) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'A chave de idempotência já identifica outra operação.');
      return this.reconcile(operatorId, request.operationId, true);
    }
    let prepared: PreparedWrite;
    try { prepared = await prepare(); }
    catch (error) { throw error instanceof ApiError ? error : gatewayError(error); }
    const record: OperationRecord = { operatorId, ...request, transactionId: prepared.transactionId, state: 'UNKNOWN' };
    // Persistir ANTES de submit: interrupção ou timeout nunca provoca reenvio automático.
    await this.store.put(record);
    try {
      const submitted = await prepared.submit();
      record.commitBytes = submitted.commitBytes;
      await this.store.put(record);
      const status = await submitted.status();
      record.state = status.successful ? 'VALID' : 'INVALID';
      record.validationCode = status.code;
      if (status.successful) {
        // Em replay confirmado pelo contrato, preserva o txID original do efeito de negócio.
        const original = await this.ledger.getOperation(operatorId, request.operationId);
        await this.assertMatchingReceipt(operatorId, record, original);
        record.transactionId = original.transactionId;
      }
      await this.store.put(record);
    } catch {
      // Não há prova de falha depois de iniciar submit. A reconciliação consulta o ledger separadamente.
      record.state = 'UNKNOWN';
    }
    return this.outcome(record);
  }

  // Consulta o recibo e a confirmação sem reenviar a transação.
  async reconcile(operatorId: string, operationId: string, replayed = false): Promise<WriteOutcome> {
    const record = await this.store.get(operatorId, operationId);
    // Consultar o contrato também revalida atributos/atividade do certificado em cada requisição.
    try {
      const committed = await this.ledger.getOperation(operatorId, operationId);
      if (record) {
        await this.assertMatchingReceipt(operatorId, record, committed);
        record.state = 'VALID'; record.transactionId = committed.transactionId; record.validationCode = 0;
        await this.store.put(record);
        return this.outcome(record, replayed);
      }
      return { operationId, transactionId: committed.transactionId, status: 'VALID',
        resource: { type: committed.resourceType, id: committed.resourceId }, validationCode: 0, replayed };
    } catch (error) {
      const normalized = error instanceof ApiError ? error : gatewayError(error);
      if (normalized.code === 'FORBIDDEN' || normalized.code === 'IDEMPOTENCY_CONFLICT' || !record) throw normalized;
      if (record.state === 'VALID' || record.state === 'INVALID') return this.outcome(record, replayed);
      if (record.commitBytes) {
        try {
          const status = await this.ledger.status(operatorId, record.commitBytes);
          // VALID sem registro ainda legível conserva UNKNOWN; o próximo GET pode conciliar o estado do peer.
          if (!status.successful) {
            record.state = 'INVALID'; record.validationCode = status.code;
            await this.store.put(record);
          }
        } catch { /* Ausência/indisponibilidade não prova insucesso. */ }
      }
      return this.outcome(record, replayed);
    }
  }
}
