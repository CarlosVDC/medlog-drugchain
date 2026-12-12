// Consultas derivadas dos eventos: posição do estoque numa data, histórico de um CPF sintético e saldo de um processo de compra.
import { state } from './state.js';
import { positionAt, patientHistory, purchaseBalance, listEvents } from './api.js';
import { escape as e, number, dateOnly, dateTime } from './components.js';
import { icon } from './icons.js';
import { toRfc3339, toLocalInput, fullDateTime, medicationName, medicationUnit, money, itemsSummary, errorNotice, CPF_RE, EVENT_ID_RE, can, eventRecord, privatePart, MODALIDADES } from './events-model.js';
import { eventHeading, unitOptions, refreshSelects, replaceRoute, loading, softEmpty, focusResult } from './events-shared.js';
import { openEventDetail } from './events-detail.js';

let screen = null; let ticket = 0; let rerender = null;
// Prepara a data para o campo de hora local.
const localValue = raw => { if (!raw) return ''; if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(raw)) return raw; const date = new Date(raw); return Number.isNaN(date.getTime()) ? '' : toLocalInput(date, true); };
// Converte o horário para RFC 3339 se ainda não houver fuso.
const apiTime = raw => /[zZ]|[+-]\d{2}:\d{2}$/.test(raw) ? raw : toRfc3339(raw);
// Soma os valores numéricos do campo indicado.
const sumBy = (items, key) => items.reduce((total, item) => total + (Number.isFinite(Number(item[key])) ? Number(item[key]) : 0), 0);

// Cria a área do formulário e dos resultados da consulta.
function createScreen(main, heading, form) {
  screen = document.createElement('div'); screen.className = 'event-screen';
  screen.innerHTML = heading + `<section class="panel query-panel">${form}</section><div id="query-result" aria-live="polite"></div>`;
  main.append(screen); rerender = null;
  screen.addEventListener('click', event => { const open = event.target.closest('[data-open-event]'); if (open) openEventDetail(open.dataset.openEvent); });
  return screen.querySelector('#query-result');
}
// Atualiza os controles da consulta ativa.
export function updateQueries() { if (!screen?.isConnected) return; refreshSelects(screen); rerender?.(); }

