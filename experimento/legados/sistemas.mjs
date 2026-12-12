// Três sistemas legados simulados do experimento.
//
//   S1 aquisição/empenho   → s1.sqlite, identidade sys-compras     (Org1MSP, ALMOX)
//   S2 distribuição/estoque → s2.sqlite, identidade sys-almox       (Org1MSP, ALMOX)
//   S3 dispensação          → s3.sqlite, identidade sys-dispensacao (Org2MSP, UBS-A)
//
// Cada sistema grava o fato no próprio SQLite, em colunas de negócio normalizadas, e só
// depois publica {envelope, nucleo, payload} na API, sempre remontando o JSON a partir das
// linhas persistidas. Não há cópia do JSON enviado: o conteúdo é reconstruído das linhas
// atuais. O recibo da publicação fica na tabela
// `publicacao`, fora dos campos de negócio que o injetor altera. Depois de publicado, um
// fato nunca é republicado automaticamente (a publicação recusa evento já publicado).
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, sha256Hex } from './jcs.mjs';
import { resumoResposta } from './api-cliente.mjs';

const ESQUEMA_COMUM = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS evento (
  evento_id TEXT PRIMARY KEY,
  tipo TEXT NOT NULL,
  versao INTEGER NOT NULL,
  sistema_origem TEXT NOT NULL,
  data_evento TEXT NOT NULL,
  unidade TEXT NOT NULL,
  responsavel TEXT,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evento_referencia (
  evento_id TEXT NOT NULL REFERENCES evento(evento_id),
  ordem INTEGER NOT NULL,
  referencia_id TEXT NOT NULL,
  PRIMARY KEY (evento_id, ordem)
);
CREATE TABLE IF NOT EXISTS publicacao (
  evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id),
  operacao_id TEXT NOT NULL,
  identidade TEXT NOT NULL,
  http_status INTEGER,
  status TEXT,
  transacao_id TEXT,
  nucleo_hash TEXT,
  payload_hash TEXT,
  publicado_em TEXT,
  recibo TEXT
);
CREATE TABLE IF NOT EXISTS correcao (
  evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id),
  motivo TEXT NOT NULL,
  alteracoes_json TEXT NOT NULL,
  chamado TEXT NOT NULL
);
`;

const ESQUEMAS = {
  S1: `
CREATE TABLE IF NOT EXISTS requisicao (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), justificativa TEXT NOT NULL, setor TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requisicao_item (evento_id TEXT NOT NULL, ordem INTEGER NOT NULL, medicamento_id TEXT NOT NULL, quantidade INTEGER NOT NULL, PRIMARY KEY (evento_id, ordem));
CREATE TABLE IF NOT EXISTS processo (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), numero_processo TEXT NOT NULL, modalidade TEXT NOT NULL, edital TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS processo_item (evento_id TEXT NOT NULL, ordem INTEGER NOT NULL, medicamento_id TEXT NOT NULL, quantidade INTEGER NOT NULL, fornecedor TEXT NOT NULL, preco_unitario_centavos INTEGER NOT NULL, PRIMARY KEY (evento_id, ordem));
CREATE TABLE IF NOT EXISTS empenho (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), numero_empenho TEXT NOT NULL, fornecedor TEXT NOT NULL, dotacao TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS empenho_item (evento_id TEXT NOT NULL, ordem INTEGER NOT NULL, medicamento_id TEXT NOT NULL, quantidade INTEGER NOT NULL, preco_unitario_centavos INTEGER NOT NULL, PRIMARY KEY (evento_id, ordem));
CREATE TABLE IF NOT EXISTS recebimento (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), medicamento_id TEXT NOT NULL, lote TEXT NOT NULL, fabricante TEXT NOT NULL, validade TEXT NOT NULL,
  quantidade_embalagens INTEGER NOT NULL, unidades_por_embalagem INTEGER NOT NULL, quantidade INTEGER NOT NULL, nota_fiscal TEXT NOT NULL, conferente TEXT NOT NULL);
`,
  S2: `
CREATE TABLE IF NOT EXISTS envio (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), destino TEXT NOT NULL, guia_remessa TEXT NOT NULL, validade TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS envio_item (evento_id TEXT NOT NULL, ordem INTEGER NOT NULL, medicamento_id TEXT NOT NULL, lote TEXT NOT NULL, recebimento_id TEXT NOT NULL, quantidade INTEGER NOT NULL, PRIMARY KEY (evento_id, ordem));
CREATE TABLE IF NOT EXISTS confirmacao (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), conferencia TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS perda (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), motivo TEXT NOT NULL, descricao TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS perda_item (evento_id TEXT NOT NULL, ordem INTEGER NOT NULL, medicamento_id TEXT NOT NULL, lote TEXT NOT NULL, recebimento_id TEXT NOT NULL, quantidade INTEGER NOT NULL, PRIMARY KEY (evento_id, ordem));
`,
  S3: `
