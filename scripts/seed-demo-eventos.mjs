#!/usr/bin/env node
// Semeia, pela API HTTP real, o cenário de referência
// (dados sintéticos) e executa as consultas da demonstração.
//
// Uso, a partir da raiz, com rede CA e API ativas:
//   node scripts/seed-demo-eventos.mjs
// Variáveis opcionais: MEDLOG_API_URL (padrão http://127.0.0.1:3000) e
// MEDLOG_API_TOKENS (padrão $MEDLOG_RUNTIME_DIR/api/tokens.json; sem a variável,
// ~/medlog-runtime/ca/api/tokens.json) e MEDLOG_SEED_EVIDENCE_DIR (padrão evidencias/eventos).
//
// Idempotente: cada evento usa uma Idempotency-Key derivada do eventoId. Rodar de novo
// devolve as transações originais (repetição) em vez de criar efeitos novos; as recusas
// esperadas continuam recusadas. Tokens e caminhos privados nunca são impressos nem gravados.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = process.env.MEDLOG_API_URL || 'http://127.0.0.1:3000';
const RUNTIME_DIR = process.env.MEDLOG_RUNTIME_DIR || join(homedir(), 'medlog-runtime', 'ca');
const TOKENS = process.env.MEDLOG_API_TOKENS || join(RUNTIME_DIR, 'api', 'tokens.json');
const EVIDENCE_DIR = process.env.MEDLOG_SEED_EVIDENCE_DIR || join(ROOT, 'evidencias/eventos');

// Calcula o SHA-256 hexadecimal do texto.
const sha = (text) => createHash('sha256').update(text).digest('hex');
const DIPIRONA = sha('medlog-demo:dipirona-500mg-comprimido').slice(0, 32);

let tokens;
try {
  tokens = new Map(JSON.parse(readFileSync(TOKENS, 'utf8')).map((entry) => [entry.id, entry.token]));
} catch {
  console.error('Não foi possível ler o arquivo de tokens da API (MEDLOG_API_TOKENS). Provisione a API conforme api/README.md.');
  process.exit(2);
}

const steps = [];
const links = {};
const failures = [];
const counters = { novos: 0, repetidos: 0, recusasEsperadas: 0, consultas: 0 };

// Exibe o progresso da carga de demonstração.
function log(tag, text) { console.log(`${tag.padEnd(22)} ${text}`); }

// Envia uma requisição à API da demonstração.
async function call(profile, method, path, body, key) {
  const token = tokens.get(profile);
  if (!token) throw new Error(`Perfil ${profile} ausente na configuração da API.`);
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
  }
  let response;
  try {
    response = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error(`API indisponível em ${API}. Inicie a rede e a API antes do seed.`);
  }
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: response.status, body: json };
}

// Interrompe a carga se uma condição esperada falhar.
function check(name, condition, detail) {
  steps.push({ verificacao: name, passou: Boolean(condition), ...(detail !== undefined ? { detalhe: detail } : {}) });
  if (!condition) { failures.push(name); log('[FALHOU]', name + (detail !== undefined ? ` — ${JSON.stringify(detail)}` : '')); }
  return Boolean(condition);
}

// Gera a chave de idempotência de cada operação da demonstração.
const keyOf = (label) => sha(`medlog-demo-eventos\0${label}`).slice(0, 32);

// Aguarda a confirmação da operação enviada.
async function waitOperation(profile, operationId) {
  for (let attempt = 0; attempt < 15; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const result = await call(profile, 'GET', `/v1/operations/${operationId}`);
    if (result.body?.status === 'VALID' || result.body?.status === 'INVALID') return result;
  }
  return undefined;
}

