// Detalhe de um evento: parte pública, parte privada (quando o perfil pode ler a coleção) e correções ligadas.
import { getEvent, listEvents } from './api.js';
import { escape as e, number, dateOnly, detailItem, notify } from './components.js';
import { icon } from './icons.js';
import {
  typeLabel, typeBadge, describeEvent, eventItems, privatePart, authorName, fullDateTime, medicationName, medicationUnit,
  money, errorNotice, MOTIVOS_PERDA, MODALIDADES,
} from './events-model.js';

// Localiza a janela de detalhes do evento.
const dialog = () => document.querySelector('#event-dialog');
let ticket = 0;

const COLLECTIONS = { financeAlmox: 'Financeira do almoxarifado (somente Org1)', patientsNetwork: 'Pacientes (Org1 e Org2)', eventsNetwork: 'Eventos da rede (Org1 e Org2)' };
// Mantém o texto ou serializa o valor em JSON para exibição.
const display = value => typeof value === 'string' ? value : JSON.stringify(value);

// Monta a janela de detalhes com título e botão de fechar.
function shell(title, subtitle, content) {
  return `<div class="dialog-heading"><div><div class="section-kicker">MEDLOG · EVENTO</div><h2 id="event-dialog-title">${title}</h2><p>${e(subtitle)}</p></div><button class="icon-button" data-event-close aria-label="Fechar janela">${icon('close')}</button></div>${content}`;
}
// Preenche e exibe o diálogo de evento.
function show(markup) { const target = dialog(); target.innerHTML = markup; if (!target.open) target.showModal(); }

/** Tabela de itens legível no celular (cada linha vira um cartão em telas estreitas). */
export function itemsTable(items, { showPrice = false } = {}) {
  if (!items.length) return '';
  const hasLot = items.some(item => item.lote); const hasReceipt = items.some(item => item.recebimentoId); const hasExpiry = items.some(item => item.validade); const hasSupplier = items.some(item => item.fornecedor);
  const price = showPrice && items.some(item => item.precoUnitarioCentavos !== undefined);
  return `<table class="data-table stack-table"><thead><tr><th>Medicamento</th>${hasLot ? '<th>Lote</th>' : ''}${hasReceipt ? '<th>Recebimento</th>' : ''}${hasExpiry ? '<th>Validade</th>' : ''}${hasSupplier ? '<th>Fornecedor</th>' : ''}${price ? '<th class="numeric">Preço unitário</th>' : ''}<th class="numeric">Quantidade</th></tr></thead><tbody>${items.map(item => `<tr><td data-label="Medicamento"><strong class="cell-strong">${e(medicationName(item.medicamentoId))}</strong></td>${hasLot ? `<td data-label="Lote">${item.lote ? `<span class="id-tag">${e(item.lote)}</span>` : '—'}</td>` : ''}${hasReceipt ? `<td data-label="Recebimento">${item.recebimentoId ? `<button class="link-button mono" data-open-event="${e(item.recebimentoId)}">${e(item.recebimentoId)}</button>` : '—'}</td>` : ''}${hasExpiry ? `<td data-label="Validade">${dateOnly(item.validade)}</td>` : ''}${hasSupplier ? `<td data-label="Fornecedor">${e(item.fornecedor ?? '—')}</td>` : ''}${price ? `<td data-label="Preço unitário" class="numeric">${money(item.precoUnitarioCentavos)}</td>` : ''}<td data-label="Quantidade" class="numeric"><strong>${number(item.quantidade)}</strong> <small>${e(medicationUnit(item.medicamentoId, item.quantidade))}</small></td></tr>`).join('')}</tbody></table>`;
}

