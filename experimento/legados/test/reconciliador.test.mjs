// Reconciliador: zero divergência para íntegros, canais esperados para cada adulteração, janela temporizada.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { injetar } from '../injetor.mjs';
import { compararProjecao, compararUmaVez, marcasNominais, varrerBancos, varrerJanela } from '../reconciliador.mjs';
import { cenarioCompleto, REC } from './apoio.mjs';

const CASOS = [
  ['S2', 'TRANSFERENCIA_ENVIO', 'almoxarifado-env1', 'nucleo.itens[0].quantidade', { ordem: 0 }, ['nucleoHash', 'nucleoPublico']],
  ['S2', 'TRANSFERENCIA_ENVIO', 'almoxarifado-env1', 'nucleo.itens[0].lote', { ordem: 0 }, ['nucleoHash', 'nucleoPublico']],
  ['S2', 'TRANSFERENCIA_ENVIO', 'almoxarifado-env1', 'payload.validade', {}, ['payloadHash']],
  ['S1', 'EMPENHO', 'compras-emp1', 'nucleo.itens[0].quantidade', { ordem: 0 }, ['nucleoHash']],
  ['S1', 'RECEBIMENTO', REC, 'nucleo.lote', {}, ['nucleoHash', 'nucleoPublico']],
  ['S1', 'RECEBIMENTO', REC, 'nucleo.validade', {}, ['nucleoHash', 'nucleoPublico']],
  ['S3', 'DISPENSACAO', 'dispensacao-d1', 'nucleo.itens[0].quantidade', { ordem: 0 }, ['nucleoHash', 'nucleoPublico']],
  ['S3', 'DISPENSACAO', 'dispensacao-d1', 'nucleo.itens[0].lote', { ordem: 0 }, ['nucleoHash', 'nucleoPublico']],
  ['S3', 'DISPENSACAO', 'dispensacao-d1', 'payload.validade', {}, ['payloadHash']],
];

test('registros íntegros: nenhuma divergência em nenhum canal (controle de falso positivo)', async () => {
  const c = await cenarioCompleto();
  try {
    const ledgers = { S1: c.ledger, S2: c.ledger, S3: c.ledger };
    for (const variante of ['normal', 'invertida']) {
      for (const [sistema, legado, id] of [['S1', c.S1, 'compras-emp1'], ['S1', c.S1, REC], ['S2', c.S2, 'almoxarifado-env1'], ['S3', c.S3, 'dispensacao-d1']]) {
        const r = await compararUmaVez({ caminhoBanco: legado.caminho, sistema, eventoId: id, ledger: c.ledger, variante });
        assert.equal(r.ok, true);
        assert.equal(r.divergente, false, `${id} ${variante}`);
        assert.equal(r.canais.nucleoPublico, sistema === 'S1' && id === 'compras-emp1' ? null : true);
      }
    }
    const todos = await varrerBancos({ diretorio: c.dir, ledgers });
    assert.equal(todos.length, 4);
    assert.equal(todos.filter((r) => r.divergente).length, 0);
  } finally { c.fechar(); }
});

for (const [sistema, tipo, id, campo, extra, canais] of CASOS) {
  test(`adulteração ${sistema}/${tipo}/${campo} diverge exatamente em ${canais.join('+')}`, async () => {
    const c = await cenarioCompleto();
    try {
      const legado = c[sistema];
      injetar({ caminhoBanco: legado.caminho, sistema, tipo, campo, chave: { evento_id: id, ...extra } });
      const r = await compararUmaVez({ caminhoBanco: legado.caminho, sistema, eventoId: id, ledger: c.ledger });
      assert.equal(r.ok, true);
      assert.deepEqual(r.divergentes.sort(), [...canais].sort());
      // Controle isomorfo: UPDATE nulo + reconstrução invertida não diverge.
      const c2 = await cenarioCompleto();
      try {
        injetar({ caminhoBanco: c2[sistema].caminho, sistema, tipo, campo, chave: { evento_id: id, ...extra }, controle: true });
        const v = await compararUmaVez({ caminhoBanco: c2[sistema].caminho, sistema, eventoId: id, ledger: c2.ledger, variante: 'invertida' });
        assert.equal(v.divergente, false);
      } finally { c2.fechar(); }
    } finally { c.fechar(); }
  });
}

