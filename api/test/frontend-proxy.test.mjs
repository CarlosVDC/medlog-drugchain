import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFrontendServer, loadUiConfig } from '../../frontend/server.mjs';

// Prepara o proxy e a API de teste.
async function fixture(makeConfig) {
  const token = randomBytes(32).toString('base64url');
  const calls = [];
  const api = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    calls.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ items: [], bookmark: '', fetchedRecordsCount: 0 }));
  }).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const apiBase = `http://127.0.0.1:${api.address().port}`;
  const config = makeConfig ? await makeConfig(apiBase) : { apiBase, token,
    session: { id: 'almox-admin', label: 'Gestor', mspId: 'Org1MSP', permissions: { canManageCatalog: true, canReadCatalog: true } } };
  const logs = [];
  const ui = createFrontendServer(config, (event) => logs.push(event)).listen(0, '127.0.0.1');
  await once(ui, 'listening');
  // Executa uma requisição contra o proxy de teste.
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: ui.address().port, method, path, headers: { host: '127.0.0.1:5173', ...headers } }, async (res) => {
      const chunks = []; for await (const chunk of res) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, headers: res.headers, text, body: JSON.parse(text) });
    });
    req.on('error', reject); req.end(body);
  });
  // Encerra os servidores usados no teste.
  const close = async () => {
    ui.closeAllConnections(); api.closeAllConnections();
    await Promise.all([new Promise((resolve) => ui.close(resolve)), new Promise((resolve) => api.close(resolve))]);
  };
  return { token, calls, logs, call, close };
}

test('BFF rejeita Host/Origin externos, identidade cliente e proxy arbitrário', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.call('/ui-api/session', { headers: { host: 'evil.example:5173' } })).status, 403);
    assert.equal((await f.call('/ui-api/medications', { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await f.call('/ui-api/medications', { method: 'POST' })).status, 403);
    assert.equal((await f.call('/ui-api/session', { headers: { authorization: 'Bearer client-selected' } })).status, 400);
    assert.equal((await f.call('/ui-api/invoke')).status, 404);
    assert.equal((await f.call('/ui-api/finance')).status, 404);
    assert.equal((await f.call('/server.mjs')).status, 404);
    assert.equal((await f.call('/%2e%2e/api/package.json')).status, 404);
    assert.equal((await f.call('/ui-api/session?profile=ubs-a')).status, 400);
    assert.equal(f.calls.length, 0);
    assert.ok(!JSON.stringify(f.logs).includes(f.token));
  } finally { await f.close(); }
});

