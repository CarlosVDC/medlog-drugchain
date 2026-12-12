// Utilidades compartilhadas pelas telas de eventos (cabeçalho, rota, seletores e estados de carga).
import { state } from './state.js';
import { escape as e } from './components.js';
import { icon } from './icons.js';
import { environmentNote } from './profile.js';

export const route = { key: '' };
// Identifica a tela pela rota, pelos parâmetros e pela sessão.
export const routeKey = (view, params) => view + '?' + new URLSearchParams(params).toString() + '#' + (state.session?.id ?? '');
/** Atualiza o endereço sem remontar a tela (ex.: depois de uma consulta feita pelo formulário). */
export function replaceRoute(view, params) {
  const text = new URLSearchParams(params).toString();
  history.replaceState(null, '', '#' + view + (text ? '?' + text : ''));
  state.params = new URLSearchParams(text);
  route.key = routeKey(view, state.params);
}

// Monta o cabeçalho da tela de eventos.
export function eventHeading(title, description, actions = '') {
  return `${environmentNote()}<div class="page-heading"><div><div class="eyebrow">RASTREABILIDADE DE EVENTOS</div><h1>${e(title)}</h1><p>${e(description)}</p></div>${actions ? `<div class="heading-actions">${actions}</div>` : ''}</div>`;
}
// Monta o indicador de consulta em andamento.
export const loading = (text = 'Consultando os registros da rede…') => `<div class="loading-state" role="status"><span class="spinner"></span>${e(text)}</div>`;
// Exibe um aviso compacto de resultado vazio.
export const softEmpty = (title, text) => `<div class="empty-state compact"><span class="empty-icon">${icon('empty')}</span><h3>${e(title)}</h3><p>${e(text)}</p></div>`;

// Combina nome, concentração e forma farmacêutica na opção.
const medicationOptionLabel = m => `${m.name} · ${m.strength} · ${m.dosageForm}`;
// Gera as opções do seletor de medicamentos.
export function medicationOptions(selected = '', emptyLabel = 'Selecione o medicamento') {
  if (!state.medications.length) return `<option value="">${state.loaded ? 'Nenhum medicamento cadastrado' : 'Carregando catálogo…'}</option>`;
  return `<option value="">${e(emptyLabel)}</option>` + state.medications.map(m => `<option value="${e(m.id)}" ${m.id === selected ? 'selected' : ''}>${e(medicationOptionLabel(m))}</option>`).join('');
}
// Gera as opções do seletor de unidades.
export function unitOptions(selected = '', emptyLabel = 'Selecione a unidade', exclude = '') {
  if (!state.units.length) return `<option value="">${state.loaded ? 'Nenhuma unidade cadastrada' : 'Carregando unidades…'}</option>`;
  return `<option value="">${e(emptyLabel)}</option>` + state.units.filter(unit => unit.id !== exclude).map(unit => `<option value="${e(unit.id)}" ${unit.id === selected ? 'selected' : ''}>${e(unit.id)} · ${e(unit.name)}</option>`).join('');
}
/** Recarrega as opções de selects já montados sem perder a escolha atual (catálogo chegou depois). */
export function refreshSelects(root) {
  for (const select of root.querySelectorAll('select[data-medication-options]')) { const value = select.value; select.innerHTML = medicationOptions(value, select.dataset.medicationOptions || undefined); }
  for (const select of root.querySelectorAll('select[data-unit-options]')) { const value = select.value; select.innerHTML = unitOptions(value, select.dataset.unitOptions || undefined, select.dataset.exclude ?? ''); }
}
// Direciona o foco ao resultado da consulta.
export function focusResult(container) {
  const target = container.querySelector('[data-result-focus]');
  if (target) { target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: false }); }
}