/** Registra um evento e exige VALID (novo ou repetição idempotente). */
async function record(profile, label, event) {
  const key = keyOf(event.envelope.eventoId);
  let result = await call(profile, 'POST', '/v1/events', event, key);
  if (result.status === 202) {
    log('[aguardando]', `${event.envelope.eventoId}: confirmação incerta, conciliando sem reenviar`);
    result = (await waitOperation(profile, key)) ?? result;
  }
  const ok = (result.status === 201 || result.status === 200) && result.body?.status === 'VALID';
  const replayed = ok && (result.status === 200 || result.body?.replayed === true);
  const entry = { passo: label, perfil: profile, eventoId: event.envelope.eventoId, tipo: event.envelope.tipo, httpStatus: result.status,
    status: result.body?.status ?? result.body?.error?.code, transactionId: result.body?.transactionId, repeticao: replayed,
    payloadHash: result.body?.payloadHash, nucleoHash: result.body?.nucleoHash };
  steps.push({ verificacao: `${label} registrado VALID`, passou: ok, ...entry });
  if (!ok) {
    failures.push(label);
    log('[FALHOU]', `${label} (${event.envelope.eventoId}) → HTTP ${result.status} ${result.body?.error?.code ?? result.body?.status ?? ''}`);
    throw new Error(`Falha ao registrar ${event.envelope.eventoId}; o cenário depende deste passo.`);
  }
  if (replayed) counters.repetidos++; else counters.novos++;
  log(replayed ? '[já registrado]' : '[VALID]', `${label} — ${event.envelope.eventoId} (tx ${String(result.body.transactionId).slice(0, 12)}…)`);
  return result.body;
}

/** Envia uma operação que deve ser recusada com o código indicado. */
async function expectRefusal(label, profile, method, path, body, status, code) {
  const result = await call(profile, method, path, body, body !== undefined ? keyOf(`recusa\0${label}`) : undefined);
  const ok = result.status === status && result.body?.error?.code === code;
  steps.push({ verificacao: `recusa esperada: ${label}`, passou: ok, perfil: profile, esperado: { httpStatus: status, code },
    obtido: { httpStatus: result.status, code: result.body?.error?.code ?? result.body?.status } });
  if (ok) { counters.recusasEsperadas++; log('[recusado ok]', `${label} → ${status} ${code}`); }
  else { failures.push(label); log('[FALHOU]', `${label}: esperado ${status} ${code}, obtido ${result.status} ${result.body?.error?.code ?? result.body?.status}`); }
}

// Consulta a API para conferir o cenário.
async function query(profile, path) {
  const result = await call(profile, 'GET', path);
  counters.consultas++;
  if (result.status !== 200) {
    failures.push(`consulta ${path}`);
    log('[FALHOU]', `GET ${path} (${profile}) → ${result.status} ${result.body?.error?.code ?? ''}`);
    return undefined;
  }
  return result.body;
}

// Monta o envelope do evento de demonstração.
function envelope(eventoId, tipo, sistemaOrigem, dataEvento, unidade, referencias, responsavelDeclarado) {
  return { eventoId, tipo, versao: 1, sistemaOrigem, dataEvento, unidade, referencias, responsavelDeclarado };
}

const ID = {
  requisicao: 'compras-req-2026-0001',
  processo: 'compras-proc-2026-0012',
  empenhoA: 'compras-emp-2026-0007',
  empenhoB: 'compras-emp-2026-0008',
  recebimentoA1: 'almox-rec-2026-0101',
  recebimentoA2: 'almox-rec-2026-0102',
  recebimentoB: 'almox-rec-2026-0103',
  recebimentoExcedente: 'almox-rec-2026-0104',
  envio: 'almox-transf-2026-0201',
  confirmacao: 'ubsa-conf-2026-0201',
  dispensacao1: 'ubsa-disp-2026-0001',
  dispensacao2: 'ubsa-disp-2026-0002',
  perda: 'ubsa-perda-2026-0001',
  correcao: 'ubsa-corr-2026-0001',
};
const FORNECEDOR_A = 'SYNTHETIC-FORNECEDOR-A';
const FORNECEDOR_B = 'SYNTHETIC-FORNECEDOR-B';
const CPF1 = 'SYNTHETIC-CPF-0001';
const CPF2 = 'SYNTHETIC-CPF-0002';
const payloadDispensacao2 = { prontuario: 'SYNTHETIC-PRONT-0002', prescritor: 'SYNTHETIC-CRM-0002', posologia: '8/8h', observacao: 'Dispensação sintética para a demonstração' };

