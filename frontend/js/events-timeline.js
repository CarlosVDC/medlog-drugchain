// Tela "Eventos": linha do tempo com os filtros de GET /v1/events e detalhe com correções ligadas.
import { state } from './state.js';
import { listEvents } from './api.js';
import { escape as e, number } from './components.js';
import { icon } from './icons.js';
import { TYPE_IDS, typeLabel, typeBadge, typeGroup, describeEvent, authorName, dayLabel, timeOnly, toRfc3339, toLocalInput, errorNotice, canSeePurchases } from './events-model.js';
import { eventHeading, medicationOptions, unitOptions, refreshSelects, replaceRoute, softEmpty, loading } from './events-shared.js';
import { openEventDetail } from './events-detail.js';

const FILTERS = ['tipo', 'unidade', 'medicamentoId', 'lote', 'recebimentoId', 'referencia', 'de', 'ate'];
const PAGE = 20;
let screen = null; let filters = {}; let items = []; let bookmark = ''; let more = false; let ticket = 0;

// Prepara o instante para o campo de hora local.
const localValue = raw => { if (!raw) return ''; if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(raw)) return raw; const date = new Date(raw); return Number.isNaN(date.getTime()) ? '' : toLocalInput(date); };
// Exibe a contagem de filtros ativos.
const filterCount = () => { const total = Object.keys(filters).length; return total ? `${total} ${total === 1 ? 'ativo' : 'ativos'}` : 'nenhum ativo'; };
// Converte o horário para RFC 3339 se ainda não houver fuso.
const apiTime = raw => /[zZ]|[+-]\d{2}:\d{2}$/.test(raw) ? raw : toRfc3339(raw);

// Monta os filtros e a lista cronológica de eventos.
export function mountTimeline(main, params) {
  filters = Object.fromEntries(FILTERS.map(key => [key, params.get(key) ?? '']).filter(([, value]) => value));
  screen = document.createElement('div'); screen.className = 'event-screen';
  screen.innerHTML = eventHeading('Eventos', 'Linha do tempo dos fatos enviados pelos sistemas de origem, em ordem cronológica, com autor assinado e ligações entre eventos.', `<a class="button primary" href="#registrar-evento">${icon('plus')}Registrar evento</a>`)
    + `<section class="panel filter-panel"><details class="filter-details" ${matchMedia('(max-width:720px)').matches ? '' : 'open'}><summary>${icon('filter')}<span>Filtros</span><span class="filter-count">${filterCount()}</span></summary><form id="timeline-filters" class="filter-form" novalidate>
      <label class="form-field">Tipo<select name="tipo"><option value="">Todos os tipos</option>${TYPE_IDS.map(id => `<option value="${id}" ${filters.tipo === id ? 'selected' : ''}>${e(typeLabel(id))}</option>`).join('')}</select></label>
      <label class="form-field">Unidade<select name="unidade" data-unit-options="Todas as unidades">${unitOptions(filters.unidade ?? '', 'Todas as unidades')}</select></label>
      <label class="form-field">Medicamento<select name="medicamentoId" data-medication-options="Todos os medicamentos">${medicationOptions(filters.medicamentoId ?? '', 'Todos os medicamentos')}</select></label>
      <label class="form-field">Lote<input name="lote" maxlength="64" value="${e(filters.lote ?? '')}" placeholder="Ex.: L-A1" autocomplete="off"></label>
      <label class="form-field">Recebimento de origem<input name="recebimentoId" maxlength="64" value="${e(filters.recebimentoId ?? '')}" placeholder="Identificador do recebimento" autocomplete="off" spellcheck="false"></label>
      <label class="form-field">Cita o evento<input name="referencia" maxlength="64" value="${e(filters.referencia ?? '')}" placeholder="Identificador referenciado" autocomplete="off" spellcheck="false"></label>
      <label class="form-field">De<input type="datetime-local" name="de" value="${e(localValue(filters.de))}"></label>
      <label class="form-field">Até<input type="datetime-local" name="ate" value="${e(localValue(filters.ate))}"></label>
      <div class="filter-actions"><button type="submit" class="button primary">${icon('filter')}Filtrar</button><button type="button" class="button secondary" data-action="clear">Limpar</button></div>
    </form></details></section>
    ${canSeePurchases() ? '' : `<div class="notice subtle">${icon('lock')}<p>Eventos da cadeia de compra só aparecem para perfis de compra, aprovação ou financeiro. Este perfil vê os movimentos de estoque e dispensação.</p></div>`}
    <section class="panel timeline-panel" aria-labelledby="timeline-title"><div class="panel-header"><div><div class="section-kicker">LINHA DO TEMPO</div><h2 id="timeline-title">Fatos registrados</h2></div><span class="muted" id="timeline-count" aria-live="polite"></span></div><div id="timeline-body"></div></section>`;
  main.append(screen);
  screen.addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
  screen.addEventListener('click', event => {
    const open = event.target.closest('[data-open-event]'); if (open) { openEventDetail(open.dataset.openEvent); return; }
    const button = event.target.closest('button[data-action]'); if (!button) return;
    if (button.dataset.action === 'clear') { screen.querySelector('#timeline-filters').reset(); for (const field of screen.querySelectorAll('#timeline-filters input')) field.value = ''; for (const field of screen.querySelectorAll('#timeline-filters select')) field.value = ''; applyFilters(); }
    if (button.dataset.action === 'more') load(true);
  });
  load(false);
  const focus = params.get('evento');
  if (focus) openEventDetail(focus);
}
// Sincroniza a linha do tempo com o estado atual.
export function updateTimeline() { if (!screen?.isConnected) return; refreshSelects(screen); renderList(); }

