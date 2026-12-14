// Tela "Rastrear": ancestrais → evento → descendentes (do empenho ao CPF), a partir de GET /v1/events/:id/trace.
import { traceEvent, listEvents, getEvent } from './api.js';
import { escape as e, number, dateTime } from './components.js';
import { icon } from './icons.js';
import { typeLabel, typeBadge, typeGroup, describeEvent, eventItems, privatePart, eventRecord, errorNotice, EVENT_ID_RE, medicationName, medicationUnit } from './events-model.js';
import { eventHeading, replaceRoute, loading, softEmpty, focusResult } from './events-shared.js';
import { openEventDetail } from './events-detail.js';

let screen = null; let ticket = 0;
// Converte a data do evento em valor numérico para ordenação.
const time = record => { const value = Date.parse(record?.dataEvento ?? ''); return Number.isNaN(value) ? 0 : value; };

// Monta a tela de rastreio e seus controles.
export function mountTrace(main, params) {
  const initial = params.get('evento') ?? '';
  screen = document.createElement('div'); screen.className = 'event-screen';
  screen.innerHTML = eventHeading('Rastrear', 'Escolha um evento e veja de onde ele veio e para onde foi: do pedido de compra até a dispensação ao paciente.')
    + `<section class="panel query-panel"><form id="trace-form" class="query-form" novalidate><label class="form-field grow">Evento de partida<input name="evento" list="trace-suggestions" maxlength="64" required value="${e(initial)}" placeholder="Ex.: identificador de um recebimento" autocomplete="off" spellcheck="false"></label><datalist id="trace-suggestions"></datalist><button class="button primary" type="submit">${icon('trace')}Rastrear</button></form><div class="shortcut-line" id="trace-shortcuts" aria-live="polite"></div></section>
    <div id="trace-result" aria-live="polite"></div>`;
  main.append(screen);
  screen.addEventListener('submit', event => { event.preventDefault(); const id = screen.querySelector('[name="evento"]').value.trim(); run(id); });
  screen.addEventListener('click', event => {
    const open = event.target.closest('[data-open-event]'); if (open) { openEventDetail(open.dataset.openEvent); return; }
    const start = event.target.closest('[data-trace]'); if (start) { screen.querySelector('[name="evento"]').value = start.dataset.trace; run(start.dataset.trace); }
  });
  loadShortcuts();
  if (initial) run(initial);
}

// Carrega atalhos para iniciar um rastreio.
async function loadShortcuts() {
  const target = screen.querySelector('#trace-shortcuts');
  try {
    let list = (await listEvents({ tipo: 'RECEBIMENTO', pageSize: 20 }).catch(() => ({ items: [] })))?.items ?? [];
    let label = 'Partir de um recebimento:';
    if (!list.length) { list = (await listEvents({ pageSize: 30 }))?.items ?? []; label = 'Eventos recentes:'; }
    if (!target.isConnected) return;
    list = list.filter(item => item?.eventoId && !item.oculto);
    screen.querySelector('#trace-suggestions').innerHTML = list.map(item => `<option value="${e(item.eventoId)}">${e(typeLabel(item.tipo))} · ${e(dateTime(item.dataEvento))}</option>`).join('');
    target.innerHTML = list.length ? `<span>${e(label)}</span>${list.slice(-6).map(item => `<button type="button" class="chip" data-trace="${e(item.eventoId)}">${e(typeLabel(item.tipo))} · ${e(item.eventoId)}</button>`).join('')}` : '';
  } catch { if (target.isConnected) target.innerHTML = ''; }
}

// Percorre os vínculos e reúne os registros em uma lista.
function flatten(list) {
  const output = [];
  // Reúne o registro e seus vínculos percorrendo a árvore.
  const walk = node => { if (!node || typeof node !== 'object') return; const record = eventRecord(node) ?? node; output.push(record); for (const key of ['filhos', 'children', 'descendentes', 'ancestrais']) if (Array.isArray(node[key])) node[key].forEach(walk); };
  (Array.isArray(list) ? list : []).forEach(walk);
  const seen = new Set();
  return output.filter(item => item?.eventoId && !seen.has(item.eventoId) && seen.add(item.eventoId));
}

