// Sessão e perfil de demonstração. O token nunca chega ao navegador: a troca pede ao BFF local
// que use outra identidade sintética já configurada no servidor (MEDLOG_UI_PROFILE_SWITCH=1).
import { state, initializeOperations } from './state.js';
import { request, switchProfile, setDeclaredProfile } from './api.js';
import { escape as e, notify } from './components.js';
import { icon } from './icons.js';
import { capabilityList } from './events-model.js';

// Ignora mudanças de sessão até a configuração do perfil.
let onSessionChange = () => {};
// Confere se a sessão permite trocar de perfil.
const switchEnabled = () => state.session?.profileSwitch?.enabled === true;
// Identifica o modo de desenvolvimento com sessão simulada.
export const isFakeMode = () => state.session?.mode === 'fake-development';

/** Linha de contexto exibida no topo de todas as telas: ambiente, dados sintéticos e perfil ativo. */
export function environmentNote() {
  const session = state.session;
  const profile = session ? `<span class="middle-dot">·</span><span class="profile-note">Perfil: <strong>${e(session.label)}</strong>${session.unidade ? ' (' + e(session.unidade) + ')' : ''}</span>` : '';
  const fake = isFakeMode() ? `<span class="fake-chip">${icon('warning')}API falsa de desenvolvimento</span>` : '';
  return `<div class="environment-note">${icon('flask')}<span>Ambiente local <span class="middle-dot">·</span> Dados sintéticos</span>${profile}${fake}</div>`;
}

// Aplica o perfil da sessão à interface e às requisições.
export function applySession(session) {
  state.session = session;
  setDeclaredProfile(switchEnabled() ? session.id : null);
  initializeOperations(session.id);
  renderOperator();
}

// Formata o papel do operador para exibição.
function roleText(session) {
  const list = capabilityList(session);
  return list.length ? list.join(' · ') : 'Sem capacidades de escrita';
}

// Atualiza a identificação do operador na tela.
export function renderOperator() {
  const session = state.session;
  if (!session) return;
  document.querySelector('#operator-label').textContent = session.label;
  document.querySelector('#operator-role').textContent = roleText(session) + (session.unidade ? ' · ' + session.unidade : '');
  document.querySelector('#operator-avatar').textContent = (session.label ?? 'M').charAt(0).toUpperCase();
  const slot = document.querySelector('#profile-switch');
  if (!slot) return;
  if (!switchEnabled()) { slot.hidden = true; slot.innerHTML = ''; return; }
  const profiles = session.profileSwitch.profiles ?? [];
  // Monta a opção de perfil e marca a identidade em uso.
  const option = profile => `<option value="${e(profile.id)}" ${profile.id === session.id ? 'selected' : ''}>${e(profile.label)}${profile.unidade ? ' · ' + e(profile.unidade) : ''}</option>`;
  const regular = profiles.filter(profile => !profile.test);
  const tests = profiles.filter(profile => profile.test);
  slot.hidden = false;
  slot.innerHTML = `<label class="profile-switch-label" for="profile-select">Perfil de demonstração</label><select id="profile-select">${regular.map(option).join('')}${tests.length ? `<optgroup label="Identidades de teste">${tests.map(option).join('')}</optgroup>` : ''}</select><small>Troca local feita pelo servidor. A rede confere as permissões no certificado.</small>`;
}

// Consulta a sessão atual e aplica o perfil recebido.
export async function reloadSession() {
  try { const session = await request('/session'); applySession(session); onSessionChange(session); }
  catch (error) { notify('Não foi possível recarregar a sessão: ' + error.message, 'error'); }
}

// Configura a troca de perfil e a reação a mudanças de sessão em outra aba.
export function initializeProfile(changed) {
  onSessionChange = changed;
  document.querySelector('#profile-switch')?.addEventListener('change', async event => {
    if (event.target.id !== 'profile-select') return;
    const select = event.target; const target = select.value; const previous = state.session?.id;
    select.disabled = true;
    try {
      const session = await switchProfile(target);
      if (session?.id !== target) throw new Error('A sessão retornada não corresponde ao perfil escolhido.');
      applySession(session); onSessionChange(session);
      notify(`Perfil alterado para ${session.label}.`, 'success');
      document.querySelector('#profile-select')?.focus();
    } catch (error) {
      notify('Não foi possível trocar de perfil: ' + error.message, 'error');
      if (select.isConnected) select.value = previous ?? '';
    } finally { const current = document.querySelector('#profile-select'); if (current) current.disabled = false; }
  });
  window.addEventListener('medlog:profile-changed', () => { notify('O perfil ativo mudou em outra aba. A sessão foi recarregada.', 'info'); reloadSession(); });
}
