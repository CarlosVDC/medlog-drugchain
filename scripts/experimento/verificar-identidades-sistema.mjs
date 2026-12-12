#!/usr/bin/env node
// Confere, pela API HTTP real (cada chamada assinada na rede com a identidade do sistema),
// que sys-compras, sys-almox e sys-dispensacao fazem o que é de cada um, e verifica por
// amostragem que uma ação de outro sistema é recusada. Não é a matriz completa da Q3.
//
// Uso, a partir da raiz, com o ambiente no ar (scripts/experimento/ambiente.sh up):
//   node scripts/experimento/verificar-identidades-sistema.mjs
// Variáveis: MEDLOG_API_URL, MEDLOG_RUNTIME_DIR, MEDLOG_API_TOKENS e
// MEDLOG_IDENTIDADES_EVIDENCE (padrão evidencias/experimento/identidades-sistema-verificacao.json).
//
// Idempotente: eventos com IDs fixos `exp-ident-*` e Idempotency-Key derivada do eventoId;
// rodar de novo devolve repetições. Usa um medicamento próprio (paracetamol sintético) para
// não alterar os saldos do cenário de demonstração. Nenhum token é impresso ou gravado.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const API = process.env.MEDLOG_API_URL || 'http://127.0.0.1:3000';
const RUNTIME_DIR = process.env.MEDLOG_RUNTIME_DIR || join(homedir(), 'medlog-runtime', 'ca');
const TOKENS = process.env.MEDLOG_API_TOKENS || join(RUNTIME_DIR, 'api', 'tokens.json');
const EVIDENCE = process.env.MEDLOG_IDENTIDADES_EVIDENCE || join(ROOT, 'evidencias/experimento/identidades-sistema-verificacao.json');

// Calcula o SHA-256 hexadecimal do texto.
const sha = (text) => createHash('sha256').update(text).digest('hex');
// Deriva a chave de idempotência da verificação de identidade.
const keyOf = (label) => sha(`medlog-experimento-identidades\0${label}`).slice(0, 32);
const PARACETAMOL = sha('medlog-experimento:paracetamol-500mg-comprimido').slice(0, 32);
const tokens = new Map(JSON.parse(readFileSync(TOKENS, 'utf8')).map((entry) => [entry.id, entry.token]));
const results = [];

// Envia uma requisição com a identidade em teste.
async function call(profile, method, path, body, key) {
  const token = tokens.get(profile);
  if (!token) throw new Error(`Identidade ${profile} ausente na configuração da API (rode scripts/experimento/identidades-sistema.py e reinicie a API).`);
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; if (key) headers['Idempotency-Key'] = key; }
  const response = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: response.status, body: json };
}

// Registra o resultado de uma verificação.
function note(entry) {
  results.push(entry);
  console.log(`${entry.passou ? 'ok   ' : 'FALHA'} ${entry.identidade.padEnd(16)} ${entry.acao} → ${entry.obtido}`);
}

// Monta o envelope com a origem e os vínculos do evento.
const env = (eventoId, tipo, sistemaOrigem, dataEvento, unidade, referencias = []) =>
  ({ eventoId, tipo, versao: 1, sistemaOrigem, dataEvento, unidade, referencias, responsavelDeclarado: `sistema.${sistemaOrigem}` });