/** Liga cada descendente ao nó que o originou: referência explícita ou consumo de um lote trazido por um recebimento/transferência. */
function buildTree(root, descendants) {
  const nodes = new Map([[root.eventoId, root], ...descendants.map(item => [item.eventoId, item])]);
  const parent = new Map(); const edge = new Map();
  for (const node of descendants) {
    if (node.eventoId === root.eventoId) continue;
    const ref = (node.referencias ?? []).find(id => id !== node.eventoId && nodes.has(id));
    if (ref) { parent.set(node.eventoId, ref); edge.set(node.eventoId, 'cita ' + ref); continue; }
    const items = eventItems(node); const receipts = new Set(items.map(item => item.recebimentoId).filter(Boolean));
    const candidates = [...nodes.values()].filter(candidate => candidate.eventoId !== node.eventoId && candidate.unidade === node.unidade && time(candidate) <= time(node) && (
      (candidate.tipo === 'RECEBIMENTO' && receipts.has(candidate.eventoId)) ||
      (candidate.tipo === 'TRANSFERENCIA_CONFIRMACAO' && eventItems(candidate).some(item => receipts.has(item.recebimentoId)))));
    const source = candidates.sort((a, b) => time(b) - time(a))[0];
    const sourceReceipts = source ? new Set(source.tipo === 'RECEBIMENTO' ? [source.eventoId] : eventItems(source).map(item => item.recebimentoId)) : null;
    const lots = [...new Set(items.filter(item => !sourceReceipts || sourceReceipts.has(item.recebimentoId)).map(item => item.lote).filter(Boolean))];
    if (source) { parent.set(node.eventoId, source.eventoId); edge.set(node.eventoId, `consome ${lots.length ? 'lote ' + lots.join(', ') : 'estoque'} ${source.tipo === 'RECEBIMENTO' ? 'do recebimento' : 'chegado na transferência'}`); }
    else { parent.set(node.eventoId, root.eventoId); edge.set(node.eventoId, lots.length ? 'consome lote ' + lots.join(', ') : 'ligado ao evento rastreado'); }
  }
  // Proteção contra ciclos: um nó cujo caminho não chega à raiz passa a pender da raiz.
  for (const id of parent.keys()) {
    const visited = new Set([id]); let cursor = parent.get(id);
    while (cursor && cursor !== root.eventoId) { if (visited.has(cursor)) { parent.set(id, root.eventoId); break; } visited.add(cursor); cursor = parent.get(cursor); }
  }
  const children = new Map();
  for (const [child, father] of parent) { if (!children.has(father)) children.set(father, []); children.get(father).push(nodes.get(child)); }
  for (const list of children.values()) list.sort((a, b) => time(a) - time(b));
  return { children, edge };
}

// Exibe os dados de um nó do rastreio.
function nodeCard(record, { edge = '', focus = false, cpfs } = {}) {
  if (record.oculto) return `<div class="trace-node hidden-node"><div class="trace-node-head">${typeBadge(record.tipo)}<span class="mono">${e(record.eventoId)}</span></div><p class="trace-summary">${icon('lock')}Evento de compra oculto para este perfil.</p></div>`;
  const cpf = cpfs?.get(record.eventoId) ?? privatePart(record)?.nucleo?.cpf;
  return `<div class="trace-node group-${e(typeGroup(record.tipo))} ${focus ? 'focus-node' : ''}">
    ${edge ? `<span class="trace-edge">${icon('link')}${e(edge)}</span>` : ''}
    <div class="trace-node-head">${typeBadge(record.tipo)}<button class="link-button mono" data-open-event="${e(record.eventoId)}" aria-label="Detalhes de ${e(record.eventoId)}">${e(record.eventoId)}</button>${focus ? '<span class="focus-tag">Evento rastreado</span>' : ''}</div>
    <p class="trace-summary">${e(describeEvent(record))}</p>
    <div class="trace-meta" data-node="${e(record.eventoId)}"><span>${icon('calendar')}${e(dateTime(record.dataEvento))}</span><span>${icon('units')}${e(record.unidade ?? '—')}</span>${cpf ? `<a class="patient-chip" href="#paciente?cpf=${encodeURIComponent(cpf)}">${icon('person')}${e(cpf)}</a>` : ''}</div>
  </div>`;
}
// Monta recursivamente um ramo do rastreio.
function subtree(record, tree, cpfs, depth = 0) {
  const list = tree.children.get(record.eventoId) ?? [];
  if (!list.length || depth > 60) return '';
  return `<ul class="trace-tree">${list.map(child => `<li>${nodeCard(child, { edge: tree.edge.get(child.eventoId), cpfs })}${subtree(child, tree, cpfs, depth + 1)}</li>`).join('')}</ul>`;
}