// Garante a presença dos cadastros necessários.
async function ensureCatalog() {
  const units = [
    { id: 'ALMOX', name: 'Almoxarifado municipal sintético', type: 'ALMOX', mspId: 'Org1MSP' },
    { id: 'UBS-A', name: 'UBS A sintética', type: 'UBS', mspId: 'Org2MSP' },
    { id: 'UBS-B', name: 'UBS B sintética', type: 'UBS', mspId: 'Org2MSP' },
    { id: 'UBS-C', name: 'UBS C sintética', type: 'UBS', mspId: 'Org2MSP' },
  ];
  const resources = [...units.map((body) => ['units', body]), ['medications', { id: DIPIRONA, name: 'Dipirona', activeIngredient: 'Dipirona sódica',
    strength: '500 mg', dosageForm: 'Comprimido', unit: 'comprimido' }]];
  for (const [kind, body] of resources) {
    const existing = await call('almox-admin', 'GET', `/v1/${kind}/${body.id}`);
    if (existing.status === 200) { log('[catálogo]', `${body.id} já cadastrado`); continue; }
    // Rede vazia: almox-admin recebe 403 ao consultar ALMOX porque a própria unidade ainda não existe;
    // o chaincode permite que ele a crie (bootstrap de RegisterUnit), então segue para o cadastro.
    const bootstrapAlmox = kind === 'units' && body.id === 'ALMOX' && existing.status === 403;
    if (existing.status !== 404 && !bootstrapAlmox) throw new Error(`Consulta de ${body.id} falhou com HTTP ${existing.status}.`);
    const created = await call('almox-admin', 'POST', `/v1/${kind}`, body, keyOf(`catalogo\0${body.id}`));
    check(`catálogo: ${body.id} cadastrado por almox-admin`, created.body?.status === 'VALID', { httpStatus: created.status });
    log('[catálogo]', `${body.id} cadastrado (${created.body?.status})`);
  }
}

