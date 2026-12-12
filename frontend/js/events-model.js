// Vocabulário de eventos e formatação compartilhada pelas telas.
// Nada aqui decide regra de negócio: as capacidades só orientam a interface; quem autoriza é o contrato.
import { state } from './state.js';
import { escape as e, number, dateTime } from './components.js';

export const EVENT_GROUPS = [
  ['compra', 'Cadeia de compra', 'Somente almoxarifado (Org1). Valores e fornecedores ficam na coleção privada financeira.'],
  ['estoque', 'Estoque e dispensação', 'Movimentos compartilhados pela rede; o contrato escolhe os lotes por validade (FEFO).'],
  ['anotacao', 'Anotação', 'Não altera o estoque nem o evento original.'],
];

export const EVENT_TYPES = {
  REQUISICAO: { label: 'Requisição', group: 'compra', capability: 'canPurchase', refs: { min: 0, max: 0 },
    description: 'Pedido de compra do almoxarifado: o que falta e quanto.' },
  PROCESSO_COMPRA: { label: 'Processo de compra', group: 'compra', capability: 'canPurchase', refs: { min: 1, max: 20, tipo: 'REQUISICAO' },
    description: 'Licitação ou dispensa: fornecedores, quantidades e preços.' },
  EMPENHO: { label: 'Empenho', group: 'compra', capability: 'canApprove', refs: { min: 1, max: 1, tipo: 'PROCESSO_COMPRA' },
    description: 'Aprovação da despesa com um fornecedor; pode ser parcial.' },
  RECEBIMENTO: { label: 'Recebimento', group: 'compra', capability: 'canPurchase', refs: { min: 1, max: 1, tipo: 'EMPENHO' },
    description: 'Entrega no almoxarifado: a compra vira estoque.' },
  TRANSFERENCIA_ENVIO: { label: 'Envio de transferência', group: 'estoque', capability: 'canStock', refs: { min: 0, max: 1 },
    description: 'Saída para outra unidade; fica em trânsito até a confirmação.' },
  TRANSFERENCIA_CONFIRMACAO: { label: 'Confirmação de transferência', group: 'estoque', capability: 'canStock', refs: { min: 1, max: 1, tipo: 'TRANSFERENCIA_ENVIO' },
    description: 'A unidade de destino confirma a chegada e o estoque entra.' },
  DISPENSACAO: { label: 'Dispensação', group: 'estoque', capability: 'canDispense', refs: { min: 0, max: 0 },
    description: 'Entrega ao paciente, identificado por CPF sintético.' },
  PERDA: { label: 'Perda', group: 'estoque', capability: 'canStock', refs: { min: 0, max: 1 },
    description: 'Baixa por vencimento, avaria, extravio ou outro motivo.' },
  CORRECAO: { label: 'Correção', group: 'anotacao', capability: null, refs: { min: 1, max: 1 },
    description: 'Anotação ligada a um evento: antes era X, agora é Y.' },
};
export const TYPE_IDS = Object.keys(EVENT_TYPES);
export const MODALIDADES = [['PREGAO', 'Pregão'], ['DISPENSA', 'Dispensa'], ['INEXIGIBILIDADE', 'Inexigibilidade'], ['CONCORRENCIA', 'Concorrência'], ['OUTRA', 'Outra']];
export const MOTIVOS_PERDA = [['VENCIMENTO', 'Vencimento'], ['AVARIA', 'Avaria'], ['EXTRAVIO', 'Extravio'], ['OUTRO', 'Outro']];
export const CAPABILITY_LABELS = { canPurchase: 'Compra', canApprove: 'Aprovação', canStock: 'Estoque', canDispense: 'Dispensação',
  canFinanceRead: 'Financeiro', canAudit: 'Auditoria', canManageCatalog: 'Catálogo' };

export const EVENT_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const ORIGIN_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const CPF_RE = /^SYNTHETIC-CPF-[0-9A-Za-z-]{1,40}$/;

// Obtém o nome legível do tipo de evento.
export const typeLabel = tipo => EVENT_TYPES[tipo]?.label ?? String(tipo ?? 'Evento');
// Identifica o grupo visual do evento.
export const typeGroup = tipo => EVENT_TYPES[tipo]?.group ?? 'anotacao';
// Monta o marcador do tipo de evento com a cor do grupo.
export const typeBadge = tipo => `<span class="event-type type-${e(typeGroup(tipo))}">${e(typeLabel(tipo))}</span>`;