// Consulta a origem e os vínculos do evento selecionado.
async function run(id) {
  const result = screen.querySelector('#trace-result');
  if (!EVENT_ID_RE.test(id)) { result.innerHTML = `<div class="notice warning" role="alert">${icon('warning')}<p>Informe um identificador de evento válido (3 a 64 caracteres minúsculos).</p></div>`; return; }
  replaceRoute('rastrear', { evento: id });
  const current = ++ticket;
  result.innerHTML = loading('Rastreando as ligações entre eventos… pode levar até um minuto.');
  let data;
  try { data = await traceEvent(id); } catch (error) { if (current === ticket) result.innerHTML = errorNotice(error, 'Não foi possível rastrear o evento.'); return; }
  if (current !== ticket || !screen.isConnected) return;
  const root = eventRecord(data?.evento) ?? eventRecord(data);
  if (!root) { result.innerHTML = softEmpty('Rastreio vazio', 'A resposta não trouxe o evento de partida.'); return; }
  // A API lista os ancestrais do mais próximo ao mais distante; invertidos, os sem data (ocultos) ficam do mais antigo ao mais recente.
  const ancestors = flatten(data.ancestrais).filter(item => item.eventoId !== root.eventoId).reverse().sort((a, b) => time(a) - time(b));
  const descendants = flatten(data.descendentes).filter(item => item.eventoId !== root.eventoId);
  const tree = buildTree(root, descendants);
  const cpfs = new Map();
  // Atualiza a árvore e os totais de dispensação da cadeia selecionada.
  const draw = () => {
    const dispensations = descendants.filter(item => item.tipo === 'DISPENSACAO');
    // Conta só as unidades vindas dos recebimentos desta cadeia: uma dispensação pode misturar lotes (FEFO).
    const receipts = new Set([root, ...descendants].filter(item => item.tipo === 'RECEBIMENTO').map(item => item.eventoId));
    if (!receipts.size && root.tipo !== 'DISPENSACAO') for (const item of eventItems(root)) if (item.recebimentoId) receipts.add(item.recebimentoId);
    const dispensed = dispensations.flatMap(eventItems).filter(item => !receipts.size || !item.recebimentoId || receipts.has(item.recebimentoId));
    const byMedication = new Map(); for (const item of dispensed) byMedication.set(item.medicamentoId, (byMedication.get(item.medicamentoId) ?? 0) + Number(item.quantidade || 0));
    const patients = new Set([...cpfs.values()]);
    const medicationText = byMedication.size ? ' · ' + [...byMedication].map(([med, qty]) => `${number(qty)} ${medicationUnit(med, qty)} de ${medicationName(med)}`).join(', ') : '';
    result.innerHTML = `<section class="trace-summary-strip metrics-strip" aria-label="Resumo do rastreio">
        <div class="metric"><span class="metric-label">${icon('history')}Antes do evento</span><strong>${number(ancestors.length)}</strong><span class="metric-detail">${ancestors.length === 1 ? 'evento de origem' : 'eventos de origem'}</span></div>
        <div class="metric"><span class="metric-label">${icon('trace')}Depois do evento</span><strong>${number(descendants.length)}</strong><span class="metric-detail">${descendants.length === 1 ? 'evento ligado' : 'eventos ligados'}</span></div>
        <div class="metric"><span class="metric-label">${icon('person')}Dispensações alcançadas</span><strong>${number(dispensations.length)}</strong><span class="metric-detail" id="trace-patients" data-extra="${e(medicationText)}">${!dispensations.length ? 'Nenhuma dispensação ligada a este evento' : patients.size ? `${number(patients.size)} ${patients.size === 1 ? 'CPF sintético' : 'CPFs sintéticos'}` : 'CPF visível só na parte privada'}${e(medicationText)}</span></div>
      </section>
      <section class="panel trace-panel" aria-labelledby="trace-title"><div class="panel-header"><div><div class="section-kicker">CAMINHO COMPLETO</div><h2 id="trace-title" data-result-focus>Origem, evento e destino</h2></div><span class="muted">Limite de 500 eventos por rastreio</span></div>
        <div class="trace-body">
          <div class="trace-column"><h3 class="trace-heading">${icon('history')}De onde veio</h3>${ancestors.length ? `<ol class="trace-chain">${ancestors.map(item => `<li>${nodeCard(item, { cpfs })}</li>`).join('')}</ol>` : '<p class="muted-text">Nenhum evento anterior: este é o início da cadeia (ou os anteriores estão ocultos para este perfil).</p>'}</div>
          <div class="trace-focus">${nodeCard(root, { focus: true, cpfs })}</div>
          <div class="trace-column"><h3 class="trace-heading">${icon('trace')}Para onde foi</h3>${descendants.length ? subtree(root, tree, cpfs) : '<p class="muted-text">Nenhum evento posterior ligado a este.</p>'}</div>
        </div>
      </section>`;
  };
  draw();
  focusResult(result);
  // CPF fica só na coleção privada: busca o detalhe das dispensações que o perfil pode ler.
  const pending = descendants.filter(item => item.tipo === 'DISPENSACAO' && !privatePart(item)).slice(0, 30);
  for (const item of descendants) { const cpf = privatePart(item)?.nucleo?.cpf; if (cpf) cpfs.set(item.eventoId, cpf); }
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
    while (cursor < pending.length) { const item = pending[cursor++]; try { const detail = await getEvent(item.eventoId); const cpf = privatePart(detail)?.nucleo?.cpf; if (cpf) cpfs.set(item.eventoId, cpf); } catch { /* sem acesso à coleção */ } }
  }));
  if (current !== ticket || !screen.isConnected || !cpfs.size) return;
  // Atualiza só os nós e o resumo, sem redesenhar (preserva foco e rolagem).
  for (const [eventoId, cpf] of cpfs) {
    for (const meta of result.querySelectorAll('.trace-meta')) {
      if (meta.dataset.node !== eventoId || meta.querySelector('.patient-chip')) continue;
      meta.insertAdjacentHTML('beforeend', `<a class="patient-chip" href="#paciente?cpf=${encodeURIComponent(cpf)}">${icon('person')}${e(cpf)}</a>`);
    }
  }
  const patients = new Set(cpfs.values());
  const summary = result.querySelector('#trace-patients');
  if (summary) summary.textContent = `${number(patients.size)} ${patients.size === 1 ? 'CPF sintético' : 'CPFs sintéticos'}${summary.dataset.extra ?? ''}`;
}
