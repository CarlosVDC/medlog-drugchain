// Tela "Registrar evento": simula o sistema municipal de origem enviando um fato ao MedLog.
// Formulário guiado do núcleo + payload livre + prévia do JSON e dos hashes + comprovante.
import { state, opaqueId, saveOperation } from './state.js';
import { recordEvent, listEvents, getEvent, request } from './api.js';
import { escape as e, dateTime, notify } from './components.js';
import { icon } from './icons.js';
import {
  EVENT_GROUPS, EVENT_TYPES, TYPE_IDS, MODALIDADES, MOTIVOS_PERDA, CAPABILITY_LABELS, EVENT_ID_RE, ORIGIN_RE, CPF_RE,
  profileAllows, typeLabel, typeBadge, toRfc3339, toLocalInput, canonical, sha256Hex, byteLength, privatePart,
  describeEvent, errorNotice, describeError, eventItems,
} from './events-model.js';
import { eventHeading, medicationOptions, unitOptions, refreshSelects, route, routeKey, focusResult } from './events-shared.js';
import { eventReceipt } from './events-receipt.js';

const PAYLOAD_EXAMPLES = {
  REQUISICAO: { numeroRequisicao: 'REQ-SINT-2026-0042', justificativa: 'Reposição trimestral', solicitante: 'almoxarifado central' },
  PROCESSO_COMPRA: { objeto: 'Aquisição de medicamentos da REMUME', ata: 'ATA-SINT-2026-12' },
  EMPENHO: { dotacao: '10.301.0001.2001', elementoDespesa: '3.3.90.30' },
  RECEBIMENTO: { notaFiscal: 'NF-SINT-000123', conferente: 'joao.almox', temperaturaAdequada: true },
  TRANSFERENCIA_ENVIO: { guia: 'GT-SINT-0001', transportador: 'veículo municipal 12' },
  TRANSFERENCIA_CONFIRMACAO: { conferente: 'ana.ubs', observacao: 'volumes íntegros' },
  DISPENSACAO: { prescricao: 'RX-SINT-0003', posologia: '8/8h', profissional: 'CRM-SINTETICO-0001' },
  PERDA: { descricao: 'Caixa danificada no transporte' },
  CORRECAO: { solicitante: 'auditoria', observacao: 'ajuste informado pelo sistema de origem' },
};
const ITEM_FIELDS = {
  req: [['medicamentoId', 'Medicamento', 'med'], ['quantidade', 'Quantidade', 'int']],
  proc: [['medicamentoId', 'Medicamento', 'med'], ['quantidade', 'Quantidade', 'int'], ['fornecedor', 'Fornecedor (CNPJ)', 'text'], ['precoUnitarioCentavos', 'Preço unitário (centavos)', 'int']],
  emp: [['medicamentoId', 'Medicamento', 'med'], ['quantidade', 'Quantidade', 'int'], ['precoUnitarioCentavos', 'Preço unitário (centavos)', 'int']],
  out: [['medicamentoId', 'Medicamento', 'med'], ['quantidade', 'Quantidade', 'int'], ['lote', 'Lote (opcional)', 'opt'], ['recebimentoId', 'Recebimento de origem (opcional)', 'opt']],
};
const ID_SLUGS = { REQUISICAO: 'req', PROCESSO_COMPRA: 'proc', EMPENHO: 'emp', RECEBIMENTO: 'rec', TRANSFERENCIA_ENVIO: 'transf', TRANSFERENCIA_CONFIRMACAO: 'conf', DISPENSACAO: 'disp', PERDA: 'perda', CORRECAO: 'corr' };
const ITEM_KIND = { REQUISICAO: 'req', PROCESSO_COMPRA: 'proc', EMPENHO: 'emp', TRANSFERENCIA_ENVIO: 'out', DISPENSACAO: 'out', PERDA: 'out' };

let screen = null; let sending = false; let allowAll = false; let lastTipo = ''; let previewTicket = 0; let previewTimer = 0;
let receiptOperation = null; let lastBody = null; const suggestionCache = new Map();

// Escolhe o primeiro tipo permitido ou usa correção como alternativa.
const firstAllowed = () => TYPE_IDS.find(profileAllows) ?? 'CORRECAO';
// Obtém a unidade da sessão ou devolve texto vazio.
const unit = () => state.session?.unidade ?? '';
const PURCHASE_TYPES = new Set(['REQUISICAO', 'PROCESSO_COMPRA', 'EMPENHO']);
/** Unidade do perfil é almoxarifado? Usa o cadastro quando carregado; senão, o ID convencional. */
const isAlmox = () => { const found = state.units.find(item => item.id === unit()); return found ? found.type === 'ALMOX' : unit() === 'ALMOX'; };
/** Sistema de origem sugerido conforme o tipo e a unidade do perfil (UBS não usa "almoxarifado"). */
function defaultOrigin(tipo) {
  if (PURCHASE_TYPES.has(tipo)) return 'compras';
  if (tipo === 'DISPENSACAO') return 'dispensacao';
  if (tipo === 'CORRECAO') return 'medlog-ui';
  return isAlmox() ? 'almoxarifado' : 'farmacia-ubs';
}
/** Identificador sugerido no padrão do cenário: compras-req-…, almox-rec-…, ubsa-conf-… */
function newEventId(tipo) {
  const day = toLocalInput().slice(0, 10).replaceAll('-', '');
  const slug = ID_SLUGS[tipo] ?? 'evento';
  const prefix = PURCHASE_TYPES.has(tipo) ? 'compras' : (unit().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'medlog');
  return `${prefix}-${slug}-${day}-${opaqueId().slice(0, 6)}`;
}

