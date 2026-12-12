// Preparação das fixtures da Q1.
//
// Cada ocorrência tem medicamento, lote, referências, paciente e chaves idempotentes próprios,
// derivados de "<run_id>:<id completo>:<rodada>:<papel>". A cadeia válida padrão requisita 3q,
// abre processo para 2q, empenha 2q e recebe q (embalagem unitária); o envio leva 2m ao UBS-A
// e a dispensação dispensa m na UBS-A depois da confirmação auxiliar por `ubs-a`.
import { chaveFixture, eventoIdDe, FORNECEDOR, PRECO_CENTAVOS, rfc3339Menos3 } from './protocolo.mjs';
import { resumoResposta } from '../legados/api-cliente.mjs';

export const MAX_TENTATIVAS = 4;
export const CODIGOS_CONFLITO = [11, 12]; // MVCC_READ_CONFLICT, PHANTOM_READ_CONFLICT

export class FalhaPreparacao extends Error {
  // Anexa ao erro os pedidos feitos durante a preparação.
  constructor(mensagem, pedidos) { super(mensagem); this.pedidos = pedidos; }
}

// Prepara o cenário até o evento-alvo e reúne os identificadores e pedidos realizados.
export async function prepararFixture(ctx) {
  const { runId, cenario, rodada, q, m, validade, legados, apoio } = ctx;
  // Deriva a chave de operação para cada papel do cenário.
  const chave = (papel) => chaveFixture(runId, cenario.id, rodada, papel);
  const pedidos = [];
  const ids = {};
  // Exige a confirmação da operação e registra o resultado.
  const exigirValido = (papel, r, extra = {}) => {
    pedidos.push({ papel, ...extra, ...resumoResposta(r), ...(r.conciliacao ? { conciliacao: r.conciliacao } : {}) });
    const ok = (r.status === 201 || r.status === 200) && r.body?.status === 'VALID';
    if (!ok) throw new FalhaPreparacao(`preparação: ${papel} não confirmado (HTTP ${r.status} ${r.body?.error?.code ?? r.body?.status ?? r.erro ?? ''})`, pedidos);
    return r.body;
  };
  // Conflito MVCC/phantom no commit (códigos Fabric 11 e 12) não produz efeito no ledger; pode vir
  // da carga concorrente sobre o mesmo estoque. A preparação tenta de novo, com nova chave idempotente
  // derivada do mesmo namespace, até MAX_TENTATIVAS; todas as tentativas ficam em `pedidos`.
  const comRetentativa = async (papel, enviar) => {
    for (let tentativa = 1; ; tentativa++) {
      const chaveTentativa = tentativa === 1 ? chave(papel) : chave(`${papel}#tentativa${tentativa}`);
      const r = await enviar(chaveTentativa);
      const conflito = r.status === 409 && r.body?.status === 'INVALID' && CODIGOS_CONFLITO.includes(r.body?.validationCode);
      if (conflito && tentativa < MAX_TENTATIVAS) {
        pedidos.push({ papel, tentativa, operacaoId: chaveTentativa, ...resumoResposta(r) });
        await new Promise((resolve) => setTimeout(resolve, 300 * tentativa));
        continue;
      }
      return exigirValido(papel, r, { tentativa, operacaoId: chaveTentativa });
    }
  };
  // Publica pelo sistema de origem e repete a tentativa em caso de conflito de validação.
  const publicar = (sistema, papel, eventoId) => comRetentativa(papel, async (k) => (await legados[sistema].publicar(eventoId, k)).resposta);

  // Medicamento exclusivo da ocorrência (catálogo, almox-admin).
  ids.medicamento = chave('medicamento');
  const corpoMedicamento = { id: ids.medicamento, name: `Medicamento sintético Q1 ${ids.medicamento.slice(0, 8)}`,
    activeIngredient: 'Princípio ativo sintético', strength: '10 mg', dosageForm: 'Comprimido', unit: 'comprimido' };
  await comRetentativa('medicamento-cadastro', (k) => apoio['almox-admin'].gravar('/v1/medications', corpoMedicamento, k));

  const lote = `L-${chave('lote').slice(0, 10).toUpperCase()}`;
  const S1 = legados.S1;
  ids.requisicao = eventoIdDe('compras', chave('requisicao'));
  S1.registrarRequisicao({ eventoId: ids.requisicao, dataEvento: rfc3339Menos3(), responsavel: 'operador.s1', justificativa: 'Reposição sintética do experimento Q1',
    setor: 'Farmácia central', itens: [{ medicamentoId: ids.medicamento, quantidade: 3 * q }] });
  await publicar('S1', 'requisicao', ids.requisicao);

  ids.processo = eventoIdDe('compras', chave('processo'));
  S1.registrarProcesso({ eventoId: ids.processo, dataEvento: rfc3339Menos3(), responsavel: 'operador.s1', requisicoes: [ids.requisicao],
    numeroProcesso: `PE-${chave('processo').slice(0, 8).toUpperCase()}`, modalidade: 'PREGAO', edital: 'Pregão eletrônico sintético',
    itens: [{ medicamentoId: ids.medicamento, quantidade: 2 * q, fornecedor: FORNECEDOR, precoUnitarioCentavos: PRECO_CENTAVOS }] });
  await publicar('S1', 'processo', ids.processo);

  ids.empenho = eventoIdDe('compras', chave('empenho'));
  S1.registrarEmpenho({ eventoId: ids.empenho, dataEvento: rfc3339Menos3(), responsavel: 'operador.s1', processoId: ids.processo,
    numeroEmpenho: `NE-${chave('empenho').slice(0, 10).toUpperCase()}`, fornecedor: FORNECEDOR, dotacao: '10.301.0001.2001',
    itens: [{ medicamentoId: ids.medicamento, quantidade: 2 * q, precoUnitarioCentavos: PRECO_CENTAVOS }] });
  await publicar('S1', 'empenho', ids.empenho);
  if (cenario.tipo === 'EMPENHO') return { ids, pedidos, alvo: { sistema: 'S1', eventoId: ids.empenho }, lote };

  ids.recebimento = eventoIdDe('compras', chave('recebimento'));
  S1.registrarRecebimento({ eventoId: ids.recebimento, dataEvento: rfc3339Menos3(), responsavel: 'operador.s1', empenhoId: ids.empenho, medicamentoId: ids.medicamento,
    lote, fabricante: 'Laboratório Sintético S.A.', validade, quantidadeEmbalagens: q, unidadesPorEmbalagem: 1,
    notaFiscal: `SYNTHETIC-NF-${chave('nota').slice(0, 8).toUpperCase()}`, conferente: 'conferente.s1' });
  await publicar('S1', 'recebimento', ids.recebimento);
  if (cenario.tipo === 'RECEBIMENTO') return { ids, pedidos, alvo: { sistema: 'S1', eventoId: ids.recebimento }, lote };

  // Monta o item de estoque vinculado ao lote e ao recebimento.
  const item = (quantidade) => ({ medicamentoId: ids.medicamento, lote, recebimentoId: ids.recebimento, quantidade });
  ids.envio = eventoIdDe('almoxarifado', chave('envio'));
  legados.S2.registrarEnvio({ eventoId: ids.envio, dataEvento: rfc3339Menos3(), responsavel: 'operador.s2', destino: 'UBS-A',
    guiaRemessa: `SYNTHETIC-GR-${chave('guia').slice(0, 8).toUpperCase()}`, validade, itens: [item(2 * m)] });
  await publicar('S2', 'envio', ids.envio);
  if (cenario.tipo === 'TRANSFERENCIA_ENVIO') return { ids, pedidos, alvo: { sistema: 'S2', eventoId: ids.envio }, lote };

  // Confirmação auxiliar pela UBS-A (credencial de apoio, passo do executor, fora dos simuladores).
  // O VALID do envio vem do peer da Org1 (gateway de sys-almox); a confirmação é endossada no peer da
  // Org2 (gateway de ubs-a), que pode ainda não ter gravado o bloco. Antes de confirmar, espera o envio
  // ficar visível para ubs-a; sem isso a confirmação falha com REFERENCE_INVALID (corrida de leitura).
  await aguardarVisivel(apoio['ubs-a'], ids.envio, 'visibilidade-envio-ubs-a', pedidos);
  ids.confirmacao = eventoIdDe('apoio', chave('confirmacao'));
  const corpoConfirmacao = { envelope: { eventoId: ids.confirmacao, tipo: 'TRANSFERENCIA_CONFIRMACAO', versao: 1, sistemaOrigem: 'apoio-ubs',
    dataEvento: rfc3339Menos3(), unidade: 'UBS-A', referencias: [ids.envio] }, nucleo: {}, payload: { conferencia: 'Volumes conferidos (apoio Q1)' } };
  await comRetentativa('confirmacao', (k) => apoio['ubs-a'].gravar('/v1/events', corpoConfirmacao, k));

  ids.dispensacao = eventoIdDe('dispensacao', chave('dispensacao'));
  legados.S3.registrarDispensacao({ eventoId: ids.dispensacao, dataEvento: rfc3339Menos3(), responsavel: 'operador.s3',
    cpf: `SYNTHETIC-CPF-${chave('paciente').slice(0, 16)}`, prontuario: `SYNTHETIC-PRONT-${chave('prontuario').slice(0, 8)}`,
    prescritor: 'SYNTHETIC-CRM-Q1', posologia: '8/8h', validade, itens: [item(m)] });
  await publicar('S3', 'dispensacao', ids.dispensacao);
  return { ids, pedidos, alvo: { sistema: 'S3', eventoId: ids.dispensacao }, lote };
}

