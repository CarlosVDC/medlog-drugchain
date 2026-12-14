import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND_ROOT = dirname(fileURLToPath(import.meta.url));
const UI_ORIGIN = 'http://127.0.0.1:5173';
const UI_HOST = '127.0.0.1:5173';
const MAX_BODY = 16 * 1024;
const MAX_PROFILE_BODY = 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;
// Prazo das chamadas à API; o rastreio espera mais que a API (120 s).
const API_TIMEOUT_MS = 70_000;
const TRACE_TIMEOUT_MS = 130_000;
const CAPABILITIES = ['canPurchase', 'canApprove', 'canStock', 'canDispense', 'canFinanceRead', 'canAudit', 'canManageCatalog'];
/**
 * Perfis sintéticos do ambiente local. As capacidades espelham os atributos assinados em
 * scripts/fabric_ca.py e servem apenas para orientar a interface; quem autoriza é o contrato.
 */
const PROFILES = {
  'almox-admin': { label: 'Gestor do almoxarifado', unidade: 'ALMOX', capabilities: ['canManageCatalog', 'canAudit'], readCatalog: true },
  'almox-finance': { label: 'Financeiro do almoxarifado', unidade: 'ALMOX', capabilities: ['canPurchase', 'canApprove', 'canFinanceRead'], readCatalog: true },
  'almox-stock': { label: 'Estoque do almoxarifado', unidade: 'ALMOX', capabilities: ['canStock'], readCatalog: true },
  'ubs-a': { label: 'Operador da UBS A', unidade: 'UBS-A', capabilities: ['canStock', 'canDispense'], readCatalog: true },
  'ubs-b': { label: 'Operador da UBS B', unidade: 'UBS-B', capabilities: ['canStock', 'canDispense'], readCatalog: true },
  'ubs-c': { label: 'Operador da UBS C', unidade: 'UBS-C', capabilities: ['canStock', 'canDispense'], readCatalog: true },
  'network-reader': { label: 'Consulta da rede', unidade: 'UBS-A', capabilities: ['canAudit'], readCatalog: true },
  inactive: { label: 'Identidade inativa de teste', unidade: 'UBS-A', capabilities: [], readCatalog: false, test: true },
  outsider: { label: 'Identidade sem atributos de teste', unidade: '', capabilities: [], readCatalog: false, test: true },
};

const EVENT_TYPES = ['REQUISICAO', 'PROCESSO_COMPRA', 'EMPENHO', 'RECEBIMENTO', 'TRANSFERENCIA_ENVIO', 'TRANSFERENCIA_CONFIRMACAO', 'DISPENSACAO', 'PERDA', 'CORRECAO'];
const EVENT_ID = '[a-z0-9][a-z0-9._-]{2,63}';
const EVENT_ID_RE = new RegExp(`^${EVENT_ID}$`);
const UNIT_ID = '[A-Z][A-Z0-9-]{1,31}';
const UNIT_RE = new RegExp(`^${UNIT_ID}$`);
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
// Confere o formato RFC 3339 e a interpretação do instante.
const validTimestamp = (value) => RFC3339_RE.test(value) && !Number.isNaN(Date.parse(value));
// Valida o tamanho e os caracteres do marcador de paginação.
const validBookmark = (value) => Buffer.byteLength(value, 'utf8') <= 2048 && !/\p{Cc}|[\uD800-\uDFFF]/u.test(value);
/** Filtros aceitos em GET /v1/events. Qualquer outro parâmetro é recusado. */
const EVENT_QUERY = new Map([
  ['tipo', (value) => EVENT_TYPES.includes(value)],
  ['unidade', (value) => UNIT_RE.test(value)],
  ['medicamentoId', (value) => /^[a-f0-9]{32}$/.test(value)],
  ['lote', (value) => /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$/.test(value)],
  ['recebimentoId', (value) => EVENT_ID_RE.test(value)],
  ['referencia', (value) => EVENT_ID_RE.test(value)],
  ['de', validTimestamp],
  ['ate', validTimestamp],
  ['pageSize', (value) => /^(?:[1-9][0-9]?|100)$/.test(value)],
  ['bookmark', (value) => value.length > 0 && validBookmark(value)],
]);
const POSITION_QUERY = new Map([['at', validTimestamp]]);

