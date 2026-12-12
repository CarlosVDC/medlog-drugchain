// Métricas da Q1 a partir de rodadas.csv.
//   M2 = 100 × D / A   (A: alterações confirmadas em SQLite após a validação basal; D: detectadas em W)
//   M3 = Σ(tdet − t0) / (D × 1e6) ms, condicionada à detecção
// Controles não entram nos denominadores; seus alertas são falsos positivos.
//
// Uso: node experimento/q1/metricas.mjs experimento/resultados/<execucao_id>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lerCsv } from './saidas.mjs';
import { CATALOGO_Q1 } from './protocolo.mjs';

// Reconhece o valor verdadeiro no texto do CSV.
const verdade = (v) => v === 'true';

/** Estatísticas descritivas de uma lista de ms (desvio-padrão amostral). */
export function estatisticas(valores) {
  const n = valores.length;
  if (n === 0) return { n: 0, media: null, desvio: null, minimo: null, mediana: null, p95: null, maximo: null };
  const ordenados = [...valores].sort((a, b) => a - b);
  const media = valores.reduce((s, v) => s + v, 0) / n;
  const desvio = n > 1 ? Math.sqrt(valores.reduce((s, v) => s + (v - media) ** 2, 0) / (n - 1)) : null;
  // Interpola o quantil entre observações ordenadas.
  const quantil = (p) => { const pos = (n - 1) * p; const i = Math.floor(pos); return ordenados[i] + (ordenados[Math.min(i + 1, n - 1)] - ordenados[i]) * (pos - i); };
  return { n, media, desvio, minimo: ordenados[0], mediana: quantil(0.5), p95: quantil(0.95), maximo: ordenados[n - 1] };
}

// Resume os resultados de detecção de adulterações.
function resumoAdulteracoes(linhas) {
  const planejadas = linhas.length;
  const intervencoes = linhas.filter((l) => verdade(l.intervencao_confirmada));
  const detectadas = intervencoes.filter((l) => verdade(l.detectada));
  const tempos = detectadas.map((l) => Number(l.latencia_ms));
  const A = intervencoes.length; const D = detectadas.length;
  return {
    planejadas, alteracoes_confirmadas: A, deteccoes: D, M2_pct: A === 0 ? 'NA' : (100 * D) / A,
    M3_ms: estatisticas(tempos),
    conclusivas: intervencoes.filter((l) => l.estado_rodada !== 'inconclusivo').length,
    inconclusivas: intervencoes.filter((l) => l.estado_rodada === 'inconclusivo').length,
    falhas_preparacao: linhas.filter((l) => !verdade(l.intervencao_confirmada)).length,
    divergentes_oraculo: linhas.filter((l) => l.estado_rodada === 'divergente').length,
    preservacao_ok: intervencoes.filter((l) => verdade(l.original_preservado)).length,
  };
}

// Apura os resultados dos controles sem adulteração.
function resumoControles(linhas) {
  const intervencoes = linhas.filter((l) => verdade(l.intervencao_confirmada));
  return { planejados: linhas.length, intervencoes: intervencoes.length, falsos_positivos: linhas.filter((l) => verdade(l.falso_positivo)).length,
    sem_alerta_conclusivos: intervencoes.filter((l) => l.estado_rodada === 'conforme').length,
    inconclusivos: linhas.filter((l) => l.estado_rodada === 'inconclusivo').length, preservacao_ok: intervencoes.filter((l) => verdade(l.original_preservado)).length };
}

// Consolida as métricas da execução por cenário.
export function calcularMetricas(registros) {
  const adulteracoes = registros.filter((r) => r.classe === 'adulteracao');
  const controles = registros.filter((r) => r.classe === 'controle');
  const verificacoes = registros.filter((r) => r.classe === 'verificacao');
  const categoria = new Map(CATALOGO_Q1.map((c) => [c.id, c.categoria]));
  // Agrupa as ocorrências pela chave indicada.
  const agrupar = (lista, chave) => {
    const grupos = {};
    for (const l of lista) (grupos[chave(l)] ??= []).push(l);
    return grupos;
  };
  const porCenario = Object.fromEntries(Object.entries(agrupar(adulteracoes, (l) => l.cenario_id)).sort().map(([k, v]) => [k, resumoAdulteracoes(v)]));
  const porSistema = Object.fromEntries(Object.entries(agrupar(adulteracoes, (l) => l.sistema)).sort().map(([k, v]) => [k, resumoAdulteracoes(v)]));
  const porCampo = Object.fromEntries(Object.entries(agrupar(adulteracoes, (l) => categoria.get(l.cenario_id))).sort().map(([k, v]) => [k, resumoAdulteracoes(v)]));
  const controlesPorCenario = Object.fromEntries(Object.entries(agrupar(controles, (l) => l.cenario_id)).sort().map(([k, v]) => [k, resumoControles(v)]));
  return {
    janela_ms: Number(adulteracoes[0]?.janela_ms ?? controles[0]?.janela_ms ?? 0) || null,
    delta_ms: Number(adulteracoes[0]?.delta_ms ?? controles[0]?.delta_ms ?? 0) || null,
    adulteracoes: { total: resumoAdulteracoes(adulteracoes), porCenario, porSistema, porCampo },
    controles: { total: resumoControles(controles), porCenario: controlesPorCenario },
    verificacoes: {
      planejadas: verificacoes.length,
      conformes: verificacoes.filter((l) => l.estado_rodada === 'conforme').length,
      divergentes: verificacoes.filter((l) => l.estado_rodada === 'divergente').length,
      inconclusivas: verificacoes.filter((l) => l.estado_rodada === 'inconclusivo').length,
    },
  };
}

