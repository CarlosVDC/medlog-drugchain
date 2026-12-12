/**
 * Extrai somente `header.number` de um `common.Block` serializado (protobuf), sem depender de fabric-protos:
 *   Block { BlockHeader header = 1; BlockData data = 2; BlockMetadata metadata = 3; }
 *   BlockHeader { uint64 number = 1; bytes previous_hash = 2; bytes data_hash = 3; }
 * Em proto3, number = 0 (bloco gênese) é omitido. Retorna undefined para bytes malformados ou número fora do inteiro seguro.
 */
export function blockNumberFromBlock(bytes: Uint8Array): number | undefined {
  try {
    const header = findField(bytes, 1, 2);
    if (!(header instanceof Uint8Array)) return undefined;
    const number = findField(header, 1, 0);
    if (number === undefined) return 0;
    if (typeof number !== 'bigint' || number > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return Number(number);
  } catch { return undefined; }
}

function readVarint(bytes: Uint8Array, start: number): [bigint, number] {
  let result = 0n;
  for (let index = 0; index < 10; index++) {
    const byte = bytes[start + index];
    if (byte === undefined) throw new Error('varint truncado');
    result |= BigInt(byte & 0x7f) << BigInt(7 * index);
    if ((byte & 0x80) === 0) return [result, start + index + 1];
  }
  throw new Error('varint longo demais');
}

/** Primeira ocorrência do campo com o wire type pedido (0 = varint, 2 = bytes); demais campos são pulados. */
function findField(bytes: Uint8Array, field: number, wireType: 0 | 2): bigint | Uint8Array | undefined {
  let position = 0;
  while (position < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, position);
    const number = Number(tag >> 3n);
    const type = Number(tag & 7n);
    position = afterTag;
    if (type === 0) {
      const [value, next] = readVarint(bytes, position);
      position = next;
      if (number === field && wireType === 0) return value;
    } else if (type === 2) {
      const [length, next] = readVarint(bytes, position);
      const end = next + Number(length);
      if (end > bytes.length) throw new Error('campo truncado');
      if (number === field && wireType === 2) return bytes.subarray(next, end);
      position = end;
    } else if (type === 1) position += 8;
    else if (type === 5) position += 4;
    else throw new Error('wire type não suportado');
  }
  if (position !== bytes.length) throw new Error('campo truncado');
  return undefined;
}