/** Evento que a identidade deve conseguir registrar (VALID, novo ou repetição). */
async function allowed(identidade, acao, event) {
  let r = await call(identidade, 'POST', '/v1/events', event, keyOf(event.envelope.eventoId));
  for (let i = 0; r.status === 202 && i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    r = await call(identidade, 'GET', `/v1/operations/${keyOf(event.envelope.eventoId)}`);
  }
  const valid = [200, 201].includes(r.status) && r.body?.status === 'VALID';
  // Autor gravado pelo contrato a partir da proposta assinada (GetID: x509::CN=<id>,...::<emissor>).
  const stored = valid ? await call(identidade, 'GET', `/v1/events/${event.envelope.eventoId}`) : undefined;
  const autor = stored?.body?.author ? { mspId: stored.body.author.mspId, id: Buffer.from(stored.body.author.id, 'base64').toString('utf8') } : undefined;
  const autorConfere = Boolean(autor?.id.startsWith(`x509::CN=${identidade},`));
  const passou = valid && autorConfere;
  note({ identidade, acao, tipo: event.envelope.tipo, eventoId: event.envelope.eventoId, esperado: 'VALID com autor = identidade', passou,
    obtido: `HTTP ${r.status} ${r.body?.status ?? r.body?.error?.code ?? ''}${r.body?.replayed ? ' (repetição)' : ''}${autorConfere ? ', autor confere' : ', autor NÃO confere'}`,
    transactionId: r.body?.transactionId, autor });
  if (!passou) throw new Error(`${identidade} não conseguiu ${acao}; os passos seguintes dependem dele.`);
}

/** Ação de outro sistema: deve ser recusada com 403 FORBIDDEN. */
async function refused(identidade, acao, method, path, body) {
  const r = await call(identidade, method, path, body, body ? keyOf(`recusa\0${identidade}\0${acao}`) : undefined);
  note({ identidade, acao, esperado: 'HTTP 403 FORBIDDEN', passou: r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    obtido: `HTTP ${r.status} ${r.body?.error?.code ?? r.body?.status ?? ''}` });
}

// Consulta a API para conferir os dados registrados.
async function query(identidade, acao, path, validate) {
  const r = await call(identidade, 'GET', path);
  const passou = r.status === 200 && validate(r.body);
  note({ identidade, acao, esperado: 'HTTP 200 com conteúdo esperado', passou, obtido: `HTTP ${r.status}${r.status === 200 ? '' : ' ' + (r.body?.error?.code ?? '')}` });
  return r.body;
}

