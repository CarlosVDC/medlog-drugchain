// Gerador do plano, sementes, IDs e formato de saída da Q1.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { calcularMetricas, estatisticas } from '../metricas.mjs';
import { cenariosQ1, chaveFixture, D, entryIdDe, eventoIdDe, ordemDaRodada, parametrosDaOcorrencia, planoQ1, rfc3339Menos3, sementeDaRodada, somarDias } from '../protocolo.mjs';
import { CABECALHO_CSV, campoCsv, iniciarCsv, lerCsv, linhaCsv, validarSaidas } from '../saidas.mjs';
import { pastaTemporaria } from '../../legados/test/apoio.mjs';

test('sementes e D(k) seguem 03-desenho.md', () => {
  assert.equal(sementeDaRodada(1), 20261005);
  assert.equal(sementeDaRodada(30), 20261034);
  // D(k): 4 primeiros bytes big-endian de SHA-256("<semente>:<grupo>:<k>").
  const digest = createHash('sha256').update('20261005:Q1-C01:quantidade', 'utf8').digest();
  assert.equal(D(20261005, 'Q1-C01', 'quantidade'), digest.readUInt32BE(0));
  const p = parametrosDaOcorrencia(20261005, 'Q1-C01');
  assert.deepEqual(parametrosDaOcorrencia(20261005, 'Q1-C01-V'), p, 'controle usa o grupo sem -V');
  for (let r = 1; r <= 30; r++) for (const c of cenariosQ1()) {
    const x = parametrosDaOcorrencia(sementeDaRodada(r), c.id);
    assert.ok(x.q >= 20 && x.q <= 40 && x.m >= 1 && x.m <= 5 && x.faseMs >= 1 && x.faseMs <= 999);
  }
});

test('plano completo: 19 cenários × 30 rodadas, ordem determinística por rodada', () => {
  const cenarios = cenariosQ1();
  assert.equal(cenarios.length, 19);
  assert.equal(cenarios.filter((c) => c.classe === 'controle').length, 9);
  const plano = planoQ1();
  assert.equal(plano.length, 570);
  assert.deepEqual(planoQ1(), plano);
  const r1 = plano.filter((p) => p.rodada === 1).map((p) => p.cenarioId);
  assert.deepEqual(r1, ordemDaRodada(20261005, cenarios.map((c) => c.id)));
  assert.notDeepEqual(r1, plano.filter((p) => p.rodada === 2).map((p) => p.cenarioId));
});

test('IDs de fixture compatíveis com a API (32 hex; evento ≤ 64 caracteres)', () => {
  const chave = chaveFixture('q1-20261124T000000Z', 'Q1-C01', 1, 'envio');
  assert.match(chave, /^[a-f0-9]{32}$/);
  assert.notEqual(chave, chaveFixture('q1-20261124T000000Z', 'Q1-C01-V', 1, 'envio'));
  const id = eventoIdDe('almoxarifado', chave);
  assert.match(id, /^[a-z0-9][a-z0-9._-]{2,63}$/);
  assert.match(entryIdDe(id), /^[a-f0-9]{32}$/);
  assert.match(rfc3339Menos3(new Date('2026-11-24T03:00:00Z')), /^2026-11-24T00:00:00-03:00$/);
  assert.equal(somarDias('2026-11-24', 90), '2027-02-22');
});

test('CSV: cabeçalho fixo do protocolo, vazios para inaplicáveis e ida e volta pelo parser', () => {
  assert.ok(CABECALHO_CSV.startsWith('execucao_id,cenario_id,rodada,semente,ordem,questao,classe'));
  assert.equal(CABECALHO_CSV.split(',').length, 41);
  assert.equal(campoCsv(null), '');
  assert.equal(campoCsv(true), 'true');
  assert.equal(campoCsv('a,"b"'), '"a,""b"""');
  assert.throws(() => linhaCsv({ coluna_inventada: 1 }), /fora do protocolo/);
});

test('validação das saídas e cálculo de M2/M3 sobre um arquivo sintético', () => {
  const dir = pastaTemporaria();
  const csv = join(dir, 'rodadas.csv'); const jsonl = join(dir, 'evidencias.jsonl');
  iniciarCsv(csv);
  const base = { execucao_id: 'x', questao: 'Q1', delta_ms: 1000, janela_ms: 10000 };
  const linhas = [
    { ...base, cenario_id: 'Q1-C01', rodada: 1, classe: 'adulteracao', sistema: 'S2', intervencao_confirmada: true, detectada: true, latencia_ms: 100, original_preservado: true, estado_rodada: 'conforme', evidencia_id: 'a' },
    { ...base, cenario_id: 'Q1-C01', rodada: 2, classe: 'adulteracao', sistema: 'S2', intervencao_confirmada: true, detectada: true, latencia_ms: 300, original_preservado: true, estado_rodada: 'conforme', evidencia_id: 'b' },
    { ...base, cenario_id: 'Q1-C04', rodada: 1, classe: 'adulteracao', sistema: 'S1', intervencao_confirmada: false, estado_rodada: 'inconclusivo', evidencia_id: 'c' },
    { ...base, cenario_id: 'Q1-C01-V', rodada: 1, classe: 'controle', sistema: 'S2', intervencao_confirmada: true, falso_positivo: false, original_preservado: true, estado_rodada: 'conforme', evidencia_id: 'd' },
  ];
  writeFileSync(csv, CABECALHO_CSV + '\n' + linhas.map(linhaCsv).join('\n') + '\n');
  writeFileSync(jsonl, linhas.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const v = validarSaidas({ csv, jsonl, execucaoId: 'x', plano: linhas.map((l) => ({ cenarioId: l.cenario_id, rodada: l.rodada })) });
  assert.deepEqual(v.problemas, []);
  const m = calcularMetricas(lerCsv(readFileSync(csv, 'utf8')).registros);
  assert.equal(m.adulteracoes.porCenario['Q1-C01'].M2_pct, 100);
  assert.equal(m.adulteracoes.porCenario['Q1-C01'].M3_ms.media, 200);
  assert.equal(m.adulteracoes.porCenario['Q1-C04'].M2_pct, 'NA');
  assert.equal(m.adulteracoes.porCenario['Q1-C04'].falhas_preparacao, 1);
  assert.equal(m.adulteracoes.porSistema.S2.deteccoes, 2);
  assert.equal(m.adulteracoes.porCampo.quantidade.alteracoes_confirmadas, 2);
  assert.equal(m.controles.total.falsos_positivos, 0);
  assert.ok(Math.abs(estatisticas([100, 300]).desvio - 141.421356) < 1e-5);
});