test('BFF mantém token no servidor, proxy restrito e cabeçalhos de proteção', async () => {
  const f = await fixture();
  try {
    const session = await f.call('/ui-api/session');
    assert.equal(session.status, 200); assert.equal(session.body.id, 'almox-admin');
    assert.ok(!session.text.includes(f.token));
    assert.equal(session.headers['cache-control'], 'no-store');
    assert.match(session.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(session.headers['access-control-allow-origin'], undefined);
    const listed = await f.call('/ui-api/medications?pageSize=10', { headers: { cookie: 'untrusted=session' } });
    assert.equal(listed.status, 200); assert.ok(!listed.text.includes(f.token));
    assert.equal(f.calls[0].headers.authorization, `Bearer ${f.token}`);
    assert.equal(f.calls[0].headers.cookie, undefined);
    assert.equal(f.calls[0].url, '/v1/medications?pageSize=10');
    const body = JSON.stringify({ id: '1'.repeat(32) });
    const created = await f.call('/ui-api/medications', { method: 'POST', headers: { origin: 'http://127.0.0.1:5173', 'content-type': 'application/json', 'idempotency-key': '2'.repeat(32) }, body });
    assert.equal(created.status, 200);
    assert.equal(f.calls[1].headers['idempotency-key'], '2'.repeat(32));
    assert.equal(f.calls[1].body, body);
    const huge = await f.call('/ui-api/medications', { method: 'POST', headers: { origin: 'http://127.0.0.1:5173', 'content-type': 'application/json', 'idempotency-key': '3'.repeat(32), 'content-length': '17000' }, body: 'x'.repeat(17000) });
    assert.equal(huge.status, 413); assert.equal(f.calls.length, 2);
  } finally { await f.close(); }
});

test('BFF recusa credencial privada desencontrada da identidade configurada na API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'medlog-bff-config-'));
  const token = randomBytes(32).toString('base64url');
  const configPath = join(directory, 'config.json');
  const tokensPath = join(directory, 'tokens.json');
  try {
    await writeFile(configPath, JSON.stringify({ host: '127.0.0.1', port: 3000, identities: [{ id: 'almox-admin', mspId: 'Org1MSP', tokenSha256: createHash('sha256').update(token).digest('hex') }] }), { mode: 0o600 });
    await writeFile(tokensPath, JSON.stringify([{ id: 'almox-admin', token }]), { mode: 0o600 });
    const configuration = await loadUiConfig({ MEDLOG_API_CONFIG: configPath });
    assert.equal(configuration.session.id, 'almox-admin');
    assert.ok(!JSON.stringify(configuration.session).includes(token));
    await writeFile(tokensPath, JSON.stringify([{ id: 'almox-admin', token: randomBytes(32).toString('base64url') }]), { mode: 0o600 });
    await assert.rejects(() => loadUiConfig({ MEDLOG_API_CONFIG: configPath }), /does not match API identity/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const ORIGIN = { origin: 'http://127.0.0.1:5173' };
const JSON_HEADERS = { ...ORIGIN, 'content-type': 'application/json' };
const MED = 'a'.repeat(32);

test('BFF libera as rotas de eventos da especificação e reconstrói a query validada', async () => {
  const f = await fixture();
  try {
    const query = `tipo=EMPENHO&unidade=ALMOX&medicamentoId=${MED}&lote=L-A1&recebimentoId=almox-rec-2026-0101&referencia=compras-proc-2026-0012&de=2026-08-01T00:00:00-03:00&ate=2026-09-01T12:30:00.5Z&pageSize=20&bookmark=g1AAAA`;
    const expected = [
      ['GET', `/ui-api/events?${query}`, '/v1/events'],
      ['GET', '/ui-api/events/compras-emp-2026-0007', '/v1/events/compras-emp-2026-0007'],
      ['GET', '/ui-api/events/compras-emp-2026-0007/trace', '/v1/events/compras-emp-2026-0007/trace'],
      ['GET', '/ui-api/units/UBS-A/position?at=2026-10-06T12:00:00-03:00', '/v1/units/UBS-A/position'],
      ['GET', '/ui-api/patients/SYNTHETIC-CPF-0001/dispensations', '/v1/patients/SYNTHETIC-CPF-0001/dispensations'],
      ['GET', '/ui-api/purchases/compras-proc-2026-0012/balance', '/v1/purchases/compras-proc-2026-0012/balance'],
    ];
    for (const [method, path] of expected) assert.equal((await f.call(path, { method })).status, 200, path);
    assert.deepEqual(f.calls.map((call) => new URL(call.url, 'http://x').pathname), expected.map(([, , upstream]) => upstream));
    const forwarded = new URL(f.calls[0].url, 'http://x').searchParams;
    assert.deepEqual(Object.fromEntries(forwarded), Object.fromEntries(new URLSearchParams(query)));
    assert.equal(new URL(f.calls[3].url, 'http://x').searchParams.get('at'), '2026-10-06T12:00:00-03:00');

    const event = JSON.stringify({ envelope: { eventoId: 'medlog-ui-disp-1', tipo: 'DISPENSACAO', versao: 1 }, nucleo: { cpf: 'SYNTHETIC-CPF-0001', itens: [] }, payload: { posologia: '8/8h' } });
    const created = await f.call('/ui-api/events', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'b'.repeat(32) }, body: event });
    assert.equal(created.status, 200);
    const post = f.calls.at(-1);
    assert.equal(post.url, '/v1/events'); assert.equal(post.headers['idempotency-key'], 'b'.repeat(32)); assert.equal(post.body, event);
    assert.equal(post.headers.authorization, `Bearer ${f.token}`);

    const verify = JSON.stringify({ payload: { posologia: '8/8h' } });
    assert.equal((await f.call('/ui-api/events/disp-ubsa-2026-0001/verify', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'c'.repeat(32) }, body: verify })).status, 200);
    assert.equal(f.calls.at(-1).url, '/v1/events/disp-ubsa-2026-0001/verify');
    assert.equal(f.calls.at(-1).headers['idempotency-key'], undefined, 'verificação não escreve e não repassa chave');
    assert.equal(f.calls.at(-1).body, verify);
  } finally { await f.close(); }
});