// ---------- Posição na data ----------
// Monta a consulta de estoque e a comparação entre datas.
export function mountPosition(main, params) {
  const unit = params.get('unidade') ?? (state.session?.unidade || '');
  const first = localValue(params.get('at') ?? '') || toLocalInput(new Date(), true);
  const second = localValue(params.get('comparar') ?? '');
  const result = createScreen(main, eventHeading('Posição na data', 'Reconstrói o estoque de uma unidade num instante do passado, reprocessando os eventos gravados no ledger até aquele momento.'),
    `<form id="position-form" class="query-form wrap" novalidate>
      <label class="form-field">Unidade<select name="unidade" required data-unit-options="Selecione a unidade">${unitOptions(unit, 'Selecione a unidade')}</select></label>
      <label class="form-field">Data e hora<input type="datetime-local" name="at" step="1" required value="${e(first)}"></label>
      <label class="form-field">Comparar com (opcional)<input type="datetime-local" name="comparar" step="1" value="${e(second)}"></label>
      <div class="filter-actions"><button class="button primary" type="submit">${icon('calendar')}Consultar posição</button><button class="button secondary" type="button" data-now>Agora</button></div>
    </form><p class="form-hint inline">${icon('info')}Considera o momento em que cada evento foi gravado no ledger, não a data declarada pelo sistema de origem.</p>`);
  screen.addEventListener('click', event => { if (event.target.closest('[data-now]')) screen.querySelector('[name="at"]').value = toLocalInput(new Date(), true); });
  screen.addEventListener('submit', event => { event.preventDefault(); runPosition(result); });
  if (params.get('at') || params.get('unidade')) runPosition(result);
}
// Busca a posição de estoque nas datas selecionadas.
async function runPosition(result) {
  const form = screen.querySelector('#position-form');
  const unit = form.elements.unidade.value; const first = form.elements.at.value; const second = form.elements.comparar.value;
  if (!unit || !first) { result.innerHTML = `<div class="notice warning" role="alert">${icon('warning')}<p>Escolha a unidade e a data e hora.</p></div>`; return; }
  replaceRoute('posicao', { unidade: unit, at: first, ...(second ? { comparar: second } : {}) });
  const current = ++ticket; result.innerHTML = loading('Reprocessando os eventos da unidade…');
  try {
    const [a, b] = await Promise.all([positionAt(unit, apiTime(first)), second ? positionAt(unit, apiTime(second)) : Promise.resolve(null)]);
    if (current !== ticket || !screen.isConnected) return;
    // Reexibe a posição ou a comparação com os dados já consultados.
    rerender = () => { result.innerHTML = b ? comparison(unit, a, b) : singlePosition(unit, a); };
    rerender(); focusResult(result);
  } catch (error) { if (current === ticket) result.innerHTML = errorNotice(error, 'Não foi possível reconstruir a posição.'); }
}
// Extrai os itens da posição de estoque nos formatos aceitos.
const positionItems = data => (Array.isArray(data?.itens) ? data.itens : Array.isArray(data?.items) ? data.items : []).filter(item => item && item.medicamentoId);
// Exibe a posição de um instante.
function singlePosition(unit, data) {
  const items = positionItems(data);
  const head = `<div class="panel-header"><div><div class="section-kicker">ESTOQUE RECONSTRUÍDO</div><h2 data-result-focus>${e(unit)} em ${e(fullDateTime(data?.ate))}</h2></div><span class="muted">${number(items.length)} ${items.length === 1 ? 'lote' : 'lotes'}</span></div>`;
  if (!items.length) return `<section class="panel">${head}${softEmpty('Sem estoque nesta data', 'Nenhum lote com saldo até o momento escolhido.')}</section>`;
  const groups = new Map(); for (const item of items) { if (!groups.has(item.medicamentoId)) groups.set(item.medicamentoId, []); groups.get(item.medicamentoId).push(item); }
  return `<section class="panel">${head}<div class="position-groups">${[...groups].map(([med, list]) => `<div class="position-group"><div class="position-total"><strong>${e(medicationName(med))}</strong><span><b>${number(sumBy(list, 'quantidade'))}</b> ${e(medicationUnit(med, sumBy(list, 'quantidade')))}</span></div><table class="data-table stack-table"><thead><tr><th>Lote</th><th>Recebimento de origem</th><th>Validade</th><th class="numeric">Quantidade</th></tr></thead><tbody>${list.map(item => `<tr><td data-label="Lote"><span class="id-tag">${e(item.lote ?? '—')}</span></td><td data-label="Recebimento">${item.recebimentoId ? `<button class="link-button mono" data-open-event="${e(item.recebimentoId)}">${e(item.recebimentoId)}</button>` : '—'}</td><td data-label="Validade">${dateOnly(item.validade)}</td><td data-label="Quantidade" class="numeric"><strong>${number(item.quantidade)}</strong></td></tr>`).join('')}</tbody></table></div>`).join('')}</div></section>`;
}
// Compara as posições de estoque consultadas.
function comparison(unit, a, b) {
  // Identifica cada linha pelo medicamento, lote e recebimento.
  const key = item => [item.medicamentoId, item.lote ?? '', item.recebimentoId ?? ''].join('|');
  const rows = new Map();
  for (const item of positionItems(a)) rows.set(key(item), { ...item, first: Number(item.quantidade) || 0, second: 0 });
  for (const item of positionItems(b)) { const row = rows.get(key(item)) ?? { ...item, first: 0, second: 0 }; row.second = Number(item.quantidade) || 0; rows.set(key(item), row); }
  const list = [...rows.values()].sort((x, y) => medicationName(x.medicamentoId).localeCompare(medicationName(y.medicamentoId)) || String(x.validade).localeCompare(String(y.validade)));
  const totalA = sumBy(positionItems(a), 'quantidade'); const totalB = sumBy(positionItems(b), 'quantidade');
  // Destaca o sentido da variação ou indica saldo inalterado.
  const diff = value => value === 0 ? '<span class="delta zero">sem mudança</span>' : `<span class="delta ${value > 0 ? 'up' : 'down'}">${value > 0 ? '+' : '−'}${number(Math.abs(value))}</span>`;
  const meds = new Set(list.map(item => item.medicamentoId));
  // Oculta os totais quando a consulta reúne apresentações diferentes.
  const single = meds.size <= 1;
  // Formata o total ou mostra um traço para apresentações diferentes.
  const total = value => single ? number(value) : '—';
  return `<section class="compare-cards" aria-label="Resumo da comparação"><div class="compare-card"><span class="metric-label">${icon('calendar')}Primeira data</span><strong>${total(totalA)}</strong><span>${e(fullDateTime(a?.ate))}</span></div><div class="compare-arrow" aria-hidden="true">${icon('arrow')}</div><div class="compare-card"><span class="metric-label">${icon('calendar')}Segunda data</span><strong>${total(totalB)}</strong><span>${e(fullDateTime(b?.ate))}</span></div><div class="compare-card delta-card"><span class="metric-label">${icon('history')}Diferença</span><strong>${single ? diff(totalB - totalA) : '—'}</strong><span>${single ? e(medicationUnit([...meds][0], Math.abs(totalB - totalA))) : 'Várias apresentações: veja a diferença por lote abaixo'}</span></div></section>
    <section class="panel"><div class="panel-header"><div><div class="section-kicker">LADO A LADO</div><h2 data-result-focus>${e(unit)}: antes e depois</h2></div></div>${list.length ? `<table class="data-table stack-table compare-table"><thead><tr><th>Medicamento</th><th>Lote</th><th>Validade</th><th class="numeric">Primeira data</th><th class="numeric">Segunda data</th><th class="numeric">Diferença</th></tr></thead><tbody>${list.map(item => `<tr><td data-label="Medicamento"><strong class="cell-strong">${e(medicationName(item.medicamentoId))}</strong></td><td data-label="Lote"><span class="id-tag">${e(item.lote ?? '—')}</span></td><td data-label="Validade">${dateOnly(item.validade)}</td><td data-label="Primeira data" class="numeric">${number(item.first)}</td><td data-label="Segunda data" class="numeric">${number(item.second)}</td><td data-label="Diferença" class="numeric">${diff(item.second - item.first)}</td></tr>`).join('')}</tbody></table>` : softEmpty('Sem estoque nas duas datas', 'Nenhum lote com saldo nos momentos escolhidos.')}</section>`;
}

