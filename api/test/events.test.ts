import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApp, type TechnicalLogger } from '../src/app.js';
import { blockNumberFromBlock } from '../src/block-number.js';
import { canonicalize, CanonicalJsonError, sha256Hex } from '../src/canonical-json.js';
import { CatalogService, type CatalogLedger, type CommittedOperation, type PreparedWrite } from '../src/catalog-service.js';
import type { OperatorConfig } from '../src/config.js';
import { ApiError, gatewayError } from '../src/errors.js';
import { EventService, type EventLedger, type EventQueryMethod, type RecordEventArguments, type RecordEventTransient } from '../src/event-service.js';
import { eventInput, eventQuery } from '../src/event-validation.js';
import { OperationRunner } from '../src/operation-runner.js';
import { OperationStore } from '../src/operation-store.js';

const op = '1'.repeat(32);
const op2 = '2'.repeat(32);
const dipirona = '0123456789abcdef0123456789abcdef';
// Cenário de referência: empenho A do processo de compra da dipirona.
const empenho = {
  envelope: { eventoId: 'compras-emp-2026-0007', tipo: 'EMPENHO', versao: 1, sistemaOrigem: 'compras', dataEvento: '2026-08-28T10:15:00-03:00',
    unidade: 'ALMOX', referencias: ['compras-proc-2026-0012'], responsavelDeclarado: 'maria.compras' },
  nucleo: { numeroEmpenho: '2026NE000123', fornecedor: '11222333000144', itens: [{ medicamentoId: dipirona, quantidade: 600, precoUnitarioCentavos: 12 }] },
  payload: { observacao: 'Empenho do pregão 12/2026', anexos: ['nota-empenho.pdf'], valorTotalCentavos: 7200 },
};

class TestLedger implements CatalogLedger, EventLedger {
  count = 0;
  timeout = false;
  unavailable = false;
  invalid = false;
  submitTransportError = false;
  prepareError: string | undefined;
  block: number | undefined | Error = 42;
  operations = new Map<string, CommittedOperation>();
  events = new Map<string, Record<string, unknown>>();
  evaluations: { method: EventQueryMethod; args: string[] }[] = [];
  proposals: { args: RecordEventArguments; transient: { nucleo: string; payload: string } }[] = [];
  blockQueries: string[] = [];
  // Devolve uma página vazia do catálogo.
  async list() { return { items: [], bookmark: '', fetchedRecordsCount: 0 }; }
  // Simula uma localização sem estoque.
  async getInventory(_operatorId: string, location: string) { return { location, items: [] }; }
  // Simula um cadastro ausente.
  async get() { return undefined; }
  // Falha se o teste tentar cadastrar recursos.
  async prepare(): Promise<PreparedWrite> { throw new Error('não usado'); }
  // Busca o recibo simulado da operação.
  async getOperation(operatorId: string, operationId: string) {
    if (this.unavailable) throw new Error('UNAVAILABLE');
    const value = this.operations.get(operatorId + operationId);
    if (!value) throw new ApiError(404, 'NOT_FOUND', 'Ausente');
    return value;
  }
  // Simula o resultado da validação ou falha da rede.
  async status() {
    if (this.unavailable) throw new Error('UNAVAILABLE');
    return { successful: !this.invalid, code: this.invalid ? 11 : 0 };
  }
  // Simula o endosso e o envio de um evento.
  async prepareEvent(operatorId: string, args: RecordEventArguments, transient: RecordEventTransient): Promise<PreparedWrite> {
    if (this.prepareError) throw new Error(this.prepareError + ': diagnóstico privado nunca exposto');
    const nucleo = Buffer.from(transient.nucleo).toString('utf8');
    const payload = Buffer.from(transient.payload).toString('utf8');
    // Mesma conferência do chaincode: SHA-256 dos bytes transient recebidos deve bater com os argumentos.
    assert.equal(createHash('sha256').update(transient.payload).digest('hex'), args[2]);
    assert.equal(createHash('sha256').update(transient.nucleo).digest('hex'), args[3]);
    this.proposals.push({ args, transient: { nucleo, payload } });
    const [operationId, envelopeJson, payloadHash, nucleoHash] = args;
    const envelope = JSON.parse(envelopeJson) as Record<string, unknown>;
    // Simula o envio do evento e o retorno da confirmação.
    return { transactionId: 'b'.repeat(64), submit: async () => {
      this.count++;
      if (this.submitTransportError) throw new Error('SUBMIT_TRANSPORT_LOST');
      if (!this.invalid) {
        this.operations.set(operatorId + operationId, { operationId, transactionId: 'b'.repeat(64), resourceType: 'event', resourceId: envelope.eventoId as string });
        this.events.set(envelope.eventoId as string, { docType: 'event', ...envelope, nucleoPublico: {}, payloadHash, nucleoHash, colecao: 'financeAlmox',
          recordedAt: '2026-08-28T13:15:02Z', transactionId: 'b'.repeat(64), author: { mspId: 'Org1MSP', id: 'x509::CN=almox-admin' } });
      }
      // Simula confirmação, invalidação ou expiração do prazo.
      return { commitBytes: 'private-base64', status: async () => {
        if (this.timeout) throw new Error('DEADLINE');
        return { successful: !this.invalid, code: this.invalid ? 11 : 0 };
      } };
    } };
  }
  // Registra a consulta e simula a resposta do contrato.
  async evaluateEvent(_operatorId: string, method: EventQueryMethod, args: string[]) {
    this.evaluations.push({ method, args });
    if (method === 'GetEvent') {
      const stored = this.events.get(args[0]!);
      if (!stored) throw new Error('MEDLOG_NOT_FOUND: record not found');
      return stored;
    }
    return { method, args };
  }
  // Registra a busca de bloco e simula o resultado.
  async blockNumber(_operatorId: string, transactionId: string) {
    this.blockQueries.push(transactionId);
    if (this.block instanceof Error) throw this.block;
    return this.block;
  }
}

