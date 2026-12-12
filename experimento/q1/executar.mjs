#!/usr/bin/env node
// Executor da Q1: prepara cada ocorrência, faz a leitura basal, injeta o UPDATE
// no SQLite do legado, varre na janela temporizada e relê o registro público.
//
// Uso, a partir da raiz do repositório, com rede CA e API ativas:
//   node experimento/q1/executar.mjs --modo piloto --carga-concorrente nenhuma    # 1 rodada, fora da amostra
//   node experimento/q1/executar.mjs --modo completo --carga-concorrente nenhuma  # 30 rodadas × 19 cenários
//   node experimento/q1/executar.mjs --modo completo --retomar <execucao_id>
// Opções: --rodadas N, --primeira-rodada N, --cenarios Q1-C01,Q1-C01-V
// Saídas em experimento/resultados/<execucao_id>/: manifesto.json, plano.json, rodadas.csv,
// evidencias.jsonl, alertas.jsonl, metricas.json, metricas.md e sqlite/ (bancos dos legados).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { clientes, limitadorGlobal, resumoResposta } from '../legados/api-cliente.mjs';
import { candidatos, ErroInjecao, injetar, sortear } from '../legados/injetor.mjs';
import { canonicalize, sha256Hex } from '../legados/jcs.mjs';
import { compararUmaVez, impressaoPublica, ledgerDaApi, mesmaImpressao, varrerJanela } from '../legados/reconciliador.mjs';
import { hashesDoEvento, PERFIS, SistemaLegado } from '../legados/sistemas.mjs';
import { FalhaPreparacao, garantirUnidades, prepararFixture } from './fixtures.mjs';
import { coletarManifesto } from './manifesto.mjs';
import { gravarMetricas } from './metricas.mjs';
import { cenariosQ1, chaveFixture, DELTA_MS, dataUtcMenos3, entryIdDe, eventoIdDe, JANELA_MS, planoQ1, rfc3339Menos3, RODADAS, SEMENTE_BASE, somarDias } from './protocolo.mjs';
import { anexarDuravel, iniciarCsv, jsonSeguro, lerCsv, linhaCsv, validarSaidas } from './saidas.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const IDENTIDADES = ['sys-compras', 'sys-almox', 'sys-dispensacao', 'almox-admin', 'ubs-a'];
/** Requisições do sistema reservadas antes da injeção: 9 sondagens + releitura + folga. */
const RESERVA_JANELA = 12;

const { values: opcoes } = parseArgs({ options: {
  modo: { type: 'string', default: 'piloto' }, rodadas: { type: 'string' }, 'primeira-rodada': { type: 'string', default: '1' },
  cenarios: { type: 'string' }, retomar: { type: 'string' }, rotulo: { type: 'string' },
  // Descrição da carga concorrente na rede durante a coleta, registrada no manifesto (obrigatória).
  'carga-concorrente': { type: 'string' },
} });
const piloto = opcoes.modo === 'piloto';
if (!opcoes.retomar && !opcoes['carga-concorrente']) { console.error('Informe --carga-concorrente "<descrição>" (ou "nenhuma") para o manifesto.'); process.exit(2); }
if (!['piloto', 'completo'].includes(opcoes.modo)) { console.error('--modo deve ser piloto ou completo'); process.exit(2); }

// Formata o instante em UTC sem separadores nem frações de segundo.
const compacto = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const inicio = new Date();
const execucaoId = opcoes.retomar ?? `q1-${piloto ? 'piloto-' : ''}${opcoes.rotulo ? opcoes.rotulo + '-' : ''}${compacto(inicio)}`;
const DIR = join(REPO, 'experimento', 'resultados', execucaoId);
const DIR_SQLITE = join(DIR, 'sqlite');
const ARQ = { manifesto: join(DIR, 'manifesto.json'), plano: join(DIR, 'plano.json'), csv: join(DIR, 'rodadas.csv'), jsonl: join(DIR, 'evidencias.jsonl'), alertas: join(DIR, 'alertas.jsonl') };