class UiError extends Error {
  // Guarda o status e a mensagem da falha HTTP.
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// Lê a configuração JSON de acesso restrito.
async function privateJson(path) {
  const file = await stat(path);
  if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0) throw new Error('Private configuration permissions invalid.');
  return JSON.parse(await readFile(path, 'utf8'));
}

// Monta os dados de sessão do perfil.
function sessionFor(profileId, mspId) {
  const profile = PROFILES[profileId];
  const permissions = { canReadCatalog: profile.readCatalog };
  for (const capability of CAPABILITIES) permissions[capability] = profile.capabilities.includes(capability);
  return { id: profileId, label: profile.label, mspId, unidade: profile.unidade, capabilities: [...profile.capabilities], permissions, mode: 'local-demonstration' };
}

// Obtém o token após conferir o perfil.
function verifiedToken(profileId, identity, credentials) {
  const token = credentials.find((item) => item.id === profileId)?.token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  if (!/^[a-f0-9]{64}$/.test(identity.tokenSha256) || !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(identity.tokenSha256, 'hex'))) {
    throw new Error('Profile credential does not match API identity.');
  }
  return token;
}

// Carrega o perfil local e, se a troca estiver habilitada, os demais perfis configurados.
export async function loadUiConfig(environment = process.env) {
  const runtimeDir = environment.MEDLOG_RUNTIME_DIR || join(homedir(), 'medlog-runtime', 'ca');
  const configPath = environment.MEDLOG_API_CONFIG ?? join(runtimeDir, 'api', 'config.json');
  const config = await privateJson(configPath);
  if (config.host !== '127.0.0.1' || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw new Error('API must use local loopback.');
  if (!Array.isArray(config.identities)) throw new Error('Profile not configured in API.');
  const profileId = environment.MEDLOG_UI_PROFILE ?? 'almox-admin';
  if (!Object.hasOwn(PROFILES, profileId)) throw new Error('Unknown server-side demo profile.');
  const identity = config.identities.find((item) => item.id === profileId);
  if (!identity || !['Org1MSP', 'Org2MSP'].includes(identity.mspId)) throw new Error('Profile not configured in API.');
  const credentials = await privateJson(environment.MEDLOG_UI_TOKENS ?? join(dirname(configPath), 'tokens.json'));
  if (!Array.isArray(credentials)) throw new Error('Profile credential missing.');
  const token = verifiedToken(profileId, identity, credentials);
  if (!token) throw new Error('Profile credential missing.');
  const result = { apiBase: `http://127.0.0.1:${config.port}`, token, session: sessionFor(profileId, identity.mspId) };
  if (environment.MEDLOG_UI_PROFILE_SWITCH === '1') {
    const profiles = new Map();
    for (const id of Object.keys(PROFILES)) {
      const candidate = config.identities.find((item) => item.id === id);
      if (!candidate || !['Org1MSP', 'Org2MSP'].includes(candidate.mspId)) continue;
      const candidateToken = id === profileId ? token : verifiedToken(id, candidate, credentials);
      if (candidateToken) profiles.set(id, { token: candidateToken, session: sessionFor(id, candidate.mspId) });
    }
    result.profiles = profiles;
    result.profileSwitch = true;
  }
  return result;
}

// Envia uma resposta HTTP em JSON.
function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

// Valida e filtra os parâmetros permitidos na rota.
function filteredQuery(searchParams, rules, required = []) {
  const output = new URLSearchParams();
  for (const key of new Set(searchParams.keys())) {
    const rule = rules.get(key);
    const values = searchParams.getAll(key);
    if (!rule || values.length !== 1 || !rule(values[0])) throw new UiError(400, 'VALIDATION_ERROR', 'Parâmetro de consulta ausente, repetido ou inválido.');
    output.set(key, values[0]);
  }
  if (required.some((key) => !output.has(key))) throw new UiError(400, 'VALIDATION_ERROR', 'Parâmetro de consulta obrigatório ausente.');
  const text = output.toString();
  return text ? '?' + text : '';
}

// Seleciona uma rota autorizada do proxy e as regras de validação dos parâmetros e do corpo.
function proxyRoute(method, path) {
  const v1 = path.replace('/ui-api/', '/v1/');
  if (method === 'GET' && /^\/ui-api\/(medications|units)$/.test(path)) return { upstream: v1, query: 'catalog' };
  if (method === 'POST' && /^\/ui-api\/(medications|units)$/.test(path)) return { upstream: v1, query: 'none', write: 'idempotent' };
  if (method === 'GET' && /^\/ui-api\/medications\/[a-f0-9]{32}$/.test(path)) return { upstream: v1, query: 'none' };
  if (method === 'GET' && new RegExp(`^/ui-api/units/${UNIT_ID}(?:/inventory)?$`).test(path)) return { upstream: v1, query: 'none' };
  if (method === 'GET' && /^\/ui-api\/operations\/[a-f0-9]{32}$/.test(path)) return { upstream: v1, query: 'none' };
  if (method === 'GET' && path === '/ui-api/events') return { upstream: v1, query: EVENT_QUERY };
  if (method === 'POST' && path === '/ui-api/events') return { upstream: v1, query: 'none', write: 'idempotent' };
  if (method === 'GET' && new RegExp(`^/ui-api/events/${EVENT_ID}$`).test(path)) return { upstream: v1, query: 'none' };
  if (method === 'GET' && new RegExp(`^/ui-api/events/${EVENT_ID}/trace$`).test(path)) return { upstream: v1, query: 'none', timeoutMs: TRACE_TIMEOUT_MS };
  if (method === 'POST' && new RegExp(`^/ui-api/events/${EVENT_ID}/verify$`).test(path)) return { upstream: v1, query: 'none', write: 'read-only' };
  if (method === 'GET' && new RegExp(`^/ui-api/units/${UNIT_ID}/position$`).test(path)) return { upstream: v1, query: POSITION_QUERY, required: ['at'] };
  if (method === 'GET' && /^\/ui-api\/patients\/SYNTHETIC-CPF-[0-9A-Za-z-]{1,40}\/dispensations$/.test(path)) return { upstream: v1, query: 'none' };
  if (method === 'GET' && new RegExp(`^/ui-api/purchases/${EVENT_ID}/balance$`).test(path)) return { upstream: v1, query: 'none' };
  return undefined;
}

// Lê o corpo da requisição com limite de tamanho.
async function requestBody(request, limit = MAX_BODY) {
  const declaredLength = request.headers['content-length'];
  // Monta o erro HTTP 413 conforme o limite da rota.
  const tooLarge = () => new UiError(413, 'PAYLOAD_TOO_LARGE', limit === MAX_BODY ? 'Corpo excede 16 KiB.' : 'Corpo excede o limite local.');
  if (declaredLength !== undefined && (!/^[0-9]+$/.test(declaredLength) || Number(declaredLength) > limit)) throw tooLarge();
  const chunks = []; let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Exige conteúdo JSON na requisição.
function requireJson(request) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') || request.headers['content-encoding']) {
    throw new UiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use JSON UTF-8 sem compressão.');
  }
}

