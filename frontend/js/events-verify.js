// Tela "Verificar integridade": cola o JSON recebido de um sistema de origem e confere com o hash gravado na rede.
import { verifyEvent, getEvent, listEvents } from './api.js';
import { escape as e, dateTime, notify } from './components.js';
import { icon } from './icons.js';
import { canonical, sha256Hex, privatePart, authorName, fullDateTime, errorNotice, describeError, EVENT_ID_RE, typeLabel } from './events-model.js';
import { eventHeading, replaceRoute, loading, focusResult } from './events-shared.js';

let screen = null; let ticket = 0;

// Monta a tela de verificação de integridade.
export function mountVerify(main, params) {
  const eventoId = params.get('evento') ?? '';
  screen = document.createElement('div'); screen.className = 'event-screen';
  screen.innerHTML = eventHeading('Verificar integridade', 'Cole o JSON que o sistema de origem enviou. A API recalcula o hash e compara com o valor gravado na rede: qualquer alteração, por menor que seja, muda o resultado.')
    + `<div class="verify-layout"><section class="panel verify-form-panel" aria-labelledby="verify-form-title"><form id="verify-form" class="verify-form" novalidate>
        <h2 id="verify-form-title" class="sr-only">Dados para verificação</h2>
        <label class="form-field">Evento<input name="evento" list="verify-suggestions" maxlength="64" required value="${e(eventoId)}" placeholder="Identificador do evento" autocomplete="off" spellcheck="false"></label><datalist id="verify-suggestions"></datalist>
        <label class="form-field">Payload recebido (JSON)<textarea name="payload" rows="12" spellcheck="false" required placeholder='{ "posologia": "8/8h" }' aria-describedby="verify-json-status"></textarea></label>
        <div class="payload-tools"><span class="payload-status" id="verify-json-status" aria-live="polite"></span><span class="payload-buttons"><button type="button" class="button small secondary" data-action="load-original">${icon('link')}Usar o payload registrado</button><button type="button" class="button small secondary" data-action="tamper">${icon('warning')}Simular adulteração</button></span></div>
        <details class="technical-details"><summary>Conferir também o núcleo (opcional)</summary><label class="form-field">Núcleo (JSON)<textarea name="nucleo" rows="6" spellcheck="false" placeholder='{ "cpf": "SYNTHETIC-CPF-0002", "itens": [ … ] }'></textarea></label></details>
        <div class="verify-actions"><button class="button primary large" type="submit">${icon('shield')}Verificar</button></div>
      </form></section>
      <section class="verify-result" id="verify-result" aria-live="polite">${explainer()}</section></div>`;
  main.append(screen);
  screen.addEventListener('submit', event => { event.preventDefault(); run(); });
  screen.addEventListener('input', event => { if (event.target.name === 'payload') status(); });
  screen.addEventListener('click', async event => {
    const button = event.target.closest('button[data-action]'); if (!button) return;
    if (button.dataset.action === 'load-original') await loadOriginal(button);
    if (button.dataset.action === 'tamper') tamper();
  });
  suggestions();
  if (eventoId) loadOriginal(null, true);
}
// Explica como conferir o conteúdo contra o registro.
function explainer() {
  return `<div class="panel verify-explainer"><div class="section-kicker">COMO FUNCIONA</div><h2>Um hash é uma impressão digital do JSON</h2><ol class="steps-list"><li><strong>Forma canônica.</strong> O JSON é reescrito com as chaves em ordem e sem espaços (RFC 8785), para que o mesmo conteúdo gere sempre os mesmos bytes.</li><li><strong>SHA-256.</strong> Desses bytes sai um código de 64 caracteres. Mudar uma vírgula ou um número muda o código inteiro.</li><li><strong>Comparação.</strong> O código calculado agora é comparado com o gravado na rede quando o evento foi registrado.</li></ol><p class="muted-text">Nada é gravado durante a verificação.</p></div>`;
}
// Prepara sugestões de eventos para verificação.
async function suggestions() {
  try {
    const list = ((await listEvents({ pageSize: 50 }))?.items ?? []).filter(item => item?.eventoId && !item.oculto);
    if (screen?.isConnected) screen.querySelector('#verify-suggestions').innerHTML = list.map(item => `<option value="${e(item.eventoId)}">${e(typeLabel(item.tipo))} · ${e(dateTime(item.dataEvento))}</option>`).join('');
  } catch { /* sugestões são opcionais */ }
}
// Distingue campo vazio, JSON inválido e conteúdo válido.
function parsed(name) {
  const text = screen.querySelector(`[name="${name}"]`).value.trim();
  if (!text) return { empty: true };
  try { const value = JSON.parse(text); if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'Precisa ser um objeto JSON ({ … }).' }; return { value }; }
  catch (error) { return { error: 'JSON inválido: ' + error.message }; }
}
// Indica se o conteúdo informado é JSON válido.
function status() {
  const target = screen.querySelector('#verify-json-status'); const result = parsed('payload');
  target.className = 'payload-status ' + (result.error ? 'invalid' : result.value ? 'valid' : '');
  target.textContent = result.error ?? (result.value ? 'JSON válido' : '');
}
// Busca o conteúdo original para preencher a verificação.
async function loadOriginal(button, silent = false) {
  const id = screen.querySelector('[name="evento"]').value.trim();
  if (!EVENT_ID_RE.test(id)) { if (!silent) notify('Informe primeiro o identificador do evento.', 'info'); return; }
  if (button) button.disabled = true;
  try {
    const record = await getEvent(id);
    const part = privatePart(record);
    if (!part?.payloadText) { if (!silent) notify('A parte privada deste evento não está disponível para o perfil atual. Cole o JSON recebido do sistema de origem.', 'info'); return; }
    const area = screen.querySelector('[name="payload"]');
    try { area.value = JSON.stringify(JSON.parse(part.payloadText), null, 2); } catch { area.value = part.payloadText; }
    status();
    if (!silent) notify('Payload registrado carregado. Verifique-o ou altere algo para ver a diferença.');
  } catch (error) { if (!silent) notify(describeError(error).title + ': ' + error.message, 'error'); }
  finally { if (button?.isConnected) button.disabled = false; }
}
/** Muda um único valor do JSON, para mostrar que a menor alteração quebra a conferência. */
function tamper() {
  const area = screen.querySelector('[name="payload"]'); const result = parsed('payload');
  if (!result.value) { notify('Carregue ou cole um JSON válido antes de simular a adulteração.', 'info'); return; }
  const value = result.value; let changed = '';
  // Altera o primeiro texto ou número encontrado e guarda o caminho do campo.
  const visit = (object, path) => {
    for (const key of Object.keys(object)) {
      const current = object[key];
      if (typeof current === 'string') { object[key] = current === '6/6h' ? '8/8h' : current === '8/8h' ? '6/6h' : current + ' '; changed = path + key; return true; }
      if (typeof current === 'number') { object[key] = current + 1; changed = path + key; return true; }
      if (current && typeof current === 'object' && !Array.isArray(current) && visit(current, path + key + '.')) return true;
    }
    return false;
  };
  if (!visit(value, '')) { value.adulterado = true; changed = 'adulterado'; }
  area.value = JSON.stringify(value, null, 2); status();
  notify(`Campo "${changed}" alterado. Agora verifique para ver o resultado.`, 'info');
}
// Exibe um resumo criptográfico para conferência.
function hashRow(label, value, ok, note = '') {
  return `<div class="hash-row ${ok === true ? 'match' : ok === false ? 'mismatch' : ''}"><dt>${e(label)}${note ? `<small>${e(note)}</small>` : ''}</dt><dd class="mono">${e(value ?? '—')}</dd></div>`;
}
// Apresenta a comparação dos hashes calculados e registrados.
function comparisonBlock(title, data, local) {
  if (!data || typeof data !== 'object') return '';
  const confere = typeof data.confere === 'boolean' ? data.confere : data.esperado && data.calculado ? data.esperado === data.calculado : null;
  return `<div class="hash-compare"><h3>${e(title)} ${confere === null ? '' : confere ? `<span class="badge status-valid">${icon('check')} Confere</span>` : `<span class="badge status-invalid">${icon('warning')} Não confere</span>`}</h3><dl>${hashRow('Gravado na rede', data.esperado, confere)}${hashRow('Calculado pela API agora', data.calculado, confere)}${local ? hashRow('Calculado neste navegador', local, local === data.esperado, 'cálculo independente') : ''}</dl></div>`;
}
// Executa a verificação e exibe as divergências.
async function run() {
  const result = screen.querySelector('#verify-result');
  const id = screen.querySelector('[name="evento"]').value.trim();
  const payload = parsed('payload'); const nucleo = parsed('nucleo');
  const problems = [];
  if (!EVENT_ID_RE.test(id)) problems.push('Informe um identificador de evento válido.');
  if (!payload.value) problems.push(payload.error ?? 'Cole o payload em JSON.');
  if (nucleo.error) problems.push('Núcleo: ' + nucleo.error);
  if (problems.length) { result.innerHTML = `<div class="notice warning" role="alert">${icon('warning')}<div><strong>Revise antes de verificar</strong><ul>${problems.map(item => `<li>${e(item)}</li>`).join('')}</ul></div></div>`; return; }
  replaceRoute('verificar', { evento: id });
  const body = { payload: payload.value, ...(nucleo.value ? { nucleo: nucleo.value } : {}) };
  const current = ++ticket; result.innerHTML = loading('Calculando e comparando os hashes…');
  try {
    const [data, localPayload, localNucleo] = await Promise.all([verifyEvent(id, body), sha256Hex(canonical(body.payload)).catch(() => null), body.nucleo ? sha256Hex(canonical(body.nucleo)).catch(() => null) : null]);
    if (current !== ticket || !screen.isConnected) return;
    const payloadOk = typeof data?.payloadHash?.confere === 'boolean' ? data.payloadHash.confere : data?.payloadHash?.esperado === data?.payloadHash?.calculado;
    const nucleoOk = data?.nucleoHash ? (typeof data.nucleoHash.confere === 'boolean' ? data.nucleoHash.confere : data.nucleoHash.esperado === data.nucleoHash.calculado) : true;
    const ok = payloadOk && nucleoOk;
    result.innerHTML = `<div class="panel verdict ${ok ? 'verdict-ok' : 'verdict-bad'}"><span class="verdict-symbol">${icon(ok ? 'check' : 'x')}</span><div><div class="section-kicker">RESULTADO</div><h2 data-result-focus>${ok ? 'Confere' : 'Não confere'}</h2><p>${ok ? 'O JSON informado é idêntico, byte a byte na forma canônica, ao que foi registrado na rede.' : 'O JSON informado é diferente do registrado. Ele foi alterado depois do registro, ou não é o mesmo documento.'}</p></div></div>
      <div class="panel verify-details">${comparisonBlock('Payload', data?.payloadHash, localPayload)}${comparisonBlock('Núcleo', data?.nucleoHash, localNucleo)}
        <dl class="detail-grid verify-meta"><div class="detail-item"><dt>Evento</dt><dd class="mono"><a class="text-link" href="#eventos?evento=${encodeURIComponent(data?.eventoId ?? id)}">${e(data?.eventoId ?? id)}</a></dd></div>${meta('Transação', data?.transactionId, true)}${meta('Gravado no ledger em', fullDateTime(data?.recordedAt))}${meta('Autor assinado', authorName(data?.autor ?? data?.author))}${data?.blockNumber !== undefined && data?.blockNumber !== null ? meta('Bloco', String(data.blockNumber)) : ''}</dl>
        <p class="hash-note">${icon('info')}Qualquer pessoa pode refazer este cálculo com uma biblioteca JCS (RFC 8785) e SHA-256, sem depender do MedLog.</p></div>`;
    focusResult(result);
  } catch (error) { if (current === ticket) result.innerHTML = errorNotice(error, 'Não foi possível verificar.'); }
}
// Monta um campo de detalhe com opção de fonte monoespaçada.
const meta = (label, value, mono = false) => `<div class="detail-item"><dt>${e(label)}</dt><dd class="${mono ? 'mono' : ''}">${e(value || '—')}</dd></div>`;