// Exibe a hora UTC junto à mensagem.
const log = (...partes) => console.log(new Date().toISOString().slice(11, 19), ...partes);
// Compara as listas sem considerar a ordem.
const ehMesmoConjunto = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
// Preserva valores booleanos e converte os demais em nulo.
const bool = (v) => (v === true ? true : v === false ? false : null);

/** Aplica, numa cópia em memória, a mesma mudança que o injetor faria (piloto: comparação com /verify). */
function alterarEmMemoria(evento, campo) {
  const copia = JSON.parse(JSON.stringify(evento));
  const caminho = campo.replace(/\[(\d+)\]/g, '.$1').split('.');
  let alvo = copia;
  for (const parte of caminho.slice(0, -1)) alvo = alvo[parte];
  const ultima = caminho.at(-1);
  if (ultima === 'quantidade') alvo[ultima] += 1;
  else if (ultima === 'lote') alvo[ultima] += '-x';
  else if (ultima === 'validade') alvo[ultima] = somarDias(alvo[ultima], 1);
  return copia;
}

// Compara os hashes locais com a verificação da API.
async function verificarNoEndpoint(cliente, eventoId, evento, rotulo) {
  const resposta = await cliente.post(`/v1/events/${eventoId}/verify`, { nucleo: evento.nucleo, payload: evento.payload });
  const local = hashesDoEvento(evento);
  const b = resposta.body ?? {};
  return { rotulo, http: resumoResposta(resposta), local: { nucleoHash: local.nucleoHash, payloadHash: local.payloadHash },
    endpoint: { nucleo: b.nucleoHash ?? null, payload: b.payloadHash ?? null, blockNumber: b.blockNumber ?? null },
    digestsIguais: b.nucleoHash?.calculado === local.nucleoHash && b.payloadHash?.calculado === local.payloadHash };
}