// ---------- Paciente ----------
// Monta a consulta de dispensações por CPF.
export function mountPatient(main, params) {
  const cpf = params.get('cpf') ?? 'SYNTHETIC-CPF-0001';
  const result = createScreen(main, eventHeading('Paciente', 'Histórico de dispensações de um paciente identificado por CPF sintético, consultado na coleção privada de pacientes.'),
    `<form id="patient-form" class="query-form" novalidate><label class="form-field grow">CPF sintético<input name="cpf" maxlength="54" required value="${e(cpf)}" autocomplete="off" spellcheck="false" aria-describedby="cpf-help"></label><button class="button primary" type="submit">${icon('person')}Consultar histórico</button></form><p class="form-hint inline" id="cpf-help">${icon('shield')}Esta prova só aceita identificadores fictícios no formato SYNTHETIC-CPF-…; CPF real é recusado. O CPF nunca aparece no bloco público.</p>`);
  screen.addEventListener('submit', event => { event.preventDefault(); runPatient(result); });
  if (params.get('cpf')) runPatient(result);
}
// Consulta as dispensações do paciente.
async function runPatient(result) {
  const cpf = screen.querySelector('[name="cpf"]').value.trim();
  if (!CPF_RE.test(cpf)) { result.innerHTML = `<div class="notice warning" role="alert">${icon('warning')}<p>Use um CPF sintético: SYNTHETIC-CPF- seguido de letras, números ou hífen (até 40).</p></div>`; return; }
  replaceRoute('paciente', { cpf });
  const current = ++ticket; result.innerHTML = loading('Consultando a coleção de pacientes…');
  try {
    const data = await patientHistory(cpf);
    if (current !== ticket || !screen.isConnected) return;
    // Reexibe as dispensações do paciente sem repetir a consulta.
    rerender = () => { result.innerHTML = patientView(cpf, data); };
    rerender(); focusResult(result);
  } catch (error) { if (current === ticket) result.innerHTML = errorNotice(error, 'Não foi possível consultar o histórico.'); }
}
// Apresenta o histórico de entregas ao paciente.
function patientView(cpf, data) {
  const list = (Array.isArray(data?.dispensacoes) ? data.dispensacoes : []).map(item => eventRecord(item) ?? item).filter(Boolean)
    .sort((a, b) => String(a.dataEvento).localeCompare(String(b.dataEvento)));
  // Obtém os itens da dispensação no registro ou no núcleo.
  const itemsOf = item => Array.isArray(item.itens) ? item.itens : Array.isArray(item.nucleo?.itens) ? item.nucleo.itens : Array.isArray(privatePart(item)?.nucleo?.itens) ? privatePart(item).nucleo.itens : Array.isArray(item.nucleoPublico?.itens) ? item.nucleoPublico.itens : [];
  const totals = new Map(); for (const item of list.flatMap(itemsOf)) totals.set(item.medicamentoId, (totals.get(item.medicamentoId) ?? 0) + (Number(item.quantidade) || 0));
  const header = `<section class="patient-card"><span class="patient-avatar">${icon('person')}</span><div><div class="section-kicker">PACIENTE SINTÉTICO</div><h2 data-result-focus class="mono">${e(data?.cpf ?? cpf)}</h2><p>${number(list.length)} ${list.length === 1 ? 'dispensação registrada' : 'dispensações registradas'}${totals.size ? ' · ' + [...totals].map(([med, qty]) => `${number(qty)} ${e(medicationUnit(med, qty))} de ${e(medicationName(med))}`).join('; ') : ''}</p></div></section>`;
  if (!list.length) return header + `<section class="panel">${softEmpty('Nenhuma dispensação', 'Não há dispensações registradas para este CPF sintético.')}</section>`;
  return header + `<section class="panel"><div class="panel-header"><div><div class="section-kicker">HISTÓRICO</div><h2>Dispensações</h2></div></div><ol class="dispensation-list">${list.map(item => `<li class="dispensation-item"><div class="dispensation-date"><strong>${e(dateOnly(String(item.dataEvento ?? '').slice(0, 10)))}</strong><small>${e(dateTime(item.dataEvento).split(' ').pop() ?? '')}</small></div><div class="dispensation-body"><p>${e(itemsSummary(itemsOf(item), 5) || 'Itens não informados')}</p><div class="timeline-meta"><span class="unit-chip">${icon('units')}${e(item.unidade ?? '—')}</span><span class="id-tag">${e(item.eventoId)}</span></div></div><div class="timeline-actions"><button class="button small secondary" data-open-event="${e(item.eventoId)}">Detalhes</button><a class="button small secondary" href="#rastrear?evento=${encodeURIComponent(item.eventoId)}">${icon('trace')}Rastrear</a></div></li>`).join('')}</ol></section>`;
}