// Formata o número e distingue valores ausentes dos inaplicáveis.
const fmt = (v, casas = 1) => (v === null || v === undefined ? '—' : v === 'NA' ? 'NA' : Number(v).toFixed(casas));

// Formata os resultados como tabela Markdown.
export function tabelaMarkdown(m) {
  const linhas = ['| Estrato | Planejadas | Alterações confirmadas | Detecções | M2 (%) | M3 média (ms) | Desvio (ms) | Mediana (ms) | Mín–máx (ms) | Inconclusivas | Preservação |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  // Acrescenta os resultados do grupo à tabela Markdown.
  const linha = (nome, r) => linhas.push(`| ${nome} | ${r.planejadas} | ${r.alteracoes_confirmadas} | ${r.deteccoes} | ${fmt(r.M2_pct)} | ${fmt(r.M3_ms.media)} | ${fmt(r.M3_ms.desvio)} | ${fmt(r.M3_ms.mediana)} | ${fmt(r.M3_ms.minimo)}–${fmt(r.M3_ms.maximo)} | ${r.inconclusivas} | ${r.preservacao_ok}/${r.alteracoes_confirmadas} |`);
  for (const [k, r] of Object.entries(m.adulteracoes.porCenario)) linha(k, r);
  linha('**Total**', m.adulteracoes.total);
  for (const [k, r] of Object.entries(m.adulteracoes.porSistema)) linha(k, r);
  for (const [k, r] of Object.entries(m.adulteracoes.porCampo)) linha(k, r);
  linhas.push('', '| Controle | Planejados | Intervenções | Falsos positivos | Sem alerta (conclusivos) | Inconclusivos | Preservação |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const [k, r] of Object.entries(m.controles.porCenario)) linhas.push(`| ${k} | ${r.planejados} | ${r.intervencoes} | ${r.falsos_positivos} | ${r.sem_alerta_conclusivos} | ${r.inconclusivos} | ${r.preservacao_ok}/${r.intervencoes} |`);
  const t = m.controles.total;
  linhas.push(`| **Total** | ${t.planejados} | ${t.intervencoes} | ${t.falsos_positivos} | ${t.sem_alerta_conclusivos} | ${t.inconclusivos} | ${t.preservacao_ok}/${t.intervencoes} |`);
  const v = m.verificacoes;
  linhas.push('', `Q1-A01 (preservação via API): ${v.conformes} conformes, ${v.divergentes} divergentes, ${v.inconclusivas} inconclusivas de ${v.planejadas} planejadas.`,
    `Parâmetros: Δ = ${m.delta_ms} ms, W = ${m.janela_ms} ms. M3 condicionada às detecções (n por estrato na coluna Detecções).`);
  return linhas.join('\n');
}

// Salva os indicadores calculados da execução.
export function gravarMetricas(diretorio) {
  const { registros } = lerCsv(readFileSync(join(diretorio, 'rodadas.csv'), 'utf8'));
  const metricas = calcularMetricas(registros);
  writeFileSync(join(diretorio, 'metricas.json'), JSON.stringify(metricas, null, 2) + '\n');
  const tabela = tabelaMarkdown(metricas);
  writeFileSync(join(diretorio, 'metricas.md'), `# Métricas Q1 — ${registros[0]?.execucao_id ?? ''}\n\nCalculadas por experimento/q1/metricas.mjs a partir de rodadas.csv.\n\n${tabela}\n`);
  return { metricas, tabela };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const diretorio = process.argv[2];
  if (!diretorio) { console.error('Uso: metricas.mjs <diretório da execução>'); process.exit(2); }
  console.log(gravarMetricas(diretorio).tabela);
}
