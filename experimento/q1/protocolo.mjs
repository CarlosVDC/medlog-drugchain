// Parâmetros e geradores determinísticos da Q1 (docs/experimento/03-desenho.md).
import { D } from '../legados/injetor.mjs';
import { sha256Texto } from '../legados/jcs.mjs';

export { D };

export const PROTOCOLO = 'docs/experimento/03-desenho.md';
export const SEMENTE_BASE = 20261005;
export const RODADAS = 30;
export const DELTA_MS = 1000;
export const JANELA_MS = 10_000;
export const FORNECEDOR = 'SYNTHETIC-FORNECEDOR-Q1';
export const PRECO_CENTAVOS = 125;

/** Semente decimal da rodada r = 1..30. */
export const sementeDaRodada = (rodada) => SEMENTE_BASE + rodada - 1;

/** Grupo de sorteio: ID do cenário sem o sufixo -V (controle usa os valores da ocorrência pareada). */
export const grupoDe = (cenarioId) => cenarioId.replace(/-V$/, '');

/** q = 20 + D("quantidade") mod 21; m = 1 + D("movimento") mod 5; φ = 1 + D("fase") mod 999. */
export function parametrosDaOcorrencia(semente, cenarioId) {
  const grupo = grupoDe(cenarioId);
  return { grupo, q: 20 + (D(semente, grupo, 'quantidade') % 21), m: 1 + (D(semente, grupo, 'movimento') % 5), faseMs: 1 + (D(semente, grupo, 'fase') % 999) };
}

/** Ordena os cenários da rodada por SHA-256 de "<semente>:ordem:<id-completo>". */
export function ordemDaRodada(semente, ids) {
  return ids.map((id) => ({ id, h: sha256Texto(`${semente}:ordem:${id}`) }))
    .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0)).map((x) => x.id);
}

/** Primeiros 32 hexadecimais de SHA-256 do namespace "<run_id>:<id>:<rodada>:<papel>". */
export function chaveFixture(runId, cenarioId, rodada, papel) {
  return sha256Texto(`${runId}:${cenarioId}:${rodada}:${papel}`).slice(0, 32);
}

/** ID de evento: prefixo de origem, hífen e 32 hexadecimais derivados da chave da fixture. */
export function eventoIdDe(prefixo, chave) {
  return `${prefixo}-${sha256Texto(chave).slice(0, 32)}`;
}

/** entryId do recebimento no contrato: 32 primeiros hexadecimais de SHA-256 do ID do recebimento. */
export const entryIdDe = (recebimentoId) => sha256Texto(recebimentoId).slice(0, 32);

/** Catálogo Q1 (03-desenho.md, "Catálogo Q1 — divergência após registro"). */
export const CATALOGO_Q1 = [
  { id: 'Q1-C01', sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'nucleo.itens[0].quantidade', categoria: 'quantidade', canais: ['nucleoHash', 'nucleoPublico'] },
  { id: 'Q1-C02', sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'nucleo.itens[0].lote', categoria: 'lote', canais: ['nucleoHash', 'nucleoPublico'] },
  { id: 'Q1-C03', sistema: 'S2', tipo: 'TRANSFERENCIA_ENVIO', campo: 'payload.validade', categoria: 'validade', canais: ['payloadHash'] },
  { id: 'Q1-C04', sistema: 'S1', tipo: 'EMPENHO', campo: 'nucleo.itens[0].quantidade', categoria: 'quantidade', canais: ['nucleoHash'] },
  { id: 'Q1-C05', sistema: 'S1', tipo: 'RECEBIMENTO', campo: 'nucleo.lote', categoria: 'lote', canais: ['nucleoHash', 'nucleoPublico'] },
  { id: 'Q1-C06', sistema: 'S1', tipo: 'RECEBIMENTO', campo: 'nucleo.validade', categoria: 'validade', canais: ['nucleoHash', 'nucleoPublico'] },
  { id: 'Q1-C07', sistema: 'S3', tipo: 'DISPENSACAO', campo: 'nucleo.itens[0].quantidade', categoria: 'quantidade', canais: ['nucleoHash', 'nucleoPublico'] },
  { id: 'Q1-C08', sistema: 'S3', tipo: 'DISPENSACAO', campo: 'nucleo.itens[0].lote', categoria: 'lote', canais: ['nucleoHash', 'nucleoPublico'] },
  { id: 'Q1-C09', sistema: 'S3', tipo: 'DISPENSACAO', campo: 'payload.validade', categoria: 'validade', canais: ['payloadHash'] },
];

/** Cenários completos: adulterações, controles isomorfos <ID>-V e a verificação Q1-A01. */
export function cenariosQ1() {
  const lista = [];
  for (const caso of CATALOGO_Q1) {
    lista.push({ ...caso, classe: 'adulteracao', controle: false });
    lista.push({ ...caso, id: `${caso.id}-V`, classe: 'controle', controle: true, canais: [] });
  }
  lista.push({ id: 'Q1-A01', sistema: 'S1', tipo: 'RECEBIMENTO', campo: 'nucleo.lote', categoria: 'lote', classe: 'verificacao', controle: false, canais: [] });
  return lista;
}

/** Plano ordenado: para cada rodada, os cenários na ordem derivada da semente. */
export function planoQ1({ rodadas = RODADAS, cenarios = cenariosQ1(), primeiraRodada = 1 } = {}) {
  const porId = new Map(cenarios.map((c) => [c.id, c]));
  const plano = [];
  for (let rodada = primeiraRodada; rodada < primeiraRodada + rodadas; rodada++) {
    const semente = sementeDaRodada(rodada);
    ordemDaRodada(semente, cenarios.map((c) => c.id)).forEach((id, indice) => {
      const p = parametrosDaOcorrencia(semente, id);
      plano.push({ rodada, semente, ordem: indice + 1, cenarioId: id, classe: porId.get(id).classe, grupo: p.grupo, q: p.q, m: p.m, faseMs: p.faseMs });
    });
  }
  return plano;
}

/** Data de calendário em UTC−03 (AAAA-MM-DD) de um instante. */
export function dataUtcMenos3(instante = new Date()) {
  return new Date(instante.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

/** Soma dias a uma data AAAA-MM-DD. */
export function somarDias(data, dias) {
  const d = new Date(`${data}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/** RFC 3339 com fuso −03:00, precisão de segundos. */
export function rfc3339Menos3(instante = new Date()) {
  return new Date(instante.getTime() - 3 * 3600_000).toISOString().slice(0, 19) + '-03:00';
}