// Prepara a tela de registro de eventos.
export function mountForm(main, params) {
  const requested = params.get('tipo');
  const tipo = TYPE_IDS.includes(requested) ? requested : (lastTipo && (allowAll || profileAllows(lastTipo)) ? lastTipo : firstAllowed());
  lastTipo = tipo; receiptOperation = null; lastBody = null; suggestionCache.clear();
  screen = document.createElement('div');
  screen.className = 'event-screen';
  screen.innerHTML = eventHeading('Registrar evento', 'Simule um sistema municipal (compras, almoxarifado, dispensação) enviando um fato para o log auditável. O núcleo é conferido pela rede; o payload segue livre, protegido por hash.')
    + `<div class="compose-layout"><div class="compose-main" id="compose-area"></div><aside class="panel compose-preview" aria-labelledby="preview-title"><div class="preview-header"><div><div class="section-kicker">PRÉVIA</div><h2 id="preview-title">JSON que será enviado</h2></div><button type="button" class="button small secondary" data-action="copy-preview">${icon('copy')}Copiar</button></div><pre class="json-preview" id="json-preview" tabindex="0" aria-label="Prévia do JSON do evento"></pre><dl class="hash-list" id="preview-hashes"></dl><div id="preview-issues" aria-live="polite"></div></aside></div>`;
  main.append(screen);
  renderComposer(tipo, params.get('ref') ?? '');
  if (tipo === 'REQUISICAO') {
    const id = params.get('medicamentoId');
    if (/^[a-f0-9]{32}$/.test(id)) screen.dataset.medicamentoId = id;
    prefillRequisition();
  }
  screen.addEventListener('input', onInput);
  screen.addEventListener('change', onChange);
  screen.addEventListener('click', onClick);
  screen.addEventListener('submit', onSubmit);
}
// Sincroniza o formulário com os dados da interface.
export function updateForm() {
  if (!screen?.isConnected) return;
  if (receiptOperation) {
    const operation = state.operations.find(item => item.operationId === receiptOperation);
    const slot = screen.querySelector('#receipt-slot');
    if (operation && slot) slot.innerHTML = eventReceipt(operation, { inline: true });
    return;
  }
  refreshSelects(screen);
  prefillRequisition();
}

// O catálogo inicial pode não conter o item indicado na URL.
async function prefillRequisition() {
  const id = screen.dataset.medicamentoId;
  if (!id || state.loading) return;
  delete screen.dataset.medicamentoId;
  const select = screen.querySelector('.kind-req select[data-field=medicamentoId]');
  if (!select || select.value) return;
  if (!state.medications.some(m => m.id === id)) {
    try {
      const med = await request('/medications/' + id);
      if (!select.isConnected || med?.id !== id || !med.active) return;
      state.medications.push(med);
      refreshSelects(screen);
    } catch { notify('Não foi possível carregar o medicamento indicado.', 'error'); return; }
  }
  if (!select.value) {
    select.value = id;
    schedulePreview(0);
  }
}

// ---------- Montagem do formulário ----------
// Agrupa os tipos de evento e indica as permissões do perfil.
function typePicker(tipo) {
  return EVENT_GROUPS.map(([group, title, note]) => {
    const cards = TYPE_IDS.filter(id => EVENT_TYPES[id].group === group).map(id => {
      const type = EVENT_TYPES[id]; const allowed = profileAllows(id);
      const requirement = type.capability ? `Exige ${CAPABILITY_LABELS[type.capability].toLowerCase()}${group === 'compra' ? ' no almoxarifado' : ''}` : 'Autor do original ou auditoria';
      return `<label class="type-card ${allowed ? '' : 'not-allowed'}"><input type="radio" name="tipo" value="${id}" ${id === tipo ? 'checked' : ''} ${!allowed && !allowAll ? 'disabled' : ''}><span class="type-card-body"><span class="type-card-title">${e(type.label)}</span><small>${e(type.description)}</small><span class="type-card-meta">${allowed ? icon('check') : icon('lock')}${e(allowed ? requirement : 'Perfil atual sem permissão')}</span></span></label>`;
    }).join('');
    return `<div class="type-group"><div class="type-group-title"><strong>${e(title)}</strong><small>${e(note)}</small></div><div class="type-grid">${cards}</div></div>`;
  }).join('');
}
// Monta uma etapa numerada do formulário.
function step(number, title, description, body, id = '') {
  return `<section class="panel compose-step" ${id ? `id="${id}"` : ''} aria-labelledby="step-${number}"><div class="step-header"><span class="step-number" aria-hidden="true">${number}</span><div><h2 id="step-${number}">${e(title)}</h2><p>${e(description)}</p></div></div><div class="step-body">${body}</div></section>`;
}
// Desenha o formulário para o tipo selecionado.
function renderComposer(tipo, refPrefill) {
  const area = screen.querySelector('#compose-area');
  const origin = defaultOrigin(tipo);
  area.innerHTML = `<form id="event-form" class="compose-form" novalidate>
    ${step(1, 'Tipo de evento', 'Cada tipo tem um núcleo fixo, conferido pelas regras da rede.', `<fieldset class="type-picker"><legend class="sr-only">Tipo de evento</legend>${typePicker(tipo)}</fieldset><label class="check-line"><input type="checkbox" name="allowAll" ${allowAll ? 'checked' : ''}><span>Liberar todos os tipos para demonstrar que a própria rede recusa quem não tem permissão</span></label>`)}
    ${step(2, 'Envelope', 'Identifica o fato, a origem e a data declarada. A unidade precisa ser a do certificado do perfil.', `<div class="form-grid compose-grid">
      <label class="form-field wide">Identificador do evento<span class="input-with-action"><input name="eventoId" required maxlength="64" value="${e(newEventId(tipo))}" data-auto="1" autocomplete="off" spellcheck="false" aria-describedby="evento-id-hint"><button type="button" class="button small secondary" data-action="new-id">${icon('refresh')}Gerar outro</button></span><small class="field-hint" id="evento-id-hint">Único na rede: letras minúsculas, números, ponto, hífen ou sublinhado.</small></label>
      <label class="form-field">Sistema de origem<input name="sistemaOrigem" required maxlength="32" value="${e(origin)}" data-auto="1" autocomplete="off" spellcheck="false"></label>
      <label class="form-field">Data e hora do fato<input type="datetime-local" name="dataEvento" required step="1" value="${e(toLocalInput())}"></label>
      <div class="form-field"><span>Unidade</span><output class="readonly-value" name="unidadeView">${e(unit() || 'Perfil sem unidade')}</output><small class="field-hint">Definida pelo perfil ativo.</small></div>
      <label class="form-field">Responsável declarado (opcional)<input name="responsavelDeclarado" maxlength="80" placeholder="Ex.: maria.compras" autocomplete="off"><small class="field-hint">Apenas informativo; quem assina é o certificado.</small></label>
    </div>`)}
    ${step(3, 'Referências', referenceDescription(tipo), '<div id="ref-slot"></div>', 'ref-step')}
    ${step(4, 'Núcleo', 'Dados que a rede valida: quantidades, saldos, lotes e destinos.', `<div id="nucleo-slot">${nucleoMarkup(tipo)}</div>`)}
    ${step(5, 'Payload livre', 'Qualquer JSON do sistema de origem (até 12 KiB). Não é interpretado pela rede, mas fica protegido pelo hash.', `<label class="form-field wide payload-field">Payload em JSON<textarea name="payload" rows="9" spellcheck="false" autocomplete="off" aria-describedby="payload-status">${e(JSON.stringify(PAYLOAD_EXAMPLES[tipo], null, 2))}</textarea></label><div class="payload-tools"><span id="payload-status" class="payload-status" aria-live="polite"></span><span class="payload-buttons"><button type="button" class="button small secondary" data-action="format-payload">Formatar JSON</button><button type="button" class="button small secondary" data-action="example-payload">Restaurar exemplo</button></span></div>`)}
    <div id="form-feedback"></div>
    <div class="panel compose-submit"><div class="notice subtle">${icon('shield')}<p>O envio cria uma transação no ledger. A tentativa fica guardada nesta aba (sem CPF nem valores) para consulta caso a confirmação demore.</p></div><button class="button primary large" type="submit">${icon('send')}Registrar na rede</button></div>
  </form>`;
  renderReferences(tipo, refPrefill);
  schedulePreview(0);
}
// Explica qual evento deve ser referenciado.
function referenceDescription(tipo) {
  const refs = EVENT_TYPES[tipo].refs;
  if (refs.max === 0) return 'Este tipo não cita eventos anteriores.';
  const target = refs.tipo ? typeLabel(refs.tipo).toLowerCase() : 'evento';
  if (refs.min === 0) return `Opcional: até ${refs.max} ${target} que motivou este fato.`;
  if (refs.max === 1) return `Obrigatório: exatamente 1 ${target}.`;
  return `Obrigatório: pelo menos 1 ${target}.`;
}