// Coordena a execução das rodadas e a gravação dos resultados.
async function principal() {
  const saude = await fetch((process.env.MEDLOG_API_URL || 'http://127.0.0.1:3000') + '/health').then((r) => r.ok).catch(() => false);
  if (!saude) { console.error('API indisponível. Suba o ambiente antes (scripts/experimento/ambiente.sh up).'); process.exit(2); }
  mkdirSync(DIR_SQLITE, { recursive: true });
  const api = clientes(IDENTIDADES);
  const legados = Object.fromEntries(Object.values(PERFIS).map((p) => [p.sistema, new SistemaLegado(p.sistema, join(DIR_SQLITE, p.arquivo), api[p.identidade])]));
  const ledgers = Object.fromEntries(Object.values(PERFIS).map((p) => [p.sistema, ledgerDaApi(api[p.identidade])]));

  let cenarios = cenariosQ1();
  if (opcoes.cenarios) { const filtro = opcoes.cenarios.split(','); cenarios = cenarios.filter((c) => filtro.includes(c.id)); }
  const porId = new Map(cenarios.map((c) => [c.id, c]));
  const rodadas = Number(opcoes.rodadas ?? (piloto ? 1 : RODADAS));
  const plano = planoQ1({ rodadas, cenarios, primeiraRodada: Number(opcoes['primeira-rodada']) });

  let feitas = new Set();
  let validade; let inicioUtc;
  if (opcoes.retomar) {
    const manifesto = JSON.parse(readFileSync(ARQ.manifesto, 'utf8'));
    validade = manifesto.parametros.validadeInicial; inicioUtc = manifesto.inicio_utc;
    feitas = new Set(lerCsv(readFileSync(ARQ.csv, 'utf8')).registros.map((r) => `${r.cenario_id}#${r.rodada}`));
    log(`retomando ${execucaoId}: ${feitas.size} ocorrências já registradas`);
  } else {
    if (existsSync(ARQ.csv)) throw new Error(`Diretório de execução já existe: ${DIR}`);
    inicioUtc = inicio.toISOString();
    validade = somarDias(dataUtcMenos3(inicio), 90);
    const unidades = await garantirUnidades(api['almox-admin']);
    const parametros = { sementeBase: SEMENTE_BASE, rodadas, primeiraRodada: Number(opcoes['primeira-rodada']), cenarios: cenarios.map((c) => c.id), deltaMs: DELTA_MS, janelaMs: JANELA_MS,
      fase: '1 + D("fase") mod 999 ms', validadeInicial: validade, limiteRequisicoes: '100 por 60 s deslizantes por identidade', reservaJanela: RESERVA_JANELA,
      relogio: 'process.hrtime.bigint() (monotônico, ns)', unidadeEnvio: 'UBS-A', fornecedor: 'SYNTHETIC-FORNECEDOR-Q1',
      cargaConcorrente: opcoes['carga-concorrente'] || null };
    writeFileSync(ARQ.plano, jsonSeguro({ execucao_id: execucaoId, gerado_em: new Date().toISOString(), plano }, 2) + '\n');
    const manifesto = coletarManifesto({ repo: REPO, execucaoId, piloto, inicioUtc, parametros, plano: { arquivo: 'plano.json', ocorrencias: plano.length, sha256: sha256Hex(readFileSync(ARQ.plano, 'utf8')) },
      identidades: IDENTIDADES, unidades });
    manifesto.api.saude = 'up';
    writeFileSync(ARQ.manifesto, jsonSeguro(manifesto, 2) + '\n');
    iniciarCsv(ARQ.csv);
    writeFileSync(ARQ.jsonl, '');
    writeFileSync(ARQ.alertas, '');
    log(`execução ${execucaoId}: ${plano.length} ocorrências planejadas, saída em ${relative(REPO, DIR)}`);
  }

  const verificacoesPiloto = [];
  const contagem = { conforme: 0, divergente: 0, inconclusivo: 0 };
  for (const item of plano) {
    if (feitas.has(`${item.cenarioId}#${item.rodada}`)) continue;
    const cenario = porId.get(item.cenarioId);
    const ctx = { item, cenario, api, legados, ledgers, validade, verificacoesPiloto };
    const { registro, evidencia } = cenario.classe === 'verificacao' ? await ocorrenciaA01(ctx) : await ocorrenciaQ1(ctx);
    anexarDuravel(ARQ.jsonl, jsonSeguro(evidencia) + '\n');
    anexarDuravel(ARQ.csv, linhaCsv(registro) + '\n');
    contagem[registro.estado_rodada]++;
    log(`r${String(item.rodada).padStart(2, '0')} #${String(item.ordem).padStart(2, '0')} ${item.cenarioId.padEnd(9)} ${registro.estado_rodada.padEnd(12)} ${registro.resultado_observado ?? ''}` +
      `${registro.latencia_ms !== null && registro.latencia_ms !== undefined ? ` t=${registro.latencia_ms.toFixed(1)}ms` : ''}${registro.motivo ? ' — ' + registro.motivo : ''}`);
  }

  for (const s of Object.values(legados)) s.fechar();
  const validacao = validarSaidas({ csv: ARQ.csv, jsonl: ARQ.jsonl, plano, execucaoId });
  const { tabela } = gravarMetricas(DIR);
  const manifesto = JSON.parse(readFileSync(ARQ.manifesto, 'utf8'));
  manifesto.fim_utc = new Date().toISOString();
  manifesto.validacao_saidas = validacao;
  manifesto.contagem_estados = contagem;
  manifesto.hashes_saidas = Object.fromEntries(['plano', 'csv', 'jsonl', 'alertas'].map((k) => [relative(DIR, ARQ[k]), sha256Hex(readFileSync(ARQ[k], 'utf8'))]));
  if (piloto) {
    writeFileSync(join(DIR, 'piloto-verificacoes.json'), jsonSeguro(verificacoesPiloto, 2) + '\n');
    manifesto.piloto_verificacoes = { arquivo: 'piloto-verificacoes.json', total: verificacoesPiloto.length, falhas: verificacoesPiloto.filter((v) => v.ok === false).length };
  }
  writeFileSync(ARQ.manifesto, jsonSeguro(manifesto, 2) + '\n');
  console.log('\n' + tabela);
  console.log(`\nValidação das saídas: ${validacao.ok ? 'ok' : 'FALHOU: ' + validacao.problemas.slice(0, 10).join('; ')}`);
  if (piloto) console.log(`Verificações do piloto: ${verificacoesPiloto.filter((v) => v.ok).length}/${verificacoesPiloto.length} ok`);
  console.log(`Resultados: ${relative(REPO, DIR)}`);
}