// Lê o corpo devolvido pela API.
async function responseBody(upstream) {
  const chunks = []; let length = 0;
  for await (const chunk of upstream.body ?? []) {
    length += chunk.length;
    if (length > MAX_RESPONSE) throw new UiError(502, 'UPSTREAM_RESPONSE_TOO_LARGE', 'Resposta excede o limite local.');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(body); } catch { throw new UiError(502, 'UPSTREAM_INVALID_RESPONSE', 'Resposta inesperada da API.'); }
}

// Cria o servidor de arquivos da interface e o proxy da API.
export function createFrontendServer(config, logger = (event) => process.stdout.write(JSON.stringify(event) + '\n')) {
  // Troca de perfil só existe quando a configuração foi carregada com MEDLOG_UI_PROFILE_SWITCH=1.
  const profiles = config.profileSwitch === true && config.profiles instanceof Map && config.profiles.has(config.session.id) ? config.profiles : undefined;
  let currentProfile = config.session.id;
  // Seleciona as credenciais e a sessão do perfil em uso.
  const active = () => profiles ? profiles.get(currentProfile) : { token: config.token, session: config.session };
  // Monta a resposta da sessão com as opções de troca disponíveis.
  const sessionBody = () => profiles ? { ...active().session, profileSwitch: { enabled: true, profiles: [...profiles.values()].map(({ session }) => ({
    id: session.id, label: session.label, unidade: session.unidade, mspId: session.mspId, capabilities: session.capabilities, test: PROFILES[session.id].test === true })) } } : config.session;

  return createServer(async (request, response) => {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    let controller;
    let deadline;
    try {
      if (request.headers.host !== UI_HOST) throw new UiError(403, 'HOST_FORBIDDEN', 'Host local obrigatório.');
      const origin = request.headers.origin;
      if ((origin !== undefined && origin !== UI_ORIGIN) || (request.method === 'POST' && origin !== UI_ORIGIN) || request.headers['sec-fetch-site'] === 'cross-site') {
        throw new UiError(403, 'ORIGIN_FORBIDDEN', 'Origem local obrigatória.');
      }
      if (request.headers.authorization !== undefined) throw new UiError(400, 'CLIENT_AUTH_FORBIDDEN', 'A identidade de demonstração é configurada no servidor.');
      const url = new URL(request.url, UI_ORIGIN);
      if (url.origin !== UI_ORIGIN) throw new UiError(403, 'HOST_FORBIDDEN', 'Destino local obrigatório.');
      if (request.method === 'GET' && url.pathname === '/ui-api/session') {
        if (url.search) throw new UiError(400, 'VALIDATION_ERROR', 'A sessão não aceita parâmetros.');
        return json(response, 200, sessionBody());
      }
      if (profiles && request.method === 'POST' && url.pathname === '/ui-api/session/profile') {
        if (url.search) throw new UiError(400, 'VALIDATION_ERROR', 'A troca de perfil não aceita parâmetros.');
        requireJson(request);
        let selection;
        try { selection = JSON.parse((await requestBody(request, MAX_PROFILE_BODY)).toString('utf8')); } catch (error) {
          if (error instanceof UiError) throw error;
          throw new UiError(400, 'VALIDATION_ERROR', 'JSON inválido.');
        }
        if (!selection || typeof selection !== 'object' || Array.isArray(selection) || Object.keys(selection).length !== 1 || typeof selection.perfil !== 'string') {
          throw new UiError(400, 'VALIDATION_ERROR', 'Informe somente o perfil desejado.');
        }
        if (!profiles.has(selection.perfil)) throw new UiError(400, 'PROFILE_NOT_AVAILABLE', 'Perfil não configurado neste servidor local.');
        const previous = currentProfile;
        currentProfile = selection.perfil;
        logger({ event: 'profile_switched', requestId, from: previous, to: currentProfile });
        return json(response, 200, sessionBody());
      }
      const route = proxyRoute(request.method, url.pathname);
      if (route) {
        // O navegador declara qual perfil acredita estar usando; o BFF só confere e nunca repassa.
        const declaredProfile = request.headers['x-medlog-profile'];
        if (profiles && (request.method === 'POST' || declaredProfile !== undefined) && declaredProfile !== currentProfile) {
          throw new UiError(409, 'PROFILE_CHANGED', 'O perfil desta aba não corresponde ao perfil ativo no servidor. Recarregue a sessão antes de continuar.');
        }
        let search = '';
        if (route.query === 'catalog') search = url.search;
        else if (route.query === 'none') { if (url.search) throw new UiError(400, 'VALIDATION_ERROR', 'Parâmetros extras não permitidos.'); }
        else search = filteredQuery(url.searchParams, route.query, route.required);
        const { token } = active();
        const headers = { authorization: `Bearer ${token}` };
        let body;
        if (request.method === 'POST') {
          requireJson(request);
          if (route.write === 'idempotent') {
            const opId = request.headers['idempotency-key'];
            if (typeof opId !== 'string' || !/^[a-f0-9]{32}$/.test(opId)) throw new UiError(400, 'VALIDATION_ERROR', 'Chave de idempotência inválida.');
            headers['idempotency-key'] = opId;
          }
          headers['content-type'] = 'application/json';
          body = await requestBody(request);
        }
        controller = new AbortController();
        // Cancela a requisição em curso à API.
        const abort = () => controller.abort();
        response.once('close', abort);
        deadline = setTimeout(abort, route.timeoutMs ?? API_TIMEOUT_MS);
        try {
          const upstream = await fetch(config.apiBase + route.upstream + search, { method: request.method, headers, body,
            signal: controller.signal, redirect: 'error' });
          const content = await responseBody(upstream);
          const location = upstream.headers.get('location');
          if (location && /^\/v1\/operations\/[a-f0-9]{32}$/.test(location)) response.setHeader('Location', location.replace('/v1/', '/ui-api/'));
          return json(response, upstream.status, content);
        } finally { response.removeListener('close', abort); }
      }
      if (url.pathname.startsWith('/ui-api/')) throw new UiError(404, 'ROUTE_NOT_FOUND', 'Operação não disponível nesta demonstração.');
      if (!['GET', 'HEAD'].includes(request.method)) throw new UiError(405, 'METHOD_NOT_ALLOWED', 'Método não permitido.');
      let filename;
      if (url.pathname === '/') filename = 'index.html';
      else if (url.pathname === '/styles.css') filename = 'styles.css';
      else if (/^\/js\/[A-Za-z0-9_-]+\.js$/.test(url.pathname)) filename = url.pathname.slice(1);
      else throw new UiError(404, 'NOT_FOUND', 'Arquivo não encontrado.');
      const absolute = await realpath(join(FRONTEND_ROOT, filename));
      const root = await realpath(FRONTEND_ROOT);
      if (!absolute.startsWith(root + sep)) throw new UiError(404, 'NOT_FOUND', 'Arquivo não encontrado.');
      const type = filename.endsWith('.js') ? 'text/javascript' : filename.endsWith('.css') ? 'text/css' : 'text/html';
      const content = request.method === 'HEAD' ? undefined : await readFile(absolute);
      response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      response.end(content);
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      const normalized = error instanceof UiError ? error : error?.code === 'ENOENT' ? new UiError(404, 'NOT_FOUND', 'Arquivo não encontrado.')
        : controller?.signal.aborted ? new UiError(504, 'UPSTREAM_TIMEOUT', 'Resultado não confirmado. Consulte a operação antes de tentar novamente.')
          : new UiError(502, 'UPSTREAM_UNAVAILABLE', 'Não foi possível consultar a API local.');
      json(response, normalized.status, { error: { code: normalized.code, message: normalized.message }, requestId });
      logger({ event: 'request_failed', requestId, status: normalized.status, code: normalized.code });
    } finally { clearTimeout(deadline); }
  });
}

// Põe o servidor da interface em escuta.
export function startFrontendServer(config, { banner } = {}) {
  const server = createFrontendServer(config);
  server.requestTimeout = 20_000; server.headersTimeout = 10_000; server.keepAliveTimeout = 5_000;
  server.listen(5173, '127.0.0.1', () => process.stdout.write(JSON.stringify({ event: 'listening', host: '127.0.0.1', port: 5173, profile: config.session.id,
    profileSwitch: config.profileSwitch === true, ...(banner ? { mode: banner } : {}) }) + '\n'));
  server.on('error', () => { process.stderr.write(JSON.stringify({ event: 'startup_failed', code: 'UI_STARTUP_FAILED' }) + '\n'); process.exitCode = 1; });
  let stopping = false;
  // Solicita o encerramento do servidor uma única vez.
  const stop = () => { if (!stopping) { stopping = true; server.close(); } };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  return server;
}

// Carrega a configuração e inicia a interface.
async function start() {
  startFrontendServer(await loadUiConfig());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch(() => { process.stderr.write(JSON.stringify({ event: 'startup_failed', code: 'UI_STARTUP_FAILED' }) + '\n'); process.exitCode = 1; });
}
