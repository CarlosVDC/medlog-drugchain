import { CanonicalJsonError, canonicalize, sha256Hex } from './canonical-json.js';
import { ApiError } from './errors.js';
import { invalid, pagination, resourceId, type Pagination } from './validation.js';

/** Tipos do núcleo v1. As regras de cada tipo pertencem ao chaincode. */
export const eventTypes = ['REQUISICAO', 'PROCESSO_COMPRA', 'EMPENHO', 'RECEBIMENTO', 'TRANSFERENCIA_ENVIO',
  'TRANSFERENCIA_CONFIRMACAO', 'DISPENSACAO', 'PERDA', 'CORRECAO'] as const;
export type EventType = typeof eventTypes[number];

export const MAX_PAYLOAD_BYTES = 12 * 1024;
const eventIdPattern = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const sourceSystemPattern = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const cpfPattern = /^SYNTHETIC-CPF-[0-9A-Za-z-]{1,40}$/;
const rfc3339Pattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;
const envelopeFields = ['eventoId', 'tipo', 'versao', 'sistemaOrigem', 'dataEvento', 'unidade', 'referencias', 'responsavelDeclarado'];

export interface Envelope {
  eventoId: string;
  tipo: EventType;
  versao: 1;
  sistemaOrigem: string;
  dataEvento: string;
  unidade: string;
  referencias: string[];
  responsavelDeclarado?: string;
}

/** Evento pronto para o ledger: envelope e bytes canônicos (JCS) de núcleo e payload, com os hashes. */
export interface EventInput {
  envelope: Envelope;
  envelopeJson: string;
  nucleo: string;
  payload: string;
  nucleoHash: string;
  payloadHash: string;
}

export interface VerifyInput {
  payload: string;
  payloadHash: string;
  nucleo?: string;
  nucleoHash?: string;
}

export interface EventFilter {
  tipo?: EventType;
  unidade?: string;
  medicamentoId?: string;
  lote?: string;
  recebimentoId?: string;
  referencia?: string;
  de?: string;
  ate?: string;
}

// Valida o formato do identificador de evento.
export function eventId(value: unknown): string {
  if (typeof value !== 'string' || !eventIdPattern.test(value)) return invalid();
  return value;
}

// Confere o formato do CPF do paciente.
export function patientCpf(value: unknown): string {
  if (typeof value !== 'string' || !cpfPattern.test(value)) return invalid();
  return value;
}

/** RFC 3339 com fuso obrigatório (Z ou ±hh:mm), data de calendário válida e sem segundo bissexto. */
export function rfc3339(value: unknown): string {
  if (typeof value !== 'string') return invalid();
  const match = rfc3339Pattern.exec(value);
  if (!match) return invalid();
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59) return invalid();
  if (match[9] !== undefined && (Number(match[9]) > 23 || Number(match[10]) > 59)) return invalid();
  return value;
}

// Exige texto dentro dos limites aceitos.
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || [...value].length > max || value.trim() !== value || /\p{Cc}|[\uD800-\uDFFF]/u.test(value)) return invalid();
  return value;
}

// Exige um objeto JSON e rejeita listas e valores nulos.
function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

// Converte o valor em JSON canônico ou sinaliza entrada inválida.
function canonical(value: unknown): string {
  try { return canonicalize(value); }
  catch (error) { if (error instanceof CanonicalJsonError) return invalid(); throw error; }
}

// Confere as chaves permitidas e obrigatórias.
function exactKeys(input: Record<string, unknown>, required: string[], optional: string[] = []): void {
  const allowed = [...required, ...optional];
  if (Object.keys(input).some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(input, key))) invalid();
}

/** Valida somente o formato do envelope; unicidade, cadastro e regras ficam no chaincode. */
export function envelope(value: unknown): Envelope {
  const input = jsonObject(value);
  exactKeys(input, envelopeFields.slice(0, 6), envelopeFields.slice(6));
  if (!eventTypes.includes(input.tipo as EventType) || input.versao !== 1) return invalid();
  if (typeof input.sistemaOrigem !== 'string' || !sourceSystemPattern.test(input.sistemaOrigem)) return invalid();
  // `referencias` ausente equivale a lista vazia; o envelope enviado ao contrato sempre a contém.
  const references = Object.hasOwn(input, 'referencias') ? input.referencias : [];
  if (!Array.isArray(references) || references.length > 20) return invalid();
  const referencias = references.map(eventId);
  if (new Set(referencias).size !== referencias.length) return invalid();
  const result: Envelope = { eventoId: eventId(input.eventoId), tipo: input.tipo as EventType, versao: 1,
    sistemaOrigem: input.sistemaOrigem, dataEvento: rfc3339(input.dataEvento), unidade: resourceId('unit', input.unidade), referencias };
  if (Object.hasOwn(input, 'responsavelDeclarado')) result.responsavelDeclarado = text(input.responsavelDeclarado, 80);
  return result;
}

// Canonicaliza o objeto e rejeita conteúdo acima de 12 KiB.
function canonicalPayload(value: unknown): string {
  const payload = canonical(jsonObject(value));
  if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Payload canônico excede 12 KiB.');
  return payload;
}

