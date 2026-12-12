// Reconciliador experimental (Q1): relê os legados, recanonicaliza e compara com o ledger.
//
// Canais de comparação:
//   nucleoHash    — SHA-256 do núcleo reconstruído (JCS) × nucleoHash on-chain
//   payloadHash   — SHA-256 do payload reconstruído (JCS) × payloadHash on-chain
//   nucleoPublico — campos mapeados da projeção pública, localizando a linha pela chave
//                   estável (medicamentoId, recebimentoId) antes de comparar lote/quantidade/validade
//
// Cada comparação abre uma leitura SQLite nova (fora de qualquer snapshot anterior) e consulta
// GET /v1/events/:eventoId com a credencial do sistema que publicou.
//
// Uso em modo contínuo (varre todos os eventos publicados dos três bancos):
//   node experimento/legados/reconciliador.mjs --dir <pasta com s1/s2/s3.sqlite> [--intervalo 1000] [--ciclos 1]
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalize, serializarInvertido, sha256Hex } from './jcs.mjs';
import { abrirBanco, montarEvento, PERFIS } from './sistemas.mjs';

export const CANAIS = ['nucleoHash', 'payloadHash', 'nucleoPublico'];

// Reconstrói os campos públicos esperados ou retorna null quando o tipo não tem projeção mapeável.
export function projecaoEsperada(evento) {
  const { envelope, nucleo } = evento;
  switch (envelope.tipo) {
    case 'RECEBIMENTO':
      return { linhas: [{ chave: { medicamentoId: nucleo.medicamentoId, recebimentoId: envelope.eventoId },
        campos: { lote: nucleo.lote, quantidade: nucleo.quantidade, validade: nucleo.validade, fabricante: nucleo.fabricante } }] };
    case 'TRANSFERENCIA_ENVIO':
    case 'DISPENSACAO':
    case 'PERDA': {
      // Só itens com recebimento explícito têm correspondência inequívoca na projeção (FEFO filtrado).
      const linhas = (nucleo.itens ?? []).filter((item) => item.recebimentoId)
        .map((item) => ({ chave: { medicamentoId: item.medicamentoId, recebimentoId: item.recebimentoId }, campos: { lote: item.lote, quantidade: item.quantidade } }));
      if (linhas.length === 0) return null;
      const extra = envelope.tipo === 'TRANSFERENCIA_ENVIO' ? { destino: nucleo.destino } : envelope.tipo === 'PERDA' ? { motivo: nucleo.motivo } : {};
      return { linhas, extra };
    }
    default:
      return null;
  }
}

/** Compara a projeção esperada com `nucleoPublico` do registro on-chain. */
export function compararProjecao(evento, nucleoPublico) {
  const esperado = projecaoEsperada(evento);
  if (!esperado) return { aplicavel: false, confere: null, diferencas: [] };
  const diferencas = [];
  const itens = Array.isArray(nucleoPublico?.itens) ? nucleoPublico.itens : [];
  for (const [campo, valor] of Object.entries(esperado.extra ?? {})) {
    if (nucleoPublico?.[campo] !== valor) diferencas.push({ campo, esperado: valor, observado: nucleoPublico?.[campo] ?? null });
  }
  for (const linha of esperado.linhas) {
    const achadas = itens.filter((item) => item.medicamentoId === linha.chave.medicamentoId && item.recebimentoId === linha.chave.recebimentoId);
    if (achadas.length !== 1) { diferencas.push({ chave: linha.chave, campo: '(linha)', esperado: 1, observado: achadas.length }); continue; }
    for (const [campo, valor] of Object.entries(linha.campos)) {
      if (achadas[0][campo] !== valor) diferencas.push({ chave: linha.chave, campo, esperado: valor, observado: achadas[0][campo] ?? null });
    }
  }
  return { aplicavel: true, confere: diferencas.length === 0, diferencas, esperado };
}

/** Impressão do registro público usada para verificar a preservação do original. */
export function impressaoPublica(registro) {
  if (!registro) return null;
  return { eventoId: registro.eventoId ?? null, nucleoHash: registro.nucleoHash ?? null, payloadHash: registro.payloadHash ?? null,
    author: registro.author ?? null, transactionId: registro.transactionId ?? null, recordedAt: registro.recordedAt ?? null,
    nucleoPublico: registro.nucleoPublico ?? null, referencias: registro.referencias ?? null };
}