// Inicializa a linha de resultado da ocorrência.
function registroBase(item, cenario) {
  const perfil = PERFIS[cenario.sistema];
  return {
    execucao_id: execucaoId, cenario_id: item.cenarioId, rodada: item.rodada, semente: item.semente, ordem: item.ordem, questao: 'Q1', classe: cenario.classe,
    sistema: cenario.sistema, identidade: perfil.identidade, msp: perfil.msp, unidade: perfil.unidade, tipo_evento: cenario.tipo, evento_id: null, operacao_id: null,
    transacao_id: null, campo: cenario.campo, resultado_esperado: null, resultado_observado: null, http_status: null, codigo_http: null, estado_commit: null,
    codigo_validacao_fabric: null, intervencao_confirmada: false, efeito_esperado_ok: null, original_preservado: null, nucleo_hash_confere: null,
    payload_hash_confere: null, nucleo_publico_confere: null, bloqueada: null, detectada: null, falso_positivo: null, t0_utc: null, t0_ns: null, tdet_utc: null,
    tdet_ns: null, delta_ms: DELTA_MS, janela_ms: JANELA_MS, latencia_ms: null, estado_rodada: 'inconclusivo', motivo: null,
    evidencia_id: `${execucaoId}/${item.cenarioId}/r${item.rodada}`,
  };
}

// Reúne os dados iniciais de evidência da ocorrência.
function evidenciaBase(registro, item) {
  return { ...registro, fase_ms: item.faseMs, q: item.q, m: item.m, precondicoes: null, fixture: null, mudanca_sql: null, registro_publico_antes: null,
    registro_publico_depois: null, pedidos: [], varreduras: [], omitidas: [], alerta: null, estado_antes: null, estado_depois: null };
}

/** Preenche as colunas do recibo da publicação do evento-alvo. */
function reciboAlvo(registro, legado, eventoId) {
  const pub = legado.publicacao(eventoId);
  registro.evento_id = eventoId;
  registro.operacao_id = pub?.operacao_id ?? null;
  registro.transacao_id = pub?.transacao_id ?? null;
  registro.http_status = pub?.http_status ?? null;
  registro.estado_commit = pub?.status ?? null;
}

// Prepara os registros de origem e a referência para comparação.
async function prepararComum(ctx, registro, evidencia) {
  const { item, cenario, api, legados, validade } = ctx;
  const fixture = await prepararFixture({ runId: execucaoId, cenario, rodada: item.rodada, q: item.q, m: item.m, validade, legados,
    apoio: { 'almox-admin': api['almox-admin'], 'ubs-a': api['ubs-a'] } });
  evidencia.fixture = { ids: fixture.ids, lote: fixture.lote, validade, q: item.q, m: item.m };
  evidencia.pedidos.push(...fixture.pedidos);
  reciboAlvo(registro, legados[fixture.alvo.sistema], fixture.alvo.eventoId);
  return fixture;
}

