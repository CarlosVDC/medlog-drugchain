// Legados: o JSON publicado é remontado das linhas e pode ser regenerado byte a byte.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize } from '../jcs.mjs';
import { abrirBanco, hashesDoEvento, montarEvento } from '../sistemas.mjs';
import { cenarioCompleto, MED, REC } from './apoio.mjs';

test('cada sistema monta o evento com os campos do núcleo v1 e regenera o mesmo JSON numa leitura nova', async () => {
  const c = await cenarioCompleto();
  try {
    const envio = c.S2.montar('almoxarifado-env1');
    assert.deepEqual(envio.nucleo, { destino: 'UBS-A', itens: [{ medicamentoId: MED, lote: 'L-1', recebimentoId: REC, quantidade: 6 }] });
    assert.deepEqual(envio.payload, { guiaRemessa: 'GR-1', validade: '2027-02-22' });
    assert.equal(envio.envelope.sistemaOrigem, 'almoxarifado');
    const receb = c.S1.montar(REC);
    assert.equal(receb.nucleo.quantidade, 20);
    assert.deepEqual(receb.envelope.referencias, ['compras-emp1']);
    const disp = c.S3.montar('dispensacao-d1');
    assert.equal(disp.envelope.unidade, 'UBS-A');
    assert.equal(disp.payload.validade, '2027-02-22');
    // Leitura em conexão nova, somente leitura: mesmos bytes canônicos e mesmos hashes publicados.
    for (const [sistema, legado, id] of [['S1', c.S1, 'compras-emp1'], ['S1', c.S1, REC], ['S2', c.S2, 'almoxarifado-env1'], ['S3', c.S3, 'dispensacao-d1']]) {
      const db = abrirBanco(legado.caminho, sistema, { somenteLeitura: true });
      const novo = montarEvento(db, sistema, id);
      db.close();
      assert.equal(canonicalize(novo), canonicalize(legado.montar(id)));
      const pub = legado.publicacao(id);
      assert.equal(hashesDoEvento(novo).nucleoHash, pub.nucleo_hash);
      assert.equal(hashesDoEvento(novo).payloadHash, pub.payload_hash);
      assert.equal(pub.status, 'VALID');
    }
  } finally { c.fechar(); }
});

test('o legado não republica fato já publicado e recusa tipo fora do seu perfil', async () => {
  const c = await cenarioCompleto();
  try {
    await assert.rejects(() => c.S2.publicar('almoxarifado-env1', '9'.repeat(32)), /já publicado/);
    assert.throws(() => c.S3.registrarEnvio({ eventoId: 'x-1', dataEvento: '2026-11-24T10:00:00-03:00', destino: 'UBS-A', guiaRemessa: 'g', validade: '2027-01-01', itens: [] }), /não emite/);
    assert.deepEqual(c.S1.publicados().map((p) => p.evento_id).sort(), ['compras-emp1', REC].sort());
  } finally { c.fechar(); }
});

test('números inteiros do SQLite voltam como number (tipos preservados no JSON)', async () => {
  const c = await cenarioCompleto();
  try {
    const emp = c.S1.montar('compras-emp1');
    assert.equal(typeof emp.nucleo.itens[0].quantidade, 'number');
    assert.equal(canonicalize(emp.nucleo), `{"fornecedor":"SYNTHETIC-F","itens":[{"medicamentoId":"${MED}","precoUnitarioCentavos":125,"quantidade":40}],"numeroEmpenho":"NE-1"}`);
  } finally { c.fechar(); }
});

test('publicação invalidada no commit (sem efeito no ledger) admite nova tentativa com outra chave; VALID não', async () => {
  const c = await cenarioCompleto();
  try {
    c.S2.registrarEnvio({ eventoId: 'almoxarifado-env2', dataEvento: '2026-11-24T10:00:00-03:00', destino: 'UBS-A', guiaRemessa: 'g', validade: '2027-01-01',
      itens: [{ medicamentoId: MED, lote: 'L-1', recebimentoId: REC, quantidade: 1 }] });
    const original = c.S2.cliente;
    // Simula conflito de validação no primeiro envio.
    c.S2.cliente = { gravar: async () => ({ status: 409, body: { status: 'INVALID', validationCode: 11, transactionId: 'tx-invalida' } }) };
    const r1 = await c.S2.publicar('almoxarifado-env2', 'a'.repeat(32));
    assert.equal(r1.ok, false);
    c.S2.cliente = original;
    const r2 = await c.S2.publicar('almoxarifado-env2', 'b'.repeat(32));
    assert.equal(r2.ok, true);
    const pub = c.S2.publicacao('almoxarifado-env2');
    assert.equal(pub.operacao_id, 'b'.repeat(32));
    assert.equal(JSON.parse(pub.recibo).length, 2);
    await assert.rejects(() => c.S2.publicar('almoxarifado-env2', 'c'.repeat(32)), /já publicado/);
  } finally { c.fechar(); }
});