// Compara as impressões públicas dos registros.
export function mesmaImpressao(a, b) {
  return a !== null && b !== null && canonicalize(a) === canonicalize(b);
}

// Reconstrói o evento e devolve o texto serializado, seu hash e os hashes canônicos do núcleo e do payload.
export function reconstruir(caminhoBanco, sistema, eventoId, variante = 'normal') {
  const db = abrirBanco(caminhoBanco, sistema, { somenteLeitura: true });
  let evento;
  try { evento = montarEvento(db, sistema, eventoId); } finally { db.close(); }
  const texto = variante === 'invertida' ? serializarInvertido(evento) : JSON.stringify(evento);
  const relido = JSON.parse(texto);
  const nucleo = canonicalize(relido.nucleo);
  const payload = canonicalize(relido.payload);
  return { evento: relido, texto, textoHash: sha256Hex(texto), nucleoHash: sha256Hex(nucleo), payloadHash: sha256Hex(payload) };
}

// Compara o evento reconstruído do SQLite com o registro no ledger e mede a duração.
export async function compararUmaVez({ caminhoBanco, sistema, eventoId, ledger, variante = 'normal', relogio = () => process.hrtime.bigint() }) {
  const inicioNs = relogio();
  const inicioUtc = new Date().toISOString();
  const resultado = { eventoId, variante, inicioNs, inicioUtc, ok: false };
  try {
    const local = reconstruir(caminhoBanco, sistema, eventoId, variante);
    const resposta = await ledger.obterEvento(eventoId);
    resultado.http = { status: resposta.status, requestId: resposta.requestId ?? null, codigo: resposta.body?.error?.code ?? null };
    if (resposta.status !== 200 || typeof resposta.body?.nucleoHash !== 'string' || typeof resposta.body?.payloadHash !== 'string') {
      resultado.erro = `consulta ao ledger falhou (HTTP ${resposta.status}${resposta.erro ? ' ' + resposta.erro : ''})`;
    } else {
      const registro = resposta.body;
      const projecao = compararProjecao(local.evento, registro.nucleoPublico);
      resultado.ok = true;
      resultado.transacaoId = registro.transactionId ?? null;
      resultado.hashes = { nucleo: { esperado: registro.nucleoHash, calculado: local.nucleoHash }, payload: { esperado: registro.payloadHash, calculado: local.payloadHash } };
      resultado.canais = { nucleoHash: registro.nucleoHash === local.nucleoHash, payloadHash: registro.payloadHash === local.payloadHash, nucleoPublico: projecao.confere };
      resultado.projecao = { aplicavel: projecao.aplicavel, diferencas: projecao.diferencas, observada: registro.nucleoPublico ?? null };
      resultado.textoHash = local.textoHash;
      resultado.divergentes = CANAIS.filter((canal) => resultado.canais[canal] === false);
      resultado.divergente = resultado.divergentes.length > 0;
    }
  } catch (erro) {
    resultado.erro = String(erro?.message ?? erro);
  }
  resultado.fimNs = relogio();
  resultado.fimUtc = new Date().toISOString();
  return resultado;
}

/** Marcas nominais (ms após t0): φ + kΔ enquanto φ + kΔ ≤ W − Δ. */
export function marcasNominais(faseMs, deltaMs, janelaMs) {
  const marcas = [];
  for (let k = 0; faseMs + k * deltaMs <= janelaMs - deltaMs; k++) marcas.push(faseMs + k * deltaMs);
  return marcas;
}

// Aguarda o instante programado da leitura.
async function esperarAte(alvoNs, relogio) {
  for (;;) {
    const faltaMs = Number(alvoNs - relogio()) / 1e6;
    if (faltaMs <= 0) return;
    if (faltaMs > 3) await new Promise((resolve) => setTimeout(resolve, faltaMs - 2));
    else await new Promise((resolve) => setImmediate(resolve));
  }
}

