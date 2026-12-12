import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApp, type TechnicalLogger } from '../src/app.js';
import { CatalogService, type CatalogLedger, type CommittedOperation, type PreparedWrite } from '../src/catalog-service.js';
import { OperationStore } from '../src/operation-store.js';
import { ApiError } from '../src/errors.js';
import type { OperatorConfig } from '../src/config.js';
import { catalogInput, type CatalogInput, type ResourceType } from '../src/validation.js';

const op = '1'.repeat(32);
const input = { id: '2'.repeat(32), name: 'Dipirona', activeIngredient: 'Dipirona sódica', strength: '500 mg', dosageForm: 'Comprimido', unit: 'comprimido' };

class TestLedger implements CatalogLedger {
  count = 0;
  timeout = false;
  unavailable = false;
  invalid = false;
  submitTransportError = false;
  operations = new Map<string, CommittedOperation>();
  resources = new Map<string, unknown>();
  // Simula uma página do catálogo.
  async list() { return { items: [...this.resources.values()], bookmark: '', fetchedRecordsCount: this.resources.size }; }
  // Simula o estoque da localização.
  async getInventory(_operatorId: string, location: string) { return { location, items: [] }; }
  // Busca o cadastro no ledger simulado.
  async get(_operatorId: string, _type: ResourceType, id: string) { return this.resources.get(id); }
  // Consulta o recibo simulado do operador.
  async getOperation(operatorId: string, operationId: string) {
    if (this.unavailable) throw new Error('UNAVAILABLE');
    const value = this.operations.get(operatorId + operationId);
    if (!value) throw new ApiError(404, 'NOT_FOUND', 'Ausente');
    return value;
  }
  // Prepara uma escrita de teste no catálogo.
  async prepare(operatorId: string, type: ResourceType, operationId: string, value: CatalogInput): Promise<PreparedWrite> {
    if (operatorId === 'ubs-a') throw new Error('MEDLOG_FORBIDDEN: private diagnostic never exposed');
    // Simula o envio do cadastro e a geração do recibo.
    return { transactionId: 'a'.repeat(64), submit: async () => {
      this.count++;
      if (this.submitTransportError) throw new Error('SUBMIT_TRANSPORT_LOST');
      if (!this.invalid) {
        this.operations.set(operatorId + operationId, { operationId, transactionId: 'a'.repeat(64), resourceType: type, resourceId: value.id });
        this.resources.set(value.id, { id: value.id, ...value.payload });
      }
      // Simula confirmação, invalidação ou expiração do prazo.
      return { commitBytes: 'private-base64', status: async () => {
        if (this.timeout) throw new Error('DEADLINE');
        return { successful: !this.invalid, code: this.invalid ? 11 : 0 };
      } };
    } };
  }
  // Simula a confirmação ou indisponibilidade da rede.
  async status() {
    if (this.unavailable) throw new Error('UNAVAILABLE');
    return { successful: !this.invalid, code: this.invalid ? 11 : 0 };
  }
}