// Exercita as permissões das identidades de sistema.
async function main() {
  const startedAt = new Date().toISOString();
  // Catálogo é do almox-admin (canManageCatalog), não de um sistema do experimento.
  const med = await call('almox-admin', 'GET', `/v1/medications/${PARACETAMOL}`);
  if (med.status === 404) {
    const created = await call('almox-admin', 'POST', '/v1/medications', { id: PARACETAMOL, name: 'Paracetamol (experimento)',
      activeIngredient: 'Paracetamol', strength: '500 mg', dosageForm: 'Comprimido', unit: 'comprimido' }, keyOf('catalogo\0paracetamol'));
    if (created.body?.status !== 'VALID') throw new Error(`Cadastro do medicamento do experimento falhou (HTTP ${created.status}).`);
  } else if (med.status !== 200) throw new Error(`Consulta do medicamento falhou (HTTP ${med.status}). As unidades já foram semeadas?`);

  // Monta uma lista com a quantidade indicada de paracetamol.
  const item = (quantidade) => [{ medicamentoId: PARACETAMOL, quantidade }];
  console.log('\n== sys-compras (Org1, ALMOX): aquisição e empenho ==');
  await allowed('sys-compras', 'registrar REQUISICAO', { envelope: env('exp-ident-req-0001', 'REQUISICAO', 'compras', '2026-11-20T09:00:00-03:00', 'ALMOX'),
    nucleo: { itens: item(200) }, payload: { justificativa: 'Verificação das identidades de sistema' } });
  await allowed('sys-compras', 'registrar PROCESSO_COMPRA', { envelope: env('exp-ident-proc-0001', 'PROCESSO_COMPRA', 'compras', '2026-11-20T10:00:00-03:00', 'ALMOX', ['exp-ident-req-0001']),
    nucleo: { numeroProcesso: 'EXP-001/2026', modalidade: 'PREGAO', itens: [{ medicamentoId: PARACETAMOL, quantidade: 200, fornecedor: 'SYNTHETIC-FORNECEDOR-X', precoUnitarioCentavos: 8 }] },
    payload: { edital: 'Pregão sintético EXP-001' } });
  await allowed('sys-compras', 'registrar EMPENHO', { envelope: env('exp-ident-emp-0001', 'EMPENHO', 'compras', '2026-11-20T11:00:00-03:00', 'ALMOX', ['exp-ident-proc-0001']),
    nucleo: { numeroEmpenho: '2026NE900001', fornecedor: 'SYNTHETIC-FORNECEDOR-X', itens: [{ medicamentoId: PARACETAMOL, quantidade: 200, precoUnitarioCentavos: 8 }] },
    payload: { dotacao: '10.301.0001.2001' } });
  await allowed('sys-compras', 'registrar RECEBIMENTO do empenho', { envelope: env('exp-ident-rec-0001', 'RECEBIMENTO', 'compras', '2026-11-21T08:00:00-03:00', 'ALMOX', ['exp-ident-emp-0001']),
    nucleo: { medicamentoId: PARACETAMOL, lote: 'EXP-L1', fabricante: 'Laboratório Sintético S.A.', validade: '2027-12-31', quantidadeEmbalagens: 10, unidadesPorEmbalagem: 20, quantidade: 200 },
    payload: { notaFiscal: 'SYNTHETIC-NF-9001' } });
  await query('sys-compras', 'consultar saldo do processo (200/200/200, pendente 0)', '/v1/purchases/exp-ident-proc-0001/balance',
    (b) => b?.itens?.length === 1 && b.itens[0].empenhado === 200 && b.itens[0].recebido === 200 && b.itens[0].pendente === 0);

  console.log('\n== sys-almox (Org1, ALMOX): estoque ==');
  await allowed('sys-almox', 'registrar TRANSFERENCIA_ENVIO ALMOX → UBS-A (50)', { envelope: env('exp-ident-env-0001', 'TRANSFERENCIA_ENVIO', 'almoxarifado', '2026-11-21T10:00:00-03:00', 'ALMOX'),
    nucleo: { destino: 'UBS-A', itens: item(50) }, payload: { guiaRemessa: 'SYNTHETIC-GR-9001' } });
  await allowed('sys-almox', 'registrar PERDA no ALMOX (2, AVARIA)', { envelope: env('exp-ident-perda-0001', 'PERDA', 'almoxarifado', '2026-11-21T11:00:00-03:00', 'ALMOX'),
    nucleo: { motivo: 'AVARIA', itens: item(2) }, payload: { descricao: 'Caixa amassada na conferência' } });
  await query('sys-almox', 'consultar posição do ALMOX (148 do paracetamol)', `/v1/units/ALMOX/position?${new URLSearchParams({ at: new Date().toISOString().replace(/\.\d+Z$/, 'Z') })}`,
    (b) => (b?.itens ?? []).filter((i) => i.medicamentoId === PARACETAMOL).reduce((t, i) => t + i.quantidade, 0) === 148);

  console.log('\n== Confirmação na UBS-A (operador ubs-a: a regra exige canStock na unidade de destino) ==');
  await allowed('ubs-a', 'registrar TRANSFERENCIA_CONFIRMACAO na UBS-A', { envelope: env('exp-ident-conf-0001', 'TRANSFERENCIA_CONFIRMACAO', 'farmacia-ubs', '2026-11-21T15:00:00-03:00', 'UBS-A', ['exp-ident-env-0001']),
    nucleo: {}, payload: { conferencia: 'Volumes conferidos' } });

  console.log('\n== sys-dispensacao (Org2, UBS-A): dispensação ==');
  await allowed('sys-dispensacao', 'registrar DISPENSACAO de 10 na UBS-A', { envelope: env('exp-ident-disp-0001', 'DISPENSACAO', 'dispensacao', '2026-11-22T09:00:00-03:00', 'UBS-A'),
    nucleo: { cpf: 'SYNTHETIC-CPF-0901', itens: item(10) }, payload: { prontuario: 'SYNTHETIC-PRONT-0901', posologia: '6/6h' } });
  await query('sys-dispensacao', 'ler a própria dispensação', '/v1/events/exp-ident-disp-0001', (b) => b?.envelope?.eventoId === 'exp-ident-disp-0001' || b?.eventoId === 'exp-ident-disp-0001');

  console.log('\n== Amostra de recusas (ação de outro sistema) ==');
  await refused('sys-almox', 'registrar REQUISICAO (é de compras)', 'POST', '/v1/events', { envelope: env('exp-ident-req-0099', 'REQUISICAO', 'almoxarifado', '2026-11-22T10:00:00-03:00', 'ALMOX'),
    nucleo: { itens: item(10) }, payload: {} });
  await refused('sys-almox', 'registrar RECEBIMENTO (a regra atual exige canPurchase)', 'POST', '/v1/events', { envelope: env('exp-ident-rec-0099', 'RECEBIMENTO', 'almoxarifado', '2026-11-22T10:00:00-03:00', 'ALMOX', ['exp-ident-emp-0001']),
    nucleo: { medicamentoId: PARACETAMOL, lote: 'EXP-L9', fabricante: 'Laboratório Sintético S.A.', validade: '2027-12-31', quantidadeEmbalagens: 1, unidadesPorEmbalagem: 1, quantidade: 1 }, payload: {} });
  await refused('sys-compras', 'registrar TRANSFERENCIA_ENVIO (é do almoxarifado)', 'POST', '/v1/events', { envelope: env('exp-ident-env-0099', 'TRANSFERENCIA_ENVIO', 'compras', '2026-11-22T10:00:00-03:00', 'ALMOX'),
    nucleo: { destino: 'UBS-A', itens: item(1) }, payload: {} });
  await refused('sys-compras', 'registrar DISPENSACAO no ALMOX (é da dispensação)', 'POST', '/v1/events', { envelope: env('exp-ident-disp-0098', 'DISPENSACAO', 'compras', '2026-11-22T10:00:00-03:00', 'ALMOX'),
    nucleo: { cpf: 'SYNTHETIC-CPF-0902', itens: item(1) }, payload: {} });
  await refused('sys-dispensacao', 'registrar PERDA na UBS-A (exige canStock)', 'POST', '/v1/events', { envelope: env('exp-ident-perda-0099', 'PERDA', 'dispensacao', '2026-11-22T10:00:00-03:00', 'UBS-A'),
    nucleo: { motivo: 'AVARIA', itens: item(1) }, payload: {} });
  await refused('sys-dispensacao', 'registrar REQUISICAO pela UBS-A (cadeia de compra é da Org1)', 'POST', '/v1/events', { envelope: env('exp-ident-req-0098', 'REQUISICAO', 'dispensacao', '2026-11-22T10:00:00-03:00', 'UBS-A'),
    nucleo: { itens: item(1) }, payload: {} });
  await refused('sys-dispensacao', 'consultar saldo de compra', 'GET', '/v1/purchases/exp-ident-proc-0001/balance');

  const aprovado = results.every((r) => r.passou);
  mkdirSync(dirname(EVIDENCE), { recursive: true });
  writeFileSync(EVIDENCE, JSON.stringify({ schemaVersion: 1, executadoEmUTC: startedAt, aprovado, api: 'HTTP local da API MedLog (Fabric Gateway, assinatura por identidade)',
    medicamentoExperimento: PARACETAMOL, verificacoes: results,
    observacao: 'Sem tokens, chaves ou caminhos privados. Dados sintéticos.' }, null, 2) + '\n');
  console.log(`\n${results.filter((r) => r.passou).length}/${results.length} verificações aprovadas`);
  console.log(`Evidência: ${EVIDENCE.startsWith(ROOT + '/') ? EVIDENCE.slice(ROOT.length + 1) : EVIDENCE}`);
  process.exit(aprovado ? 0 : 1);
}

main().catch((error) => { console.error(error.message); process.exit(1); });