// ---------- Referências ----------
// Carrega as referências sugeridas para o tipo de evento.
async function renderReferences(tipo, prefill) {
  const slot = screen.querySelector('#ref-slot');
  const refs = EVENT_TYPES[tipo].refs;
  if (refs.max === 0) { slot.innerHTML = `<p class="muted-text">Sem referências para ${e(typeLabel(tipo).toLowerCase())}.</p>`; return; }
  const multi = refs.max > 1;
  slot.innerHTML = `<div class="ref-options" id="ref-options" role="${multi ? 'group' : 'radiogroup'}" aria-label="Eventos sugeridos"><div class="loading-state small" role="status"><span class="spinner"></span>Buscando eventos na rede…</div></div><label class="form-field wide">Outro identificador${multi ? ' (separe vários por vírgula)' : ''}<input name="refManual" maxlength="${multi ? 1400 : 64}" autocomplete="off" spellcheck="false" placeholder="Ex.: compras-proc-2026-0012"></label>`;
  const options = slot.querySelector('#ref-options');
  try {
    const records = await referenceSuggestions(tipo);
    if (!options.isConnected) return;
    const none = refs.min === 0 ? `<label class="ref-option"><input type="radio" name="ref" value="" ${prefill ? '' : 'checked'}><span class="ref-option-body"><strong>Nenhuma referência</strong></span></label>` : '';
    if (!records.length) options.innerHTML = none + `<p class="muted-text">Nenhum evento sugerido para este perfil. Informe o identificador abaixo, se souber.</p>`;
    else options.innerHTML = none + records.map(({ record, note }) => `<label class="ref-option"><input type="${multi ? 'checkbox' : 'radio'}" name="ref" value="${e(record.eventoId)}" ${record.eventoId === prefill ? 'checked' : ''}><span class="ref-option-body"><span class="ref-option-title">${typeBadge(record.tipo)}<span class="mono">${e(record.eventoId)}</span>${note ? `<span class="ref-note">${e(note)}</span>` : ''}</span><small>${e(dateTime(record.dataEvento))} · ${e(record.unidade ?? '')}${describeEvent(record) ? ' · ' + e(describeEvent(record)) : ''}</small></span></label>`).join('');
    if (prefill && !records.some(({ record }) => record.eventoId === prefill)) slot.querySelector('[name="refManual"]').value = prefill;
  } catch (error) {
    if (!options.isConnected) return;
    options.innerHTML = `<p class="muted-text">${e(describeError(error).title)}: não foi possível sugerir eventos (${e(error.message)}). Informe o identificador abaixo.</p>`;
    if (prefill) slot.querySelector('[name="refManual"]').value = prefill;
  }
  schedulePreview(0);
}
// Recupera a lista em cache para as sugestões.
async function cachedList(filter) {
  const key = JSON.stringify(filter);
  if (!suggestionCache.has(key)) suggestionCache.set(key, listEvents({ pageSize: 50, ...filter }).then(result => (Array.isArray(result?.items) ? result.items : []).filter(item => item && item.eventoId)));
  try { return await suggestionCache.get(key); } catch (error) { suggestionCache.delete(key); throw error; }
}
// Monta sugestões de eventos para os campos de referência.
async function referenceSuggestions(tipo) {
  const refs = EVENT_TYPES[tipo].refs;
  if (tipo === 'TRANSFERENCIA_CONFIRMACAO') {
    const [sent, confirmed] = await Promise.all([cachedList({ tipo: 'TRANSFERENCIA_ENVIO' }), cachedList({ tipo: 'TRANSFERENCIA_CONFIRMACAO' }).catch(() => [])]);
    const done = new Set(confirmed.flatMap(item => item.referencias ?? []));
    return sent.filter(item => !unit() || (item.nucleoPublico?.destino ?? unit()) === unit()).map(record => ({ record, note: done.has(record.eventoId) ? 'já confirmado' : 'em trânsito' })).sort((a, b) => (a.note === 'em trânsito' ? -1 : 1) - (b.note === 'em trânsito' ? -1 : 1));
  }
  const records = await cachedList(refs.tipo ? { tipo: refs.tipo } : {});
  return records.filter(item => !item.oculto).slice(-30).reverse().map(record => ({ record, note: '' }));
}