test('BFF recusa rotas, parâmetros e corpos fora da especificação de eventos sem chamar a API', async () => {
  const f = await fixture();
  try {
    const rejected = [
      ['/ui-api/events?tipo=FOO', 400], ['/ui-api/events?foo=1', 400], ['/ui-api/events?tipo=EMPENHO&tipo=RECEBIMENTO', 400],
      ['/ui-api/events?de=2026-08-01', 400], ['/ui-api/events?ate=2026-13-45T99:00:00Z', 400], ['/ui-api/events?pageSize=101', 400],
      ['/ui-api/events?pageSize=0', 400], ['/ui-api/events?unidade=almox', 400], ['/ui-api/events?medicamentoId=xyz', 400],
      ['/ui-api/events?referencia=Compras-X', 400], ['/ui-api/events?bookmark=', 400], ['/ui-api/events?lote=%0Aabc', 400],
      ['/ui-api/events/Compras-Emp', 404], ['/ui-api/events/ab', 404], ['/ui-api/events/abc/history', 404],
      ['/ui-api/events/compras-emp-2026-0007?privado=1', 400], ['/ui-api/events/compras-emp-2026-0007/trace?depth=9', 400],
      ['/ui-api/units/UBS-A/position', 400], ['/ui-api/units/UBS-A/position?at=ontem', 400],
      ['/ui-api/units/UBS-A/position?at=2026-10-06T12:00:00Z&at=2026-10-07T12:00:00Z', 400],
      ['/ui-api/units/UBS-A/position?at=2026-10-06T12:00:00Z&unidade=UBS-B', 400], ['/ui-api/units/ubs-a/position?at=2026-10-06T12:00:00Z', 404],
      ['/ui-api/patients/12345678900/dispensations', 404], ['/ui-api/patients/SYNTHETIC-CPF-/dispensations', 404],
      ['/ui-api/patients/SYNTHETIC-CPF-0001/dispensations?all=1', 400], ['/ui-api/purchases/ab/balance', 404],
      ['/ui-api/purchases/compras-proc-2026-0012', 404], ['/ui-api/v1/events', 404],
    ];
    for (const [path, status] of rejected) assert.equal((await f.call(path)).status, status, path);
    const body = JSON.stringify({ envelope: {}, nucleo: {}, payload: {} });
    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: JSON_HEADERS, body })).status, 400, 'sem Idempotency-Key');
    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'XYZ' }, body })).status, 400);
    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: { ...ORIGIN, 'content-type': 'text/plain', 'idempotency-key': 'b'.repeat(32) }, body })).status, 415);
    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'b'.repeat(32) }, body })).status, 403, 'POST sem Origin');
    assert.equal((await f.call('/ui-api/events?tipo=EMPENHO', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'b'.repeat(32) }, body })).status, 400);
    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'b'.repeat(32), 'content-length': '17000' }, body: 'x'.repeat(17000) })).status, 413);
    assert.equal((await f.call('/ui-api/events/abc/verify', { method: 'POST', headers: { ...ORIGIN, 'content-type': 'text/plain' }, body })).status, 415);
    assert.equal((await f.call('/ui-api/events/abc/trace', { method: 'POST', headers: JSON_HEADERS, body })).status, 404);
    assert.equal((await f.call('/ui-api/events/abc', { method: 'DELETE', headers: ORIGIN })).status, 404);
    assert.equal((await f.call('/ui-api/events', { method: 'PUT', headers: JSON_HEADERS, body })).status, 404);
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test('BFF sem MEDLOG_UI_PROFILE_SWITCH mantém o perfil fixo e ignora o cabeçalho de perfil', async () => {
  const f = await fixture();
  try {
    const session = await f.call('/ui-api/session');
    assert.equal(session.body.profileSwitch, undefined);
    const attempt = await f.call('/ui-api/session/profile', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ perfil: 'ubs-a' }) });
    assert.equal(attempt.status, 404);
    assert.equal((await f.call('/ui-api/events', { headers: { 'x-medlog-profile': 'ubs-a' } })).status, 200);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].headers['x-medlog-profile'], undefined);
    assert.equal(f.calls[0].headers.authorization, `Bearer ${f.token}`);
  } finally { await f.close(); }
});