// ---------- Compras ----------
// Monta a consulta de saldo por processo de compra.
export function mountPurchases(main, params) {
  const processo = params.get('processo') ?? '';
  const allowed = can('canFinanceRead') || can('canPurchase');
  const result = createScreen(main, eventHeading('Compras', 'Saldo de um processo de compra: quanto foi requisitado, contratado, empenhado e recebido, por medicamento e fornecedor.'),
    `<form id="purchase-form" class="query-form" novalidate><label class="form-field grow">Processo de compra<input name="processo" list="purchase-suggestions" maxlength="64" required value="${e(processo)}" placeholder="Identificador do evento de processo de compra" autocomplete="off" spellcheck="false"></label><datalist id="purchase-suggestions"></datalist><button class="button primary" type="submit">${icon('cart')}Consultar saldo</button></form><div class="shortcut-line" id="purchase-shortcuts"></div>${allowed ? '' : `<div class="notice subtle compact">${icon('lock')}<p>O saldo de compras exige capacidade de compra ou financeiro. Com o perfil atual, a rede deve recusar a consulta.</p></div>`}`);
  screen.addEventListener('submit', event => { event.preventDefault(); runPurchase(result); });
  screen.addEventListener('click', event => { const pick = event.target.closest('[data-processo]'); if (pick) { screen.querySelector('[name="processo"]').value = pick.dataset.processo; runPurchase(result); } });
  loadProcesses();
  if (processo) runPurchase(result);
}
// Carrega os processos disponíveis para consulta.
async function loadProcesses() {
  try {
    const list = ((await listEvents({ tipo: 'PROCESSO_COMPRA', pageSize: 20 }))?.items ?? []).filter(item => item?.eventoId && !item.oculto);
    if (!screen?.isConnected) return;
    screen.querySelector('#purchase-suggestions').innerHTML = list.map(item => `<option value="${e(item.eventoId)}">${e(dateTime(item.dataEvento))}</option>`).join('');
    const target = screen.querySelector('#purchase-shortcuts');
    if (target && list.length) target.innerHTML = `<span>Processos registrados:</span>${list.slice(-6).map(item => `<button type="button" class="chip" data-processo="${e(item.eventoId)}">${e(item.eventoId)}</button>`).join('')}`;
  } catch { /* perfis sem acesso à cadeia de compra */ }
}
// Consulta o saldo do processo selecionado.
async function runPurchase(result) {
  const id = screen.querySelector('[name="processo"]').value.trim();
  if (!EVENT_ID_RE.test(id)) { result.innerHTML = `<div class="notice warning" role="alert">${icon('warning')}<p>Informe o identificador do evento de processo de compra.</p></div>`; return; }
  replaceRoute('compras', { processo: id });
  const current = ++ticket; result.innerHTML = loading('Somando empenhos e recebimentos…');
  try {
    const data = await purchaseBalance(id);
    if (current !== ticket || !screen.isConnected) return;
    // Reexibe o saldo do processo sem repetir a consulta.
    rerender = () => { result.innerHTML = purchaseView(id, data); };
    rerender(); focusResult(result);
  } catch (error) { if (current === ticket) result.innerHTML = errorNotice(error, 'Não foi possível consultar o saldo.'); }
}
// Busca o primeiro campo disponível entre as chaves alternativas.
const pick = (source, keys) => { for (const key of keys) if (source?.[key] !== undefined && source[key] !== null) return source[key]; return undefined; };
// Converte a quantidade em número finito ou devolve nulo.
const quantity = value => Number.isFinite(Number(value)) ? Number(value) : null;
// Extrai as linhas de saldo da compra.
function balanceLines(data) {
  const raw = pick(data, ['itens', 'linhas', 'saldos', 'items']) ?? [];
  return (Array.isArray(raw) ? raw : []).map(line => {
    const processo = quantity(pick(line, ['noProcesso', 'quantidadeProcesso', 'processo', 'emProcesso', 'contratado', 'quantidade']));
    const empenhado = quantity(pick(line, ['empenhado', 'quantidadeEmpenhada'])) ?? 0;
    const recebido = quantity(pick(line, ['recebido', 'quantidadeRecebida'])) ?? 0;
    return { medicamentoId: line.medicamentoId, fornecedor: line.fornecedor ?? '', preco: quantity(pick(line, ['precoUnitarioCentavos', 'precoCentavos', 'preco'])),
      requisitado: quantity(pick(line, ['requisitado', 'quantidadeRequisitada'])), processo, empenhado, recebido,
      pendente: quantity(pick(line, ['pendente', 'quantidadePendente', 'aReceber'])) ?? Math.max(0, empenhado - recebido) };
  });
}
// Representa a proporção do saldo em uma barra.
function bar(line) {
  const max = Math.max(1, line.requisitado ?? 0, line.processo ?? 0, line.empenhado, line.recebido);
  // Calcula a largura proporcional do segmento na barra SVG.
  const width = value => Math.round(Math.max(0, value) / max * 1000);
  return `<svg class="balance-bar" viewBox="0 0 1000 14" preserveAspectRatio="none" role="img" aria-label="Recebido ${number(line.recebido)} de ${number(line.empenhado)} empenhados e ${number(line.processo)} no processo"><rect class="bar-background" width="1000" height="14" rx="7"/><rect class="bar-process" width="${width(line.processo ?? 0)}" height="14" rx="7"/><rect class="bar-committed" width="${width(line.empenhado)}" height="14" rx="7"/><rect class="bar-received" width="${width(line.recebido)}" height="14" rx="7"/></svg>`;
}
// Normaliza as referências em registros de evento.
const refList = list => (Array.isArray(list) ? list : []).map(item => typeof item === 'string' ? { eventoId: item } : (eventRecord(item) ?? item)).filter(item => item?.eventoId);
// Exibe os itens e saldos do processo.
function purchaseView(id, data) {
  const lines = balanceLines(data);
  const commitments = refList(pick(data, ['empenhos']));
  const receipts = refList(pick(data, ['recebimentos']));
  // Soma os custos das linhas com preço conhecido para a quantidade escolhida.
  const value = key => lines.reduce((total, line) => total + (line.preco !== null ? line[key] * line.preco : 0), 0);
  const header = `<section class="panel"><div class="panel-header"><div><div class="section-kicker">PROCESSO ${e(pick(data, ['numeroProcesso']) ?? '')}</div><h2 data-result-focus>Saldo de ${e(id)}</h2></div>${pick(data, ['modalidade']) ? `<span class="muted">${e(MODALIDADES.find(([id]) => id === pick(data, ['modalidade']))?.[1] ?? pick(data, ['modalidade']))}</span>` : ''}</div>
    <div class="balance-legend chart-legend"><span><i class="legend-dot received"></i>Recebido</span><span><i class="legend-dot committed"></i>Empenhado</span><span><i class="legend-dot process"></i>No processo</span></div>
    ${lines.length ? `<div class="balance-lines">${lines.map(line => `<article class="balance-line"><div class="balance-title"><strong>${e(medicationName(line.medicamentoId))}</strong><span>Fornecedor <span class="mono">${e(line.fornecedor || '—')}</span>${line.preco !== null ? ' · ' + money(line.preco) + ' por ' + e(medicationUnit(line.medicamentoId, 1)) : ''}</span></div>${bar(line)}<dl class="balance-numbers"><div><dt>Requisitado</dt><dd>${number(line.requisitado)}</dd></div><div><dt>No processo</dt><dd>${number(line.processo)}</dd></div><div><dt>Empenhado</dt><dd>${number(line.empenhado)}</dd></div><div><dt>Recebido</dt><dd>${number(line.recebido)}</dd></div><div class="pending"><dt>Pendente</dt><dd>${number(line.pendente)}</dd></div></dl></article>`).join('')}</div>
      <div class="balance-totals"><div><span>Valor empenhado</span><strong>${money(value('empenhado'))}</strong></div><div><span>Valor recebido</span><strong>${money(value('recebido'))}</strong></div></div>` : softEmpty('Sem itens no saldo', 'A resposta não trouxe linhas por medicamento e fornecedor.')}</section>`;
  // Monta a seção de registros vinculados ao processo.
  const listBlock = (title, list, describe) => `<section class="panel balance-list"><div class="panel-header"><div><h2>${e(title)}</h2></div><span class="count-label">${number(list.length)}</span></div>${list.length ? `<ul class="plain-list">${list.map(item => `<li><button class="link-button mono" data-open-event="${e(item.eventoId)}">${e(item.eventoId)}</button><span>${e(describe(item))}</span></li>`).join('')}</ul>` : '<p class="muted-text padded">Nenhum registro.</p>'}</section>`;
  // Resume o empenho com os dados disponíveis.
  const commitmentText = item => [item.numeroEmpenho ?? privatePart(item)?.nucleo?.numeroEmpenho, item.fornecedor ? 'fornecedor ' + item.fornecedor : '', Array.isArray(item.itens) ? itemsSummary(item.itens, 2) : item.quantidade ? number(item.quantidade) + ' unidades' : '', item.dataEvento ? dateTime(item.dataEvento) : ''].filter(Boolean).join(' · ');
  // Resume o lote e a quantidade recebida.
  const receiptText = item => [item.lote ? 'lote ' + item.lote : '', item.quantidade ? `${number(item.quantidade)} ${medicationUnit(item.medicamentoId, item.quantidade)}` : Array.isArray(item.itens) ? itemsSummary(item.itens, 2) : '', item.empenhoId ? 'do empenho ' + item.empenhoId : '', item.dataEvento ? dateTime(item.dataEvento) : ''].filter(Boolean).join(' · ');
  return header + `<div class="balance-columns">${listBlock('Empenhos', commitments, commitmentText)}${listBlock('Recebimentos', receipts, receiptText)}</div>`;
}