// ---------- Núcleo ----------
// Monta o campo de medicamento, número ou texto.
function fieldInput(name, label, kind, value = '') {
  if (kind === 'med') return `<label class="form-field">${e(label)}<select data-field="${name}" data-medication-options>${medicationOptions(value)}</select></label>`;
  const numeric = kind === 'int';
  return `<label class="form-field">${e(label)}<input data-field="${name}" ${numeric ? 'inputmode="numeric" pattern="[0-9]*"' : ''} maxlength="${numeric ? 10 : 64}" value="${e(value)}" autocomplete="off" spellcheck="false"></label>`;
}
// Cria uma linha editável de medicamento.
function itemRow(kind, values = {}) {
  return `<div class="item-row kind-${kind}">${ITEM_FIELDS[kind].map(([name, label, type]) => fieldInput(name, label, type, values[name] ?? '')).join('')}<button type="button" class="icon-button remove-item" data-action="remove-item" aria-label="Remover item">${icon('trash')}</button></div>`;
}
// Agrupa os itens e os controles de edição.
function itemsBlock(kind, help, extra = '') {
  return `<div class="items-block"><div class="items-header"><strong>Itens</strong><small>${e(help)}</small></div><div class="item-list" data-kind="${kind}">${itemRow(kind)}</div><div class="items-actions"><button type="button" class="button small secondary" data-action="add-item">${icon('plus')}Adicionar item</button>${extra}</div></div>`;
}
// Monta um seletor com a opção atual marcada.
const select = (name, label, options, selected = '') => `<label class="form-field">${e(label)}<select name="${name}">${options.map(([value, text]) => `<option value="${e(value)}" ${value === selected ? 'selected' : ''}>${e(text)}</option>`).join('')}</select></label>`;
// Monta um campo de entrada com atributos e orientação opcional.
const input = (name, label, attrs = '', hint = '') => `<label class="form-field">${e(label)}<input name="${name}" autocomplete="off" spellcheck="false" ${attrs}>${hint ? `<small class="field-hint">${e(hint)}</small>` : ''}</label>`;
const outHelp = 'Lote e recebimento são filtros opcionais; sem eles, o contrato escolhe os lotes que vencem primeiro.';
// Gera os campos do núcleo conforme o tipo de evento.
function nucleoMarkup(tipo) {
  switch (tipo) {
    case 'REQUISICAO': return itemsBlock('req', 'Quantidades na unidade de estoque do medicamento; um medicamento por linha.');
    case 'PROCESSO_COMPRA': return `<div class="form-grid compose-grid">${input('numeroProcesso', 'Número do processo', 'maxlength="64" placeholder="Ex.: 2026/0012"')}${select('modalidade', 'Modalidade', MODALIDADES)}</div>${itemsBlock('proc', 'Um medicamento pode ter vários fornecedores (uma linha para cada).', `<button type="button" class="button small secondary" data-action="fill-from-ref">${icon('link')}Usar itens das requisições marcadas</button>`)}`;
    case 'EMPENHO': return `<div class="form-grid compose-grid">${input('numeroEmpenho', 'Número do empenho', 'maxlength="64" placeholder="Ex.: 2026NE000123"')}${input('fornecedor', 'Fornecedor (CNPJ)', 'maxlength="64" placeholder="Ex.: 11222333000144"')}</div>${itemsBlock('emp', 'Empenhar menos que o processo é uma aprovação parcial; outro fornecedor exige outro empenho.', `<button type="button" class="button small secondary" data-action="fill-from-ref">${icon('link')}Preencher com o processo marcado</button>`)}`;
    case 'RECEBIMENTO': return `<div class="form-grid compose-grid"><label class="form-field wide">Medicamento<select name="medicamentoId" data-medication-options>${medicationOptions()}</select></label>${input('lote', 'Lote', 'maxlength="64" placeholder="Ex.: L-A1"')}${input('fabricante', 'Fabricante', 'maxlength="80" placeholder="Ex.: Laboratório Sintético"')}${input('validade', 'Validade', `type="date" min="${toLocalInput().slice(0, 10)}"`)}${input('quantidadeEmbalagens', 'Embalagens recebidas', 'inputmode="numeric" maxlength="10" placeholder="Ex.: 10"')}${input('unidadesPorEmbalagem', 'Unidades por embalagem', 'inputmode="numeric" maxlength="10" placeholder="Ex.: 30"')}<div class="form-field"><span>Quantidade em unidades</span><output class="readonly-value" name="quantidadeView">—</output><small class="field-hint">Embalagens × unidades por embalagem.</small></div></div><div class="items-actions"><button type="button" class="button small secondary" data-action="fill-from-ref">${icon('link')}Usar o medicamento do empenho marcado</button></div>`;
    case 'TRANSFERENCIA_ENVIO': return `<div class="form-grid compose-grid"><label class="form-field wide">Unidade de destino<select name="destino" data-unit-options="Selecione o destino" data-exclude="${e(unit())}">${unitOptions('', 'Selecione o destino', unit())}</select></label></div>${itemsBlock('out', outHelp)}`;
    case 'TRANSFERENCIA_CONFIRMACAO': return `<div class="notice subtle">${icon('info')}<p>O núcleo da confirmação é vazio: os itens e a origem vêm do envio referenciado. A unidade do perfil precisa ser o destino do envio.</p></div>`;
    case 'DISPENSACAO': return `<div class="form-grid compose-grid">${input('cpf', 'CPF sintético do paciente', 'maxlength="54" value="SYNTHETIC-CPF-" aria-describedby="cpf-hint"', '')}<p class="field-hint wide" id="cpf-hint">A prova só aceita identificadores começando com SYNTHETIC-CPF-. O CPF fica só na coleção privada de pacientes.</p></div>${itemsBlock('out', outHelp)}`;
    case 'PERDA': return `<div class="form-grid compose-grid">${select('motivo', 'Motivo', MOTIVOS_PERDA, 'AVARIA')}</div>${itemsBlock('out', outHelp + ' Itens vencidos só saem com motivo vencimento.')}`;
    case 'CORRECAO': return `<div class="form-grid compose-grid"><label class="form-field wide">Motivo da correção<input name="motivo" maxlength="200" placeholder="Ex.: posologia informada errada no sistema de origem" autocomplete="off"></label></div><div class="items-block"><div class="items-header"><strong>Alterações</strong><small>Nome do campo e valores antes/depois. Números e JSON são interpretados; o resto vira texto.</small></div><div class="item-list" data-kind="change">${changeRow()}</div><div class="items-actions"><button type="button" class="button small secondary" data-action="add-change">${icon('plus')}Adicionar alteração</button></div></div><div class="notice subtle">${icon('info')}<p>A correção é uma anotação: não altera o estoque nem o evento original. Correção de quantidade física se faz com perda ou novo movimento.</p></div>`;
    default: return '';
  }
}
// Atualiza as linhas de itens do formulário.
function changeRow(values = {}) {
  return `<div class="item-row kind-change"><label class="form-field">Campo<input data-field="campo" maxlength="80" placeholder="Ex.: payload.posologia" value="${e(values.campo ?? '')}" autocomplete="off" spellcheck="false"></label><label class="form-field">Antes<input data-field="de" maxlength="200" placeholder="Ex.: 8/8h" value="${e(values.de ?? '')}" autocomplete="off"></label><label class="form-field">Depois<input data-field="para" maxlength="200" placeholder="Ex.: 6/6h" value="${e(values.para ?? '')}" autocomplete="off"></label><button type="button" class="icon-button remove-item" data-action="remove-item" aria-label="Remover alteração">${icon('trash')}</button></div>`;
}

