import { ApiError } from './errors.js';

export type ResourceType = 'medication' | 'unit';
export interface CatalogInput { id: string; payload: Record<string, string> }
export const catalogFields = { medication: ['name', 'activeIngredient', 'strength', 'dosageForm', 'unit'], unit: ['name', 'type', 'mspId'] } as const;
export interface Pagination { pageSize: number; bookmark: string }
// Valida o tamanho da página e o marcador de continuação.
export function pagination(search: URLSearchParams): Pagination {
  if ([...search.keys()].some((key) => !['pageSize', 'bookmark'].includes(key)) || search.getAll('pageSize').length > 1 || search.getAll('bookmark').length > 1) return invalid();
  const rawSize = search.get('pageSize') ?? '20';
  if (!/^[1-9][0-9]{0,2}$/.test(rawSize) || Number(rawSize) > 100) return invalid();
  const bookmark = search.get('bookmark') ?? '';
  if (Buffer.byteLength(bookmark, 'utf8') > 2048 || /\p{Cc}|[\uD800-\uDFFF]/u.test(bookmark)) return invalid();
  return { pageSize: Number(rawSize), bookmark };
}
// Sinaliza entrada inválida com o erro padrão da API.
export function invalid(): never { throw new ApiError(400, 'VALIDATION_ERROR', 'Campos ausentes, desconhecidos ou inválidos.'); }
// Valida a chave de idempotência.
export function operationId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) return invalid();
  return value;
}
// Confere o identificador do cadastro.
export function resourceId(type: ResourceType, value: unknown): string {
  if (typeof value !== 'string' || !(type === 'medication' ? /^[a-f0-9]{32}$/ : /^[A-Z][A-Z0-9-]{1,31}$/).test(value)) return invalid();
  return value;
}
// Valida um campo textual do cadastro.
function stringValue(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || [...value].length > max || value.trim() !== value || /\p{Cc}|[\uD800-\uDFFF]/u.test(value)) return invalid();
  return value;
}
// Valida os campos conforme o tipo de cadastro.
export function catalogInput(type: ResourceType, body: unknown): CatalogInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
  const input = body as Record<string, unknown>;
  const fields = ['id', ...catalogFields[type]];
  if (Object.keys(input).length !== fields.length || fields.some((field) => !Object.hasOwn(input, field))) return invalid();
  const id = resourceId(type, input.id);
  const payload: Record<string, string> = {};
  const limits: Record<string, number> = { name: 160, activeIngredient: 160, strength: 80, dosageForm: 80, unit: 40, type: 5, mspId: 32 };
  for (const field of fields.slice(1)) payload[field] = stringValue(input[field], limits[field]!);
  if (type === 'unit' && (!['ALMOX', 'UBS'].includes(payload.type!) || !['Org1MSP', 'Org2MSP'].includes(payload.mspId!))) return invalid();
  if (type === 'unit' && ((payload.type === 'ALMOX') !== (payload.mspId === 'Org1MSP'))) return invalid();
  return { id, payload };
}

/** Os corpos desta entrega são objetos planos de texto. Rejeita chaves duplicadas antes de JSON.parse. */
export function verifyCatalogJson(buffer: Buffer): void {
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return invalid(); }
  let position = 0;
  // Avança pelos espaços em branco do JSON.
  const whitespace = () => { while (/[ \t\r\n]/.test(source[position] ?? '\0')) position++; };
  // Decodifica o próximo texto JSON ou rejeita a entrada.
  const string = () => {
    const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    token.lastIndex = position;
    const match = token.exec(source);
    if (!match) return invalid();
    position = token.lastIndex;
    return JSON.parse(match[0]) as string;
  };
  whitespace(); if (source[position++] !== '{') return invalid(); whitespace();
  const keys = new Set<string>();
  if (source[position] !== '}') {
    for (;;) {
      whitespace(); const key = string(); if (keys.has(key)) return invalid(); keys.add(key);
      whitespace(); if (source[position++] !== ':') return invalid(); whitespace(); string(); whitespace();
      if (source[position] !== ',') break;
      position++;
    }
  }
  if (source[position++] !== '}') return invalid(); whitespace();
  if (position !== source.length) return invalid();
}