// Exibe os campos públicos específicos do evento.
function publicExtras(record) {
  const pub = record.nucleoPublico ?? {};
  const rows = [];
  if (pub.destino) rows.push(detailItem('Destino', pub.destino));
  if (pub.origem) rows.push(detailItem('Origem', pub.origem));
  if (pub.motivo) rows.push(detailItem('Motivo', MOTIVOS_PERDA.find(([id]) => id === pub.motivo)?.[1] ?? pub.motivo));
  if (Array.isArray(pub.campos)) rows.push(detailItem('Campos corrigidos', pub.campos.join(', ') || '—'));
  return rows.join('');
}
// Monta a seção de dados privados disponíveis.
function privateSection(record) {
  const part = privatePart(record);
  if (!part) {
    const collection = COLLECTIONS[record.colecao] ?? record.colecao ?? 'coleção privada';
    return `<div class="notice subtle">${icon('lock')}<p>A parte privada (núcleo completo e payload) fica na coleção ${e(collection)} e não está disponível para o perfil atual. Os hashes públicos continuam permitindo verificar um JSON recebido por outro canal.</p></div>`;
  }
  const nucleo = part.nucleo && typeof part.nucleo === 'object' ? part.nucleo : {};
  const facts = [];
  for (const [key, label] of [['numeroProcesso', 'Número do processo'], ['numeroEmpenho', 'Número do empenho'], ['fornecedor', 'Fornecedor'], ['cpf', 'CPF sintético'], ['motivo', 'Motivo'], ['destino', 'Destino'], ['lote', 'Lote'], ['fabricante', 'Fabricante']]) {
    if (nucleo[key] !== undefined && nucleo[key] !== '') facts.push(detailItem(label, key === 'motivo' ? (MOTIVOS_PERDA.find(([id]) => id === nucleo.motivo)?.[1] ?? nucleo.motivo) : nucleo[key]));
  }
  if (nucleo.modalidade) facts.push(detailItem('Modalidade', MODALIDADES.find(([id]) => id === nucleo.modalidade)?.[1] ?? nucleo.modalidade));
  if (nucleo.validade) facts.push(detailItem('Validade', dateOnly(nucleo.validade)));
  if (nucleo.quantidadeEmbalagens) facts.push(detailItem('Conversão', `${number(nucleo.quantidadeEmbalagens)} embalagens × ${number(nucleo.unidadesPorEmbalagem)} = ${number(nucleo.quantidade)} ${medicationUnit(nucleo.medicamentoId, nucleo.quantidade)}`));
  const changes = nucleo.alteracoes && typeof nucleo.alteracoes === 'object' ? Object.entries(nucleo.alteracoes) : [];
  return `<div class="private-badge">${icon('lock')}Visível para este perfil · coleção ${e(COLLECTIONS[record.colecao] ?? record.colecao ?? 'privada')}</div>
    ${facts.length ? `<dl class="detail-grid">${facts.join('')}</dl>` : ''}
    ${Array.isArray(nucleo.itens) ? itemsTable(nucleo.itens, { showPrice: true }) : ''}
    ${changes.length ? `<ul class="change-list">${changes.map(([field, change]) => `<li><span class="mono">${e(field)}</span><span>antes <strong>${e(display(change?.de))}</strong></span>${icon('arrow')}<span>agora <strong>${e(display(change?.para))}</strong></span></li>`).join('')}</ul>` : ''}
    <details class="technical-details"><summary>Ver JSON do núcleo e do payload</summary><div class="json-pair"><div><h4>Núcleo</h4><pre class="json-preview small">${e(JSON.stringify(part.nucleo, null, 2))}</pre></div><div><h4>Payload</h4><pre class="json-preview small">${e(typeof part.payload === 'string' ? part.payload : JSON.stringify(part.payload, null, 2))}</pre></div></div></details>
    ${part.payloadText ? `<div class="inline-actions"><button class="button small secondary" data-copy-value="${e(part.payloadText)}" data-copy-label="Payload original">${icon('copy')}Copiar payload original</button></div>` : ''}`;
}
// Apresenta os dados da correção vinculada.
function correctionCard(record) {
  const nucleo = privatePart(record)?.nucleo ?? {};
  const changes = nucleo.alteracoes && typeof nucleo.alteracoes === 'object' ? Object.entries(nucleo.alteracoes) : [];
  const fields = Array.isArray(record.nucleoPublico?.campos) ? record.nucleoPublico.campos : [];
  return `<li class="correction-card"><div class="correction-head">${typeBadge('CORRECAO')}<button class="link-button mono" data-open-event="${e(record.eventoId)}">${e(record.eventoId)}</button></div>
    ${changes.length ? `<ul class="change-list">${changes.map(([field, change]) => `<li><span class="mono">${e(field)}</span><span>antes era <strong>${e(display(change?.de))}</strong></span>${icon('arrow')}<span>agora <strong>${e(display(change?.para))}</strong></span></li>`).join('')}</ul>` : `<p class="muted-text">Campos alterados: ${e(fields.join(', ') || 'não informados')}. Os valores ficam na parte privada.</p>`}
    ${nucleo.motivo ? `<p class="correction-reason">Motivo: ${e(nucleo.motivo)}</p>` : ''}
    <p class="correction-by">Feito por ${e(authorName(record.author ?? record.autor))} em ${e(fullDateTime(record.dataEvento))}</p></li>`;
}