// ---------- Coleta e validação ----------
// Lê o campo do formulário ou devolve texto vazio.
const value = name => screen.querySelector(`#event-form [name="${name}"]`)?.value ?? '';
// Converte o campo em inteiro e registra erros de validação.
function intValue(raw, label, errors, { min = 1, max = 1e9 } = {}) {
  const text = String(raw ?? '').trim();
  if (!/^[0-9]{1,10}$/.test(text) || Number(text) < min || Number(text) > max) { errors.push(`${label}: informe um número inteiro entre ${min} e ${new Intl.NumberFormat('pt-BR').format(max)}.`); return text === '' ? null : Number(text); }
  return Number(text);
}
// Coleta os valores das linhas de medicamentos.
function rowValues(kind, errors) {
  const rows = [...screen.querySelectorAll(`.item-list[data-kind="${kind}"] .item-row`)];
  if (!rows.length) errors.push('Inclua pelo menos um item.');
  const seen = new Set();
  return rows.map((row, index) => {
    const label = `Item ${index + 1}`; const item = {};
    for (const [name, title, type] of ITEM_FIELDS[kind]) {
      const raw = row.querySelector(`[data-field="${name}"]`)?.value.trim() ?? '';
      if (type === 'med') { if (!raw) errors.push(`${label}: escolha o medicamento.`); item[name] = raw; }
      else if (type === 'int') item[name] = intValue(raw, `${label}, ${title.toLowerCase()}`, errors, { min: name === 'precoUnitarioCentavos' ? 0 : 1 });
      else if (type === 'text') { if (!raw) errors.push(`${label}: informe ${title.toLowerCase()}.`); item[name] = raw; }
      else if (raw) item[name] = raw;
    }
    const key = kind === 'proc' ? item.medicamentoId + '|' + item.fornecedor : kind === 'out' ? JSON.stringify([item.medicamentoId, item.lote, item.recebimentoId]) : item.medicamentoId;
    if (kind !== 'out' && item.medicamentoId && seen.has(key)) errors.push(`${label}: medicamento repetido${kind === 'proc' ? ' para o mesmo fornecedor' : ''}.`);
    seen.add(key);
    return item;
  });
}
// Interpreta JSON ou preserva o texto sem espaços nas pontas.
function parseLoose(text) { const trimmed = text.trim(); try { return JSON.parse(trimmed); } catch { return trimmed; } }
// Coleta e valida os vínculos exigidos pelo tipo de evento.
function references(tipo, errors) {
  const refs = EVENT_TYPES[tipo].refs;
  if (refs.max === 0) return [];
  const checked = [...screen.querySelectorAll('#event-form [name="ref"]:checked')].map(input => input.value).filter(Boolean);
  const manual = value('refManual').split(',').map(item => item.trim()).filter(Boolean);
  const list = [...new Set([...checked, ...manual])];
  for (const id of list) if (!EVENT_ID_RE.test(id)) errors.push(`Referência "${id}" fora do padrão de identificador.`);
  if (list.length < refs.min) errors.push(refs.min === 1 && refs.max === 1 ? `Escolha o ${typeLabel(refs.tipo ?? 'evento').toLowerCase()} referenciado.` : 'Escolha pelo menos uma referência.');
  if (list.length > refs.max) errors.push(refs.max === 1 ? 'Este tipo aceita só uma referência.' : `No máximo ${refs.max} referências.`);
  return list;
}
// Reúne os campos e as falhas de validação do evento.
function collect() {
  const errors = [];
  const tipo = screen.querySelector('#event-form [name="tipo"]:checked')?.value || lastTipo;
  const eventoId = value('eventoId').trim();
  if (!EVENT_ID_RE.test(eventoId)) errors.push('Identificador do evento fora do padrão (3 a 64 caracteres minúsculos).');
  const sistemaOrigem = value('sistemaOrigem').trim();
  if (!ORIGIN_RE.test(sistemaOrigem)) errors.push('Sistema de origem: use 2 a 32 letras minúsculas, números, hífen ou sublinhado.');
  const dataEvento = toRfc3339(value('dataEvento'));
  if (!dataEvento) errors.push('Informe a data e a hora do fato.');
  else if (new Date(dataEvento).getTime() > Date.now() + 5 * 60_000) errors.push('A data do fato não pode estar mais de 5 minutos no futuro.');
  if (!unit()) errors.push('O perfil atual não tem unidade: a rede vai recusar o evento.');
  const envelope = { eventoId, tipo, versao: 1, sistemaOrigem, dataEvento, unidade: unit(), referencias: references(tipo, errors) };
  const responsible = value('responsavelDeclarado').trim();
  if (responsible) envelope.responsavelDeclarado = responsible;
  let nucleo = {};
  const kind = ITEM_KIND[tipo];
  if (tipo === 'REQUISICAO') nucleo = { itens: rowValues(kind, errors) };
  if (tipo === 'PROCESSO_COMPRA') { nucleo = { numeroProcesso: value('numeroProcesso').trim(), modalidade: value('modalidade'), itens: rowValues(kind, errors) }; if (!nucleo.numeroProcesso) errors.push('Informe o número do processo.'); }
  if (tipo === 'EMPENHO') { nucleo = { numeroEmpenho: value('numeroEmpenho').trim(), fornecedor: value('fornecedor').trim(), itens: rowValues(kind, errors) }; if (!nucleo.numeroEmpenho) errors.push('Informe o número do empenho.'); if (!nucleo.fornecedor) errors.push('Informe o fornecedor do empenho.'); }
  if (tipo === 'RECEBIMENTO') {
    const packages = intValue(value('quantidadeEmbalagens'), 'Embalagens recebidas', errors);
    const perPackage = intValue(value('unidadesPorEmbalagem'), 'Unidades por embalagem', errors);
    const quantity = packages && perPackage ? packages * perPackage : null;
    nucleo = { medicamentoId: value('medicamentoId'), lote: value('lote').trim(), fabricante: value('fabricante').trim(), validade: value('validade'), quantidadeEmbalagens: packages, unidadesPorEmbalagem: perPackage, quantidade: quantity };
    if (!nucleo.medicamentoId) errors.push('Escolha o medicamento recebido.');
    if (!nucleo.lote) errors.push('Informe o lote.');
    if (!nucleo.fabricante) errors.push('Informe o fabricante.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nucleo.validade)) errors.push('Informe a validade.');
    else if (nucleo.validade < toLocalInput().slice(0, 10)) errors.push('A validade já passou: a rede recusa lotes vencidos no recebimento.');
    if (quantity !== null && quantity > 1e9) errors.push('Quantidade total acima do limite.');
  }
  if (tipo === 'TRANSFERENCIA_ENVIO') { nucleo = { destino: value('destino'), itens: rowValues(kind, errors) }; if (!nucleo.destino) errors.push('Escolha a unidade de destino.'); }
  if (tipo === 'DISPENSACAO') { nucleo = { cpf: value('cpf').trim(), itens: rowValues(kind, errors) }; if (!CPF_RE.test(nucleo.cpf)) errors.push('O CPF precisa ser sintético: SYNTHETIC-CPF- seguido de letras, números ou hífen.'); }
  if (tipo === 'PERDA') nucleo = { motivo: value('motivo'), itens: rowValues(kind, errors) };
  if (tipo === 'CORRECAO') {
    const alteracoes = {};
    for (const [index, row] of [...screen.querySelectorAll('.item-list[data-kind="change"] .item-row')].entries()) {
      const field = row.querySelector('[data-field="campo"]').value.trim();
      const before = row.querySelector('[data-field="de"]').value; const after = row.querySelector('[data-field="para"]').value;
      if (!field) { errors.push(`Alteração ${index + 1}: informe o campo.`); continue; }
      if (Object.hasOwn(alteracoes, field)) errors.push(`Alteração ${index + 1}: campo repetido.`);
      alteracoes[field] = { de: parseLoose(before), para: parseLoose(after) };
    }
    if (!Object.keys(alteracoes).length) errors.push('Inclua pelo menos uma alteração.');
    nucleo = { motivo: value('motivo').trim(), alteracoes };
    if (!nucleo.motivo) errors.push('Informe o motivo da correção.');
  }
  let payload = {}; let payloadError = '';
  try { payload = JSON.parse(value('payload') || '{}'); if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('O payload precisa ser um objeto JSON ({ … }).'); }
  catch (error) { payloadError = error instanceof SyntaxError ? 'JSON inválido: ' + error.message : error.message; errors.push('Payload: ' + payloadError); payload = null; }
  if (payload) { const size = byteLength(canonical(payload)); if (size > 12 * 1024) errors.push(`O payload tem ${size} bytes canônicos; o limite é 12.288.`); }
  return { body: { envelope, nucleo, payload }, errors, payloadError };
}

// ---------- Prévia ----------
// Reagenda a atualização da prévia.
function schedulePreview(delay = 160) { clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview, delay); }
// Atualiza a prévia do conteúdo a publicar.
async function updatePreview() {
  if (!screen?.isConnected || receiptOperation) return;
  const { body, errors, payloadError } = collect();
  lastBody = body;
  const preview = screen.querySelector('#json-preview');
  preview.textContent = JSON.stringify(body.payload === null ? { ...body, payload: '⚠ JSON inválido' } : body, null, 2);
  const status = screen.querySelector('#payload-status');
  if (status) {
    status.className = 'payload-status ' + (payloadError ? 'invalid' : 'valid');
    status.textContent = payloadError || `JSON válido · ${new Intl.NumberFormat('pt-BR').format(byteLength(canonical(body.payload)))} de 12.288 bytes canônicos`;
  }
  const quantity = screen.querySelector('[name="quantidadeView"]');
  if (quantity) quantity.textContent = body.nucleo.quantidade ? new Intl.NumberFormat('pt-BR').format(body.nucleo.quantidade) : '—';
  screen.querySelector('#preview-issues').innerHTML = errors.length ? `<div class="preview-issues"><strong>${errors.length === 1 ? '1 pendência' : errors.length + ' pendências'} antes do envio</strong><ul>${errors.slice(0, 6).map(item => `<li>${e(item)}</li>`).join('')}${errors.length > 6 ? `<li>e mais ${errors.length - 6}</li>` : ''}</ul></div>` : `<div class="preview-ready">${icon('check')}Pronto para enviar</div>`;
  const ticket = ++previewTicket;
  const hashes = screen.querySelector('#preview-hashes');
  try {
    const [payloadHash, nucleoHash] = body.payload ? await Promise.all([sha256Hex(canonical(body.payload)), sha256Hex(canonical(body.nucleo))]) : [null, await sha256Hex(canonical(body.nucleo))];
    if (ticket !== previewTicket || !hashes.isConnected) return;
    hashes.innerHTML = `<div><dt>payloadHash previsto</dt><dd class="mono">${e(payloadHash ?? '—')}</dd></div><div><dt>nucleoHash previsto</dt><dd class="mono">${e(nucleoHash ?? '—')}</dd></div><p class="hash-note">SHA-256 do JSON canônico (RFC 8785) calculado neste navegador. O valor oficial é calculado pela API e conferido pelo contrato.</p>`;
  } catch { if (ticket === previewTicket) hashes.innerHTML = ''; }
}