// Monta a API de teste com um ledger simulado.
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'medlog-api-test-'));
  const store = await OperationStore.open(directory);
  const ledger = new TestLedger();
  // Fecha o diário e remove a pasta temporária.
  return { directory, store, ledger, service: new CatalogService(ledger, store), cleanup: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('timeout pós-submit conserva UNKNOWN, reconcilia o commit e não reenvia após restart', async () => {
  const f = await fixture();
  try {
    f.ledger.timeout = true;
    const result = await f.service.create('almox-admin', 'medication', op, catalogInput('medication', input));
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(f.ledger.count, 1);
    f.ledger.unavailable = true;
    assert.equal((await f.service.reconcile('almox-admin', op)).status, 'UNKNOWN');
    await f.store.close();
    const restarted = await OperationStore.open(f.directory);
    f.ledger.unavailable = false;
    const service = new CatalogService(f.ledger, restarted);
    const replay = await service.create('almox-admin', 'medication', op, catalogInput('medication', input));
    assert.equal(replay.status, 'VALID');
    assert.equal(replay.transactionId, result.transactionId);
    assert.equal(f.ledger.count, 1);
    await assert.rejects(() => service.create('almox-admin', 'medication', op, catalogInput('medication', { ...input, strength: '1 g' })), (error: unknown) => error instanceof ApiError && error.status === 409);
    await restarted.close();
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('duas requisições concorrentes da mesma operação têm um único submit', async () => {
  const f = await fixture();
  try {
    const outcomes = await Promise.all([1, 2].map(() => f.service.create('almox-admin', 'medication', op, catalogInput('medication', input))));
    assert.ok(outcomes.every((outcome) => outcome.status === 'VALID'));
    assert.equal(f.ledger.count, 1);
  } finally { await f.cleanup(); }
});

test('perda da resposta de submit sem recibo mantém UNKNOWN e nunca libera a chave automaticamente', async () => {
  const f = await fixture();
  try {
    f.ledger.submitTransportError = true;
    const initial = await f.service.create('almox-admin', 'medication', op, catalogInput('medication', input));
    assert.equal(initial.status, 'UNKNOWN');
    const repeat = await f.service.create('almox-admin', 'medication', op, catalogInput('medication', input));
    assert.equal(repeat.status, 'UNKNOWN'); assert.equal(repeat.transactionId, initial.transactionId);
    assert.equal(f.ledger.count, 1);
  } finally { await f.cleanup(); }
});

test('commit INVALID é resposta de falha e não é reenviado', async () => {
  const f = await fixture();
  try {
    f.ledger.invalid = true;
    const result = await f.service.create('almox-admin', 'medication', op, catalogInput('medication', input));
    assert.equal(result.status, 'INVALID'); assert.equal(result.validationCode, 11);
    assert.equal((await f.service.create('almox-admin', 'medication', op, catalogInput('medication', input))).status, 'INVALID');
    assert.equal(f.ledger.count, 1);
  } finally { await f.cleanup(); }
});

test('reconciliação não converte recibo com recurso ou conteúdo diferente em sucesso', async () => {
  const f = await fixture();
  try {
    f.ledger.timeout = true;
    await f.service.create('almox-admin', 'medication', op, catalogInput('medication', input));
    f.ledger.operations.get('almox-admin' + op)!.resourceId = '3'.repeat(32);
    await assert.rejects(() => f.service.reconcile('almox-admin', op), (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT');
    f.ledger.operations.get('almox-admin' + op)!.resourceId = input.id;
    f.ledger.resources.set(input.id, { ...input, strength: '1 g' });
    await assert.rejects(() => f.service.reconcile('almox-admin', op), (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT');
    assert.equal(f.ledger.count, 1);
  } finally { await f.cleanup(); }
});

test('HTTP autentica, valida, aplica erros estáveis e mantém logs sem credenciais/payload', async () => {
  const f = await fixture();
  const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  const operators = tokens.map((token, i) => ({ id: i ? 'ubs-a' : 'almox-admin', tokenSha256: createHash('sha256').update(token).digest('hex') })) as OperatorConfig[];
  const logs: Parameters<TechnicalLogger>[0][] = [];
  const server = createApp(operators, f.service, (event) => logs.push(event)).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${tokens[0]}`, 'content-type': 'application/json', 'idempotency-key': op };
  try {
    assert.equal((await fetch(base + '/v1/medications/' + input.id)).status, 401);
    assert.equal((await fetch(base + '/v1/medications', { method: 'POST', headers, body: JSON.stringify({ ...input, role: 'admin' }) })).status, 400);
    assert.equal((await fetch(base + '/v1/medications', { method: 'POST', headers, body: '{' })).status, 400);
    assert.equal((await fetch(base + '/v1/medications', { method: 'POST', headers, body: JSON.stringify({ ...input, name: 'x'.repeat(17000) }) })).status, 413);
    const denied = await fetch(base + '/v1/medications', { method: 'POST', headers: { ...headers, authorization: `Bearer ${tokens[1]}` }, body: JSON.stringify(input) });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as { error: { code: string } }).error.code, 'FORBIDDEN');
    const created = await fetch(base + '/v1/medications', { method: 'POST', headers, body: JSON.stringify(input) });
    assert.equal(created.status, 201);
    const replay = await fetch(base + '/v1/medications', { method: 'POST', headers, body: JSON.stringify(input) });
    assert.equal(replay.status, 200);
    const listed = await fetch(base + '/v1/medications?pageSize=1', { headers });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json() as { items: unknown[] }).items.length, 1);
    for (const suffix of ['pageSize=0', 'pageSize=101', 'pageSize=2&pageSize=3', 'unknown=1', 'bookmark=' + 'x'.repeat(2049)]) {
      assert.equal((await fetch(base + '/v1/units?' + suffix, { headers })).status, 400);
    }
    assert.equal((await fetch(base + '/v1/units/UBS-A/inventory', { headers })).status, 200);
    assert.equal((await fetch(base + '/v1/units/UBS-A/inventory?cpf=123', { headers })).status, 400);
    const logText = JSON.stringify(logs);
    assert.ok(tokens.every((token) => !logText.includes(token)));
    assert.ok(!logText.includes(input.name)); assert.ok(!logText.includes(input.id));
    assert.equal(f.ledger.count, 1);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await f.cleanup(); }
});
