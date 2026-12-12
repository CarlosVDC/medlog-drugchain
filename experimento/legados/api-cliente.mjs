// Cliente HTTP mínimo da API MedLog para os legados simulados e o executor do experimento.
//
// - Cada cliente fala com uma única identidade (token Bearer); o token nunca é impresso nem gravado.
// - Limitador de 100 requisições por 60 s deslizantes por identidade,
//   abaixo do limite de 120/min da API, com reserva explícita antes das janelas temporizadas.
// - Respostas 202 (UNKNOWN) são conciliadas por GET /v1/operations/:id a cada 1 s por até 30 s,
//   sem nova submissão.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LIMITE_REQUISICOES = 100;
export const JANELA_LIMITE_MS = 60_000;

/** Carrega o mapa identidade → token a partir de MEDLOG_API_TOKENS ou do runtime CA padrão. */
export function carregarTokens(caminho = process.env.MEDLOG_API_TOKENS) {
  const runtime = process.env.MEDLOG_RUNTIME_DIR || join(homedir(), 'medlog-runtime', 'ca');
  const arquivo = caminho || join(runtime, 'api', 'tokens.json');
  const lista = JSON.parse(readFileSync(arquivo, 'utf8'));
  return new Map(lista.map((entrada) => [entrada.id, entrada.token]));
}

/** Janela deslizante de envios por identidade, compartilhada por todos os clientes do processo. */
export class LimitadorDeslizante {
  // Configura a janela de requisições e o relógio do limitador.
  constructor(limite = LIMITE_REQUISICOES, janelaMs = JANELA_LIMITE_MS, agora = () => Date.now()) {
    this.limite = limite;
    this.janelaMs = janelaMs;
    this.agora = agora;
    this.envios = new Map();
  }

  // Descarta acessos fora da janela e devolve os da identidade.
  #lista(identidade) {
    const corte = this.agora() - this.janelaMs;
    const lista = (this.envios.get(identidade) ?? []).filter((instante) => instante > corte);
    this.envios.set(identidade, lista);
    return lista;
  }

  // Calcula quantas requisições a identidade ainda pode fazer.
  livres(identidade) {
    return this.limite - this.#lista(identidade).length;
  }

  /** Espera até haver `quantidade` vagas livres para a identidade. Não consome as vagas. */
  async reservar(identidade, quantidade = 1) {
    if (quantidade > this.limite) throw new Error('Reserva maior que o limite da janela.');
    for (;;) {
      const lista = this.#lista(identidade);
      if (this.limite - lista.length >= quantidade) return;
      // Faltam `precisa` vagas: espera a expiração do envio de índice precisa − 1 (lista em ordem cronológica).
      const precisa = quantidade - (this.limite - lista.length);
      const liberaEm = lista[precisa - 1] + this.janelaMs - this.agora() + 5;
      await new Promise((resolve) => setTimeout(resolve, Math.max(liberaEm, 5)));
    }
  }

  /** Consome uma vaga, esperando se necessário. */
  async consumir(identidade) {
    await this.reservar(identidade, 1);
    this.#lista(identidade).push(this.agora());
  }
}

export const limitadorGlobal = new LimitadorDeslizante();

export class ClienteApi {
  // Configura o acesso do sistema à API e exige credenciais.
  constructor({ baseUrl = process.env.MEDLOG_API_URL || 'http://127.0.0.1:3000', identidade, token, limitador = limitadorGlobal, fetchImpl = fetch }) {
    if (!identidade || !token) throw new Error(`Token ausente para a identidade ${identidade}.`);
    this.baseUrl = baseUrl;
    this.identidade = identidade;
    this.limitador = limitador;
    this.fetch = fetchImpl;
    Object.defineProperty(this, 'token', { value: token, enumerable: false });
  }

  // Mede a requisição e devolve a resposta com status zero se houver erro de transporte.
  async requisitar(metodo, caminho, corpo, chaveIdempotencia) {
    await this.limitador.consumir(this.identidade);
    const headers = { Authorization: `Bearer ${this.token}` };
    if (corpo !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (chaveIdempotencia) headers['Idempotency-Key'] = chaveIdempotencia;
    }
    const inicioUtc = new Date().toISOString();
    const inicio = process.hrtime.bigint();
    try {
      const resposta = await this.fetch(this.baseUrl + caminho, { method: metodo, headers, body: corpo === undefined ? undefined : (typeof corpo === 'string' ? corpo : JSON.stringify(corpo)) });
      const texto = await resposta.text();
      let body;
      try { body = texto ? JSON.parse(texto) : undefined; } catch { body = undefined; }
      return { metodo, caminho, status: resposta.status, body, requestId: resposta.headers.get('x-request-id') ?? null, inicioUtc,
        duracaoMs: Number(process.hrtime.bigint() - inicio) / 1e6 };
    } catch (erro) {
      return { metodo, caminho, status: 0, body: undefined, requestId: null, inicioUtc, duracaoMs: Number(process.hrtime.bigint() - inicio) / 1e6,
        erro: String(erro?.cause?.code ?? erro?.message ?? erro) };
    }
  }

  // Consulta a API com a identidade do sistema.
  get(caminho) { return this.requisitar('GET', caminho); }
  // Envia dados à API com a identidade do sistema.
  post(caminho, corpo, chave) { return this.requisitar('POST', caminho, corpo, chave); }

  // Publica o registro e consulta operações inconclusivas sem reenviar a escrita.
  async gravar(caminho, corpo, chave, { intervaloMs = 1000, limiteMs = 30_000 } = {}) {
    const resposta = await this.post(caminho, corpo, chave);
    if (resposta.status !== 202) return resposta;
    const consultas = [];
    const fim = Date.now() + limiteMs;
    while (Date.now() < fim) {
      await new Promise((resolve) => setTimeout(resolve, intervaloMs));
      const consulta = await this.get(`/v1/operations/${chave}`);
      consultas.push(resumoResposta(consulta));
      if (consulta.body?.status === 'VALID' || consulta.body?.status === 'INVALID') return { ...consulta, conciliacao: consultas, respostaInicial: resumoResposta(resposta) };
    }
    return { ...resposta, conciliacao: consultas, semResolucao: true };
  }
}

/** Resumo sanitizado de uma resposta para as evidências (sem token, sem corpo privado). */
export function resumoResposta(resposta) {
  if (!resposta) return null;
  const body = resposta.body ?? {};
  return {
    endpoint: `${resposta.metodo ?? ''} ${resposta.caminho ?? ''}`.trim(),
    requestId: resposta.requestId ?? null,
    status: resposta.status,
    codigo: body?.error?.code ?? body?.status ?? null,
    transacaoId: body?.transactionId ?? null,
    replayed: body?.replayed ?? null,
    codigoValidacao: body?.validationCode ?? null,
    inicioUtc: resposta.inicioUtc ?? null,
    duracaoMs: resposta.duracaoMs ?? null,
    ...(resposta.erro ? { erro: resposta.erro } : {}),
  };
}

/** Cria um cliente por identidade, todos com o mesmo limitador. */
export function clientes(identidades, { tokens = carregarTokens(), baseUrl, limitador = limitadorGlobal, fetchImpl } = {}) {
  const mapa = {};
  for (const identidade of identidades) mapa[identidade] = new ClienteApi({ baseUrl, identidade, token: tokens.get(identidade), limitador, fetchImpl });
  return mapa;
}