// Publica a sequência de eventos de demonstração.
async function scenario() {
  console.log('\n== Cadeia de compra (almox-finance) ==');
  await record('almox-finance', '1. REQUISICAO', { envelope: envelope(ID.requisicao, 'REQUISICAO', 'compras', '2026-10-01T09:00:00-03:00', 'ALMOX', [], 'joana.almox'),
    nucleo: { itens: [{ medicamentoId: DIPIRONA, quantidade: 1000 }] }, payload: { justificativa: 'Reposição trimestral da atenção básica', setor: 'Farmácia central' } });
  await record('almox-finance', '2. PROCESSO_COMPRA', { envelope: envelope(ID.processo, 'PROCESSO_COMPRA', 'compras', '2026-10-08T14:30:00-03:00', 'ALMOX', [ID.requisicao], 'maria.compras'),
    nucleo: { numeroProcesso: 'PE-012/2026', modalidade: 'PREGAO', itens: [
      { medicamentoId: DIPIRONA, quantidade: 600, fornecedor: FORNECEDOR_A, precoUnitarioCentavos: 12 },
      { medicamentoId: DIPIRONA, quantidade: 400, fornecedor: FORNECEDOR_B, precoUnitarioCentavos: 11 }] },
    payload: { edital: 'Pregão eletrônico 12/2026', ata: 'SYNTHETIC-ATA-012' } });
  await record('almox-finance', '3a. EMPENHO A', { envelope: envelope(ID.empenhoA, 'EMPENHO', 'compras', '2026-10-15T10:15:00-03:00', 'ALMOX', [ID.processo], 'maria.compras'),
    nucleo: { numeroEmpenho: '2026NE000123', fornecedor: FORNECEDOR_A, itens: [{ medicamentoId: DIPIRONA, quantidade: 600, precoUnitarioCentavos: 12 }] },
    payload: { dotacao: '10.301.0001.2001', observacao: 'Empenho do pregão 12/2026' } });
  await record('almox-finance', '3b. EMPENHO B', { envelope: envelope(ID.empenhoB, 'EMPENHO', 'compras', '2026-10-15T10:40:00-03:00', 'ALMOX', [ID.processo], 'maria.compras'),
    nucleo: { numeroEmpenho: '2026NE000124', fornecedor: FORNECEDOR_B, itens: [{ medicamentoId: DIPIRONA, quantidade: 400, precoUnitarioCentavos: 11 }] },
    payload: { dotacao: '10.301.0001.2001', observacao: 'Segundo fornecedor do pregão 12/2026' } });
  // Monta o recebimento com os dados do lote e da nota fiscal.
  const receipt = (id, data, ref, lote, validade, caixas, porCaixa, nota) => ({
    envelope: envelope(id, 'RECEBIMENTO', 'almoxarifado', data, 'ALMOX', [ref], 'carlos.almox'),
    nucleo: { medicamentoId: DIPIRONA, lote, fabricante: 'Laboratório Sintético S.A.', validade, quantidadeEmbalagens: caixas, unidadesPorEmbalagem: porCaixa, quantidade: caixas * porCaixa },
    payload: { notaFiscal: nota, conferente: 'carlos.almox', temperaturaChegada: '22 °C' } });
  await record('almox-finance', '4a. RECEBIMENTO A1', receipt(ID.recebimentoA1, '2026-10-22T08:30:00-03:00', ID.empenhoA, 'L-A1', '2027-06-30', 10, 30, 'SYNTHETIC-NF-1001'));
  await record('almox-finance', '4b. RECEBIMENTO A2', receipt(ID.recebimentoA2, '2026-10-29T08:30:00-03:00', ID.empenhoA, 'L-A2', '2027-12-31', 10, 30, 'SYNTHETIC-NF-1002'));
  await record('almox-finance', '4c. RECEBIMENTO B', receipt(ID.recebimentoB, '2026-10-30T09:00:00-03:00', ID.empenhoB, 'L-B1', '2027-09-30', 20, 20, 'SYNTHETIC-NF-2001'));

  console.log('\n== Recusas esperadas ==');
  await expectRefusal('receber 1 a mais do empenho A', 'almox-finance', 'POST', '/v1/events',
    receipt(ID.recebimentoExcedente, '2026-11-03T08:00:00-03:00', ID.empenhoA, 'L-A3', '2027-12-31', 1, 1, 'SYNTHETIC-NF-1003'), 409, 'BALANCE_EXCEEDED');
  await expectRefusal('perfil sem capacidade (almox-stock tenta REQUISICAO)', 'almox-stock', 'POST', '/v1/events', {
    envelope: envelope('compras-req-2026-0099', 'REQUISICAO', 'compras', '2026-11-03T09:00:00-03:00', 'ALMOX', []),
    nucleo: { itens: [{ medicamentoId: DIPIRONA, quantidade: 10 }] }, payload: {} }, 403, 'FORBIDDEN');

  console.log('\n== Estoque: almox-stock envia, ubs-a confirma ==');
  await record('almox-stock', '6a. TRANSFERENCIA_ENVIO', { envelope: envelope(ID.envio, 'TRANSFERENCIA_ENVIO', 'almoxarifado', '2026-11-04T07:45:00-03:00', 'ALMOX', [], 'pedro.estoque'),
    nucleo: { destino: 'UBS-A', itens: [{ medicamentoId: DIPIRONA, quantidade: 500 }] }, payload: { guiaRemessa: 'SYNTHETIC-GR-0201', veiculo: 'Furgão sintético 01' } });
  await record('ubs-a', '6b. TRANSFERENCIA_CONFIRMACAO', { envelope: envelope(ID.confirmacao, 'TRANSFERENCIA_CONFIRMACAO', 'medlog-ui', '2026-11-04T15:20:00-03:00', 'UBS-A', [ID.envio], 'ana.ubsa'),
    nucleo: {}, payload: { conferencia: 'Volumes conferidos sem avaria' } });

  console.log('\n== UBS-A: dispensação, perda e correção ==');
  await record('ubs-a', '7a. DISPENSACAO 15 (CPF 0001)', { envelope: envelope(ID.dispensacao1, 'DISPENSACAO', 'dispensacao', '2026-11-05T09:12:00-03:00', 'UBS-A', [], 'ana.ubsa'),
    nucleo: { cpf: CPF1, itens: [{ medicamentoId: DIPIRONA, quantidade: 15 }] },
    payload: { prontuario: 'SYNTHETIC-PRONT-0001', prescritor: 'SYNTHETIC-CRM-0001', posologia: '6/6h se dor' } });
  await record('ubs-a', '7b. DISPENSACAO 10 (CPF 0002)', { envelope: envelope(ID.dispensacao2, 'DISPENSACAO', 'dispensacao', '2026-11-05T10:47:00-03:00', 'UBS-A', [], 'ana.ubsa'),
    nucleo: { cpf: CPF2, itens: [{ medicamentoId: DIPIRONA, quantidade: 10 }] }, payload: payloadDispensacao2 });
  await expectRefusal('CPF não sintético', 'ubs-a', 'POST', '/v1/events', {
    envelope: envelope('ubsa-disp-2026-0099', 'DISPENSACAO', 'dispensacao', '2026-11-05T11:00:00-03:00', 'UBS-A', []),
    nucleo: { cpf: 'NAO-SINTETICO-0001', itens: [{ medicamentoId: DIPIRONA, quantidade: 1 }] }, payload: {} }, 400, 'VALIDATION_ERROR');
  await expectRefusal('dispensação acima do saldo da UBS-A', 'ubs-a', 'POST', '/v1/events', {
    envelope: envelope('ubsa-disp-2026-0098', 'DISPENSACAO', 'dispensacao', '2026-11-05T11:05:00-03:00', 'UBS-A', []),
    nucleo: { cpf: 'SYNTHETIC-CPF-0003', itens: [{ medicamentoId: DIPIRONA, quantidade: 100000 }] }, payload: {} }, 409, 'INSUFFICIENT_STOCK');
  await record('ubs-a', '8. PERDA 5 (AVARIA)', { envelope: envelope(ID.perda, 'PERDA', 'farmacia-ubs', '2026-11-06T17:05:00-03:00', 'UBS-A', [], 'ana.ubsa'),
    nucleo: { motivo: 'AVARIA', itens: [{ medicamentoId: DIPIRONA, quantidade: 5 }] }, payload: { descricao: 'Blister danificado na prateleira' } });
  await record('ubs-a', '9. CORRECAO da dispensação de 10', { envelope: envelope(ID.correcao, 'CORRECAO', 'dispensacao', '2026-11-07T08:00:00-03:00', 'UBS-A', [ID.dispensacao2], 'ana.ubsa'),
    nucleo: { motivo: 'Posologia digitada errada no sistema de dispensação', alteracoes: { 'payload.posologia': { de: '8/8h', para: '6/6h' } } },
    payload: { chamado: 'SYNTHETIC-CHAMADO-0042' } });
}

