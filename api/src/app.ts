import { randomUUID } from 'node:crypto';
import { registerDocs } from './docs.js';
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler, type Response } from 'express';
import { authenticate } from './auth.js';
import type { OperatorConfig } from './config.js';
import { CatalogService, type WriteOutcome } from './catalog-service.js';
import { ApiError } from './errors.js';
import type { EventService } from './event-service.js';
import { eventId, eventInput, eventQuery, noQuery, patientCpf, positionQuery, verifyEventJson, verifyInput } from './event-validation.js';
import { catalogInput, operationId, pagination, resourceId, verifyCatalogJson, type ResourceType } from './validation.js';

export type TechnicalLogger = (event: { requestId: string; method: string; route: string; status: number; durationMs: number }) => void;

// Configura os filtros HTTP e as rotas da API.
export function createApp(identities: OperatorConfig[], catalog: CatalogService, logger: TechnicalLogger = (event) => process.stdout.write(JSON.stringify(event) + '\n'), events?: EventService) {
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', false);
  // Identifica a requisição e registra o tempo de resposta.
  app.use((request, response, next) => {
    const started = performance.now();
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.set({ 'X-Request-Id': requestId, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.on('finish', () => logger({ requestId, method: request.method, route: request.route?.path ?? 'unmatched', status: response.statusCode, durationMs: Math.round(performance.now() - started) }));
    next();
  });
  // Informa que a API está em execução.
  app.get('/health', (_request, response) => { response.json({ status: 'up' }); });
  registerDocs(app);
  app.use(authenticate(identities));
  // Catálogo aceita só objetos planos de texto; eventos aceitam JSON aninhado (núcleo/payload), também sem chaves duplicadas.
  const catalogJson = express.json({ limit: '16kb', strict: true, inflate: false, verify: (_request, _response, buffer) => verifyCatalogJson(buffer) });
  // Valida o JSON aninhado do evento e rejeita chaves duplicadas.
  const eventJson = express.json({ limit: '16kb', strict: true, inflate: false, verify: (_request, _response, buffer) => verifyEventJson(buffer) });
  // Seleciona o validador JSON conforme a rota.
  app.use((request, response, next) => (events && /^\/v1\/events(\/|$)/.test(request.path) ? eventJson : catalogJson)(request, response, next));
  const writes = new Map<string, { started: number; count: number }>();
  // Limita cada operador a 120 requisições por minuto.
  const rateLimit: RequestHandler = (_request, response, next) => {
    const id = (response.locals.operator as OperatorConfig).id;
    const now = Date.now();
    const state = writes.get(id);
    if (!state || now - state.started >= 60_000) writes.set(id, { started: now, count: 1 });
    else if (++state.count > 120) return next(new ApiError(429, 'RATE_LIMITED', 'Limite de requisições por minuto atingido.'));
    next();
  };
  app.use(rateLimit);
  for (const [path, type] of [['medications', 'medication'], ['units', 'unit']] as const) {
    // Lista uma página de cadastros.
    app.get(`/v1/${path}`, async (request, response) => {
      const page = pagination(new URL(request.originalUrl, 'http://127.0.0.1').searchParams);
      response.json(await catalog.list((response.locals.operator as OperatorConfig).id, type, page));
    });
    // Cria o cadastro com a chave de idempotência recebida.
    app.post(`/v1/${path}`, async (request, response) => {
      if (!request.is('application/json')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type application/json.');
      const opId = operationId(request.headers['idempotency-key']);
      const input = catalogInput(type, request.body);
      const result = await catalog.create((response.locals.operator as OperatorConfig).id, type, opId, input);
      response.set('Location', `/v1/operations/${opId}`);
      response.status(outcomeStatus(result, true)).json(result);
    });
    // Busca um cadastro pelo identificador.
    app.get(`/v1/${path}/:id`, async (request, response) => {
      response.json(await catalog.get((response.locals.operator as OperatorConfig).id, type as ResourceType, resourceId(type, request.params.id)));
    });
  }
  // Consulta o estoque da unidade.
  app.get('/v1/units/:id/inventory', async (request, response) => {
    if (new URL(request.originalUrl, 'http://127.0.0.1').search) throw new ApiError(400, 'VALIDATION_ERROR', 'Consulta de estoque não aceita parâmetros adicionais.');
    response.json(await catalog.getInventory((response.locals.operator as OperatorConfig).id, resourceId('unit', request.params.id)));
  });
  if (events) registerEventRoutes(app, events);
  // Reconcilia a operação com o recibo no ledger.
  app.get('/v1/operations/:operationId', async (request, response) => {
    const result = await catalog.reconcile((response.locals.operator as OperatorConfig).id, operationId(request.params.operationId));
    response.status(outcomeStatus(result, false)).json(result);
  });
  // Encaminha rotas desconhecidas ao tratamento de erros.
  app.use((_request, _response, next) => next(new ApiError(404, 'ROUTE_NOT_FOUND', 'Endpoint não encontrado.')));
  // Converte falhas em respostas públicas sem expor diagnósticos internos.
  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    const parser = error as { type?: unknown };
    let apiError: ApiError;
    if (error instanceof ApiError) apiError = error;
    else if (parser?.type === 'entity.too.large') apiError = new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Corpo excede 16 KiB.');
    else if (parser?.type === 'encoding.unsupported' || parser?.type === 'charset.unsupported') apiError = new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Codificação não suportada.');
    else if (parser?.type === 'entity.parse.failed') apiError = new ApiError(400, 'VALIDATION_ERROR', 'JSON inválido.');
    else apiError = new ApiError(500, 'INTERNAL_ERROR', 'Não foi possível concluir a requisição.');
    if (apiError.status === 401) response.set('WWW-Authenticate', 'Bearer');
    response.status(apiError.status).json({ error: { code: apiError.code, message: apiError.message }, requestId: response.locals.requestId });
  };
  app.use(errorHandler);
  return app;
}

// Extrai os parâmetros da URL original.
function search(request: Request): URLSearchParams {
  return new URL(request.originalUrl, 'http://127.0.0.1').searchParams;
}

// Recupera o operador autenticado da requisição.
function operatorOf(response: Response): string {
  return (response.locals.operator as OperatorConfig).id;
}

/** Rotas de eventos: formato validado aqui, regras de negócio no chaincode. */
function registerEventRoutes(app: Express, events: EventService): void {
  // Valida e registra o evento de origem.
  app.post('/v1/events', async (request, response) => {
    if (!request.is('application/json')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type application/json.');
    noQuery(search(request));
    const opId = operationId(request.headers['idempotency-key']);
    const result = await events.record(operatorOf(response), opId, eventInput(request.body));
    response.set('Location', `/v1/operations/${opId}`);
    response.status(outcomeStatus(result, true)).json(result);
  });
  // Lista os eventos que atendem aos filtros.
  app.get('/v1/events', async (request, response) => {
    const { filterJson, page } = eventQuery(search(request));
    response.json(await events.query(operatorOf(response), filterJson, page));
  });
  // Consulta os detalhes de um evento.
  app.get('/v1/events/:eventoId', async (request, response) => {
    noQuery(search(request));
    response.json(await events.get(operatorOf(response), eventId(request.params.eventoId)));
  });
  // Rastreia os vínculos do evento.
  app.get('/v1/events/:eventoId/trace', async (request, response) => {
    noQuery(search(request));
    response.json(await events.trace(operatorOf(response), eventId(request.params.eventoId)));
  });
  // Compara o conteúdo enviado com os hashes registrados.
  app.post('/v1/events/:eventoId/verify', async (request, response) => {
    if (!request.is('application/json')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type application/json.');
    noQuery(search(request));
    const id = eventId(request.params.eventoId);
    response.json(await events.verify(operatorOf(response), id, verifyInput(request.body)));
  });
  // Consulta a posição da unidade na data solicitada.
  app.get('/v1/units/:id/position', async (request, response) => {
    const at = positionQuery(search(request));
    response.json(await events.positionAt(operatorOf(response), resourceId('unit', request.params.id), at));
  });
  // Busca as dispensações do paciente.
  app.get('/v1/patients/:cpf/dispensations', async (request, response) => {
    noQuery(search(request));
    response.json(await events.patientHistory(operatorOf(response), patientCpf(request.params.cpf)));
  });
  // Consulta o saldo do processo de compra.
  app.get('/v1/purchases/:processoId/balance', async (request, response) => {
    noQuery(search(request));
    response.json(await events.purchaseBalance(operatorOf(response), eventId(request.params.processoId)));
  });
}

// Escolhe o código HTTP conforme o resultado da escrita.
function outcomeStatus(outcome: WriteOutcome, create: boolean): number {
  if (outcome.status === 'UNKNOWN') return 202;
  if (outcome.status === 'INVALID') return 409;
  return create && !outcome.replayed ? 201 : 200;
}
