import { createHash } from 'node:crypto';
import { ApiError, gatewayError } from './errors.js';
import type { EventInput, VerifyInput } from './event-validation.js';
import type { OperationRecord } from './operation-store.js';
import { idempotencyConflict, OperationRunner, type OperationLedger, type PreparedWrite, type WriteOutcome } from './operation-runner.js';
import type { Pagination } from './validation.js';

/**
 * A API consulta os eventos sem alterar o JSON devolvido pelo contrato.
 * GetPatientDispensations recebe o CPF como argumento e GetPatientHistory o lê dos dados transitórios.
 */
export type EventQueryMethod = 'GetEvent' | 'QueryEvents' | 'TraceEvent' | 'GetPositionAt' | 'GetPatientDispensations' | 'GetPurchaseBalance';

/** Argumentos públicos de RecordEvent, nesta ordem: opID, envelopeJSON, payloadHash, nucleoHash. */
export type RecordEventArguments = [operationId: string, envelopeJson: string, payloadHash: string, nucleoHash: string];
/** Transient de RecordEvent: bytes canônicos (JCS, UTF-8) de núcleo e payload. */
export interface RecordEventTransient { nucleo: Uint8Array; payload: Uint8Array }

export interface EventLedger extends OperationLedger {
  prepareEvent(operatorId: string, args: RecordEventArguments, transient: RecordEventTransient): Promise<PreparedWrite>;
  evaluateEvent(operatorId: string, method: EventQueryMethod, args: string[]): Promise<unknown>;
  /** Número do bloco que contém a transação (qscc GetBlockByTxID); undefined se indisponível. */
  blockNumber(operatorId: string, transactionId: string): Promise<number | undefined>;
}

export interface EventWriteOutcome extends WriteOutcome {
  eventoId: string;
  payloadHash: string;
  nucleoHash: string;
}

export interface HashComparison { esperado: string; calculado: string; confere: boolean }
export interface VerifyResult {
  eventoId: string;
  payloadHash: HashComparison;
  nucleoHash?: HashComparison;
  transactionId: unknown;
  recordedAt: unknown;
  autor: unknown;
  blockNumber?: number;
}

// Vincula o envelope aos hashes do conteúdo para detectar repetições.
function eventDigest(envelopeJson: string, payloadHash: string, nucleoHash: string): string {
  return createHash('sha256').update(JSON.stringify({ type: 'event', envelope: envelopeJson, payloadHash, nucleoHash })).digest('hex');
}

// Compara datas pelo instante que representam.
function sameInstant(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && !Number.isNaN(Date.parse(a)) && Date.parse(a) === Date.parse(b);
}

// Compara os elementos sem considerar a ordem.
function sameSet(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  // Serializa uma cópia ordenada das referências.
  const sorted = (list: unknown[]) => JSON.stringify([...list].sort());
  return sorted(a) === sorted(b);
}

export class EventService {
  // Registra o verificador de recibos de eventos.
  constructor(private readonly ledger: EventLedger, private readonly operations: OperationRunner) {
    operations.register('event', (operatorId, record) => this.verifyReceipt(operatorId, record));
  }

  // Consulta o contrato e traduz falhas do Fabric.
  private async evaluate(operatorId: string, method: EventQueryMethod, args: string[]): Promise<unknown> {
    try { return await this.ledger.evaluateEvent(operatorId, method, args); }
    catch (error) { throw error instanceof ApiError ? error : gatewayError(error); }
  }