test('projeção localiza a linha pela chave (medicamentoId, recebimentoId) antes de comparar o lote', () => {
  const evento = { envelope: { tipo: 'DISPENSACAO', eventoId: 'd' }, nucleo: { cpf: 'x', itens: [{ medicamentoId: 'm', lote: 'L-1-x', recebimentoId: 'r', quantidade: 3 }] } };
  const r = compararProjecao(evento, { itens: [{ medicamentoId: 'm', lote: 'L-1', recebimentoId: 'r', quantidade: 3 }] });
  assert.equal(r.confere, false);
  assert.deepEqual(r.diferencas, [{ chave: { medicamentoId: 'm', recebimentoId: 'r' }, campo: 'lote', esperado: 'L-1-x', observado: 'L-1' }]);
  assert.equal(compararProjecao(evento, { itens: [] }).diferencas[0].campo, '(linha)');
});

test('marcas φ + kΔ até W − Δ: nove sondagens para qualquer fase de 1 a 999 ms', () => {
  assert.deepEqual(marcasNominais(1, 1000, 10000), [1, 1001, 2001, 3001, 4001, 5001, 6001, 7001, 8001]);
  for (const fase of [1, 500, 999]) {
    const m = marcasNominais(fase, 1000, 10000);
    assert.equal(m.length, 9);
    assert.ok(m.at(-1) <= 9000);
  }
});

test('janela: alerta na primeira sondagem divergente, tdet após t0, alerta persistido antes de encerrar', async () => {
  const c = await cenarioCompleto();
  try {
    const persistidos = [];
    const mud = injetar({ caminhoBanco: c.S2.caminho, sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'nucleo.itens[0].lote', chave: { evento_id: 'almoxarifado-env1', ordem: 0 } });
    // Compara o envio do S2 com o ledger simulado.
    const j = await varrerJanela({ comparar: () => compararUmaVez({ caminhoBanco: c.S2.caminho, sistema: 'S2', eventoId: 'almoxarifado-env1', ledger: c.ledger }),
      // Guarda o alerta para conferir a persistência.
      t0Ns: mud.t0Ns, faseMs: 7, deltaMs: 20, janelaMs: 200, aoAlertar: (a) => persistidos.push(a) });
    assert.equal(j.varreduras.length, 1);
    assert.ok(j.alerta);
    assert.equal(persistidos.length, 1);
    assert.ok(j.alerta.tdetNs > mud.t0Ns);
    assert.ok(Number(j.alerta.tdetNs - mud.t0Ns) / 1e6 >= 7, 'detecção não antes da primeira marca');
    assert.deepEqual(j.alerta.divergentes.sort(), ['nucleoHash', 'nucleoPublico']);
  } finally { c.fechar(); }
});

test('janela de controle: todas as sondagens válidas e sem alerta; erro de coleta torna a janela incompleta', async () => {
  const c = await cenarioCompleto();
  try {
    const mud = injetar({ caminhoBanco: c.S3.caminho, sistema: 'S3', tipo: 'DISPENSACAO', campo: 'payload.validade', chave: { evento_id: 'dispensacao-d1' }, controle: true });
    // Compara a dispensação do sistema S3 com o registro no ledger.
    const comparar = () => compararUmaVez({ caminhoBanco: c.S3.caminho, sistema: 'S3', eventoId: 'dispensacao-d1', ledger: c.ledger, variante: 'invertida' });
    const j = await varrerJanela({ comparar, t0Ns: mud.t0Ns, faseMs: 5, deltaMs: 20, janelaMs: 200 });
    assert.equal(j.alerta, null);
    assert.equal(j.varreduras.length, 9);
    assert.equal(j.completa, true);
    c.ledger.falhas = 1;
    const j2 = await varrerJanela({ comparar, t0Ns: process.hrtime.bigint(), faseMs: 5, deltaMs: 20, janelaMs: 200 });
    assert.equal(j2.alerta, null);
    assert.equal(j2.completa, false);
    assert.equal(j2.varreduras.filter((v) => !v.ok).length, 1);
  } finally { c.fechar(); }
});

test('janela: marcas já vencidas por sobreposição são registradas como omitidas', async () => {
  let agora = 0n;
  // Devolve o instante do relógio simulado.
  const relogio = () => agora;
  // Simula uma comparação que consome 45 milissegundos.
  const comparar = async () => { const inicioNs = agora; agora += 45_000_000n; return { ok: true, divergente: false, inicioNs, fimNs: agora }; };
  // Avança o relógio simulado até o instante solicitado se ainda não passou.
  const j = await varrerJanela({ comparar, t0Ns: 0n, faseMs: 10, deltaMs: 20, janelaMs: 200, relogio, dormir: async (alvo) => { if (agora < alvo) agora = alvo; } });
  assert.ok(j.omitidas.length > 0);
  assert.equal(j.completa, false);
});
