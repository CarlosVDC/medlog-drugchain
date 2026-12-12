// Injetor de adulteração (Q1): UPDATE direto no SQLite de um legado, fora da aplicação.
//
// Regras de adulteração dos dados de origem:
// - altera um único campo de negócio e preserva a chave primária e o ID do evento;
// - quantidade +1 na representação publicada, lote com sufixo "-x", validade +1 dia;
// - a atualização afeta exatamente uma linha e resulta em valor efetivamente diferente;
// - no controle `<ID>-V`, o UPDATE não muda o valor (SET coluna = coluna) e também afeta uma linha;
// - t0 é tomado com relógio monotônico imediatamente após o retorno bem-sucedido do COMMIT.
import { DatabaseSync } from 'node:sqlite';
import { sha256Texto } from './jcs.mjs';

/** Expressões SQL de cada transformação, aplicadas à própria coluna. */
export const TRANSFORMACOES = {
  // Soma uma unidade à quantidade.
  quantidade: (coluna) => `${coluna} + 1`,
  // Acrescenta o sufixo -x ao lote.
  lote: (coluna) => `${coluna} || '-x'`,
  // Avança a validade em um dia.
  validade: (coluna) => `date(${coluna}, '+1 day')`,
  // Mantém o valor original no controle.
  nula: (coluna) => coluna,
};

/**
 * Onde cada campo reconstruído mora no banco do legado. `item` indica campo de item,
 * cuja linha é identificada por (evento_id, ordem).
 */
export const MAPA_CAMPOS = {
  TRANSFERENCIA_ENVIO: {
    'nucleo.itens[].quantidade': { tabela: 'envio_item', coluna: 'quantidade', item: true, transformacao: 'quantidade' },
    'nucleo.itens[].lote': { tabela: 'envio_item', coluna: 'lote', item: true, transformacao: 'lote' },
    'payload.validade': { tabela: 'envio', coluna: 'validade', item: false, transformacao: 'validade' },
  },
  EMPENHO: {
    'nucleo.itens[].quantidade': { tabela: 'empenho_item', coluna: 'quantidade', item: true, transformacao: 'quantidade' },
  },
  RECEBIMENTO: {
    'nucleo.lote': { tabela: 'recebimento', coluna: 'lote', item: false, transformacao: 'lote' },
    'nucleo.validade': { tabela: 'recebimento', coluna: 'validade', item: false, transformacao: 'validade' },
  },
  DISPENSACAO: {
    'nucleo.itens[].quantidade': { tabela: 'dispensacao_item', coluna: 'quantidade', item: true, transformacao: 'quantidade' },
    'nucleo.itens[].lote': { tabela: 'dispensacao_item', coluna: 'lote', item: true, transformacao: 'lote' },
    'payload.validade': { tabela: 'dispensacao', coluna: 'validade', item: false, transformacao: 'validade' },
  },
};

export class ErroInjecao extends Error {}

/** Normaliza "nucleo.itens[0].quantidade" para "nucleo.itens[].quantidade" e devolve o índice pedido. */
export function analisarCampo(campo) {
  const m = /^(.*)\[(\d+)\](.*)$/.exec(campo);
  return m ? { generico: `${m[1]}[]${m[3]}`, indice: Number(m[2]) } : { generico: campo, indice: null };
}

/** Inteiro de 32 bits sem sinal dos 4 primeiros bytes (big-endian) de SHA-256 de "<semente>:<grupo>:<k>". */
export function D(semente, grupo, k) {
  return parseInt(sha256Texto(`${semente}:${grupo}:${k}`).slice(0, 8), 16);
}

/** Sorteia, pela semente, um registro entre os candidatos ordenados pela chave. */
export function sortear(candidatos, semente, grupo, k = 'registro') {
  if (candidatos.length === 0) throw new ErroInjecao('Nenhum registro candidato à injeção.');
  return candidatos[D(semente, grupo, k) % candidatos.length];
}

// Lista os registros do evento que podem sofrer a alteração no campo escolhido.
export function candidatos(caminhoBanco, tipo, campo, eventoId) {
  const { generico, indice } = analisarCampo(campo);
  const alvo = MAPA_CAMPOS[tipo]?.[generico];
  if (!alvo) throw new ErroInjecao(`Campo ${campo} não mapeado para ${tipo}.`);
  const db = new DatabaseSync(caminhoBanco, { readOnly: true });
  try {
    if (!alvo.item) {
      const existe = db.prepare(`SELECT evento_id FROM ${alvo.tabela} WHERE evento_id = ?`).get(eventoId);
      return existe ? [{ evento_id: eventoId }] : [];
    }
    const linhas = db.prepare(`SELECT evento_id, ordem FROM ${alvo.tabela} WHERE evento_id = ? ORDER BY ordem`).all(eventoId).map((l) => ({ ...l }));
    return indice === null ? linhas : linhas.filter((l) => l.ordem === indice);
  } finally { db.close(); }
}

// Aplica a alteração em uma transação SQLite e devolve a evidência da intervenção.
export function injetar({ caminhoBanco, sistema, tipo, campo, chave, controle = false, relogio = () => process.hrtime.bigint() }) {
  const { generico } = analisarCampo(campo);
  const alvo = MAPA_CAMPOS[tipo]?.[generico];
  if (!alvo) throw new ErroInjecao(`Campo ${campo} não mapeado para ${tipo}.`);
  const transformacao = controle ? 'nula' : alvo.transformacao;
  const filtro = alvo.item ? 'evento_id = ? AND ordem = ?' : 'evento_id = ?';
  const parametros = alvo.item ? [chave.evento_id, chave.ordem] : [chave.evento_id];
  const sql = `UPDATE ${alvo.tabela} SET ${alvo.coluna} = ${TRANSFORMACOES[transformacao](alvo.coluna)} WHERE ${filtro}`;
  const db = new DatabaseSync(caminhoBanco);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE');
    let antes; let depois; let linhasAfetadas;
    try {
      antes = db.prepare(`SELECT ${alvo.coluna} AS v FROM ${alvo.tabela} WHERE ${filtro}`).get(...parametros)?.v;
      linhasAfetadas = Number(db.prepare(sql).run(...parametros).changes);
      depois = db.prepare(`SELECT ${alvo.coluna} AS v FROM ${alvo.tabela} WHERE ${filtro}`).get(...parametros)?.v;
      if (linhasAfetadas !== 1) throw new ErroInjecao(`UPDATE afetou ${linhasAfetadas} linhas; esperado exatamente 1.`);
      if (!controle && (depois === antes || depois === null || depois === undefined)) throw new ErroInjecao('UPDATE não alterou o valor.');
      if (controle && depois !== antes) throw new ErroInjecao('UPDATE de controle alterou o valor.');
    } catch (erro) {
      db.exec('ROLLBACK');
      throw erro;
    }
    db.exec('COMMIT');
    const t0Ns = relogio();
    const t0Utc = new Date().toISOString();
    return { sistema, tabela: alvo.tabela, coluna: alvo.coluna, campo, chave: { ...chave }, transformacao, sql, parametros,
      valorAntes: antes, valorDepois: depois, linhasAfetadas, t0Ns, t0Utc };
  } finally { db.close(); }
}