  // Confere o registro público confirmado contra o resumo da solicitação guardado no diário.
  private async verifyReceipt(operatorId: string, record: OperationRecord): Promise<void> {
    const expected = record.event;
    if (!expected) throw idempotencyConflict();
    const stored = await this.ledger.evaluateEvent(operatorId, 'GetEvent', [record.resourceId]) as Record<string, unknown>;
    const envelope = expected.envelope;
    const matches = stored?.eventoId === envelope.eventoId && stored.tipo === envelope.tipo && stored.versao === envelope.versao &&
      stored.sistemaOrigem === envelope.sistemaOrigem && stored.unidade === envelope.unidade &&
      sameInstant(stored.dataEvento, envelope.dataEvento) && sameSet(stored.referencias ?? [], envelope.referencias) &&
      (stored.responsavelDeclarado ?? undefined) === envelope.responsavelDeclarado &&
      stored.payloadHash === expected.payloadHash && stored.nucleoHash === expected.nucleoHash;
    if (!matches) throw idempotencyConflict();
  }

  // Submete o evento com o conteúdo canônico e seus hashes.
  async record(operatorId: string, operationId: string, input: EventInput): Promise<EventWriteOutcome> {
    const { envelope, envelopeJson, payloadHash, nucleoHash } = input;
    const request = { operationId, digest: eventDigest(envelopeJson, payloadHash, nucleoHash), resourceType: 'event' as const,
      resourceId: envelope.eventoId, event: { envelope: { ...envelope }, payloadHash, nucleoHash } };
    const outcome = await this.operations.write(operatorId, request, () => this.ledger.prepareEvent(operatorId,
      [operationId, envelopeJson, payloadHash, nucleoHash],
      { nucleo: Buffer.from(input.nucleo, 'utf8'), payload: Buffer.from(input.payload, 'utf8') }));
    return { ...outcome, eventoId: envelope.eventoId, payloadHash, nucleoHash };
  }

  // Busca o evento pelo identificador com as permissões do operador.
  get(operatorId: string, eventoId: string) { return this.evaluate(operatorId, 'GetEvent', [eventoId]); }
  // Filtra e pagina eventos visíveis.
  query(operatorId: string, filterJson: string, page: Pagination) {
    return this.evaluate(operatorId, 'QueryEvents', [filterJson, String(page.pageSize), page.bookmark]);
  }
  // Consulta o encadeamento de eventos.
  trace(operatorId: string, eventoId: string) { return this.evaluate(operatorId, 'TraceEvent', [eventoId]); }
  // Consulta a posição de estoque no instante indicado.
  positionAt(operatorId: string, unidade: string, at: string) { return this.evaluate(operatorId, 'GetPositionAt', [unidade, at]); }
  // Consulta o histórico de dispensações do paciente.
  patientHistory(operatorId: string, cpf: string) { return this.evaluate(operatorId, 'GetPatientDispensations', [cpf]); }
  // Consulta o saldo do processo de compra.
  purchaseBalance(operatorId: string, processoId: string) { return this.evaluate(operatorId, 'GetPurchaseBalance', [processoId]); }

  // Compara os hashes recebidos com os do registro público e inclui o número do bloco quando disponível.
  async verify(operatorId: string, eventoId: string, input: VerifyInput): Promise<VerifyResult> {
    const stored = await this.evaluate(operatorId, 'GetEvent', [eventoId]) as Record<string, unknown> | null;
    if (!stored || typeof stored.payloadHash !== 'string' || typeof stored.nucleoHash !== 'string') throw gatewayError(undefined);
    // Indica se o hash calculado coincide com o esperado.
    const compare = (esperado: string, calculado: string): HashComparison => ({ esperado, calculado, confere: esperado === calculado });
    const result: VerifyResult = { eventoId, payloadHash: compare(stored.payloadHash, input.payloadHash),
      ...(input.nucleoHash !== undefined ? { nucleoHash: compare(stored.nucleoHash, input.nucleoHash) } : {}),
      transactionId: stored.transactionId, recordedAt: stored.recordedAt, autor: stored.author };
    if (typeof stored.transactionId === 'string') {
      try {
        const block = await this.ledger.blockNumber(operatorId, stored.transactionId);
        if (block !== undefined) result.blockNumber = block;
      } catch { /* blockNumber é complementar: falha do qscc apenas omite o campo. */ }
    }
    return result;
  }
}