// Executa comparações em série e alerta na primeira divergência confirmada dentro da janela.
export async function varrerJanela({ comparar, t0Ns, faseMs, deltaMs, janelaMs, aoAlertar = () => {}, relogio = () => process.hrtime.bigint(), dormir = esperarAte }) {
  const marcas = marcasNominais(faseMs, deltaMs, janelaMs);
  const limiteNs = t0Ns + BigInt(janelaMs) * 1_000_000n;
  const varreduras = [];
  const omitidas = [];
  let alerta = null;
  for (let k = 0; k < marcas.length; k++) {
    const nominalNs = t0Ns + BigInt(marcas[k]) * 1_000_000n;
    const proximaNs = k + 1 < marcas.length ? t0Ns + BigInt(marcas[k + 1]) * 1_000_000n : limiteNs;
    if (relogio() >= proximaNs) { omitidas.push({ k, nominalMs: marcas[k], motivo: 'sobreposição' }); continue; }
    await dormir(nominalNs, relogio);
    const resultado = await comparar();
    const tardia = resultado.fimNs > limiteNs;
    const registro = { k, nominalMs: marcas[k], atrasoInicioMs: Number(resultado.inicioNs - nominalNs) / 1e6, tardia, ...resultado };
    varreduras.push(registro);
    if (resultado.ok && resultado.divergente && !tardia) {
      const tdetNs = relogio();
      alerta = { tdetNs, tdetUtc: new Date().toISOString(), eventoId: resultado.eventoId, transacaoId: resultado.transacaoId, canais: resultado.canais,
        divergentes: resultado.divergentes, hashes: resultado.hashes, projecao: resultado.projecao, varredura: k };
      await aoAlertar(alerta);
      break;
    }
  }
  const erros = varreduras.filter((v) => !v.ok || v.tardia);
  const completa = omitidas.length === 0 && erros.length === 0 && varreduras.length === marcas.length;
  return { marcas, varreduras, omitidas, alerta, completa };
}

// Confere os eventos publicados nos bancos de origem com a identidade de cada sistema.
export async function varrerBancos({ diretorio, ledgers, aoDivergir = () => {} }) {
  const resultados = [];
  for (const sistema of Object.keys(PERFIS)) {
    const caminho = join(diretorio, PERFIS[sistema].arquivo);
    if (!existsSync(caminho)) continue;
    const db = abrirBanco(caminho, sistema, { somenteLeitura: true });
    let publicados;
    try { publicados = db.prepare("SELECT evento_id FROM publicacao WHERE status = 'VALID' ORDER BY evento_id").all().map((l) => l.evento_id); } finally { db.close(); }
    for (const eventoId of publicados) {
      const r = await compararUmaVez({ caminhoBanco: caminho, sistema, eventoId, ledger: ledgers[sistema] });
      resultados.push({ sistema, ...r });
      if (r.ok && r.divergente) await aoDivergir({ sistema, ...r });
    }
  }
  return resultados;
}

/** Adaptador do ClienteApi para a interface de ledger do reconciliador. */
export function ledgerDaApi(cliente) {
  // Consulta o evento pela API com o identificador codificado na URL.
  return { obterEvento: (eventoId) => cliente.get(`/v1/events/${encodeURIComponent(eventoId)}`) };
}

// Executa a reconciliação dos bancos pela linha de comando.
async function principal() {
  const { parseArgs } = await import('node:util');
  const { clientes } = await import('./api-cliente.mjs');
  const { values } = parseArgs({ options: { dir: { type: 'string' }, intervalo: { type: 'string', default: '1000' }, ciclos: { type: 'string', default: '1' } } });
  if (!values.dir) { console.error('Uso: reconciliador.mjs --dir <pasta dos SQLite> [--intervalo ms] [--ciclos n|0 para contínuo]'); process.exit(2); }
  const api = clientes(Object.values(PERFIS).map((p) => p.identidade));
  const ledgers = Object.fromEntries(Object.values(PERFIS).map((p) => [p.sistema, ledgerDaApi(api[p.identidade])]));
  const ciclos = Number(values.ciclos);
  for (let ciclo = 1; ciclos === 0 || ciclo <= ciclos; ciclo++) {
    const inicio = Date.now();
    const resultados = await varrerBancos({ diretorio: values.dir, ledgers,
      // Emite um alerta JSON com os canais divergentes.
      aoDivergir: (r) => console.log(JSON.stringify({ alerta: true, utc: new Date().toISOString(), sistema: r.sistema, eventoId: r.eventoId, divergentes: r.divergentes, transacaoId: r.transacaoId })) });
    const divergentes = resultados.filter((r) => r.ok && r.divergente).length;
    const erros = resultados.filter((r) => !r.ok).length;
    console.log(JSON.stringify({ ciclo, utc: new Date().toISOString(), eventos: resultados.length, divergentes, erros }));
    if (ciclos !== 0 && ciclo >= ciclos) break;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(values.intervalo) - (Date.now() - inicio))));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) principal().catch((erro) => { console.error(erro.message); process.exit(1); });
