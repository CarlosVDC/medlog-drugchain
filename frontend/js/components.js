import { icon } from './icons.js';
export const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
export const number = value => value!==null&&value!==undefined&&Number.isFinite(Number(value)) ? new Intl.NumberFormat('pt-BR').format(Number(value)) : '—';
export function dateTime(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('pt-BR', { dateStyle:'short',timeStyle:'short' }).format(date); }
export function dateOnly(value) { const raw=String(value ?? ''); if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.split('-').reverse().join('/'); return '—'; }
export const emptyState = (title, description, action = '') => `<div class="empty-state"><span class="empty-icon">${icon('empty')}</span><h3>${escape(title)}</h3><p>${escape(description)}</p>${action}</div>`;
export const statusBadge = status => { const labels = {VALID:'Confirmado',UNKNOWN:'Aguardando confirmação',INVALID:'Não confirmado',REJECTED:'Não concluído'}; return `<span class="badge status-${escape(status.toLowerCase())}">${icon(status==='VALID'?'check':status==='UNKNOWN'?'clock':'warning')} ${escape(labels[status] ?? status)}</span>`; };
export const activeBadge = active => `<span class="active-badge ${active === false ? 'inactive' : ''}"><span></span>${active === false ? 'Inativo' : 'Ativo'}</span>`;
export const skeleton = () => '<div class="loading-state" role="status"><span class="spinner"></span>Consultando os registros da rede…</div>';
export function notify(message, tone='success') {
  const container=document.querySelector('#notifications'); const notice=document.createElement('div'); notice.className='toast '+tone;
  const symbol=document.createElement('span'); symbol.innerHTML=icon(tone==='success'?'check':tone==='error'?'warning':'info');
  const text=document.createElement('span'); text.textContent=message; notice.append(symbol,text); container.append(notice);
  setTimeout(()=>notice.remove(),7000);
}
export function detailItem(label, value, mono=false) { return `<div class="detail-item"><dt>${escape(label)}</dt><dd class="${mono?'mono':''}">${escape(value || '—')}</dd></div>`; }