// Percorre as páginas de resultados da API.
async function allPages(profile, params, pageSize) {
  const items = [];
  let bookmark = '';
  let pages = 0;
  do {
    const search = new URLSearchParams({ ...params, pageSize: String(pageSize), ...(bookmark ? { bookmark } : {}) });
    const page = await query(profile, `/v1/events?${search}`);
    if (!page) return undefined;
    items.push(...page.items);
    bookmark = page.bookmark;
    pages++;
  } while (bookmark && pages < 50);
  return { items, pages };
}

// Soma as quantidades de todos os itens ou de um recebimento específico.
const sum = (items, id) => (items ?? []).filter((item) => !id || item.recebimentoId === id).reduce((total, item) => total + item.quantidade, 0);

// Confere o cenário pelas consultas de eventos.
async function queries() {
  const summary = {};
  console.log('\n== Consultas ==');
  const periodo = { medicamentoId: DIPIRONA, de: '2026-10-01T00:00:00-03:00', ate: '2026-11-30T23:59:59-03:00' };
  const all = await allPages('almox-finance', periodo, 100);
  const paged = await allPages('almox-finance', periodo, 3);
  const expectedStock = [ID.recebimentoA1, ID.recebimentoA2, ID.recebimentoB, ID.envio, ID.confirmacao, ID.dispensacao1, ID.dispensacao2, ID.perda];
  const ids = all?.items.map((item) => item.eventoId) ?? [];
  // Eventos registrados depois pela interface podem entrar no período; o cenário deve aparecer completo e em ordem.
  const ordered = ids.filter((id) => expectedStock.includes(id));
  const sortedByDate = (all?.items ?? []).every((item, index, list) => index === 0 || list[index - 1].dataEventoUtc <= item.dataEventoUtc);
  check('eventos da dipirona no período (out–nov/2026) incluem os 8 eventos de estoque do cenário, em ordem de dataEvento',
    JSON.stringify(ordered) === JSON.stringify(expectedStock) && sortedByDate, ids);
  check('paginação real com bookmark (pageSize=3) devolve a mesma sequência', paged && paged.pages >= 3 && JSON.stringify(paged.items.map((item) => item.eventoId)) === JSON.stringify(ids),
    { paginas: paged?.pages });
  log('[consulta]', `eventos da dipirona no período: ${ids.length} (paginação de 3 em 3: ${paged?.pages} páginas)`);
  const receipts = await query('almox-finance', `/v1/events?${new URLSearchParams({ tipo: 'RECEBIMENTO', de: '2026-10-01T00:00:00-03:00', ate: '2026-10-31T23:59:59-03:00' })}`);
  check('filtro tipo=RECEBIMENTO em outubro = 3', receipts?.items.length === 3, receipts?.items.map((item) => item.eventoId));
  const purchaseHidden = await call('ubs-a', 'GET', '/v1/events?tipo=EMPENHO');
  check('ubs-a não lista empenhos (403 FORBIDDEN)', purchaseHidden.status === 403 && purchaseHidden.body?.error?.code === 'FORBIDDEN', purchaseHidden.status);
  summary.eventosDipironaNoPeriodo = ids;

  const trace = await query('almox-finance', `/v1/events/${ID.recebimentoA1}/trace`);
  const ancestors = trace?.ancestrais.map((node) => node.eventoId) ?? [];
  const descendants = trace?.descendentes.map((node) => node.eventoId) ?? [];
  check('rastreio do RECEBIMENTO A1: ancestrais empenho A → processo → requisição', JSON.stringify(ancestors) === JSON.stringify([ID.empenhoA, ID.processo, ID.requisicao]), ancestors);
  check('rastreio do RECEBIMENTO A1 alcança envio, confirmação, duas dispensações, perda e correção',
    [ID.envio, ID.confirmacao, ID.dispensacao1, ID.dispensacao2, ID.perda, ID.correcao].every((id) => descendants.includes(id)), descendants);
  const cpfs = [];
  for (const node of trace?.descendentes ?? []) {
    if (node.tipo !== 'DISPENSACAO') continue;
    const detail = await query('ubs-a', `/v1/events/${node.eventoId}`);
    const nucleo = typeof detail?.privado?.nucleo === 'string' ? JSON.parse(detail.privado.nucleo) : detail?.privado?.nucleo;
    cpfs.push({ eventoId: node.eventoId, cpf: nucleo?.cpf, quantidade: sum(node.nucleoPublico?.itens) });
  }
  // Confere se o rastreio chegou ao paciente com a quantidade esperada.
  const reached = (cpf, quantity) => cpfs.some((item) => item.cpf === cpf && item.quantidade === quantity);
  check('rastreio chega aos CPFs sintéticos 0001 (15) e 0002 (10)', reached(CPF1, 15) && reached(CPF2, 10), cpfs);
  const hiddenTrace = await query('ubs-a', `/v1/events/${ID.recebimentoA1}/trace`);
  check('para ubs-a os ancestrais de compra aparecem ocultos', hiddenTrace?.ancestrais.length === 3 && hiddenTrace.ancestrais.every((node) => node.oculto === true),
    hiddenTrace?.ancestrais.map((node) => node.tipo));
  log('[consulta]', `rastreio A1: ${ancestors.length} ancestrais, ${descendants.length} descendentes, CPFs ${cpfs.map((item) => item.cpf).join(', ')}`);
  summary.rastreioA1 = { ancestrais: ancestors, descendentes: descendants, cpfs };

  const confirmation = await query('ubs-a', `/v1/events/${ID.confirmacao}`);
  const secondDispense = await query('ubs-a', `/v1/events/${ID.dispensacao2}`);
  const loss = await query('ubs-a', `/v1/events/${ID.perda}`);
  // Consulta a posição da UBS-A no instante escolhido.
  const position = async (at) => query('ubs-a', `/v1/units/UBS-A/position?${new URLSearchParams({ at })}`);
  // A tela usa segundos inteiros: arredonda para cima, ainda antes do evento seguinte.
  const ceilSecond = (iso) => new Date(Math.ceil(Date.parse(iso) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const instants = { antes: ceilSecond(confirmation?.recordedAt), depois: ceilSecond(secondDispense?.recordedAt), final: ceilSecond(loss?.recordedAt) };
  const before = await position(instants.antes);
  const after = await position(instants.depois);
  const final = await position(instants.final);
  const totals = { antesDasDispensacoes: sum(before?.itens), depoisDasDispensacoes: sum(after?.itens), depoisDaPerda: sum(final?.itens) };
  check('posição da UBS-A: 500 antes, 475 depois das dispensações, 470 depois da perda',
    totals.antesDasDispensacoes === 500 && totals.depoisDasDispensacoes === 475 && totals.depoisDaPerda === 470, totals);
  check('FEFO: a remessa levou os 300 do lote L-A1 (vence antes) e 200 do L-B1',
    sum(before?.itens, ID.recebimentoA1) === 300 && sum(before?.itens, ID.recebimentoB) === 200, before?.itens);
  log('[consulta]', `posição UBS-A: antes ${totals.antesDasDispensacoes}, depois ${totals.depoisDasDispensacoes}, após perda ${totals.depoisDaPerda}`);
  summary.posicaoUbsA = { instantes: instants, totais: totals, itensAntes: before?.itens, itensFinal: final?.itens };
  links.posicao = `http://127.0.0.1:5173/#posicao?${new URLSearchParams({ unidade: 'UBS-A', at: instants.antes, comparar: instants.final })}`;

  const history = await query('ubs-a', `/v1/patients/${CPF1}/dispensations`);
  check('histórico do CPF 0001 contém a dispensação de 15 na UBS-A', history?.dispensacoes.some((item) => item.eventoId === ID.dispensacao1 && item.unidade === 'UBS-A' && sum(item.itens) === 15),
    history?.dispensacoes.map((item) => item.eventoId));
  const reader = await query('network-reader', `/v1/patients/${CPF1}/dispensations`);
  check('network-reader (Org2, canAudit) também lê o histórico do CPF 0001', reader?.dispensacoes.some((item) => item.eventoId === ID.dispensacao1));
  await expectRefusal('consulta de CPF não sintético', 'ubs-a', 'GET', '/v1/patients/NAO-SINTETICO-0001/dispensations', undefined, 400, 'VALIDATION_ERROR');
  log('[consulta]', `histórico ${CPF1}: ${history?.dispensacoes.length} dispensação`);
  summary.historicoCpf0001 = history;

  const balance = await query('almox-finance', `/v1/purchases/${ID.processo}/balance`);
  // Busca a linha de saldo do fornecedor.
  const line = (supplier) => balance?.itens.find((item) => item.fornecedor === supplier);
  const a = line(FORNECEDOR_A);
  const b = line(FORNECEDOR_B);
  check('saldo do processo: A 600/600/600 e B 400/400/400 (processo/empenhado/recebido), pendente 0',
    a?.noProcesso === 600 && a.empenhado === 600 && a.recebido === 600 && a.pendente === 0 && b?.noProcesso === 400 && b.empenhado === 400 && b.recebido === 400 && b.pendente === 0,
    balance?.itens);
  check('saldo do processo lista 2 empenhos e 3 recebimentos', balance?.empenhos.length === 2 && balance.recebimentos.length === 3);
  await expectRefusal('ubs-a consulta saldo de compra', 'ubs-a', 'GET', `/v1/purchases/${ID.processo}/balance`, undefined, 403, 'FORBIDDEN');
  log('[consulta]', `saldo do processo: ${balance?.itens.map((item) => `${item.fornecedor.replace('SYNTHETIC-', '')} empenhado ${item.empenhado} recebido ${item.recebido}`).join('; ')}`);
  summary.saldoProcesso = balance;

  const verifyOriginal = await call('ubs-a', 'POST', `/v1/events/${ID.dispensacao2}/verify`, { payload: payloadDispensacao2,
    nucleo: { cpf: CPF2, itens: [{ medicamentoId: DIPIRONA, quantidade: 10 }] } });
  const tampered = await call('ubs-a', 'POST', `/v1/events/${ID.dispensacao2}/verify`, { payload: { ...payloadDispensacao2, posologia: '6/6h' } });
  counters.consultas += 2;
  check('verificação do payload original confere (payload e núcleo) e informa o bloco', verifyOriginal.status === 200 && verifyOriginal.body.payloadHash.confere === true &&
    verifyOriginal.body.nucleoHash?.confere === true && Number.isInteger(verifyOriginal.body.blockNumber), verifyOriginal.body);
  check('verificação de payload adulterado não confere', tampered.status === 200 && tampered.body.payloadHash.confere === false, tampered.body?.payloadHash);
  log('[consulta]', `verificação: original ${verifyOriginal.body?.payloadHash?.confere ? 'confere' : 'NÃO confere'} (bloco ${verifyOriginal.body?.blockNumber}); adulterado ${tampered.body?.payloadHash?.confere ? 'confere' : 'não confere'}`);
  summary.verificacao = { original: verifyOriginal.body, adulterado: tampered.body };

  const correction = await query('ubs-a', `/v1/events?${new URLSearchParams({ referencia: ID.dispensacao2 })}`);
  check('a correção aparece ligada à dispensação de 10', correction?.items.some((item) => item.eventoId === ID.correcao && item.nucleoPublico?.campos?.includes('payload.posologia')));
  return summary;
}

// Coordena a carga e a conferência dos dados de demonstração.
async function main() {
  const health = await fetch(API + '/health').then((response) => response.ok).catch(() => false);
  if (!health) { console.error(`API indisponível em ${API}. Inicie a rede e a API antes do seed.`); process.exit(2); }
  const startedAt = new Date().toISOString();
  console.log('== Catálogo (almox-admin) ==');
  await ensureCatalog();
  await scenario();
  const summary = await queries();
  const passed = failures.length === 0;
  const alreadySeeded = counters.novos === 0;
  console.log('\n== Resumo ==');
  console.log(`Eventos novos VALID: ${counters.novos}; já registrados (repetição idempotente): ${counters.repetidos}`);
  console.log(`Recusas esperadas confirmadas: ${counters.recusasEsperadas}; consultas: ${counters.consultas}`);
  console.log(`Verificações: ${steps.filter((step) => step.passou).length}/${steps.length} ${passed ? 'aprovadas' : 'com falhas: ' + failures.join('; ')}`);
  if (alreadySeeded) console.log('O cenário já estava semeado; nada novo foi gravado no ledger.');
  console.log('\nAtalhos para a interface (BFF em 127.0.0.1:5173):');
  console.log(`  Rastrear recebimento A1: http://127.0.0.1:5173/#rastrear?evento=${ID.recebimentoA1}`);
  console.log(`  Posição UBS-A antes das dispensações × depois da perda: ${links.posicao}`);
  console.log(`  Paciente: http://127.0.0.1:5173/#paciente?cpf=${CPF1}`);
  console.log(`  Compras: http://127.0.0.1:5173/#compras?processo=${ID.processo}`);
  console.log(`  Verificar: http://127.0.0.1:5173/#verificar?evento=${ID.dispensacao2}`);
  console.log(`Medicamento da demonstração (dipirona): ${DIPIRONA}`);
  const evidence = { schemaVersion: 1, executadoEmUTC: startedAt, aprovado: passed, cenario: 'docs/eventos.md, seção 6 (dados sintéticos)', api: 'HTTP local da API MedLog',
    jaSemeadoAntes: alreadySeeded, contadores: counters, atalhosInterface: links, medicamentoDipirona: DIPIRONA, eventos: ID, verificacoes: steps, consultas: summary,
    observacao: 'Sem tokens, chaves, certificados ou caminhos privados. CPFs, fornecedores e documentos são sintéticos.' };
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = join(EVIDENCE_DIR, alreadySeeded ? 'seed-repeticao.json' : 'seed-cenario.json');
  writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`Evidência: ${file.startsWith(ROOT + '/') ? file.slice(ROOT.length + 1) : file}`);
  process.exit(passed ? 0 : 1);
}

main().catch((error) => { console.error(error.message); process.exit(1); });