// ---------- Interação ----------
// Marca edições manuais e agenda a prévia.
function onInput(event) {
  const target = event.target;
  if (target.name === 'eventoId' || target.name === 'sistemaOrigem') target.dataset.auto = '0';
  if (target.name === 'payload') target.dataset.edited = '1';
  schedulePreview();
}
// Processa alterações nos campos do evento.
function onChange(event) {
  const target = event.target;
  if (target.name === 'allowAll') { allowAll = target.checked; for (const radio of screen.querySelectorAll('[name="tipo"]')) radio.disabled = !allowAll && !profileAllows(radio.value); return; }
  if (target.name === 'tipo') { switchType(target.value); return; }
  schedulePreview(0);
}
// Adapta o formulário ao novo tipo de evento.
function switchType(tipo) {
  lastTipo = tipo;
  const id = screen.querySelector('[name="eventoId"]'); const origin = screen.querySelector('[name="sistemaOrigem"]');
  if (origin?.dataset.auto === '1') origin.value = defaultOrigin(tipo);
  if (id?.dataset.auto === '1') id.value = newEventId(tipo);
  const payload = screen.querySelector('[name="payload"]');
  if (payload && payload.dataset.edited !== '1') payload.value = JSON.stringify(PAYLOAD_EXAMPLES[tipo], null, 2);
  screen.querySelector('#ref-step .step-header p').textContent = referenceDescription(tipo);
  screen.querySelector('#nucleo-slot').innerHTML = nucleoMarkup(tipo);
  screen.querySelector('#form-feedback').innerHTML = '';
  renderReferences(tipo, '');
  route.key = routeKey('registrar-evento', new URLSearchParams({ tipo }));
  history.replaceState(null, '', '#registrar-evento?tipo=' + tipo);
  schedulePreview(0);
}
// Encaminha os cliques aos controles de edição.
async function onClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  if (action === 'new-id') { const id = screen.querySelector('[name="eventoId"]'); id.value = newEventId(lastTipo); id.dataset.auto = '1'; schedulePreview(0); }
  else if (action === 'add-item') { const list = button.closest('.items-block').querySelector('.item-list'); list.insertAdjacentHTML('beforeend', itemRow(list.dataset.kind)); list.lastElementChild.querySelector('select,input')?.focus(); schedulePreview(0); }
  else if (action === 'add-change') { const list = button.closest('.items-block').querySelector('.item-list'); list.insertAdjacentHTML('beforeend', changeRow()); list.lastElementChild.querySelector('input')?.focus(); schedulePreview(0); }
  else if (action === 'remove-item') { const list = button.closest('.item-list'); if (list.children.length > 1) { button.closest('.item-row').remove(); list.querySelector('select,input')?.focus(); schedulePreview(0); } else notify('O evento precisa de pelo menos uma linha.', 'info'); }
  else if (action === 'format-payload') { const area = screen.querySelector('[name="payload"]'); try { area.value = JSON.stringify(JSON.parse(area.value), null, 2); } catch { notify('Corrija o JSON antes de formatar.', 'info'); } schedulePreview(0); }
  else if (action === 'example-payload') { const area = screen.querySelector('[name="payload"]'); area.value = JSON.stringify(PAYLOAD_EXAMPLES[lastTipo], null, 2); area.dataset.edited = '0'; schedulePreview(0); }
  else if (action === 'copy-preview') { try { await navigator.clipboard.writeText(screen.querySelector('#json-preview').textContent); notify('JSON copiado.'); } catch { notify('Não foi possível copiar. Selecione o texto da prévia.', 'info'); } }
  else if (action === 'fill-from-ref') await fillFromReference(button);
  else if (action === 'another') { route.key = ''; const main = screen.parentElement; main.innerHTML = ''; mountForm(main, new URLSearchParams({ tipo: lastTipo })); route.key = routeKey('registrar-evento', new URLSearchParams({ tipo: lastTipo })); history.replaceState(null, '', '#registrar-evento?tipo=' + lastTipo); }
}

