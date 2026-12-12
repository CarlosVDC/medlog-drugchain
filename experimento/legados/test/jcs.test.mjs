// Canonicalizador: é o mesmo código da API e segue os vetores do RFC 8785.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize as daApi, sha256Hex as shaDaApi } from '../../../api/src/canonical-json.ts';
import { canonicalize, CanonicalJsonError, hashCanonico, serializarInvertido, sha256Hex } from '../jcs.mjs';

test('reexporta exatamente as funções da API (mesma referência)', () => {
  assert.equal(canonicalize, daApi);
  assert.equal(sha256Hex, shaDaApi);
});

test('vetores do RFC 8785: números, escapes e ordenação por unidades UTF-16', () => {
  // RFC 8785, seção 3.2.2.3 (valores numéricos) e exemplo da seção 3.2.3 (ordenação).
  const numeros = [[333333333.33333329, '333333333.3333333'], [1e30, '1e+30'], [4.50, '4.5'], [2e-3, '0.002'], [0.000000000000000000000000001, '1e-27'], [-0, '0'], [1e21, '1e+21'], [100, '100']];
  for (const [valor, esperado] of numeros) assert.equal(canonicalize(valor), esperado);
  assert.equal(canonicalize({ '€': 'Euro Sign', '\r': 'Carriage Return', 'דּ': 'Hebrew Letter Dalet With Dagesh', '1': 'One', '\ud83d\ude00': 'Emoji: Grinning Face', '\u0080': 'Control', '\u00f6': 'Latin Small Letter O With Diaeresis' }),
    '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}');
  assert.equal(canonicalize({ b: [3, { z: null, a: true }], a: 'x\n"y"' }), '{"a":"x\\n\\"y\\"","b":[3,{"a":true,"z":null}]}');
});

test('rejeita valores fora do I-JSON', () => {
  assert.throws(() => canonicalize({ a: Number.NaN }), CanonicalJsonError);
  assert.throws(() => canonicalize({ a: Infinity }), CanonicalJsonError);
  assert.throws(() => canonicalize({ a: '\ud800' }), CanonicalJsonError);
  assert.throws(() => canonicalize({ a: undefined }), CanonicalJsonError);
});

test('serialização invertida muda o texto, mas não a forma canônica nem o hash', () => {
  const evento = { nucleo: { destino: 'UBS-A', itens: [{ medicamentoId: 'm', lote: 'L-1', recebimentoId: 'r', quantidade: 6 }, { medicamentoId: 'n', quantidade: 1 }] },
    payload: { validade: '2027-02-22', guiaRemessa: 'GR', vazio: {}, lista: [] } };
  const texto = serializarInvertido(evento);
  assert.notEqual(texto, JSON.stringify(evento));
  assert.ok(texto.indexOf('"payload"') < texto.indexOf('"nucleo"'), 'chaves em ordem inversa');
  const relido = JSON.parse(texto);
  assert.deepEqual(relido, evento);
  assert.equal(canonicalize(relido), canonicalize(evento));
  assert.equal(hashCanonico(relido.nucleo), hashCanonico(evento.nucleo));
});

test('hash é SHA-256 dos bytes UTF-8 da forma canônica', () => {
  assert.equal(hashCanonico({ b: 1, a: 'ç' }), sha256Hex('{"a":"ç","b":1}'));
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});