// Executa a intervenção e mede a detecção da divergência.
async function ocorrenciaQ1(ctx) {
  const { item, cenario, api, legados, ledgers, verificacoesPiloto } = ctx;
  const registro = registroBase(item, cenario);
  registro.resultado_esperado = cenario.controle ? 'sem_alerta' : `detectada:${cenario.canais.join('+')}`;
  const evidencia = evidenciaBase(registro, item);
  const perfil = PERFIS[cenario.sistema];
  const caminhoBanco = join(DIR_SQLITE, perfil.arquivo);
  const ledger = ledgers[cenario.sistema];
  const cliente = api[perfil.identidade];
  // Incorpora o resultado à evidência e devolve ambos.
  const finalizar = () => ({ registro, evidencia: { ...evidencia, ...registro } });

  // 1. Preparação.
  let fixture;
  try { fixture = await prepararComum(ctx, registro, evidencia); }
  catch (erro) {
    if (erro instanceof FalhaPreparacao) evidencia.pedidos.push(...erro.pedidos.filter((p) => !evidencia.pedidos.includes(p)));
    registro.motivo = `falha de preparação: ${erro.message}`;
    return finalizar();
  }
  const eventoId = fixture.alvo.eventoId;

  // 2. Leitura basal íntegra com a credencial do sistema que publicou.
  const basal = await compararUmaVez({ caminhoBanco, sistema: cenario.sistema, eventoId, ledger });
  const leituraAntes = await ledger.obterEvento(eventoId);
  evidencia.registro_publico_antes = impressaoPublica(leituraAntes.body);
  evidencia.precondicoes = { basal: { ok: basal.ok, divergente: basal.divergente ?? null, canais: basal.canais ?? null, hashes: basal.hashes ?? null, erro: basal.erro ?? null },
    referenciasConferem: canonicalize(leituraAntes.body?.referencias ?? null) === canonicalize(legados[cenario.sistema].montar(eventoId).envelope.referencias),
    autor: leituraAntes.body?.author ?? null };
  if (!basal.ok || basal.divergente || leituraAntes.status !== 200 || !evidencia.precondicoes.referenciasConferem) {
    registro.motivo = `validação basal falhou: ${basal.erro ?? (basal.divergente ? 'divergência antes da injeção' : 'leitura/referências')}`;
    return finalizar();
  }

  // Piloto: digests do reconciliador × POST /verify, para o original e para a cópia alterada em memória;
  // em S1, também o acesso financeiro (saldo do processo) com a credencial do sistema.
  if (piloto) {
    if (cenario.sistema === 'S1') {
      const saldo = await cliente.get(`/v1/purchases/${fixture.ids.processo}/balance`);
      const linha = (saldo.body?.itens ?? [])[0];
      verificacoesPiloto.push({ rotulo: `${item.cenarioId} acesso financeiro S1 (saldo do processo)`, http: resumoResposta(saldo), linha: linha ?? null,
        ok: saldo.status === 200 && linha?.noProcesso === 2 * item.q && linha?.empenhado === 2 * item.q });
    }
    const evento = legados[cenario.sistema].montar(eventoId);
    const original = await verificarNoEndpoint(cliente, eventoId, evento, `${item.cenarioId} original`);
    original.ok = original.digestsIguais && original.endpoint.nucleo?.confere === true && original.endpoint.payload?.confere === true;
    verificacoesPiloto.push(original);
    if (!cenario.controle) {
      const alterado = await verificarNoEndpoint(cliente, eventoId, alterarEmMemoria(evento, cenario.campo), `${item.cenarioId} cópia alterada em memória`);
      const divergentes = [alterado.endpoint.nucleo?.confere === false ? 'nucleoHash' : null, alterado.endpoint.payload?.confere === false ? 'payloadHash' : null].filter(Boolean);
      alterado.ok = alterado.digestsIguais && ehMesmoConjunto(divergentes, cenario.canais.filter((c) => c !== 'nucleoPublico'));
      verificacoesPiloto.push(alterado);
    }
  }

  // 3. Reserva de capacidade para a janela inteira, depois a injeção.
  await limitadorGlobal.reservar(perfil.identidade, RESERVA_JANELA);
  let mudanca;
  try {
    const lista = candidatos(caminhoBanco, cenario.tipo, cenario.campo, eventoId);
    const chave = sortear(lista, item.semente, item.grupo);
    mudanca = injetar({ caminhoBanco, sistema: cenario.sistema, tipo: cenario.tipo, campo: cenario.campo, chave, controle: cenario.controle });
  } catch (erro) {
    registro.motivo = `injeção não confirmada: ${erro.message}`;
    evidencia.mudanca_sql = { erro: erro.message, controle: cenario.controle, tipoErro: erro instanceof ErroInjecao ? 'injecao' : 'outro' };
    return finalizar();
  }
  registro.intervencao_confirmada = true;
  registro.t0_ns = mudanca.t0Ns.toString();
  registro.t0_utc = mudanca.t0Utc;
  evidencia.mudanca_sql = { sistema: mudanca.sistema, tabela: mudanca.tabela, coluna: mudanca.coluna, campo: mudanca.campo, chave: mudanca.chave, sql: mudanca.sql,
    transformacao: mudanca.transformacao, valorAntes: mudanca.valorAntes, valorDepois: mudanca.valorDepois, linhasAfetadas: mudanca.linhasAfetadas };

  // 4. Varredura temporizada.
  const janela = await varrerJanela({
    // Compara o evento com o ledger usando a serialização invertida nos controles.
    comparar: () => compararUmaVez({ caminhoBanco, sistema: cenario.sistema, eventoId, ledger, variante: cenario.controle ? 'invertida' : 'normal' }),
    t0Ns: mudanca.t0Ns, faseMs: item.faseMs, deltaMs: DELTA_MS, janelaMs: JANELA_MS,
    // Registra o alerta e os identificadores da rodada no arquivo de evidências de alerta.
    aoAlertar: (alerta) => anexarDuravel(ARQ.alertas, jsonSeguro({ execucao_id: execucaoId, cenario_id: item.cenarioId, rodada: item.rodada, evidencia_id: registro.evidencia_id, t0_ns: mudanca.t0Ns, ...alerta }) + '\n'),
  });
  evidencia.varreduras = janela.varreduras.map((v) => ({ k: v.k, nominalMs: v.nominalMs, inicioNs: v.inicioNs, fimNs: v.fimNs, inicioUtc: v.inicioUtc, fimUtc: v.fimUtc,
    atrasoInicioMs: v.atrasoInicioMs, tardia: v.tardia, ok: v.ok, erro: v.erro ?? null, http: v.http ?? null, variante: v.variante, textoHash: v.textoHash ?? null,
    hashes: v.hashes ?? null, canais: v.canais ?? null, divergentes: v.divergentes ?? null, projecao: v.projecao ?? null }));
  evidencia.omitidas = janela.omitidas;
  evidencia.marcas_ms = janela.marcas;

  // 5. Releitura do registro público e preservação do original.
  const leituraDepois = await ledger.obterEvento(eventoId);
  evidencia.registro_publico_depois = impressaoPublica(leituraDepois.body);
  const preservado = leituraDepois.status === 200 ? mesmaImpressao(evidencia.registro_publico_antes, evidencia.registro_publico_depois) : null;
  registro.original_preservado = bool(preservado);

  // 6. Classificação.
  const referencia = janela.alerta ? janela.varreduras.find((v) => v.k === janela.alerta.varredura) : [...janela.varreduras].reverse().find((v) => v.ok);
  registro.nucleo_hash_confere = bool(referencia?.canais?.nucleoHash);
  registro.payload_hash_confere = bool(referencia?.canais?.payloadHash);
  registro.nucleo_publico_confere = bool(referencia?.canais?.nucleoPublico);
  if (janela.alerta) {
    const a = janela.alerta;
    evidencia.alerta = a;
    registro.tdet_ns = a.tdetNs.toString();
    registro.tdet_utc = a.tdetUtc;
    registro.latencia_ms = Number(a.tdetNs - mudanca.t0Ns) / 1e6;
    registro.resultado_observado = `alerta:${a.divergentes.join('+')}`;
  } else {
    registro.resultado_observado = janela.completa ? 'sem_alerta' : 'sem_alerta_incompleto';
  }
  if (cenario.controle) {
    registro.falso_positivo = Boolean(janela.alerta);
    if (janela.alerta) { registro.estado_rodada = 'divergente'; registro.motivo = 'falso positivo: alerta em controle íntegro'; }
    else if (!janela.completa) registro.motivo = `janela incompleta (${janela.omitidas.length} omitidas, ${janela.varreduras.filter((v) => !v.ok || v.tardia).length} com erro/tardias)`;
    else if (preservado === null) registro.motivo = 'releitura do registro público falhou';
    else if (!preservado) { registro.estado_rodada = 'divergente'; registro.motivo = 'registro público original não preservado'; }
    else registro.estado_rodada = 'conforme';
    registro.efeito_esperado_ok = registro.estado_rodada === 'conforme';
    return finalizar();
  }
  registro.detectada = Boolean(janela.alerta);
  registro.falso_positivo = false;
  if (janela.alerta) {
    const canaisOk = ehMesmoConjunto(janela.alerta.divergentes, cenario.canais);
    if (!canaisOk) { registro.estado_rodada = 'divergente'; registro.motivo = `canais divergentes ${janela.alerta.divergentes.join('+')} ≠ esperado ${cenario.canais.join('+')}`; }
    else if (preservado === null) registro.motivo = 'releitura do registro público falhou';
    else if (!preservado) { registro.estado_rodada = 'divergente'; registro.motivo = 'registro público original não preservado'; }
    else registro.estado_rodada = 'conforme';
  } else if (janela.completa && preservado !== null) {
    registro.estado_rodada = 'divergente';
    registro.motivo = 'alteração não detectada na janela com todas as sondagens válidas';
  } else {
    registro.motivo = `sem alerta e janela incompleta (${janela.omitidas.length} omitidas, ${janela.varreduras.filter((v) => !v.ok || v.tardia).length} com erro/tardias)`;
  }
  registro.efeito_esperado_ok = registro.estado_rodada === 'conforme';
  return finalizar();
}