CREATE TABLE IF NOT EXISTS dispensacao (evento_id TEXT PRIMARY KEY REFERENCES evento(evento_id), cpf TEXT NOT NULL, prontuario TEXT NOT NULL, prescritor TEXT NOT NULL, posologia TEXT NOT NULL, validade TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dispensacao_item (evento_id TEXT NOT NULL, ordem INTEGER NOT NULL, medicamento_id TEXT NOT NULL, lote TEXT NOT NULL, recebimento_id TEXT NOT NULL, quantidade INTEGER NOT NULL, PRIMARY KEY (evento_id, ordem));
`,
};

/** Perfil declarado de cada sistema. */
export const PERFIS = {
  S1: { sistema: 'S1', nome: 'aquisição/empenho', arquivo: 's1.sqlite', identidade: 'sys-compras', msp: 'Org1MSP', unidade: 'ALMOX', sistemaOrigem: 'compras',
    tipos: ['REQUISICAO', 'PROCESSO_COMPRA', 'EMPENHO', 'RECEBIMENTO', 'CORRECAO'] },
  S2: { sistema: 'S2', nome: 'distribuição/estoque', arquivo: 's2.sqlite', identidade: 'sys-almox', msp: 'Org1MSP', unidade: 'ALMOX', sistemaOrigem: 'almoxarifado',
    tipos: ['TRANSFERENCIA_ENVIO', 'TRANSFERENCIA_CONFIRMACAO', 'PERDA', 'CORRECAO'] },
  S3: { sistema: 'S3', nome: 'dispensação', arquivo: 's3.sqlite', identidade: 'sys-dispensacao', msp: 'Org2MSP', unidade: 'UBS-A', sistemaOrigem: 'dispensacao',
    tipos: ['DISPENSACAO', 'CORRECAO'] },
};

/** Abre (e cria, se preciso) o banco de um sistema. Cada chamada abre uma conexão nova. */
export function abrirBanco(caminho, sistema, { somenteLeitura = false } = {}) {
  const db = new DatabaseSync(caminho, somenteLeitura ? { readOnly: true } : {});
  if (!somenteLeitura) {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(ESQUEMA_COMUM + ESQUEMAS[sistema]);
  }
  return db;
}

// Obtém a versão do SQLite em uso.
export function versaoSqlite() {
  const db = new DatabaseSync(':memory:');
  try { return db.prepare('SELECT sqlite_version() AS v').get().v; } finally { db.close(); }
}

// Executa a operação em transação e desfaz as alterações se falhar.
function transacao(db, corpo) {
  db.exec('BEGIN IMMEDIATE');
  try { const resultado = corpo(); db.exec('COMMIT'); return resultado; }
  catch (erro) { db.exec('ROLLBACK'); throw erro; }
}

// Retorna todas as linhas da consulta como objetos.
function linhas(db, sql, ...parametros) { return db.prepare(sql).all(...parametros).map((linha) => ({ ...linha })); }
// Devolve a primeira linha ou um valor indefinido.
function linha(db, sql, ...parametros) { const r = db.prepare(sql).get(...parametros); return r ? { ...r } : undefined; }

/** Monta {envelope, nucleo, payload} de um evento a partir das linhas atuais do banco aberto. */
export function montarEvento(db, sistema, eventoId) {
  const ev = linha(db, 'SELECT * FROM evento WHERE evento_id = ?', eventoId);
  if (!ev) throw new Error(`Evento ${eventoId} não existe no banco de ${sistema}.`);
  const referencias = linhas(db, 'SELECT referencia_id FROM evento_referencia WHERE evento_id = ? ORDER BY ordem', eventoId).map((r) => r.referencia_id);
  const envelope = { eventoId: ev.evento_id, tipo: ev.tipo, versao: ev.versao, sistemaOrigem: ev.sistema_origem, dataEvento: ev.data_evento,
    unidade: ev.unidade, referencias, ...(ev.responsavel !== null ? { responsavelDeclarado: ev.responsavel } : {}) };
  const { nucleo, payload } = MONTADORES[ev.tipo](db, eventoId);
  return { envelope, nucleo, payload };
}

// Reconstrói os itens de estoque na ordem de registro.
const itensEstoque = (db, tabela, eventoId) => linhas(db, `SELECT medicamento_id, lote, recebimento_id, quantidade FROM ${tabela} WHERE evento_id = ? ORDER BY ordem`, eventoId)
  .map((i) => ({ medicamentoId: i.medicamento_id, lote: i.lote, recebimentoId: i.recebimento_id, quantidade: i.quantidade }));

const MONTADORES = {
  // Reconstrói a requisição a partir do banco de origem.
  REQUISICAO(db, id) {
    const r = linha(db, 'SELECT * FROM requisicao WHERE evento_id = ?', id);
    const itens = linhas(db, 'SELECT medicamento_id, quantidade FROM requisicao_item WHERE evento_id = ? ORDER BY ordem', id)
      .map((i) => ({ medicamentoId: i.medicamento_id, quantidade: i.quantidade }));
    return { nucleo: { itens }, payload: { justificativa: r.justificativa, setor: r.setor } };
  },
  // Reconstitui o processo de compra registrado.
  PROCESSO_COMPRA(db, id) {
    const p = linha(db, 'SELECT * FROM processo WHERE evento_id = ?', id);
    const itens = linhas(db, 'SELECT * FROM processo_item WHERE evento_id = ? ORDER BY ordem', id)
      .map((i) => ({ medicamentoId: i.medicamento_id, quantidade: i.quantidade, fornecedor: i.fornecedor, precoUnitarioCentavos: i.preco_unitario_centavos }));
    return { nucleo: { numeroProcesso: p.numero_processo, modalidade: p.modalidade, itens }, payload: { edital: p.edital } };
  },
  // Recupera os dados de origem do empenho.
  EMPENHO(db, id) {
    const e = linha(db, 'SELECT * FROM empenho WHERE evento_id = ?', id);
    const itens = linhas(db, 'SELECT * FROM empenho_item WHERE evento_id = ? ORDER BY ordem', id)
      .map((i) => ({ medicamentoId: i.medicamento_id, quantidade: i.quantidade, precoUnitarioCentavos: i.preco_unitario_centavos }));
    return { nucleo: { numeroEmpenho: e.numero_empenho, fornecedor: e.fornecedor, itens }, payload: { dotacao: e.dotacao } };
  },
  // Recompõe a entrada de medicamentos.
  RECEBIMENTO(db, id) {
    const r = linha(db, 'SELECT * FROM recebimento WHERE evento_id = ?', id);
    return { nucleo: { medicamentoId: r.medicamento_id, lote: r.lote, fabricante: r.fabricante, validade: r.validade,
      quantidadeEmbalagens: r.quantidade_embalagens, unidadesPorEmbalagem: r.unidades_por_embalagem, quantidade: r.quantidade },
    payload: { notaFiscal: r.nota_fiscal, conferente: r.conferente } };
  },
  // Recompõe os dados da remessa enviada.
  TRANSFERENCIA_ENVIO(db, id) {
    const e = linha(db, 'SELECT * FROM envio WHERE evento_id = ?', id);
    return { nucleo: { destino: e.destino, itens: itensEstoque(db, 'envio_item', id) }, payload: { guiaRemessa: e.guia_remessa, validade: e.validade } };
  },
  // Recompõe o recebimento da remessa.
  TRANSFERENCIA_CONFIRMACAO(db, id) {
    const c = linha(db, 'SELECT * FROM confirmacao WHERE evento_id = ?', id);
    return { nucleo: {}, payload: { conferencia: c.conferencia } };
  },
  // Recupera a baixa por perda.
  PERDA(db, id) {
    const p = linha(db, 'SELECT * FROM perda WHERE evento_id = ?', id);
    return { nucleo: { motivo: p.motivo, itens: itensEstoque(db, 'perda_item', id) }, payload: { descricao: p.descricao } };
  },
  // Reconstrói a entrega ao paciente.
  DISPENSACAO(db, id) {
    const d = linha(db, 'SELECT * FROM dispensacao WHERE evento_id = ?', id);
    return { nucleo: { cpf: d.cpf, itens: itensEstoque(db, 'dispensacao_item', id) },
      payload: { prontuario: d.prontuario, prescritor: d.prescritor, posologia: d.posologia, validade: d.validade } };
  },
  // Recupera os dados de correção do evento.
  CORRECAO(db, id) {
    const c = linha(db, 'SELECT * FROM correcao WHERE evento_id = ?', id);
    return { nucleo: { motivo: c.motivo, alteracoes: JSON.parse(c.alteracoes_json) }, payload: { chamado: c.chamado } };
  },
};

/** Forma canônica e hashes de núcleo e payload, como a API calcula em eventInput. */
export function hashesDoEvento(evento) {
  const nucleo = canonicalize(evento.nucleo);
  const payload = canonicalize(evento.payload);
  return { nucleoCanonico: nucleo, payloadCanonico: payload, nucleoHash: sha256Hex(nucleo), payloadHash: sha256Hex(payload) };
}

/**
 * Sistema legado: grava fatos no próprio SQLite e publica a partir do dado persistido.
 * `cliente` é um ClienteApi da identidade do sistema (ou um dublê nos testes).
 */
export class SistemaLegado {
  // Associa o banco local ao perfil e ao cliente do sistema.
  constructor(sistema, caminhoBanco, cliente) {
    this.perfil = PERFIS[sistema];
    this.sistema = sistema;
    this.caminho = caminhoBanco;
    this.cliente = cliente;
    this.db = abrirBanco(caminhoBanco, sistema);
  }

  // Fecha a conexão com o SQLite.
  fechar() { this.db.close(); }

  // Monta o envelope com os dados de origem do sistema.
  #envelope(eventoId, tipo, dataEvento, referencias, responsavel, unidade = this.perfil.unidade, sistemaOrigem = this.perfil.sistemaOrigem) {
    if (!this.perfil.tipos.includes(tipo)) throw new Error(`${this.sistema} não emite ${tipo}.`);
    this.db.prepare('INSERT INTO evento (evento_id, tipo, versao, sistema_origem, data_evento, unidade, responsavel, criado_em) VALUES (?, ?, 1, ?, ?, ?, ?, ?)')
      .run(eventoId, tipo, sistemaOrigem, dataEvento, unidade, responsavel ?? null, new Date().toISOString());
    referencias.forEach((ref, ordem) => this.db.prepare('INSERT INTO evento_referencia (evento_id, ordem, referencia_id) VALUES (?, ?, ?)').run(eventoId, ordem, ref));
  }

  // ---- S1 ----
  // Grava a requisição e seus itens na mesma transação.
  registrarRequisicao({ eventoId, dataEvento, responsavel, justificativa, setor, itens }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'REQUISICAO', dataEvento, [], responsavel);
      this.db.prepare('INSERT INTO requisicao VALUES (?, ?, ?)').run(eventoId, justificativa, setor);
      itens.forEach((i, ordem) => this.db.prepare('INSERT INTO requisicao_item VALUES (?, ?, ?, ?)').run(eventoId, ordem, i.medicamentoId, i.quantidade));
    });
  }

  // Persiste o processo de compra na origem.
  registrarProcesso({ eventoId, dataEvento, responsavel, requisicoes, numeroProcesso, modalidade, edital, itens }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'PROCESSO_COMPRA', dataEvento, requisicoes, responsavel);
      this.db.prepare('INSERT INTO processo VALUES (?, ?, ?, ?)').run(eventoId, numeroProcesso, modalidade, edital);
      itens.forEach((i, ordem) => this.db.prepare('INSERT INTO processo_item VALUES (?, ?, ?, ?, ?, ?)').run(eventoId, ordem, i.medicamentoId, i.quantidade, i.fornecedor, i.precoUnitarioCentavos));
    });
  }

  // Persiste o compromisso de compra no banco local.
  registrarEmpenho({ eventoId, dataEvento, responsavel, processoId, numeroEmpenho, fornecedor, dotacao, itens }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'EMPENHO', dataEvento, [processoId], responsavel);
      this.db.prepare('INSERT INTO empenho VALUES (?, ?, ?, ?)').run(eventoId, numeroEmpenho, fornecedor, dotacao);
      itens.forEach((i, ordem) => this.db.prepare('INSERT INTO empenho_item VALUES (?, ?, ?, ?, ?)').run(eventoId, ordem, i.medicamentoId, i.quantidade, i.precoUnitarioCentavos));
    });
  }

  // Grava a entrada de medicamentos na origem.
  registrarRecebimento({ eventoId, dataEvento, responsavel, empenhoId, medicamentoId, lote, fabricante, validade, quantidadeEmbalagens, unidadesPorEmbalagem, notaFiscal, conferente }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'RECEBIMENTO', dataEvento, [empenhoId], responsavel);
      this.db.prepare('INSERT INTO recebimento VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(eventoId, medicamentoId, lote, fabricante, validade, quantidadeEmbalagens, unidadesPorEmbalagem, quantidadeEmbalagens * unidadesPorEmbalagem, notaFiscal, conferente);
    });
  }

  // ---- S2 ----
  // Grava o envio e seus itens na origem.
  registrarEnvio({ eventoId, dataEvento, responsavel, destino, guiaRemessa, validade, itens }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'TRANSFERENCIA_ENVIO', dataEvento, [], responsavel);
      this.db.prepare('INSERT INTO envio VALUES (?, ?, ?, ?)').run(eventoId, destino, guiaRemessa, validade);
      itens.forEach((i, ordem) => this.db.prepare('INSERT INTO envio_item VALUES (?, ?, ?, ?, ?, ?)').run(eventoId, ordem, i.medicamentoId, i.lote, i.recebimentoId, i.quantidade));
    });
  }

  // Grava a confirmação da remessa recebida.
  registrarConfirmacao({ eventoId, dataEvento, responsavel, envioId, conferencia }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'TRANSFERENCIA_CONFIRMACAO', dataEvento, [envioId], responsavel);
      this.db.prepare('INSERT INTO confirmacao VALUES (?, ?)').run(eventoId, conferencia);
    });
  }

  // Persiste a baixa por perda no sistema de origem.
  registrarPerda({ eventoId, dataEvento, responsavel, motivo, descricao, itens }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'PERDA', dataEvento, [], responsavel);
      this.db.prepare('INSERT INTO perda VALUES (?, ?, ?)').run(eventoId, motivo, descricao);
      itens.forEach((i, ordem) => this.db.prepare('INSERT INTO perda_item VALUES (?, ?, ?, ?, ?, ?)').run(eventoId, ordem, i.medicamentoId, i.lote, i.recebimentoId, i.quantidade));
    });
  }

  // ---- S3 ----
  // Grava a dispensação e seus itens no banco local.
  registrarDispensacao({ eventoId, dataEvento, responsavel, cpf, prontuario, prescritor, posologia, validade, itens }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'DISPENSACAO', dataEvento, [], responsavel);
      this.db.prepare('INSERT INTO dispensacao VALUES (?, ?, ?, ?, ?, ?)').run(eventoId, cpf, prontuario, prescritor, posologia, validade);
      itens.forEach((i, ordem) => this.db.prepare('INSERT INTO dispensacao_item VALUES (?, ?, ?, ?, ?, ?)').run(eventoId, ordem, i.medicamentoId, i.lote, i.recebimentoId, i.quantidade));
    });
  }

  // ---- todos ----
  // Registra a correção vinculada ao evento original.
  registrarCorrecao({ eventoId, dataEvento, responsavel, alvoId, motivo, alteracoes, chamado }) {
    transacao(this.db, () => {
      this.#envelope(eventoId, 'CORRECAO', dataEvento, [alvoId], responsavel);
      this.db.prepare('INSERT INTO correcao VALUES (?, ?, ?, ?)').run(eventoId, motivo, JSON.stringify(alteracoes), chamado);
    });
  }

  /** Reconstrói o evento a partir das linhas atuais, numa leitura nova do banco. */
  montar(eventoId) { return montarEvento(this.db, this.sistema, eventoId); }

  // Busca o registro local de publicação do evento.
  publicacao(eventoId) { return linha(this.db, 'SELECT * FROM publicacao WHERE evento_id = ?', eventoId); }

  // Publica o fato persistido com a chave de idempotência e guarda o resultado na origem.
  async publicar(eventoId, chaveIdempotencia) {
    // Só uma publicação anterior invalidada no commit (sem efeito no ledger) admite nova tentativa,
    // com outra chave idempotente; o histórico das tentativas fica no recibo.
    const anterior = this.publicacao(eventoId);
    if (anterior && anterior.status !== 'INVALID') throw new Error(`Evento ${eventoId} já publicado; o legado não republica fatos.`);
    const evento = this.montar(eventoId);
    const hashes = hashesDoEvento(evento);
    const resposta = await this.cliente.gravar('/v1/events', evento, chaveIdempotencia);
    const body = resposta.body ?? {};
    const historico = anterior ? [...JSON.parse(anterior.recibo), resumoResposta(resposta)] : [resumoResposta(resposta)];
    this.db.prepare('INSERT OR REPLACE INTO publicacao VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(eventoId, chaveIdempotencia, this.perfil.identidade, resposta.status,
      body.status ?? body.error?.code ?? null, body.transactionId ?? null, hashes.nucleoHash, hashes.payloadHash, new Date().toISOString(),
      JSON.stringify(historico));
    return { evento, hashes, resposta, ok: (resposta.status === 201 || resposta.status === 200) && body.status === 'VALID' };
  }

  /** Lista os eventos publicados com sucesso (alvos da varredura periódica do reconciliador). */
  publicados() {
    return linhas(this.db, "SELECT evento_id, operacao_id, transacao_id, nucleo_hash, payload_hash FROM publicacao WHERE status = 'VALID' ORDER BY evento_id");
  }
}