// Monta a API para testar eventos.
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'medlog-events-test-'));
  const store = await OperationStore.open(directory);
  const ledger = new TestLedger();
  const operations = new OperationRunner(ledger, store);
  const catalog = new CatalogService(ledger, store, operations);
  const events = new EventService(ledger, operations);
  return { directory, store, ledger, operations, catalog, events,
    // Fecha o diário e remove a pasta temporária.
    cleanup: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
}

// Executa uma requisição contra a API de teste.
async function http(f: Awaited<ReturnType<typeof fixture>>) {
  const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  const operators = tokens.map((token, i) => ({ id: i ? 'ubs-a' : 'almox-admin', tokenSha256: createHash('sha256').update(token).digest('hex') })) as OperatorConfig[];
  const logs: Parameters<TechnicalLogger>[0][] = [];
  const server = createApp(operators, f.catalog, (event) => logs.push(event), f.events).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${tokens[0]}`, 'content-type': 'application/json', 'idempotency-key': op };
  // Fecha as conexões e aguarda o encerramento do servidor de teste.
  const close = async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); };
  return { base, headers, tokens, logs, close };
}

// Interpreta os bits hexadecimais como número de precisão dupla.
function bits(hex: string): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt('0x' + hex));
  return view.getFloat64(0);
}

test('JCS reproduz os vetores aplicáveis do RFC 8785', () => {
  // Ordenação por unidades UTF-16 (o emoji, substituto 0xD83D, vem antes de U+FB33).
  const sorting = { '€': 'Euro Sign', '\r': 'Carriage Return', 'דּ': 'Hebrew Letter Dalet With Dagesh', '1': 'One',
    '😀': 'Emoji: Grinning Face', '\u0080': 'Control', 'ö': 'Latin Small Letter O With Diaeresis' };
  assert.equal(canonicalize(sorting), '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis",' +
    '"€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}');
  // Exemplo de entrada e saída na serialização canônica.
  // Escapes unicode montados por partes para que a entrada contenha o texto do RFC, não os caracteres já decodificados.
  const u = (hex: string) => '\\' + 'u' + hex;
  const input = '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"' + u('20ac') + '$' + u('000F') + u('000a') +
    "A'" + u('0042') + u('0022') + u('005c') + String.raw`\\\"\/` + '","literals":[null,true,false]}';
  assert.equal(canonicalize(JSON.parse(input)), String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`);
  // Apêndice B: números IEEE 754 → texto ECMAScript.
  const numbers: [string, string][] = [
    ['0000000000000000', '0'], ['8000000000000000', '0'], ['0000000000000001', '5e-324'], ['8000000000000001', '-5e-324'],
    ['7fefffffffffffff', '1.7976931348623157e+308'], ['ffefffffffffffff', '-1.7976931348623157e+308'],
    ['4340000000000000', '9007199254740992'], ['c340000000000000', '-9007199254740992'], ['4430000000000000', '295147905179352830000'],
    ['44b52d02c7e14af5', '9.999999999999997e+22'], ['44b52d02c7e14af6', '1e+23'], ['44b52d02c7e14af7', '1.0000000000000001e+23'],
    ['444b1ae4d6e2ef4e', '999999999999999700000'], ['444b1ae4d6e2ef4f', '999999999999999900000'], ['444b1ae4d6e2ef50', '1e+21'],
    ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'], ['3eb0c6f7a0b5ed8d', '0.000001'],
    ['41b3de4355555553', '333333333.3333332'], ['41b3de4355555554', '333333333.33333325'], ['41b3de4355555555', '333333333.3333333'],
    ['41b3de4355555556', '333333333.3333334'], ['41b3de4355555557', '333333333.33333343'],
    ['becbf647612f3696', '-0.0000033333333333333333'], ['43143ff3c1cb0959', '1424953923781206.2'],
  ];
  for (const [hex, expected] of numbers) assert.equal(canonicalize(bits(hex)), expected, hex);
  for (const hex of ['7fffffffffffffff', '7ff0000000000000', 'fff0000000000000']) assert.throws(() => canonicalize(bits(hex)), CanonicalJsonError);
  // Valores fora do modelo JSON são rejeitados, inclusive aninhados.
  for (const value of [undefined, () => 1, Symbol('x'), 1n, { a: undefined }, [NaN], new Date(0), new Map(), '\ud800', { '\udc00': 1 }]) {
    assert.throws(() => canonicalize(value), CanonicalJsonError);
  }
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => canonicalize([1, , 2]), CanonicalJsonError);
  assert.equal(canonicalize({ b: [1, { d: 'é', c: null }], a: true }), '{"a":true,"b":[1,{"c":null,"d":"é"}]}');
  assert.equal(canonicalize(' <\u007f>'), '" <\u007f>"');
});

test('hashes enviados correspondem aos bytes transient canônicos, independentemente da ordem das chaves', async () => {
  const f = await fixture();
  try {
    const reordered = { payload: { valorTotalCentavos: 7200, anexos: ['nota-empenho.pdf'], observacao: 'Empenho do pregão 12/2026' },
      nucleo: { itens: [{ precoUnitarioCentavos: 12, quantidade: 600, medicamentoId: dipirona }], fornecedor: '11222333000144', numeroEmpenho: '2026NE000123' },
      envelope: { ...empenho.envelope } };
    const a = eventInput(empenho);
    const b = eventInput(reordered);
    assert.equal(a.payload, b.payload); assert.equal(a.nucleo, b.nucleo); assert.equal(a.envelopeJson, b.envelopeJson);
    assert.equal(a.payload, '{"anexos":["nota-empenho.pdf"],"observacao":"Empenho do pregão 12/2026","valorTotalCentavos":7200}');
    assert.equal(a.payloadHash, sha256Hex(a.payload));
    const result = await f.events.record('almox-admin', op, a);
    assert.equal(result.status, 'VALID');
    assert.deepEqual({ eventoId: result.eventoId, payloadHash: result.payloadHash, nucleoHash: result.nucleoHash, resource: result.resource },
      { eventoId: 'compras-emp-2026-0007', payloadHash: a.payloadHash, nucleoHash: a.nucleoHash, resource: { type: 'event', id: 'compras-emp-2026-0007' } });
    const [proposal] = f.ledger.proposals;
    assert.deepEqual(proposal!.args, [op, a.envelopeJson, a.payloadHash, a.nucleoHash]);
    assert.equal(proposal!.transient.nucleo, a.nucleo); assert.equal(proposal!.transient.payload, a.payload);
    // O envelope público é JCS e não carrega núcleo nem payload.
    assert.equal(proposal!.args[1], canonicalize(empenho.envelope));
    assert.ok(!proposal!.args.join('').includes('11222333000144'));
  } finally { await f.cleanup(); }
});

test('validação de formato do envelope e do corpo', () => {
  // Monta o corpo de teste com o envelope e os campos adicionais.
  const body = (envelope: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...empenho, envelope: { ...empenho.envelope, ...envelope }, ...extra });
  // Confere se a validação rejeita o evento com o status esperado.
  const rejects = (value: unknown, status = 400) => assert.throws(() => eventInput(value), (error: unknown) => error instanceof ApiError && error.status === status, JSON.stringify(value)?.slice(0, 120));
  const withoutReferences = { ...empenho.envelope } as Record<string, unknown>;
  delete withoutReferences.referencias;
  assert.deepEqual(eventInput({ ...empenho, envelope: withoutReferences }).envelope.referencias, []);
  const withoutResponsible = { ...empenho.envelope } as Record<string, unknown>;
  delete withoutResponsible.responsavelDeclarado;
  assert.ok(!('responsavelDeclarado' in eventInput({ ...empenho, envelope: withoutResponsible }).envelope));
  for (const ok of ['2026-08-28T13:15:00Z', '2026-08-28T10:15:00.123456789-03:00', '2028-02-29T00:00:00+14:00']) eventInput(body({ dataEvento: ok }));
  eventInput(body({ referencias: Array.from({ length: 20 }, (_, i) => `ref-${i}`) }));
  rejects(null); rejects([]); rejects({ envelope: empenho.envelope, nucleo: empenho.nucleo });
  rejects({ ...empenho, extra: 1 }); rejects({ ...empenho, nucleo: [] }); rejects({ ...empenho, payload: null }); rejects({ ...empenho, payload: 'texto' });
  rejects(body({ role: 'admin' }));
  for (const eventoId of ['ab', 'Compras-1', '-abc', 'a'.repeat(65), 'abc/def', 1]) rejects(body({ eventoId }));
  for (const tipo of ['empenho', 'OUTRO', undefined]) rejects(body({ tipo }));
  for (const versao of [2, '1', 1.5, 0]) rejects(body({ versao }));
  for (const sistemaOrigem of ['a', 'Compras', '_x', 'a'.repeat(33)]) rejects(body({ sistemaOrigem }));
  for (const dataEvento of ['2026-08-28T10:15:00', '2026-08-28', '2026-02-30T10:00:00Z', '2026-08-28T24:00:00Z', '2026-08-28T10:15:60Z',
    '2026-08-28t10:15:00z', '2026-08-28T10:15:00+3:00', '2026-08-28T10:15:00-03:60', 20260828]) rejects(body({ dataEvento }));
  for (const unidade of ['almox', 'A', 'UBS_A', '']) rejects(body({ unidade }));
  for (const referencias of [null, 'x', ['abc', 'abc'], ['AB'], Array.from({ length: 21 }, (_, i) => `ref-${i}`)]) rejects(body({ referencias }));
  for (const responsavelDeclarado of ['', ' maria', 'a'.repeat(81), 'maria\ncompras', null]) rejects(body({ responsavelDeclarado }));
  rejects({ ...empenho, payload: { texto: 'x'.repeat(12 * 1024) } }, 413);
  rejects({ ...empenho, payload: { lone: '\ud800' } });
  // O núcleo não é interpretado pela API: campos de negócio são validados pelo contrato.
  eventInput({ ...empenho, nucleo: { qualquer: true } });
});

test('UNKNOWN após timeout é conciliado depois do reinício sem novo submit; conteúdo diferente gera conflito', async () => {
  const f = await fixture();
  try {
    f.ledger.timeout = true;
    const input = eventInput(empenho);
    const result = await f.events.record('almox-admin', op, input);
    assert.equal(result.status, 'UNKNOWN'); assert.equal(result.eventoId, 'compras-emp-2026-0007'); assert.equal(f.ledger.count, 1);
    f.ledger.unavailable = true;
    assert.equal((await f.operations.reconcile('almox-admin', op)).status, 'UNKNOWN');
    await f.store.close();
    const restarted = await OperationStore.open(f.directory);
    f.ledger.unavailable = false;
    const operations = new OperationRunner(f.ledger, restarted);
    const events = new EventService(f.ledger, operations);
    new CatalogService(f.ledger, restarted, operations);
    const reconciled = await operations.reconcile('almox-admin', op);
    assert.equal(reconciled.status, 'VALID'); assert.deepEqual(reconciled.resource, { type: 'event', id: 'compras-emp-2026-0007' });
    const replay = await events.record('almox-admin', op, eventInput(empenho));
    assert.equal(replay.status, 'VALID'); assert.equal(replay.replayed, true); assert.equal(replay.transactionId, result.transactionId);
    assert.equal(f.ledger.count, 1);
    const altered = eventInput({ ...empenho, payload: { ...empenho.payload, valorTotalCentavos: 1 } });
    await assert.rejects(() => events.record('almox-admin', op, altered), (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT');
    await restarted.close();
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('eventos concorrentes com a mesma chave têm um único submit; perda do submit mantém UNKNOWN; INVALID não é reenviado', async () => {
  const f = await fixture();
  try {
    const outcomes = await Promise.all([1, 2].map(() => f.events.record('almox-admin', op, eventInput(empenho))));
    assert.ok(outcomes.every((outcome) => outcome.status === 'VALID')); assert.equal(f.ledger.count, 1);
    f.ledger.submitTransportError = true;
    const second = { ...empenho, envelope: { ...empenho.envelope, eventoId: 'compras-emp-2026-0008' } };
    assert.equal((await f.events.record('almox-admin', op2, eventInput(second))).status, 'UNKNOWN');
    assert.equal((await f.events.record('almox-admin', op2, eventInput(second))).status, 'UNKNOWN');
    assert.equal(f.ledger.count, 2);
    f.ledger.submitTransportError = false; f.ledger.invalid = true;
    const third = { ...empenho, envelope: { ...empenho.envelope, eventoId: 'compras-emp-2026-0009' } };
    const key = '3'.repeat(32);
    assert.equal((await f.events.record('almox-admin', key, eventInput(third))).status, 'INVALID');
    assert.equal((await f.events.record('almox-admin', key, eventInput(third))).status, 'INVALID');
    assert.equal(f.ledger.count, 3);
  } finally { await f.cleanup(); }
});

test('reconciliação não aceita recibo de evento com recurso ou hash diferente', async () => {
  const f = await fixture();
  try {
    f.ledger.timeout = true;
    await f.events.record('almox-admin', op, eventInput(empenho));
    const stored = f.ledger.events.get('compras-emp-2026-0007')!;
    stored.payloadHash = '0'.repeat(64);
    await assert.rejects(() => f.operations.reconcile('almox-admin', op), (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT');
    stored.payloadHash = eventInput(empenho).payloadHash;
    stored.dataEvento = '2026-08-28T13:15:00Z'; // mesmo instante em UTC: normalização aceita.
    assert.equal((await f.operations.reconcile('almox-admin', op)).status, 'VALID');
    f.ledger.operations.get('almox-admin' + op)!.resourceId = 'outro-evento';
    await assert.rejects(() => f.operations.reconcile('almox-admin', op), (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT');
    assert.equal(f.ledger.count, 1);
  } finally { await f.cleanup(); }
});

test('POST /v1/events: criação, repetição, Location, erros do contrato e corpo estrito', async () => {
  const f = await fixture();
  const h = await http(f);
  try {
    // Envia o corpo ao endpoint de registro de eventos.
    const post = (body: unknown, headers: Record<string, string> = h.headers) => fetch(h.base + '/v1/events', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const created = await post(empenho);
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('location'), `/v1/operations/${op}`);
    const json = await created.json() as Record<string, unknown>;
    const expected = eventInput(empenho);
    assert.deepEqual(json, { operationId: op, transactionId: 'b'.repeat(64), status: 'VALID', resource: { type: 'event', id: 'compras-emp-2026-0007' },
      validationCode: 0, replayed: false, eventoId: 'compras-emp-2026-0007', payloadHash: expected.payloadHash, nucleoHash: expected.nucleoHash });
    assert.equal((await post(empenho)).status, 200);
    const operation = await fetch(h.base + '/v1/operations/' + op, { headers: h.headers });
    assert.equal(operation.status, 200);
    assert.deepEqual((await operation.json() as { resource: unknown }).resource, { type: 'event', id: 'compras-emp-2026-0007' });
    assert.equal((await post({ ...empenho, payload: { outro: 1 } })).status, 409);
    assert.equal((await post(empenho, { ...h.headers, 'idempotency-key': 'x' })).status, 400);
    assert.equal((await post(empenho, { ...h.headers, 'content-type': 'text/plain' })).status, 415);
    const duplicateTop = `{"envelope":${JSON.stringify(empenho.envelope)},"envelope":${JSON.stringify(empenho.envelope)},"nucleo":{},"payload":{}}`;
    const duplicateNested = JSON.stringify(empenho).replace('"anexos"', '"observacao":"x","anexos"');
    for (const body of [duplicateTop, duplicateNested, '{', '[]', '{"envelope":1}x', JSON.stringify(empenho).replace('"valorTotalCentavos":7200', '"valorTotalCentavos":1e400')]) {
      assert.equal((await post(body, { ...h.headers, 'idempotency-key': op2 })).status, 400, body.slice(0, 60));
    }
    assert.equal((await post({ ...empenho, payload: { texto: 'x'.repeat(17000) } }, { ...h.headers, 'idempotency-key': op2 })).status, 413);
    const deep = '{"envelope":' + JSON.stringify(empenho.envelope) + ',"nucleo":{},"payload":' + '{"a":'.repeat(70) + '1' + '}'.repeat(70) + '}';
    assert.equal((await post(deep, { ...h.headers, 'idempotency-key': op2 })).status, 400);
    const codes: [string, number, string][] = [['MEDLOG_INSUFFICIENT_STOCK', 409, 'INSUFFICIENT_STOCK'], ['MEDLOG_BALANCE_EXCEEDED', 409, 'BALANCE_EXCEEDED'],
      ['MEDLOG_REFERENCE_INVALID', 422, 'REFERENCE_INVALID'], ['MEDLOG_VALIDATION', 400, 'VALIDATION_ERROR'], ['MEDLOG_ALREADY_EXISTS', 409, 'ALREADY_EXISTS']];
    for (const [prefix, status, code] of codes) {
      f.ledger.prepareError = prefix;
      const response = await post({ ...empenho, envelope: { ...empenho.envelope, eventoId: 'compras-emp-2026-0099' } }, { ...h.headers, 'idempotency-key': op2 });
      assert.equal(response.status, status, prefix);
      const error = await response.json() as { error: { code: string; message: string } };
      assert.equal(error.error.code, code); assert.ok(!error.error.message.includes('diagnóstico'));
    }
    // O catálogo continua aceitando somente objetos planos de texto.
    const nested = await fetch(h.base + '/v1/medications', { method: 'POST', headers: h.headers, body: JSON.stringify({ id: dipirona, name: { x: 1 } }) });
    assert.equal(nested.status, 400);
    const logText = JSON.stringify(h.logs);
    assert.ok(!logText.includes('11222333000144') && !logText.includes('compras-emp') && !logText.includes(h.tokens[0]!));
    assert.equal(f.ledger.count, 1);
  } finally { await h.close(); await f.cleanup(); }
});

test('verify recalcula os hashes, compara com o registro público e não escreve nada', async () => {
  const f = await fixture();
  const h = await http(f);
  try {
    await f.events.record('almox-admin', op, eventInput(empenho));
    const count = f.ledger.count;
    // Solicita a verificação do empenho de teste.
    const verify = (body: unknown) => fetch(h.base + '/v1/events/compras-emp-2026-0007/verify', { method: 'POST', headers: { authorization: h.headers.authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const expected = eventInput(empenho);
    const ok = await verify({ payload: { valorTotalCentavos: 7200, observacao: 'Empenho do pregão 12/2026', anexos: ['nota-empenho.pdf'] }, nucleo: empenho.nucleo });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { eventoId: 'compras-emp-2026-0007',
      payloadHash: { esperado: expected.payloadHash, calculado: expected.payloadHash, confere: true },
      nucleoHash: { esperado: expected.nucleoHash, calculado: expected.nucleoHash, confere: true },
      transactionId: 'b'.repeat(64), recordedAt: '2026-08-28T13:15:02Z', autor: { mspId: 'Org1MSP', id: 'x509::CN=almox-admin' }, blockNumber: 42 });
    assert.deepEqual(f.ledger.blockQueries, ['b'.repeat(64)]);
    f.ledger.block = new Error('qscc indisponível');
    const tampered = await verify({ payload: { ...empenho.payload, valorTotalCentavos: 7201 } });
    assert.equal(tampered.status, 200);
    const body = await tampered.json() as Record<string, { confere: boolean; calculado: string }>;
    assert.equal(body.payloadHash!.confere, false); assert.notEqual(body.payloadHash!.calculado, expected.payloadHash);
    assert.ok(!('nucleoHash' in body)); assert.ok(!('blockNumber' in body));
    for (const invalid of [{}, { payload: [] }, { payload: {}, nucleo: 'x' }, { payload: {}, extra: 1 }]) assert.equal((await verify(invalid)).status, 400);
    const missing = await fetch(h.base + '/v1/events/inexistente-1/verify', { method: 'POST', headers: h.headers, body: '{"payload":{}}' });
    assert.equal(missing.status, 404);
    assert.equal(f.ledger.count, count); assert.equal(f.ledger.proposals.length, 1);
  } finally { await h.close(); await f.cleanup(); }
});

test('consultas repassam ao contrato os argumentos na ordem da especificação', async () => {
  const f = await fixture();
  const h = await http(f);
  // Consulta a rota de teste com as credenciais do operador.
  const get = async (path: string) => {
    const response = await fetch(h.base + path, { headers: { authorization: h.headers.authorization } });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  try {
    f.ledger.events.set('almox-rec-2026-0001', { eventoId: 'almox-rec-2026-0001', privado: { nucleo: {}, payload: '{}' } });
    assert.deepEqual(await get('/v1/events/almox-rec-2026-0001'), { eventoId: 'almox-rec-2026-0001', privado: { nucleo: {}, payload: '{}' } });
    assert.deepEqual(await get('/v1/events'), { method: 'QueryEvents', args: ['{}', '20', ''] });
    const query = `/v1/events?tipo=DISPENSACAO&unidade=UBS-A&medicamentoId=${dipirona}&lote=L-A1&recebimentoId=almox-rec-2026-0001` +
      '&referencia=almox-transf-2026-0001&de=2026-09-01T00:00:00-03:00&ate=2026-09-30T23:59:59-03:00&pageSize=50&bookmark=g1AAAA';
    assert.deepEqual(await get(query), { method: 'QueryEvents', args: [
      `{"ate":"2026-09-30T23:59:59-03:00","de":"2026-09-01T00:00:00-03:00","lote":"L-A1","medicamentoId":"${dipirona}","recebimentoId":"almox-rec-2026-0001",` +
      '"referencia":"almox-transf-2026-0001","tipo":"DISPENSACAO","unidade":"UBS-A"}', '50', 'g1AAAA'] });
    assert.deepEqual(await get('/v1/events/almox-rec-2026-0001/trace'), { method: 'TraceEvent', args: ['almox-rec-2026-0001'] });
    assert.deepEqual(await get('/v1/units/UBS-A/position?at=2026-09-10T12%3A00%3A00-03%3A00'), { method: 'GetPositionAt', args: ['UBS-A', '2026-09-10T12:00:00-03:00'] });
    assert.deepEqual(await get('/v1/patients/SYNTHETIC-CPF-0001/dispensations'), { method: 'GetPatientDispensations', args: ['SYNTHETIC-CPF-0001'] });
    assert.deepEqual(await get('/v1/purchases/compras-proc-2026-0012/balance'), { method: 'GetPurchaseBalance', args: ['compras-proc-2026-0012'] });
    assert.deepEqual(f.ledger.evaluations.map((call) => call.method),
      ['GetEvent', 'QueryEvents', 'QueryEvents', 'TraceEvent', 'GetPositionAt', 'GetPatientDispensations', 'GetPurchaseBalance']);
    // A rota parametrizada não registra CPF nem IDs no log técnico.
    const logText = JSON.stringify(h.logs);
    assert.ok(!logText.includes('SYNTHETIC-CPF') && !logText.includes('almox-rec'));
    assert.ok(h.logs.some((entry) => entry.route === '/v1/patients/:cpf/dispensations'));
  } finally { await h.close(); await f.cleanup(); }
});

test('parâmetros inválidos, desconhecidos ou duplicados são rejeitados antes do ledger', async () => {
  const f = await fixture();
  const h = await http(f);
  try {
    const paths = ['/v1/events?x=1', '/v1/events?tipo=OUTRO', '/v1/events?tipo=PERDA&tipo=PERDA', '/v1/events?unidade=ubs-a',
      '/v1/events?medicamentoId=123', '/v1/events?lote=%20L1', '/v1/events?lote=' + 'x'.repeat(65), '/v1/events?recebimentoId=AB',
      '/v1/events?referencia=a', '/v1/events?de=2026-09-01', '/v1/events?ate=2026-09-01T00:00:00', '/v1/events?pageSize=0',
      '/v1/events?pageSize=101', '/v1/events?bookmark=' + 'x'.repeat(2049), '/v1/events?de=2026-09-02T00:00:00Z&ate=2026-09-01T00:00:00Z',
      '/v1/events/AB', '/v1/events/abc?x=1', '/v1/events/AB/trace', '/v1/events/abc/trace?x=1',
      '/v1/units/UBS-A/position', '/v1/units/UBS-A/position?at=ontem', '/v1/units/ubs-a/position?at=2026-09-10T12:00:00Z',
      '/v1/units/UBS-A/position?at=2026-09-10T12:00:00Z&at=2026-09-11T12:00:00Z', '/v1/units/UBS-A/position?at=2026-09-10T12:00:00Z&x=1',
      '/v1/patients/12345678900/dispensations', '/v1/patients/SYNTHETIC-CPF-/dispensations', '/v1/patients/SYNTHETIC-CPF-0001/dispensations?x=1',
      '/v1/patients/SYNTHETIC-CPF-' + '1'.repeat(41) + '/dispensations', '/v1/purchases/AB/balance', '/v1/purchases/compras-proc-1/balance?x=1'];
    for (const path of paths) {
      const response = await fetch(h.base + path, { headers: { authorization: h.headers.authorization } });
      assert.equal(response.status, 400, path);
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'VALIDATION_ERROR');
    }
    assert.equal((await fetch(h.base + '/v1/events/abc/verify?x=1', { method: 'POST', headers: h.headers, body: '{"payload":{}}' })).status, 400);
    assert.equal((await fetch(h.base + '/v1/events?x=1', { method: 'POST', headers: h.headers, body: JSON.stringify(empenho) })).status, 400);
    assert.equal(f.ledger.evaluations.length, 0); assert.equal(f.ledger.proposals.length, 0);
    assert.throws(() => eventQuery(new URLSearchParams('de=2026-09-01T00:00:00Z&de=2026-09-02T00:00:00Z')), ApiError);
  } finally { await h.close(); await f.cleanup(); }
});

test('rotas de eventos exigem Bearer válido e respeitam erros do contrato nas consultas', async () => {
  const f = await fixture();
  const h = await http(f);
  try {
    const routes: [string, string][] = [['POST', '/v1/events'], ['GET', '/v1/events'], ['GET', '/v1/events/abc'], ['GET', '/v1/events/abc/trace'],
      ['POST', '/v1/events/abc/verify'], ['GET', '/v1/units/UBS-A/position?at=2026-09-10T12:00:00Z'], ['GET', '/v1/patients/SYNTHETIC-CPF-0001/dispensations'],
      ['GET', '/v1/purchases/compras-proc-2026-0012/balance']];
    for (const [method, path] of routes) {
      for (const authorization of [undefined, 'Bearer ' + 'A'.repeat(43), 'Basic x']) {
        const response = await fetch(h.base + path, { method, headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: method === 'POST' ? '{}' : undefined });
        assert.equal(response.status, 401, `${method} ${path}`);
        assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      }
    }
    // Simula uma recusa de acesso pelo contrato.
    f.ledger.evaluateEvent = async () => { throw new Error('MEDLOG_FORBIDDEN: segredo'); };
    const denied = await fetch(h.base + '/v1/purchases/compras-proc-2026-0012/balance', { headers: { authorization: `Bearer ${h.tokens[1]}` } });
    assert.equal(denied.status, 403);
    // Simula indisponibilidade da conexão.
    f.ledger.evaluateEvent = async () => { throw new Error('connection refused'); };
    assert.equal((await fetch(h.base + '/v1/events', { headers: { authorization: h.headers.authorization } })).status, 503);
    assert.equal(f.ledger.proposals.length, 0);
  } finally { await h.close(); await f.cleanup(); }
});

test('mapeamento dos novos códigos do contrato e decodificação do número do bloco', () => {
  assert.deepEqual([409, 'INSUFFICIENT_STOCK'], [gatewayError(new Error('MEDLOG_INSUFFICIENT_STOCK: x')).status, gatewayError(new Error('MEDLOG_INSUFFICIENT_STOCK: x')).code]);
  assert.equal(gatewayError({ details: [{ message: 'chaincode response 500, MEDLOG_REFERENCE_INVALID: x' }] }).status, 422);
  assert.equal(gatewayError({ message: 'MEDLOG_BALANCE_EXCEEDED' }).code, 'BALANCE_EXCEEDED');
  // Block { header(1) { number(1)=300, previous_hash(2), data_hash(3) }, data(2), metadata(3) }
  const header = Buffer.from([0x08, 0xac, 0x02, 0x12, 0x02, 0xaa, 0xbb, 0x1a, 0x01, 0xcc]);
  const block = Buffer.concat([Buffer.from([0x0a, header.length]), header, Buffer.from([0x12, 0x02, 0x0a, 0x00, 0x1a, 0x00])]);
  assert.equal(blockNumberFromBlock(block), 300);
  assert.equal(blockNumberFromBlock(Buffer.from([0x0a, 0x02, 0x12, 0x00])), 0);
  assert.equal(blockNumberFromBlock(Buffer.from([0x12, 0x00])), undefined);
  assert.equal(blockNumberFromBlock(Buffer.from([0x0a, 0x05, 0x08])), undefined);
  assert.equal(blockNumberFromBlock(Buffer.from([0x0a, 0x0b, 0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])), undefined);
});
