// Dublês e fixtures comuns aos testes (sem rede).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashesDoEvento, SistemaLegado } from '../sistemas.mjs';
import { projecaoEsperada } from '../reconciliador.mjs';

// Cria uma pasta temporária para os bancos de teste.
export const pastaTemporaria = () => mkdtempSync(join(tmpdir(), 'medlog-q1-'));

/**
 * Ledger em memória: guarda o registro público que o contrato gravaria a partir do evento
 * publicado (hashes e projeção pública), e responde como GET /v1/events/:id.
 */
export class LedgerFalso {
  // Inicializa o armazenamento de teste da API.
  constructor() { this.registros = new Map(); this.falhas = 0; this.consultas = 0; }

  // Simula o registro do evento.
  gravar(evento, transacao = 'tx-' + evento.envelope.eventoId) {
    const h = hashesDoEvento(evento);
    const proj = projecaoEsperada(evento);
    let nucleoPublico = {};
    if (proj) {
      nucleoPublico = { ...(proj.extra ?? {}), itens: proj.linhas.map((l) => ({ ...l.chave, ...l.campos })) };
      if (evento.envelope.tipo !== 'RECEBIMENTO') nucleoPublico.itens = nucleoPublico.itens.map(({ medicamentoId, lote, recebimentoId, quantidade }) => ({ medicamentoId, lote, recebimentoId, quantidade }));
    }
    this.registros.set(evento.envelope.eventoId, { eventoId: evento.envelope.eventoId, tipo: evento.envelope.tipo, referencias: evento.envelope.referencias,
      nucleoHash: h.nucleoHash, payloadHash: h.payloadHash, nucleoPublico, transactionId: transacao, author: { mspId: 'Org1MSP', id: 'x' } });
    return { status: 201, body: { status: 'VALID', transactionId: transacao, eventoId: evento.envelope.eventoId, ...h } };
  }

  // Busca o evento no cliente simulado.
  async obterEvento(eventoId) {
    this.consultas++;
    if (this.falhas > 0) { this.falhas--; return { status: 503, body: { error: { code: 'LEDGER_UNAVAILABLE' } } }; }
    const r = this.registros.get(eventoId);
    return r ? { status: 200, body: structuredClone(r) } : { status: 404, body: { error: { code: 'NOT_FOUND' } } };
  }
}

/** Cliente falso: publicar grava no LedgerFalso. */
export function clienteFalso(ledger) {
  // Grava uma cópia do corpo no ledger simulado.
  return { gravar: async (_caminho, corpo) => ledger.gravar(JSON.parse(JSON.stringify(corpo))) };
}

export const MED = 'a'.repeat(32);
export const REC = 'compras-' + 'b'.repeat(32);

/** Cria os três legados com um fato de cada tipo usado na Q1 e publica no ledger falso. */
export async function cenarioCompleto() {
  const dir = pastaTemporaria();
  const ledger = new LedgerFalso();
  const cliente = clienteFalso(ledger);
  const S1 = new SistemaLegado('S1', join(dir, 's1.sqlite'), cliente);
  const S2 = new SistemaLegado('S2', join(dir, 's2.sqlite'), cliente);
  const S3 = new SistemaLegado('S3', join(dir, 's3.sqlite'), cliente);
  const data = '2026-11-24T10:00:00-03:00';
  S1.registrarEmpenho({ eventoId: 'compras-emp1', dataEvento: data, responsavel: 'op', processoId: 'compras-proc1', numeroEmpenho: 'NE-1', fornecedor: 'SYNTHETIC-F',
    dotacao: '10.301', itens: [{ medicamentoId: MED, quantidade: 40, precoUnitarioCentavos: 125 }] });
  S1.registrarRecebimento({ eventoId: REC, dataEvento: data, responsavel: 'op', empenhoId: 'compras-emp1', medicamentoId: MED, lote: 'L-1', fabricante: 'Lab',
    validade: '2027-02-22', quantidadeEmbalagens: 20, unidadesPorEmbalagem: 1, notaFiscal: 'NF-1', conferente: 'c' });
  S2.registrarEnvio({ eventoId: 'almoxarifado-env1', dataEvento: data, responsavel: 'op', destino: 'UBS-A', guiaRemessa: 'GR-1', validade: '2027-02-22',
    itens: [{ medicamentoId: MED, lote: 'L-1', recebimentoId: REC, quantidade: 6 }] });
  S3.registrarDispensacao({ eventoId: 'dispensacao-d1', dataEvento: data, responsavel: 'op', cpf: 'SYNTHETIC-CPF-1', prontuario: 'P', prescritor: 'CRM',
    posologia: '8/8h', validade: '2027-02-22', itens: [{ medicamentoId: MED, lote: 'L-1', recebimentoId: REC, quantidade: 3 }] });
  await S1.publicar('compras-emp1', '1'.repeat(32));
  await S1.publicar(REC, '2'.repeat(32));
  await S2.publicar('almoxarifado-env1', '3'.repeat(32));
  await S3.publicar('dispensacao-d1', '4'.repeat(32));
  // Fecha as conexões dos três sistemas de teste.
  return { dir, ledger, S1, S2, S3, fechar: () => [S1, S2, S3].forEach((s) => s.fechar()) };
}
