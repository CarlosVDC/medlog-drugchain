export class ApiError extends Error {
  // Guarda os detalhes da falha da API.
  constructor(message, status = 0, code = 'NETWORK_ERROR') { super(message); this.status = status; this.code = code; }
}
// Perfil que esta aba acredita estar usando. Só é enviado quando o BFF permite trocar de perfil;
// o BFF confere o valor e nunca o repassa à API.
let declaredProfile = null;
// Define o perfil informado nas próximas chamadas.
export function setDeclaredProfile(profileId) { declaredProfile = profileId || null; }
// Envia a requisição com o perfil atual e trata a resposta.
export async function request(path, options = {}) {
  let response;
  const headers = { Accept: 'application/json', ...(declaredProfile ? { 'X-MedLog-Profile': declaredProfile } : {}), ...options.headers };
  try { response = await fetch('/ui-api' + path, { cache: 'no-store', credentials: 'same-origin', ...options, headers }); }
  catch { throw new ApiError('Não foi possível conectar ao serviço. Verifique a conexão e consulte novamente.'); }
  let body;
  try { body = await response.json(); }
  catch { throw new ApiError('O serviço retornou uma resposta inesperada.', response.status, 'UNEXPECTED_RESPONSE'); }
  if (!response.ok && body?.status !== 'INVALID') {
    if (body?.error?.code === 'PROFILE_CHANGED') window.dispatchEvent(new CustomEvent('medlog:profile-changed'));
    throw new ApiError(body?.error?.message ?? 'Não foi possível concluir a consulta.', response.status, body?.error?.code);
  }
  return body;
}
// Percorre as páginas de uma consulta e reúne os registros.
export async function allPages(resource) {
  const items = []; const ids = new Set(); const seen = new Set(); let bookmark = '';
  for (let page = 0; page < 25; page++) {
    const query = new URLSearchParams({ pageSize: '20', ...(bookmark ? { bookmark } : {}) });
    const result = await request(`/${resource}?${query}`);
    if (!Array.isArray(result.items) || typeof result.bookmark !== 'string' || result.fetchedRecordsCount!==result.items.length || result.items.length>20) throw new ApiError('A listagem retornou um formato inesperado.', 0, 'UNEXPECTED_RESPONSE');
    for (const item of result.items) { if (typeof item.id !== 'string') throw new ApiError('Cadastro sem identificador válido.'); if (!ids.has(item.id)) { ids.add(item.id); items.push(item); } }
    if (!result.bookmark || result.items.length<20) return { items, complete: true };
    if (seen.has(result.bookmark)) throw new ApiError('A listagem não avançou. Atualize os dados para tentar novamente.');
    seen.add(result.bookmark); bookmark = result.bookmark;
  }
  return { items, complete: false };
}
// Envia o corpo em JSON por POST.
const jsonPost = (path, body, extraHeaders = {}) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify(body) });
// Cria o cadastro com a chave de idempotência.
export const createRecord = (resource, operationId, payload) => jsonPost('/' + resource, payload, { 'Idempotency-Key': operationId });
// Consulta o estado da operação sem reenviá-la.
export const reconcile = operationId => request('/operations/' + encodeURIComponent(operationId));
// Solicita a troca de perfil da sessão.
export const switchProfile = profileId => jsonPost('/session/profile', { perfil: profileId });

// Eventos. Os caminhos seguem a lista fechada do BFF.
// Publica o evento com a chave de idempotência.
export const recordEvent = (operationId, event) => jsonPost('/events', event, { 'Idempotency-Key': operationId });
// Consulta os eventos com os filtros selecionados.
export function listEvents(filter = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  const text = query.toString();
  return request('/events' + (text ? '?' + text : ''));
}
// Consulta o evento pelo identificador.
export const getEvent = eventoId => request('/events/' + encodeURIComponent(eventoId));
// Busca os ancestrais e descendentes do evento.
export const traceEvent = eventoId => request('/events/' + encodeURIComponent(eventoId) + '/trace');
// Confere o conteúdo fornecido com os hashes registrados.
export const verifyEvent = (eventoId, body) => jsonPost('/events/' + encodeURIComponent(eventoId) + '/verify', body);
// Consulta o estoque da unidade no instante indicado.
export const positionAt = (unitId, at) => request('/units/' + encodeURIComponent(unitId) + '/position?' + new URLSearchParams({ at }));
// Busca as dispensações pelo CPF.
export const patientHistory = cpf => request('/patients/' + encodeURIComponent(cpf) + '/dispensations');
// Consulta o saldo do processo de compra.
export const purchaseBalance = processoId => request('/purchases/' + encodeURIComponent(processoId) + '/balance');
