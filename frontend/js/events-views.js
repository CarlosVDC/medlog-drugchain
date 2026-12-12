// Roteamento das telas de eventos. Ao contrário das telas de cadastro (re-renderizadas por inteiro),
// estas telas têm formulários e resultados próprios: são montadas uma vez por rota e só atualizam partes.
import { mountForm, updateForm } from './events-form.js';
import { mountTimeline, updateTimeline } from './events-timeline.js';
import { mountTrace } from './events-trace.js';
import { mountPosition, mountPatient, mountPurchases, updateQueries } from './events-queries.js';
import { mountVerify } from './events-verify.js';
import { initializeEventDialog } from './events-detail.js';
import { state } from './state.js';
import { route, routeKey, loading } from './events-shared.js';

export const eventViews = [
  ['registrar-evento', 'Registrar evento', 'send'], ['eventos', 'Eventos', 'timeline'], ['rastrear', 'Rastrear', 'trace'],
  ['posicao', 'Posição na data', 'calendar'], ['paciente', 'Paciente', 'person'], ['compras', 'Compras', 'cart'],
  ['verificar', 'Verificar integridade', 'shield'],
];
const mounts = { 'registrar-evento': mountForm, eventos: mountTimeline, rastrear: mountTrace, posicao: mountPosition, paciente: mountPatient, compras: mountPurchases, verificar: mountVerify };
const updates = { 'registrar-evento': updateForm, eventos: updateTimeline, posicao: updateQueries, compras: updateQueries, paciente: updateQueries };
// Verifica se há uma tela de eventos registrada para a rota.
export const isEventView = view => Object.hasOwn(mounts, view);

/** Monta a tela quando a rota (tela + parâmetros + perfil) muda; caso contrário só repassa a atualização do catálogo. */
export function renderEventView(main, view, params) {
  // Sem sessão ainda não se sabe o perfil (capacidades e unidade): aguarda para montar uma única vez.
  if (!state.session) { route.key = ''; main.dataset.eventView = view; main.innerHTML = loading('Carregando a sessão local…'); return; }
  const key = routeKey(view, params);
  if (route.key === key && main.dataset.eventView === view) { updates[view]?.(); return; }
  route.key = key; main.dataset.eventView = view;
  main.innerHTML = '';
  mounts[view](main, params);
}
// Libera os recursos da tela de eventos ao sair.
export function leaveEventView(main) { route.key = ''; delete main.dataset.eventView; }
// Configura a navegação entre as telas de eventos.
export function initializeEventViews() { initializeEventDialog(); }
