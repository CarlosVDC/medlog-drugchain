// Comprovante de registro de evento: usado na tela de registro e no diálogo de operações.
import { escape as e, statusBadge, detailItem, dateTime } from './components.js';
import { icon } from './icons.js';
import { typeLabel } from './events-model.js';

// Monta o comprovante de registro do evento.
export function eventReceipt(operation, { inline = false } = {}) {
  const pending = operation.status === 'UNKNOWN';
  const eventoId = operation.resource?.id ?? operation.eventoId;
  const headline = { VALID: 'Evento registrado na rede', UNKNOWN: 'Envio sem confirmação ainda', INVALID: 'A rede não validou a transação', REJECTED: 'Registro recusado' }[operation.status] ?? 'Situação do registro';
  const explanation = {
    VALID: 'A transação foi validada pelos pares e gravada no ledger. Os hashes abaixo permitem conferir o JSON original a qualquer momento.',
    UNKNOWN: 'A transação pode ter chegado à rede. Consulte a confirmação usando esta mesma operação; não envie o evento de novo.',
    INVALID: 'A transação foi ordenada, mas não passou na validação final. Nada foi alterado no estado da rede.',
    REJECTED: 'O registro não foi aceito. Corrija os dados e tente novamente.',
  }[operation.status] ?? '';
  return `<div class="event-receipt ${inline ? 'inline' : ''} receipt-${e(String(operation.status).toLowerCase())}">
    <div class="receipt-hero"><span class="receipt-symbol">${icon(operation.status === 'VALID' ? 'check' : pending ? 'clock' : 'warning')}</span><div><div class="receipt-status">${statusBadge(operation.status)}</div><h3 data-result-focus>${e(headline)}</h3><p>${e(explanation)}</p></div></div>
    ${operation.message ? `<p class="receipt-message">${e(operation.message)}</p>` : ''}
    <dl class="detail-grid receipt-grid">
      ${detailItem('Tipo de evento', typeLabel(operation.resource?.tipo ?? operation.tipo))}
      ${detailItem('Enviado em', dateTime(operation.createdAt))}
      ${detailItem('Identificador do evento', eventoId, true)}
      ${detailItem('Transação', operation.transactionId ?? 'Aguardando identificação', true)}
      ${detailItem('Hash do payload (SHA-256)', operation.payloadHash ?? 'Disponível após a confirmação', true)}
      ${detailItem('Hash do núcleo (SHA-256)', operation.nucleoHash ?? 'Disponível após a confirmação', true)}
      ${detailItem('Operação (chave de idempotência)', operation.operationId, true)}
    </dl>
    <div class="receipt-actions">
      ${pending ? `<button type="button" class="button primary" data-reconcile="${e(operation.operationId)}">${icon('refresh')}Consultar confirmação</button>` : ''}
      ${operation.status === 'VALID' && eventoId ? `<a class="button secondary" href="#eventos?evento=${encodeURIComponent(eventoId)}">${icon('timeline')}Ver detalhes</a><a class="button secondary" href="#rastrear?evento=${encodeURIComponent(eventoId)}">${icon('trace')}Rastrear</a><a class="button secondary" href="#verificar?evento=${encodeURIComponent(eventoId)}">${icon('shield')}Verificar integridade</a>` : ''}
      <button type="button" class="button secondary" data-copy-value="${e(operation.operationId)}" data-copy-label="Identificador da operação">${icon('copy')}Copiar operação</button>
    </div>
  </div>`;
}
