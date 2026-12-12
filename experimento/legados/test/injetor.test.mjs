// Injetor: UPDATE direto, exatamente uma linha, valor efetivamente diferente, t0 após o COMMIT.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { analisarCampo, candidatos, D, ErroInjecao, injetar, sortear } from '../injetor.mjs';
import { cenarioCompleto, REC } from './apoio.mjs';

// Executa uma consulta SQLite em modo somente leitura.
const ler = (caminho, sql, ...p) => { const db = new DatabaseSync(caminho, { readOnly: true }); try { return { ...db.prepare(sql).get(...p) }; } finally { db.close(); } };

test('quantidade +1, lote com -x e validade +1 dia, afetando exatamente uma linha', async () => {
  const c = await cenarioCompleto();
  try {
    const q = injetar({ caminhoBanco: c.S2.caminho, sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'nucleo.itens[0].quantidade', chave: { evento_id: 'almoxarifado-env1', ordem: 0 } });
    assert.deepEqual([q.valorAntes, q.valorDepois, q.linhasAfetadas], [6, 7, 1]);
    assert.equal(ler(c.S2.caminho, 'SELECT quantidade FROM envio_item WHERE evento_id = ?', 'almoxarifado-env1').quantidade, 7);
    const l = injetar({ caminhoBanco: c.S3.caminho, sistema: 'S3', tipo: 'DISPENSACAO', campo: 'nucleo.itens[0].lote', chave: { evento_id: 'dispensacao-d1', ordem: 0 } });
    assert.deepEqual([l.valorAntes, l.valorDepois], ['L-1', 'L-1-x']);
    const v = injetar({ caminhoBanco: c.S1.caminho, sistema: 'S1', tipo: 'RECEBIMENTO', campo: 'nucleo.validade', chave: { evento_id: REC } });
    assert.deepEqual([v.valorAntes, v.valorDepois], ['2027-02-22', '2027-02-23']);
    const fim = injetar({ caminhoBanco: c.S3.caminho, sistema: 'S3', tipo: 'DISPENSACAO', campo: 'payload.validade', chave: { evento_id: 'dispensacao-d1' } });
    assert.equal(fim.valorDepois, '2027-02-23');
    const viradaDeMes = injetar({ caminhoBanco: c.S1.caminho, sistema: 'S1', tipo: 'RECEBIMENTO', campo: 'nucleo.validade', chave: { evento_id: REC } });
    assert.equal(viradaDeMes.valorDepois, '2027-02-24');
    // Chave primária e ID do evento preservados.
    assert.equal(ler(c.S1.caminho, 'SELECT COUNT(*) AS n FROM recebimento WHERE evento_id = ?', REC).n, 1);
  } finally { c.fechar(); }
});

test('controle executa UPDATE sem mudança semântica e ainda afeta uma linha', async () => {
  const c = await cenarioCompleto();
  try {
    const r = injetar({ caminhoBanco: c.S1.caminho, sistema: 'S1', tipo: 'EMPENHO', campo: 'nucleo.itens[0].quantidade', chave: { evento_id: 'compras-emp1', ordem: 0 }, controle: true });
    assert.equal(r.transformacao, 'nula');
    assert.equal(r.linhasAfetadas, 1);
    assert.equal(r.valorAntes, r.valorDepois);
    assert.match(r.sql, /SET quantidade = quantidade WHERE/);
  } finally { c.fechar(); }
});

test('UPDATE que não afeta exatamente uma linha é desfeito e não gera t0', async () => {
  const c = await cenarioCompleto();
  try {
    assert.throws(() => injetar({ caminhoBanco: c.S2.caminho, sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'nucleo.itens[0].quantidade', chave: { evento_id: 'inexistente', ordem: 0 } }), ErroInjecao);
    assert.throws(() => injetar({ caminhoBanco: c.S2.caminho, sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'nucleo.destino', chave: { evento_id: 'almoxarifado-env1' } }), /não mapeado/);
    assert.equal(ler(c.S2.caminho, 'SELECT quantidade FROM envio_item WHERE evento_id = ?', 'almoxarifado-env1').quantidade, 6);
  } finally { c.fechar(); }
});

test('t0 é tomado depois do COMMIT, com relógio monotônico injetável', async () => {
  const c = await cenarioCompleto();
  try {
    let chamadas = 0;
    const r = injetar({ caminhoBanco: c.S2.caminho, sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'payload.validade', chave: { evento_id: 'almoxarifado-env1' },
      // Confere a validade alterada antes de devolver o instante simulado.
      relogio: () => { chamadas++; // no instante do relógio a mudança já é visível a uma leitura nova
        assert.equal(ler(c.S2.caminho, 'SELECT validade FROM envio WHERE evento_id = ?', 'almoxarifado-env1').validade, '2027-02-23'); return 123n; } });
    assert.equal(chamadas, 1);
    assert.equal(r.t0Ns, 123n);
    assert.match(r.t0Utc, /^\d{4}-\d{2}-\d{2}T/);
  } finally { c.fechar(); }
});

test('candidatos e sorteio determinístico pela semente', async () => {
  const c = await cenarioCompleto();
  try {
    assert.deepEqual(candidatos(c.S2.caminho, 'TRANSFERENCIA_ENVIO', 'nucleo.itens[0].lote', 'almoxarifado-env1'), [{ evento_id: 'almoxarifado-env1', ordem: 0 }]);
    assert.deepEqual(candidatos(c.S2.caminho, 'TRANSFERENCIA_ENVIO', 'payload.validade', 'almoxarifado-env1'), [{ evento_id: 'almoxarifado-env1' }]);
    const lista = [{ i: 0 }, { i: 1 }, { i: 2 }, { i: 3 }];
    assert.equal(sortear(lista, 20261005, 'Q1-C01'), sortear(lista, 20261005, 'Q1-C01'));
    assert.equal(sortear(lista, 20261005, 'Q1-C01'), lista[D(20261005, 'Q1-C01', 'registro') % 4]);
    assert.throws(() => sortear([], 1, 'g'), ErroInjecao);
    assert.deepEqual(analisarCampo('nucleo.itens[0].quantidade'), { generico: 'nucleo.itens[].quantidade', indice: 0 });
  } finally { c.fechar(); }
});
