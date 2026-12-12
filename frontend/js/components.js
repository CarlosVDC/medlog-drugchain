import { icon } from './icons.js';
// Escapa caracteres especiais antes de inserir texto no HTML.
export const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
// Formata um número finito ou mostra um traço se estiver indisponível.
export const number = value => value!==null&&value!==undefined&&Number.isFinite(Number(value)) ? new Intl.NumberFormat('pt-BR').format(Number(value)) : '—';
// Formata data e hora para exibição.
export function dateTime(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('pt-BR', { dateStyle:'short',timeStyle:'short' }).format(date); }
// Exibe somente a parte da data.
export function dateOnly(value) { const raw=String(value ?? ''); if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.split('-').reverse().join('/'); return '—'; }
// Monta o aviso de lista vazia com uma ação opcional.
export const emptyState = (title, description, action = '') => `<div class="empty-state"><span class="empty-icon">${icon('empty')}</span><h3>${escape(title)}</h3><p>${escape(description)}</p>${action}</div>`;
// Apresenta o estado de confirmação da operação.
export const statusBadge = status => { const labels = {VALID:'Confirmado',UNKNOWN:'Aguardando confirmação',INVALID:'Não confirmado',REJECTED:'Não concluído'}; return `<span class="badge status-${escape(status.toLowerCase())}">${icon(status==='VALID'?'check':status==='UNKNOWN'?'clock':'warning')} ${escape(labels[status] ?? status)}</span>`; };
// Indica se o cadastro está ativo.
export const activeBadge = active => `<span class="active-badge ${active === false ? 'inactive' : ''}"><span></span>${active === false ? 'Inativo' : 'Ativo'}</span>`;
// Monta o indicador de carregamento da tela.
export const skeleton = () => '<div class="loading-state" role="status"><span class="spinner"></span>Consultando os registros da rede…</div>';
// Apresenta uma mensagem ao usuário.
export function notify(message, tone='success') {
  const container=document.querySelector('#notifications'); const notice=document.createElement('div'); notice.className='toast '+tone;
  const symbol=document.createElement('span'); symbol.innerHTML=icon(tone==='success'?'check':tone==='error'?'warning':'info');
  const text=document.createElement('span'); text.textContent=message; notice.append(symbol,text); container.append(notice);
  setTimeout(()=>notice.remove(),7000);
}
// Monta um campo de detalhe com rótulo e valor.
export function detailItem(label, value, mono=false) { return `<div class="detail-item"><dt>${escape(label)}</dt><dd class="${mono?'mono':''}">${escape(value || '—')}</dd></div>`; }