// Confere uma permissão da sessão ativa.
export const can = capability => Boolean(state.session?.permissions?.[capability]);
/** Indica se o perfil atual, pelos atributos declarados, pode registrar o tipo. Correção: autor do original ou auditoria. */
export function profileAllows(tipo) {
  const type = EVENT_TYPES[tipo];
  if (!type) return false;
  if (type.group === 'compra' && state.session?.unidade !== 'ALMOX') return false;
  return type.capability ? can(type.capability) : true;
}
// Verifica se o perfil pode consultar compras.
export const canSeePurchases = () => can('canPurchase') || can('canApprove') || can('canFinanceRead');
// Traduz as capacidades da sessão em rótulos.
export const capabilityList = session => (session?.capabilities ?? []).map(id => CAPABILITY_LABELS[id] ?? id);

// ---------- Datas ----------
// Completa com zero à esquerda até dois caracteres.
const pad = value => String(value).padStart(2, '0');
/** Converte o valor de <input type="datetime-local"> para RFC 3339 com o fuso do navegador. */
export function toRfc3339(localValue) {
  if (!localValue) return '';
  const date = new Date(localValue);
  if (Number.isNaN(date.getTime())) return '';
  return dateToRfc3339(date);
}
// Converte a data em um instante no padrão RFC 3339.
export function dateToRfc3339(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
/** Valor para <input type="datetime-local">; `seconds` preserva os segundos (instantes do ledger diferem por segundos). */
export function toLocalInput(date = new Date(), seconds = false) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? ':' + pad(date.getSeconds()) : ''}`;
}
// Formata o rótulo do dia na linha do tempo.
export function dayLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Data não informada';
  const text = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(date);
  return text.charAt(0).toUpperCase() + text.slice(1);
}
// Formata apenas a hora do evento.
export function timeOnly(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' }).format(date);
}
// Formata o instante completo para exibição.
export const fullDateTime = value => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' }).format(date); };
// Converte centavos em reais no formato brasileiro.
export const money = cents => Number.isFinite(Number(cents)) ? new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(Number(cents) / 100) : '—';

// ---------- Registros ----------
/** A API repassa o JSON do contrato; aceita tanto o registro direto quanto variações com campos extras. */
export function eventRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw.evento && typeof raw.evento === 'object' && !raw.eventoId ? raw.evento : raw;
  return typeof record.eventoId === 'string' ? record : null;
}
// Extrai a parte privada disponível no registro.
export function privatePart(record) {
  const privado = record?.privado;
  if (!privado || typeof privado !== 'object') return null;
  let payload = privado.payload;
  let payloadText = null;
  if (typeof payload === 'string') { payloadText = payload; try { payload = JSON.parse(payload); } catch { /* mantém texto */ } }
  else if (payload && typeof payload === 'object') payloadText = JSON.stringify(payload);
  let nucleo = privado.nucleo;
  if (typeof nucleo === 'string') { try { nucleo = JSON.parse(nucleo); } catch { /* mantém texto */ } }
  return { nucleo, payload, payloadText };
}
// Localiza os itens de medicamento do evento.
export function eventItems(record) {
  const priv = privatePart(record)?.nucleo;
  const fromPublic = Array.isArray(record?.nucleoPublico?.itens) ? record.nucleoPublico.itens : null;
  if (fromPublic?.length) return fromPublic;
  if (Array.isArray(priv?.itens)) return priv.itens;
  if (priv && typeof priv === 'object' && priv.medicamentoId) return [priv];
  return [];
}
// Busca o medicamento no catálogo local.
export function medication(id) { return state.medications.find(item => item.id === id); }
// Obtém o nome de exibição do medicamento.
export function medicationName(id, withStrength = true) {
  const found = medication(id);
  if (!found) return id ? 'Medicamento #' + String(id).slice(0, 8) : 'Medicamento';
  return withStrength ? `${found.name} ${found.strength}` : found.name;
}
/** Unidade de estoque no plural quando a quantidade não é 1 (comprimido → comprimidos). */
export function medicationUnit(id, quantity = 2) {
  const unit = medication(id)?.unit ?? 'unidade';
  return Number(quantity) === 1 || !/[aeiouáéíóú]$/i.test(unit) ? unit : unit + 's';
}
// Resume os itens movimentados pelo evento.
export function itemsSummary(items, max = 3) {
  if (!items.length) return '';
  const parts = items.slice(0, max).map(item => `${number(item.quantidade)} ${medicationUnit(item.medicamentoId, item.quantidade)} de ${medicationName(item.medicamentoId)}${item.lote ? ' · lote ' + item.lote : ''}`);
  return parts.join('; ') + (items.length > max ? `; e mais ${items.length - max}` : '');
}
/** Frase curta em linguagem comum para a linha do tempo e o rastreio. */
export function describeEvent(record) {
  if (!record) return '';
  if (record.oculto) return 'Evento de compra oculto para este perfil.';
  const items = eventItems(record);
  const summary = itemsSummary(items);
  const pub = record.nucleoPublico ?? {};
  const priv = privatePart(record)?.nucleo ?? {};
  switch (record.tipo) {
    case 'TRANSFERENCIA_ENVIO': return `Envio para ${pub.destino ?? priv.destino ?? 'outra unidade'}${summary ? ': ' + summary : ''}`;
    case 'TRANSFERENCIA_CONFIRMACAO': return `Chegada confirmada${pub.origem ? ' vinda de ' + pub.origem : ''}${summary ? ': ' + summary : ''}`;
    case 'DISPENSACAO': return `Entregue ao paciente${priv.cpf ? ' ' + priv.cpf : ''}${summary ? ': ' + summary : ''}`;
    case 'PERDA': return `Baixa por ${(MOTIVOS_PERDA.find(([id]) => id === (pub.motivo ?? priv.motivo))?.[1] ?? 'perda').toLowerCase()}${summary ? ': ' + summary : ''}`;
    case 'CORRECAO': {
      const fields = Array.isArray(pub.campos) ? pub.campos : Object.keys(priv.alteracoes ?? {});
      return `Correção de ${(record.referencias ?? [])[0] ?? 'evento'}${fields.length ? ' · campos: ' + fields.join(', ') : ''}`;
    }
    case 'RECEBIMENTO': return summary ? 'Entrada no estoque: ' + summary : 'Entrega recebida no almoxarifado (detalhes na parte privada).';
    case 'EMPENHO': return priv.numeroEmpenho ? `Empenho ${priv.numeroEmpenho}${priv.fornecedor ? ' · fornecedor ' + priv.fornecedor : ''}${summary ? ': ' + summary : ''}` : 'Despesa aprovada (valores e fornecedor na parte privada).';
    case 'PROCESSO_COMPRA': return priv.numeroProcesso ? `Processo ${priv.numeroProcesso}${summary ? ': ' + summary : ''}` : 'Processo de compra (fornecedores e preços na parte privada).';
    case 'REQUISICAO': return summary ? 'Pedido de compra: ' + summary : 'Pedido de compra (itens na parte privada).';
    default: return summary;
  }
}
/** Autor assinado. O contrato pode guardar o ID do Fabric em base64 ("x509::subject::issuer"). */
export function authorName(author) {
  if (!author) return 'Autor não informado';
  let id = typeof author === 'string' ? author : author.id ?? '';
  if (id && !id.includes('CN=')) { try { const decoded = atob(id); if (decoded.includes('CN=')) id = decoded; } catch { /* não é base64 */ } }
  const cn = /CN=([^,/:]+)/.exec(id)?.[1];
  const msp = typeof author === 'object' ? author.mspId : '';
  return [cn, msp].filter(Boolean).join(' · ') || 'Autor assinado';
}

// ---------- JSON canônico (RFC 8785) e SHA-256 no navegador ----------
// Conferência independente para o público: o hash oficial é calculado pela API e comparado pelo contrato.
export function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('Número inválido no JSON.'); return JSON.stringify(value); }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  throw new Error('Tipo de valor não suportado no JSON.');
}
// Calcula o SHA-256 hexadecimal no navegador.
export async function sha256Hex(text) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
// Mede o tamanho do texto em bytes UTF-8.
export const byteLength = text => new TextEncoder().encode(text).length;

// ---------- Erros em linguagem clara ----------
const BUSINESS_ERRORS = {
  INSUFFICIENT_STOCK: ['Saldo insuficiente', 'A unidade não tem quantidade disponível suficiente para os itens pedidos. O contrato escolhe os lotes pela validade (vence primeiro, sai primeiro) e ignora os vencidos.'],
  BALANCE_EXCEEDED: ['Quantidade acima do autorizado', 'O empenho não pode passar do que está no processo, e o recebimento não pode passar do que foi empenhado. Confira o saldo na tela de compras.'],
  REFERENCE_INVALID: ['Referência inválida', 'O evento citado não existe, é de outro tipo ou a quantidade de referências não é a esperada para este tipo de evento.'],
  FORBIDDEN: ['Perfil sem permissão', 'A rede recusou a operação: o certificado do perfil atual não tem a capacidade exigida para esta ação nesta unidade.'],
  VALIDATION_ERROR: ['Dados inválidos', 'Algum campo não segue o formato do evento. Confira os campos obrigatórios, a unidade e a data.'],
  VALIDATION: ['Dados inválidos', 'Algum campo não segue o formato do evento. Confira os campos obrigatórios, a unidade e a data.'],
  ALREADY_EXISTS: ['Identificador já usado', 'Já existe um evento com este identificador na rede. Gere outro identificador para registrar um novo fato.'],
  IDEMPOTENCY_CONFLICT: ['Operação já usada', 'A chave desta tentativa já identifica outra operação. Recarregue a página para gerar uma nova tentativa.'],
  NOT_FOUND: ['Não encontrado', 'O registro não existe ou não está visível para o perfil atual.'],
  RATE_LIMITED: ['Muitas requisições', 'O limite local de requisições por minuto foi atingido. Aguarde um minuto e tente novamente.'],
  PAYLOAD_TOO_LARGE: ['Conteúdo grande demais', 'O evento completo deve ter até 16 KiB, e o payload até 12 KiB no formato canônico.'],
  LEDGER_UNAVAILABLE: ['Rede indisponível', 'Não foi possível consultar ou preparar a operação no ledger. Verifique se a rede local está ativa.'],
  PROFILE_CHANGED: ['Perfil alterado', 'O perfil ativo mudou em outra aba. A sessão foi recarregada; confira o perfil antes de enviar.'],
  UNEXPECTED_RESPONSE: ['Resposta inesperada', 'O serviço respondeu em um formato que esta tela não reconhece.'],
  NETWORK_ERROR: ['Sem conexão', 'Não foi possível falar com o servidor local.'],
};
// Traduz a falha em uma descrição legível.
export function describeError(error) {
  const raw = String(error?.code ?? '');
  const fromMessage = /MEDLOG_[A-Z_]+/.exec(String(error?.message ?? ''))?.[0];
  const code = (raw && raw !== 'VALIDATION_ERROR' ? raw : fromMessage ?? raw).replace(/^MEDLOG_/, '');
  const known = BUSINESS_ERRORS[code];
  return { code: raw || code || 'ERRO', title: known?.[0] ?? 'Não foi possível concluir', text: known?.[1] ?? 'A operação não foi concluída.', detail: error?.message ?? '' };
}
// Monta o aviso de erro para a tela.
export function errorNotice(error, context = '') {
  const info = describeError(error);
  return `<div class="notice danger business-error" role="alert"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 10 17H2L12 3Z"/><path d="M12 9v5m0 3v1"/></svg><div><strong>${e(info.title)}</strong><p>${e(context ? context + ' ' : '')}${e(info.text)}</p>${info.detail && info.detail !== info.text ? `<p class="error-detail">Mensagem do serviço: ${e(info.detail)}</p>` : ''}<p class="error-code">Código: <code>${e(info.code)}</code></p></div></div>`;
}

// Monta uma etiqueta com o identificador do evento.
export const eventIdTag = id => `<span class="id-tag event-id">${e(id)}</span>`;
// Combina a data do evento com a unidade quando disponível.
export const recordedLine = record => `${dateTime(record.dataEvento)}${record.unidade ? ' · ' + record.unidade : ''}`;
/** Rótulo para listas de sugestões de referência. */
export function eventOptionLabel(record) {
  return `${typeLabel(record.tipo)} · ${record.eventoId} · ${dateTime(record.dataEvento)}${record.unidade ? ' · ' + record.unidade : ''}`;
}