// Cria a configuração privada do teste.
async function privateConfig(identities, tokens) {
  const directory = await mkdtemp(join(tmpdir(), 'medlog-bff-profiles-'));
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify({ host: '127.0.0.1', port: 3000, identities: identities.map(([id, mspId]) => ({ id, mspId, tokenSha256: createHash('sha256').update(tokens[id] ?? randomBytes(32).toString('base64url')).digest('hex') })) }), { mode: 0o600 });
  await writeFile(join(directory, 'tokens.json'), JSON.stringify(Object.entries(tokens).map(([id, token]) => ({ id, token }))), { mode: 0o600 });
  return { directory, configPath };
}

test('loadUiConfig expõe capacidades e só carrega perfis trocáveis com a variável ligada', async () => {
  const tokens = { 'almox-admin': randomBytes(32).toString('base64url'), 'ubs-a': randomBytes(32).toString('base64url') };
  const { directory, configPath } = await privateConfig([['almox-admin', 'Org1MSP'], ['ubs-a', 'Org2MSP'], ['ubs-b', 'Org2MSP']], tokens);
  try {
    const fixed = await loadUiConfig({ MEDLOG_API_CONFIG: configPath, MEDLOG_UI_PROFILE: 'ubs-a' });
    assert.equal(fixed.profiles, undefined); assert.equal(fixed.profileSwitch, undefined);
    assert.deepEqual(fixed.session.capabilities, ['canStock', 'canDispense']);
    assert.equal(fixed.session.unidade, 'UBS-A');
    assert.equal(fixed.session.permissions.canDispense, true); assert.equal(fixed.session.permissions.canPurchase, false);
    const other = await loadUiConfig({ MEDLOG_API_CONFIG: configPath, MEDLOG_UI_PROFILE_SWITCH: 'true' });
    assert.equal(other.profiles, undefined, 'somente o valor 1 liga a troca');
    const switching = await loadUiConfig({ MEDLOG_API_CONFIG: configPath, MEDLOG_UI_PROFILE_SWITCH: '1' });
    assert.deepEqual([...switching.profiles.keys()], ['almox-admin', 'ubs-a'], 'ubs-b sem credencial local fica de fora');
    assert.ok(!JSON.stringify([...switching.profiles.values()].map((profile) => profile.session)).includes(tokens['ubs-a']));
    const wrong = { ...tokens, 'ubs-a': randomBytes(32).toString('base64url') };
    await writeFile(join(directory, 'tokens.json'), JSON.stringify(Object.entries(wrong).map(([id, token]) => ({ id, token }))), { mode: 0o600 });
    await assert.rejects(() => loadUiConfig({ MEDLOG_API_CONFIG: configPath, MEDLOG_UI_PROFILE_SWITCH: '1' }), /does not match API identity/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('BFF com troca de perfil escolhe o token no servidor e recusa perfil desconhecido ou divergente', async () => {
  const tokens = { 'almox-finance': randomBytes(32).toString('base64url'), 'ubs-a': randomBytes(32).toString('base64url'), 'network-reader': randomBytes(32).toString('base64url') };
  const { directory, configPath } = await privateConfig([['almox-finance', 'Org1MSP'], ['ubs-a', 'Org2MSP'], ['network-reader', 'Org2MSP']], tokens);
  const f = await fixture(async (apiBase) => ({ ...(await loadUiConfig({ MEDLOG_API_CONFIG: configPath, MEDLOG_UI_PROFILE: 'almox-finance', MEDLOG_UI_PROFILE_SWITCH: '1' })), apiBase }));
  const secrets = Object.values(tokens);
  // Detecta tokens expostos no texto da resposta.
  const leaks = (text) => secrets.some((token) => text.includes(token));
  try {
    const session = await f.call('/ui-api/session');
    assert.equal(session.body.id, 'almox-finance');
    assert.equal(session.body.profileSwitch.enabled, true);
    assert.deepEqual(session.body.profileSwitch.profiles.map((profile) => profile.id), ['almox-finance', 'ubs-a', 'network-reader']);
    assert.ok(!leaks(session.text));

    // Solicita a troca de perfil com os cabeçalhos de teste.
    const post = (body, headers = JSON_HEADERS) => f.call('/ui-api/session/profile', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await post({ perfil: 'ubs-a' }, { 'content-type': 'application/json' })).status, 403, 'sem Origin');
    assert.equal((await post({ perfil: 'ubs-a' }, { ...ORIGIN, 'content-type': 'text/plain' })).status, 415);
    const unknown = await post({ perfil: 'ubs-b' });
    assert.equal(unknown.status, 400); assert.equal(unknown.body.error.code, 'PROFILE_NOT_AVAILABLE');
    assert.equal((await post({ perfil: 'root' })).status, 400);
    assert.equal((await post({ perfil: 'ubs-a', token: tokens['ubs-a'] })).status, 400, 'campos extras recusados');
    assert.equal((await f.call('/ui-api/session/profile', { method: 'POST', headers: JSON_HEADERS, body: '{' })).status, 400);
    assert.equal((await f.call('/ui-api/session/profile?perfil=ubs-a', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ perfil: 'ubs-a' }) })).status, 400);
    assert.equal((await f.call('/ui-api/session')).body.id, 'almox-finance', 'tentativas inválidas não mudam o perfil');

    assert.equal((await f.call('/ui-api/events', { headers: { 'x-medlog-profile': 'almox-finance' } })).status, 200);
    assert.equal(f.calls.at(-1).headers.authorization, `Bearer ${tokens['almox-finance']}`);

    const switched = await post({ perfil: 'ubs-a' });
    assert.equal(switched.status, 200); assert.equal(switched.body.id, 'ubs-a'); assert.equal(switched.body.unidade, 'UBS-A');
    assert.deepEqual(switched.body.capabilities, ['canStock', 'canDispense']);
    assert.ok(!leaks(switched.text));

    const before = f.calls.length;
    const stale = await f.call('/ui-api/events', { headers: { 'x-medlog-profile': 'almox-finance' } });
    assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'PROFILE_CHANGED');
    const body = JSON.stringify({ envelope: {}, nucleo: {}, payload: {} });
    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'd'.repeat(32) }, body })).status, 409, 'escrita exige o perfil declarado');
    assert.equal(f.calls.length, before);

    assert.equal((await f.call('/ui-api/events', { method: 'POST', headers: { ...JSON_HEADERS, 'idempotency-key': 'd'.repeat(32), 'x-medlog-profile': 'ubs-a' }, body })).status, 200);
    const forwarded = f.calls.at(-1);
    assert.equal(forwarded.headers.authorization, `Bearer ${tokens['ubs-a']}`);
    assert.equal(forwarded.headers['x-medlog-profile'], undefined, 'cabeçalho de perfil nunca chega à API');
    assert.equal((await f.call('/ui-api/session', { headers: { authorization: `Bearer ${tokens['almox-finance']}` } })).status, 400, 'navegador não escolhe token');
    assert.ok(f.logs.some((event) => event.event === 'profile_switched' && event.to === 'ubs-a'));
    assert.ok(!leaks(JSON.stringify(f.logs)));
  } finally { await f.close(); await rm(directory, { recursive: true, force: true }); }
});