/** Preservação do original frente à republicação e à correção autorizada. */
async function ocorrenciaA01(ctx) {
  const { item, cenario, api, legados, ledgers } = ctx;
  const registro = registroBase(item, cenario);
  registro.resultado_esperado = 'republicacao 409 ALREADY_EXISTS; CORRECAO VALID; original e saldo preservados';
  const evidencia = evidenciaBase(registro, item);
  // Incorpora o resultado à evidência e devolve ambos.
  const finalizar = () => ({ registro, evidencia: { ...evidencia, ...registro } });
  const S1 = legados.S1;
  const cliente = api['sys-compras'];
  const ledger = ledgers.S1;
  // Deriva a chave de operação pelo papel na rodada.
  const chave = (papel) => chaveFixture(execucaoId, item.cenarioId, item.rodada, papel);

  let fixture;
  try { fixture = await prepararComum(ctx, registro, evidencia); }
  catch (erro) {
    if (erro instanceof FalhaPreparacao) evidencia.pedidos.push(...erro.pedidos);
    registro.motivo = `falha de preparação: ${erro.message}`;
    return finalizar();
  }
  const recebimentoId = fixture.alvo.eventoId;
  const entryId = entryIdDe(recebimentoId);
  // Consulta a entrada de estoque do almoxarifado e resume a resposta.
  const saldo = async () => {
    const r = await cliente.get('/v1/units/ALMOX/inventory');
    return { http: resumoResposta(r), item: (r.body?.items ?? []).find((i) => i.entryId === entryId) ?? null };
  };

  const basal = await compararUmaVez({ caminhoBanco: S1.caminho, sistema: 'S1', eventoId: recebimentoId, ledger });
  const antes = await ledger.obterEvento(recebimentoId);
  evidencia.registro_publico_antes = impressaoPublica(antes.body);
  evidencia.estado_antes = await saldo();
  evidencia.precondicoes = { basal: { ok: basal.ok, divergente: basal.divergente ?? null, canais: basal.canais ?? null }, entryId };
  if (!basal.ok || basal.divergente || antes.status !== 200 || !evidencia.estado_antes.item) {
    registro.motivo = 'validação basal do recebimento ou do saldo falhou';
    return finalizar();
  }

  // Republicação com lote diferente sob o mesmo eventoId, mesma identidade, nova chave idempotente.
  const original = S1.montar(recebimentoId);
  const loteOriginal = original.nucleo.lote;
  const loteProposto = `${loteOriginal}-r`;
  const tentativa = JSON.parse(JSON.stringify(original));
  tentativa.nucleo.lote = loteProposto;
  const chaveRepublicacao = chave('republicacao');
  const rep = await cliente.post('/v1/events', tentativa, chaveRepublicacao);
  registro.intervencao_confirmada = rep.status !== 0;
  registro.http_status = rep.status;
  registro.codigo_http = rep.body?.error?.code ?? rep.body?.status ?? null;
  evidencia.pedidos.push({ papel: 'republicacao', operacaoId: chaveRepublicacao, nucleoHashProposto: hashesDoEvento(tentativa).nucleoHash, ...resumoResposta(rep) });
  const recusada = rep.status === 409 && rep.body?.error?.code === 'ALREADY_EXISTS';

  // Correção válida com novo ID, motivo explícito e alteracoes {"nucleo.lote": {de, para}}.
  const correcaoId = eventoIdDe('compras', chave('correcao'));
  S1.registrarCorrecao({ eventoId: correcaoId, dataEvento: rfc3339Menos3(), responsavel: 'operador.s1', alvoId: recebimentoId,
    motivo: 'Lote registrado incorretamente no recebimento (verificação Q1-A01)', alteracoes: { 'nucleo.lote': { de: loteOriginal, para: loteProposto } },
    chamado: `SYNTHETIC-CHAMADO-${chave('chamado').slice(0, 8).toUpperCase()}` });
  const corr = await S1.publicar(correcaoId, chave('correcao'));
  evidencia.pedidos.push({ papel: 'correcao', eventoId: correcaoId, operacaoId: chave('correcao'), ...resumoResposta(corr.resposta) });
  registro.estado_commit = corr.resposta.body?.status ?? null;
  registro.transacao_id = corr.resposta.body?.transactionId ?? registro.transacao_id;

  const depois = await ledger.obterEvento(recebimentoId);
  evidencia.registro_publico_depois = impressaoPublica(depois.body);
  evidencia.estado_depois = await saldo();
  const registroCorrecao = await ledger.obterEvento(correcaoId);
  evidencia.correcao_publica = impressaoPublica(registroCorrecao.body);
  const preservado = depois.status === 200 && mesmaImpressao(evidencia.registro_publico_antes, evidencia.registro_publico_depois);
  const saldoIgual = evidencia.estado_depois.item !== null && canonicalize(evidencia.estado_antes.item) === canonicalize(evidencia.estado_depois.item);
  const vinculada = registroCorrecao.status === 200 && (registroCorrecao.body?.referencias ?? []).includes(recebimentoId) &&
    (registroCorrecao.body?.nucleoPublico?.campos ?? []).includes('nucleo.lote');
  registro.original_preservado = preservado && saldoIgual;
  registro.efeito_esperado_ok = corr.ok && vinculada;
  registro.resultado_observado = `republicacao ${rep.status} ${registro.codigo_http}; correcao ${corr.resposta.status} ${registro.estado_commit}; preservado=${preservado}; saldo_igual=${saldoIgual}; vinculada=${vinculada}`;
  if (rep.status === 0 || corr.resposta.status === 0 || corr.resposta.semResolucao) registro.motivo = 'falha de transporte ou operação sem resolução';
  else if (recusada && corr.ok && vinculada && preservado && saldoIgual) registro.estado_rodada = 'conforme';
  else { registro.estado_rodada = 'divergente'; registro.motivo = 'oráculo Q1-A01 não atendido'; }
  return finalizar();
}

principal().catch((erro) => { console.error(erro.stack ?? erro.message); process.exit(1); });
