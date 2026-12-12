import { createHash } from 'node:crypto';

/** Valor fora do modelo I-JSON aceito pelo JCS (RFC 8785). */
export class CanonicalJsonError extends Error {}

/** Profundidade máxima aceita; corpos de 16 KiB não precisam de mais e isso evita recursão excessiva. */
export const MAX_CANONICAL_DEPTH = 64;

/**
 * JSON Canonicalization Scheme (RFC 8785), sem dependências.
 * - objetos: chaves ordenadas por unidades UTF-16 (comparação nativa de strings do ECMAScript);
 * - números: serialização ECMAScript (Number.prototype.toString), -0 vira 0, NaN/Infinity rejeitados;
 * - strings: escapes de JSON.stringify; substitutos UTF-16 isolados rejeitados (I-JSON);
 * - undefined, funções, símbolos, BigInt e objetos que não sejam simples são rejeitados.
 */
export function canonicalize(value: unknown): string {
  return serialize(value, 0);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function serialize(value: unknown, depth: number): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError('Número não finito não é JSON.');
      // JSON.stringify usa Number::toString do ECMAScript, exatamente o formato exigido pelo JCS (e -0 vira "0").
      return JSON.stringify(value);
    case 'string': return serializeString(value);
    case 'object': break;
    default: throw new CanonicalJsonError('Valor não representável em JSON.');
  }
  if (depth >= MAX_CANONICAL_DEPTH) throw new CanonicalJsonError('Profundidade máxima excedida.');
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) throw new CanonicalJsonError('Lista esparsa não é JSON.');
      parts.push(serialize(value[index], depth + 1));
    }
    return '[' + parts.join(',') + ']';
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new CanonicalJsonError('Somente objetos JSON simples são aceitos.');
  if (Object.getOwnPropertySymbols(value).length > 0) throw new CanonicalJsonError('Chaves símbolo não são JSON.');
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + keys.map((key) => serializeString(key) + ':' + serialize(record[key], depth + 1)).join(',') + '}';
}

function serializeString(value: string): string {
  // Com a flag u, pares válidos formam um único code point; o padrão só encontra substitutos isolados.
  if (/[\uD800-\uDFFF]/u.test(value)) throw new CanonicalJsonError('String com substituto UTF-16 isolado.');
  return JSON.stringify(value);
}