/** Consulta o evento com a identidade dada a cada 100 ms, por até `limiteMs`, até obter 200. */
export async function aguardarVisivel(cliente, eventoId, papel, pedidos, limiteMs = 15_000) {
  const inicio = Date.now();
  let consultas = 0;
  let ultima;
  while (Date.now() - inicio <= limiteMs) {
    ultima = await cliente.get(`/v1/events/${eventoId}`);
    consultas++;
    if (ultima.status === 200) { pedidos.push({ papel, eventoId, consultas, esperaMs: Date.now() - inicio, status: 200 }); return; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  pedidos.push({ papel, eventoId, consultas, esperaMs: Date.now() - inicio, ...resumoResposta(ultima) });
  throw new FalhaPreparacao(`preparação: ${eventoId} não ficou visível para ${cliente.identidade} em ${limiteMs} ms`, pedidos);
}

/** Garante as unidades ALMOX, UBS-A e UBS-B no catálogo (almox-admin). */
export async function garantirUnidades(admin) {
  const unidades = [
    { id: 'ALMOX', name: 'Almoxarifado municipal sintético', type: 'ALMOX', mspId: 'Org1MSP' },
    { id: 'UBS-A', name: 'UBS A sintética', type: 'UBS', mspId: 'Org2MSP' },
    { id: 'UBS-B', name: 'UBS B sintética', type: 'UBS', mspId: 'Org2MSP' },
  ];
  const registro = [];
  for (const unidade of unidades) {
    const existente = await admin.get(`/v1/units/${unidade.id}`);
    if (existente.status === 200) { registro.push({ unidade: unidade.id, situacao: 'existente' }); continue; }
    if (existente.status !== 404) throw new Error(`Consulta da unidade ${unidade.id} falhou (HTTP ${existente.status}).`);
    const { createHash } = await import('node:crypto');
    const chave = createHash('sha256').update(`medlog-experimento:unidade:${unidade.id}`).digest('hex').slice(0, 32);
    const criada = await admin.gravar('/v1/units', unidade, chave);
    if (criada.body?.status !== 'VALID') throw new Error(`Cadastro da unidade ${unidade.id} falhou (HTTP ${criada.status}).`);
    registro.push({ unidade: unidade.id, situacao: 'cadastrada', transacaoId: criada.body.transactionId });
  }
  return registro;
}