// Busca o evento e exibe seus detalhes.
export async function openEventDetail(eventoId) {
  const current = ++ticket;
  show(shell(e(eventoId), 'Consultando o registro…', `<div class="dialog-content"><div class="loading-state" role="status"><span class="spinner"></span>Consultando o evento na rede…</div></div>`));
  let record; let children = [];
  try {
    [record, children] = await Promise.all([getEvent(eventoId), listEvents({ referencia: eventoId, pageSize: 50 }).then(result => Array.isArray(result?.items) ? result.items : []).catch(() => null)]);
  } catch (error) {
    if (current !== ticket) return;
    show(shell(e(eventoId), 'Não foi possível abrir o evento', `<div class="dialog-content">${errorNotice(error)}</div><div class="dialog-actions"><button class="button primary" data-event-close>Fechar</button></div>`));
    return;
  }
  if (current !== ticket) return;
  const corrections = (children ?? []).filter(item => item.tipo === 'CORRECAO');
  const others = (children ?? []).filter(item => item.tipo !== 'CORRECAO');
  const detailed = await Promise.all(corrections.slice(0, 10).map(item => getEvent(item.eventoId).catch(() => item)));
  if (current !== ticket) return;
  const items = Array.isArray(record.nucleoPublico?.itens) ? record.nucleoPublico.itens : [];
  const refs = Array.isArray(record.referencias) ? record.referencias : [];
  const content = `<div class="dialog-content event-detail">
    <p class="detail-lead">${typeBadge(record.tipo)} ${e(describeEvent(record))}</p>
    <section class="detail-section" aria-labelledby="public-title"><h3 id="public-title">${icon('units')}Parte pública</h3><p class="section-help">Gravada no estado da rede e visível a todos os participantes.</p>
      <dl class="detail-grid">${detailItem('Tipo', typeLabel(record.tipo) + (record.versao ? ' · versão ' + record.versao : ''))}${detailItem('Unidade', record.unidade)}${detailItem('Data declarada do fato', fullDateTime(record.dataEvento))}${detailItem('Gravado no ledger em', fullDateTime(record.recordedAt))}${detailItem('Sistema de origem', record.sistemaOrigem)}${detailItem('Responsável declarado', record.responsavelDeclarado ?? 'Não informado')}${detailItem('Autor assinado (certificado)', authorName(record.author ?? record.autor))}${detailItem('Coleção da parte privada', COLLECTIONS[record.colecao] ?? record.colecao)}${publicExtras(record)}</dl>
      ${refs.length ? `<div class="chip-line"><span>Referencia:</span>${refs.map(id => `<button class="chip" data-open-event="${e(id)}">${icon('link')}${e(id)}</button>`).join('')}</div>` : ''}
      ${items.length ? itemsTable(items) : ''}
      <dl class="hash-list">${detailItem('Transação', record.transactionId, true)}${detailItem('payloadHash', record.payloadHash, true)}${detailItem('nucleoHash', record.nucleoHash, true)}</dl>
    </section>
    <section class="detail-section" aria-labelledby="private-title"><h3 id="private-title">${icon('lock')}Parte privada</h3>${privateSection(record)}</section>
    <section class="detail-section" aria-labelledby="corrections-title"><h3 id="corrections-title">${icon('history')}Correções ligadas</h3>${children === null ? '<p class="muted-text">Não foi possível consultar as correções.</p>' : detailed.length ? `<ul class="correction-list">${detailed.map(correctionCard).join('')}</ul>` : '<p class="muted-text">Nenhuma correção registrada. O evento original nunca é alterado; correções aparecem aqui ligadas a ele.</p>'}</section>
    ${others.length ? `<section class="detail-section" aria-labelledby="children-title"><h3 id="children-title">${icon('link')}Eventos que citam este</h3><div class="chip-line">${others.map(item => `<button class="chip" data-open-event="${e(item.eventoId)}">${e(typeLabel(item.tipo))} · ${e(item.eventoId)}</button>`).join('')}</div></section>` : ''}
  </div>
  <div class="dialog-actions wrap"><a class="button secondary" href="#rastrear?evento=${encodeURIComponent(record.eventoId)}">${icon('trace')}Rastrear</a><a class="button secondary" href="#verificar?evento=${encodeURIComponent(record.eventoId)}">${icon('shield')}Verificar integridade</a><a class="button secondary" href="#registrar-evento?tipo=CORRECAO&amp;ref=${encodeURIComponent(record.eventoId)}">${icon('plus')}Registrar correção</a><button class="button primary" data-event-close>Fechar</button></div>`;
  show(shell(e(typeLabel(record.tipo)), record.eventoId, content));
}

// Configura as ações da janela de evento.
export function initializeEventDialog() {
  const target = dialog();
  if (!target) return;
  target.addEventListener('click', event => {
    if (event.target.closest('[data-event-close]')) { target.close(); return; }
    const open = event.target.closest('[data-open-event]');
    if (open) { openEventDetail(open.dataset.openEvent); return; }
    if (event.target.closest('a[href^="#"]')) target.close();
  });
  // Clique no fundo do diálogo fecha, como o Escape.
  target.addEventListener('mousedown', event => { if (event.target === target) target.close(); });
}
// Copia o conteúdo associado ao botão para a área de transferência.
export const copyHandler = async (button) => {
  try { await navigator.clipboard.writeText(button.dataset.copyValue); notify(`${button.dataset.copyLabel ?? 'Valor'} copiado.`); }
  catch { notify('Não foi possível copiar. Selecione o texto manualmente.', 'info'); }
};
