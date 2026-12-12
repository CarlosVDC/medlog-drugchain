// Formato das saídas (03-desenho.md, "Saídas e rastreabilidade").
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';

export const COLUNAS_CSV = ['execucao_id', 'cenario_id', 'rodada', 'semente', 'ordem', 'questao', 'classe', 'sistema', 'identidade', 'msp', 'unidade', 'tipo_evento',
  'evento_id', 'operacao_id', 'transacao_id', 'campo', 'resultado_esperado', 'resultado_observado', 'http_status', 'codigo_http', 'estado_commit',
  'codigo_validacao_fabric', 'intervencao_confirmada', 'efeito_esperado_ok', 'original_preservado', 'nucleo_hash_confere', 'payload_hash_confere',
  'nucleo_publico_confere', 'bloqueada', 'detectada', 'falso_positivo', 't0_utc', 't0_ns', 'tdet_utc', 'tdet_ns', 'delta_ms', 'janela_ms', 'latencia_ms',
  'estado_rodada', 'motivo', 'evidencia_id'];

export const CABECALHO_CSV = COLUNAS_CSV.join(',');

/** Campo CSV: vazio para null/undefined, booleanos true/false, aspas quando necessário. */
export function campoCsv(valor) {
  if (valor === null || valor === undefined) return '';
  const texto = typeof valor === 'bigint' ? valor.toString() : String(valor);
  return /[",\n\r]/.test(texto) ? '"' + texto.replace(/"/g, '""') + '"' : texto;
}

export function linhaCsv(registro) {
  const extras = Object.keys(registro).filter((k) => !COLUNAS_CSV.includes(k));
  if (extras.length) throw new Error(`Colunas fora do protocolo: ${extras.join(', ')}`);
  return COLUNAS_CSV.map((coluna) => campoCsv(registro[coluna])).join(',');
}

/** Parser CSV mínimo (RFC 4180) para validação e cálculo das métricas. */
export function lerCsv(texto) {
  const linhas = [];
  let campo = ''; let linha = []; let aspas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; } else if (c === '"') aspas = false; else campo += c;
    } else if (c === '"') aspas = true;
    else if (c === ',') { linha.push(campo); campo = ''; }
    else if (c === '\n') { linha.push(campo); linhas.push(linha); linha = []; campo = ''; }
    else if (c !== '\r') campo += c;
  }
  if (campo !== '' || linha.length) { linha.push(campo); linhas.push(linha); }
  const [cabecalho, ...dados] = linhas;
  return { cabecalho, registros: dados.map((l) => Object.fromEntries(cabecalho.map((c, i) => [c, l[i] ?? '']))) };
}

/** JSON com BigInt como string (ticks monotônicos em ns). */
export function jsonSeguro(valor, espacos) {
  return JSON.stringify(valor, (_chave, v) => (typeof v === 'bigint' ? v.toString() : v === undefined ? null : v), espacos);
}

/** Acrescenta uma linha a um arquivo e força a gravação em disco (alertas e evidências). */
export function anexarDuravel(caminho, texto) {
  appendFileSync(caminho, texto);
  const fd = openSync(caminho, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function iniciarCsv(caminho) { writeFileSync(caminho, CABECALHO_CSV + '\n'); }

/**
 * Valida rodadas.csv e evidencias.jsonl: cabeçalho fixo, número de colunas, JSON por linha,
 * mesma chave (execucao_id, cenario_id, rodada) nos dois arquivos e no plano.
 */
export function validarSaidas({ csv, jsonl, plano, execucaoId }) {
  const problemas = [];
  const texto = readFileSync(csv, 'utf8');
  const primeira = texto.split('\n', 1)[0];
  if (primeira !== CABECALHO_CSV) problemas.push('cabeçalho do CSV difere do protocolo');
  const { cabecalho, registros } = lerCsv(texto);
  if (cabecalho.length !== COLUNAS_CSV.length) problemas.push('número de colunas do cabeçalho');
  const chaves = new Set();
  for (const r of registros) {
    if (Object.keys(r).length !== COLUNAS_CSV.length) problemas.push(`linha com colunas a mais/menos: ${r.cenario_id} ${r.rodada}`);
    if (r.execucao_id !== execucaoId) problemas.push(`execucao_id divergente: ${r.execucao_id}`);
    const chave = `${r.cenario_id}#${r.rodada}`;
    if (chaves.has(chave)) problemas.push(`chave duplicada no CSV: ${chave}`);
    chaves.add(chave);
    for (const col of ['intervencao_confirmada', 'detectada', 'falso_positivo', 'original_preservado', 'nucleo_hash_confere', 'payload_hash_confere', 'nucleo_publico_confere', 'efeito_esperado_ok', 'bloqueada']) {
      if (!['', 'true', 'false'].includes(r[col])) problemas.push(`indicador inválido ${col}=${r[col]} em ${chave}`);
    }
    if (!['conforme', 'divergente', 'inconclusivo'].includes(r.estado_rodada)) problemas.push(`estado_rodada inválido em ${chave}`);
    if (r.t0_ns && !/^\d+$/.test(r.t0_ns)) problemas.push(`t0_ns não inteiro em ${chave}`);
  }
  const evidencias = readFileSync(jsonl, 'utf8').split('\n').filter(Boolean);
  const chavesJsonl = new Set();
  evidencias.forEach((l, i) => {
    let obj;
    try { obj = JSON.parse(l); } catch { problemas.push(`JSONL linha ${i + 1} inválida`); return; }
    const chave = `${obj.cenario_id}#${obj.rodada}`;
    if (obj.execucao_id !== execucaoId) problemas.push(`JSONL execucao_id divergente na linha ${i + 1}`);
    if (typeof obj.evidencia_id !== 'string') problemas.push(`JSONL sem evidencia_id na linha ${i + 1}`);
    chavesJsonl.add(chave);
  });
  for (const chave of chaves) if (!chavesJsonl.has(chave)) problemas.push(`sem evidência JSONL: ${chave}`);
  for (const chave of chavesJsonl) if (!chaves.has(chave)) problemas.push(`evidência sem linha CSV: ${chave}`);
  if (plano) for (const p of plano) if (!chaves.has(`${p.cenarioId}#${p.rodada}`)) problemas.push(`ocorrência planejada ausente: ${p.cenarioId}#${p.rodada}`);
  return { ok: problemas.length === 0, linhasCsv: registros.length, linhasJsonl: evidencias.length, problemas };
}