// Aplica os filtros e reinicia a paginação.
function applyFilters() {
  const form = screen.querySelector('#timeline-filters');
  filters = {};
  for (const key of FILTERS) { const value = form.elements[key].value.trim(); if (value) filters[key] = value; }
  replaceRoute('eventos', filters);
  screen.querySelector('.filter-count').textContent = filterCount();
  load(false);
}
// Busca uma página e descarta respostas desatualizadas.
async function load(append) {
  const current = ++ticket;
  const body = screen.querySelector('#timeline-body');
  if (!append) { items = []; bookmark = ''; more = false; body.innerHTML = loading(); }
  else screen.querySelector('[data-action="more"]')?.setAttribute('disabled', '');
  const query = { ...filters, pageSize: PAGE };
  if (query.de) query.de = apiTime(query.de);
  if (query.ate) query.ate = apiTime(query.ate);
  if (append && bookmark) query.bookmark = bookmark;
  try {
    const result = await listEvents(query);
    if (current !== ticket || !screen.isConnected) return;
    const page = Array.isArray(result?.items) ? result.items.filter(item => item && item.eventoId) : [];
    const known = new Set(items.map(item => item.eventoId));
    items.push(...page.filter(item => !known.has(item.eventoId)));
    bookmark = typeof result?.bookmark === 'string' ? result.bookmark : '';
    more = Boolean(bookmark) && page.length >= PAGE;
    renderList();
  } catch (error) {
    if (current !== ticket || !screen.isConnected) return;
    body.innerHTML = errorNotice(error, 'Não foi possível consultar os eventos.');
  }
}
// Apresenta os eventos carregados na linha do tempo.
function renderList() {
  const body = screen.querySelector('#timeline-body');
  if (!body) return;
  screen.querySelector('#timeline-count').textContent = items.length ? `${number(items.length)} ${items.length === 1 ? 'evento' : 'eventos'}${more ? ' carregados' : ''}` : '';
  if (!items.length) { if (!body.querySelector('.loading-state')) body.innerHTML = softEmpty('Nenhum evento encontrado', Object.keys(filters).length ? 'Ajuste ou limpe os filtros para ampliar a busca.' : 'Os eventos registrados pelos sistemas de origem aparecerão aqui.'); return; }
  const days = new Map();
  for (const item of items) { const key = dayLabel(item.dataEvento); if (!days.has(key)) days.set(key, []); days.get(key).push(item); }
  body.innerHTML = `<div class="timeline">${[...days].map(([day, list]) => `<section class="timeline-day" aria-label="${e(day)}"><h3 class="timeline-date">${e(day)}</h3><ol class="timeline-list">${list.map(timelineItem).join('')}</ol></section>`).join('')}</div>${more ? `<div class="load-more"><button class="button secondary" data-action="more">${icon('refresh')}Carregar mais eventos</button></div>` : ''}`;
}
// Monta o resumo de um evento na lista.
function timelineItem(record) {
  const refs = Array.isArray(record.referencias) ? record.referencias : [];
  if (record.oculto) return `<li class="timeline-item group-oculto"><span class="timeline-dot" aria-hidden="true"></span><article class="timeline-card"><div class="timeline-head">${typeBadge(record.tipo)}<span class="muted">Evento oculto para este perfil</span></div></article></li>`;
  return `<li class="timeline-item group-${e(typeGroup(record.tipo))}"><span class="timeline-dot" aria-hidden="true"></span><article class="timeline-card">
    <div class="timeline-head">${typeBadge(record.tipo)}<time datetime="${e(record.dataEvento)}">${e(timeOnly(record.dataEvento))}</time><span class="unit-chip">${icon('units')}${e(record.unidade ?? '—')}</span></div>
    <p class="timeline-summary">${e(describeEvent(record))}</p>
    <div class="timeline-meta"><span class="id-tag">${e(record.eventoId)}</span><span>${icon('shield')}${e(authorName(record.author ?? record.autor))}</span>${record.sistemaOrigem ? `<span>${icon('send')}${e(record.sistemaOrigem)}</span>` : ''}</div>
    ${refs.length ? `<div class="chip-line small"><span>Cita:</span>${refs.map(id => `<button class="chip" data-open-event="${e(id)}">${e(id)}</button>`).join('')}</div>` : ''}
    <div class="timeline-actions"><button class="button small secondary" data-open-event="${e(record.eventoId)}" aria-label="Detalhes de ${e(record.eventoId)}">Detalhes</button><a class="button small secondary" href="#rastrear?evento=${encodeURIComponent(record.eventoId)}" aria-label="Rastrear ${e(record.eventoId)}">${icon('trace')}Rastrear</a></div>
  </article></li>`;
}