/** Corpo de POST /v1/events: {envelope, nucleo, payload}. */
export function eventInput(body: unknown): EventInput {
  const input = jsonObject(body);
  exactKeys(input, ['envelope', 'nucleo', 'payload']);
  const parsed = envelope(input.envelope);
  const nucleo = canonical(jsonObject(input.nucleo));
  const payload = canonicalPayload(input.payload);
  return { envelope: parsed, envelopeJson: canonicalize(parsed), nucleo, payload, nucleoHash: sha256Hex(nucleo), payloadHash: sha256Hex(payload) };
}

/** Corpo de POST /v1/events/:eventoId/verify: {payload, nucleo?}. */
export function verifyInput(body: unknown): VerifyInput {
  const input = jsonObject(body);
  exactKeys(input, ['payload'], ['nucleo']);
  const payload = canonical(jsonObject(input.payload));
  const result: VerifyInput = { payload, payloadHash: sha256Hex(payload) };
  if (Object.hasOwn(input, 'nucleo')) {
    result.nucleo = canonical(jsonObject(input.nucleo));
    result.nucleoHash = sha256Hex(result.nucleo);
  }
  return result;
}

// Lê um parâmetro opcional e rejeita repetições.
function single(search: URLSearchParams, key: string): string | undefined {
  const values = search.getAll(key);
  if (values.length > 1) return invalid();
  return values[0];
}

/** Query de GET /v1/events; o filtro vira JSON canônico para QueryEvents. */
export function eventQuery(search: URLSearchParams): { filter: EventFilter; filterJson: string; page: Pagination } {
  const filterKeys = ['tipo', 'unidade', 'medicamentoId', 'lote', 'recebimentoId', 'referencia', 'de', 'ate'] as const;
  if ([...search.keys()].some((key) => !(filterKeys as readonly string[]).includes(key) && key !== 'pageSize' && key !== 'bookmark')) return invalid();
  const filter: EventFilter = {};
  const pageSearch = new URLSearchParams();
  for (const key of ['pageSize', 'bookmark']) for (const value of search.getAll(key)) pageSearch.append(key, value);
  const page = pagination(pageSearch);
  for (const key of filterKeys) {
    const value = single(search, key);
    if (value === undefined) continue;
    switch (key) {
      case 'tipo': if (!eventTypes.includes(value as EventType)) return invalid(); filter.tipo = value as EventType; break;
      case 'unidade': filter.unidade = resourceId('unit', value); break;
      case 'medicamentoId': filter.medicamentoId = resourceId('medication', value); break;
      case 'lote': filter.lote = text(value, 64); break;
      case 'recebimentoId': filter.recebimentoId = eventId(value); break;
      case 'referencia': filter.referencia = eventId(value); break;
      case 'de': filter.de = rfc3339(value); break;
      case 'ate': filter.ate = rfc3339(value); break;
    }
  }
  if (filter.de !== undefined && filter.ate !== undefined && Date.parse(filter.de) > Date.parse(filter.ate)) return invalid();
  return { filter, filterJson: canonicalize(filter), page };
}

/** Query de GET /v1/units/:id/position: somente `at`, obrigatório. */
export function positionQuery(search: URLSearchParams): string {
  if ([...search.keys()].some((key) => key !== 'at')) return invalid();
  return rfc3339(single(search, 'at'));
}

// Rejeita parâmetros em rotas sem filtros.
export function noQuery(search: URLSearchParams): void {
  if ([...search.keys()].length > 0) invalid();
}

// Verifica UTF-8, sintaxe, profundidade e chaves repetidas antes de converter o JSON.
export function verifyEventJson(buffer: Buffer): void {
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return invalid(); }
  let position = 0;
  // Avança pelos espaços em branco do JSON.
  const whitespace = () => { while (/[ \t\r\n]/.test(source[position] ?? '\0')) position++; };
  // Consome o trecho que corresponde ao padrão ou rejeita a entrada.
  const token = (pattern: RegExp): string => {
    pattern.lastIndex = position;
    const match = pattern.exec(source);
    if (!match) return invalid();
    position = pattern.lastIndex;
    return match[0];
  };
  const stringToken = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numberToken = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const literalToken = /true|false|null/y;
  // Percorre um valor JSON e valida o aninhamento antes da conversão.
  const value = (depth: number): void => {
    if (depth > 64) return invalid();
    whitespace();
    const first = source[position];
    if (first === '{') {
      position++; whitespace();
      const keys = new Set<string>();
      if (source[position] === '}') { position++; return; }
      for (;;) {
        whitespace();
        const key = JSON.parse(token(stringToken)) as string;
        if (keys.has(key)) return invalid();
        keys.add(key);
        whitespace(); if (source[position++] !== ':') return invalid();
        value(depth + 1); whitespace();
        const next = source[position++];
        if (next === '}') return;
        if (next !== ',') return invalid();
      }
    }
    if (first === '[') {
      position++; whitespace();
      if (source[position] === ']') { position++; return; }
      for (;;) {
        value(depth + 1); whitespace();
        const next = source[position++];
        if (next === ']') return;
        if (next !== ',') return invalid();
      }
    }
    if (first === '"') { token(stringToken); return; }
    if (first === 't' || first === 'f' || first === 'n') { token(literalToken); return; }
    token(numberToken);
  };
  whitespace();
  if (source[position] !== '{') return invalid();
  value(0); whitespace();
  if (position !== source.length) return invalid();
}