/** Preenche o núcleo a partir da parte privada do evento referenciado (quando o perfil pode lê-la). */
async function fillFromReference(button) {
  const errors = []; const refs = references(lastTipo, errors);
  if (!refs.length) { notify('Marque primeiro o evento de referência.', 'info'); return; }
  button.disabled = true;
  try {
    const records = await Promise.all(refs.map(id => getEvent(id)));
    const nucleos = records.map(record => privatePart(record)?.nucleo).filter(Boolean);
    if (!nucleos.length) { notify('A parte privada do evento não está disponível para este perfil.', 'info'); return; }
    if (lastTipo === 'RECEBIMENTO') {
      const items = nucleos[0].itens ?? eventItems(records[0]);
      const select = screen.querySelector('[name="medicamentoId"]');
      const id = items[0]?.medicamentoId;
      // O catálogo carregado na tela tem limite de páginas; se o medicamento do empenho ficou de fora, busca-o pelo ID.
      if (id && select && !state.medications.some(m => m.id === id) && /^[a-f0-9]{32}$/.test(id)) {
        try { const med = await request('/medications/' + id); if (med?.id === id) { state.medications.push(med); refreshSelects(screen); } } catch { /* segue sem o nome */ }
      }
      if (id && select) { select.value = id; }
      notify(items.length > 1 ? 'O empenho tem vários medicamentos; o primeiro foi escolhido.' : 'Medicamento preenchido a partir do empenho.');
    } else {
      const list = screen.querySelector('#nucleo-slot .item-list'); const kind = list.dataset.kind;
      let rows;
      if (lastTipo === 'PROCESSO_COMPRA') {
        const totals = new Map();
        for (const item of nucleos.flatMap(n => n.itens ?? [])) totals.set(item.medicamentoId, (totals.get(item.medicamentoId) ?? 0) + Number(item.quantidade || 0));
        rows = [...totals].map(([medicamentoId, quantidade]) => ({ medicamentoId, quantidade }));
      } else {
        const supplierInput = screen.querySelector('[name="fornecedor"]');
        const all = nucleos[0].itens ?? [];
        const supplier = supplierInput.value.trim() || all[0]?.fornecedor || '';
        supplierInput.value = supplier;
        rows = all.filter(item => !supplier || item.fornecedor === supplier).map(({ medicamentoId, quantidade, precoUnitarioCentavos }) => ({ medicamentoId, quantidade, precoUnitarioCentavos }));
        const suppliers = [...new Set(all.map(item => item.fornecedor).filter(Boolean))];
        if (suppliers.length > 1) notify(`O processo tem ${suppliers.length} fornecedores (${suppliers.join(', ')}). Preenchido para ${supplier}; troque o fornecedor e clique de novo para o outro.`, 'info');
      }
      if (rows.length) list.innerHTML = rows.map(row => itemRow(kind, row)).join('');
    }
    schedulePreview(0);
  } catch (error) { notify(describeError(error).title + ': ' + error.message, 'error'); }
  finally { if (button.isConnected) button.disabled = false; }
}

