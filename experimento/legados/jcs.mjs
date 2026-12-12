// Canonicalização JCS (RFC 8785) e SHA-256 dos legados simulados e do reconciliador.
//
// Não há implementação própria: o módulo importa diretamente api/src/canonical-json.ts,
// o mesmo código que a API usa para calcular nucleoHash e payloadHash na publicação
// (api/src/event-validation.ts). O Node 22.18+ remove os tipos do arquivo .ts na carga,
// sem compilação. Assim, legado, reconciliador e API aplicam byte a byte a mesma função.
import { canonicalize, CanonicalJsonError, sha256Hex } from '../../api/src/canonical-json.ts';

export { canonicalize, CanonicalJsonError, sha256Hex };

/** SHA-256 hexadecimal dos bytes UTF-8 da forma canônica de `valor`. */
export function hashCanonico(valor) {
  return sha256Hex(canonicalize(valor));
}

/** SHA-256 hexadecimal de um texto UTF-8 qualquer (namespaces, sementes, IDs). */
export function sha256Texto(texto) {
  return sha256Hex(texto);
}

/**
 * Serializa um valor JSON com as chaves de cada objeto em ordem inversa e espaçamento
 * diferente do padrão (indentação de três espaços e espaço antes dos dois-pontos).
 * Tipos, ordem dos arrays e valores são preservados. Serve aos controles `<ID>-V`:
 * o texto difere, mas a canonicalização deve produzir os mesmos bytes.
 */
export function serializarInvertido(valor, nivel = 0) {
  const recuo = '   '.repeat(nivel + 1);
  const fecho = '   '.repeat(nivel);
  if (valor === null || typeof valor !== 'object') return JSON.stringify(valor);
  if (Array.isArray(valor)) {
    if (valor.length === 0) return '[ ]';
    return '[\n' + valor.map((item) => recuo + serializarInvertido(item, nivel + 1)).join(' ,\n') + '\n' + fecho + ']';
  }
  const chaves = Object.keys(valor).sort().reverse();
  if (chaves.length === 0) return '{ }';
  return '{\n' + chaves.map((chave) => recuo + JSON.stringify(chave) + ' :  ' + serializarInvertido(valor[chave], nivel + 1)).join(' ,\n') + '\n' + fecho + '}';
}