// Valida e publica o evento preenchido.
async function onSubmit(event) {
  event.preventDefault();
  if (sending) return;
  const feedback = screen.querySelector('#form-feedback');
  const { body, errors } = collect();
  if (errors.length) {
    feedback.innerHTML = `<div class="notice warning" role="alert" tabindex="-1">${icon('warning')}<div><strong>Revise antes de enviar</strong><ul>${errors.map(item => `<li>${e(item)}</li>`).join('')}</ul></div></div>`;
    feedback.firstElementChild.focus(); return;
  }
  if (state.operations.filter(operation => operation.status === 'UNKNOWN').length >= 100) {
    feedback.innerHTML = `<div class="notice warning" role="alert">${icon('clock')}<p>Há 100 operações aguardando confirmação nesta aba. Consulte as pendências em "Operações desta aba" antes de enviar novos eventos.</p></div>`; return;
  }
  const operationId = opaqueId();
  // Somente metadados vão para o armazenamento da aba: nada de CPF, valores ou payload.
  const operation = { operationId, resource: { type: 'event', id: body.envelope.eventoId, tipo: body.envelope.tipo }, label: `${typeLabel(body.envelope.tipo)} · ${body.envelope.eventoId}`, status: 'UNKNOWN', createdAt: new Date().toISOString() };
  if (!saveOperation(operation)) {
    state.operations = state.operations.filter(item => item.operationId !== operationId);
    feedback.innerHTML = `<div class="notice warning" role="alert">${icon('warning')}<p>O armazenamento desta aba não está disponível. O evento não foi enviado. Permita o armazenamento e tente novamente.</p></div>`; return;
  }
  sending = true; feedback.innerHTML = '';
  const form = screen.querySelector('#event-form');
  for (const element of form.elements) element.disabled = true;
  const submit = form.querySelector('button[type="submit"]'); submit.innerHTML = '<span class="spinner"></span>Registrando na rede…';
  try {
    const result = await recordEvent(operationId, body);
    if (!['VALID', 'INVALID', 'UNKNOWN'].includes(result?.status) || (result.operationId && result.operationId !== operationId)) throw Object.assign(new Error('Confirmação inesperada.'), { code: 'UNEXPECTED_RESPONSE' });
    const updated = { ...operation, status: result.status, transactionId: result.transactionId, payloadHash: result.payloadHash, nucleoHash: result.nucleoHash, validationCode: result.validationCode };
    if (!saveOperation(updated)) notify('A confirmação chegou, mas o histórico da aba não foi atualizado. Guarde o comprovante.', 'info');
    showReceipt(operationId);
    notify(result.status === 'VALID' ? 'Evento registrado e confirmado pela rede.' : result.status === 'UNKNOWN' ? 'Evento enviado. A confirmação ainda está pendente.' : 'A rede não validou a transação.', result.status === 'VALID' ? 'success' : result.status === 'UNKNOWN' ? 'info' : 'error');
  } catch (error) {
    const rejected = [400, 401, 403, 404, 409, 413, 415, 422, 429].includes(error.status) && error.code !== 'UNEXPECTED_RESPONSE';
    saveOperation({ ...operation, status: rejected ? 'REJECTED' : 'UNKNOWN', message: rejected ? `${describeError(error).title}: ${describeError(error).text}` : 'A conexão foi interrompida antes da confirmação. Consulte esta operação; não envie o mesmo evento de novo.' });
    if (rejected) {
      for (const element of form.elements) element.disabled = false;
      for (const radio of form.querySelectorAll('[name="tipo"]')) radio.disabled = !allowAll && !profileAllows(radio.value);
      submit.innerHTML = `${icon('send')}Registrar na rede`;
      feedback.innerHTML = errorNotice(error, 'A rede não registrou o evento.');
      feedback.firstElementChild.setAttribute('tabindex', '-1'); feedback.firstElementChild.focus();
    } else showReceipt(operationId);
  } finally { sending = false; }
}
// Exibe o comprovante da operação.
function showReceipt(operationId) {
  receiptOperation = operationId;
  const operation = state.operations.find(item => item.operationId === operationId);
  const area = screen.querySelector('#compose-area');
  area.innerHTML = `<section class="panel receipt-panel" aria-live="polite"><div id="receipt-slot">${operation ? eventReceipt(operation, { inline: true }) : ''}</div><div class="receipt-footer"><button type="button" class="button primary" data-action="another">${icon('plus')}Registrar outro evento</button><a class="text-link" href="#operacoes">Operações desta aba ${icon('arrow')}</a></div></section>`;
  const title = screen.querySelector('#preview-title'); if (title) title.textContent = 'JSON enviado';
  focusResult(area);
}
