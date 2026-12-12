import { state, opaqueId, saveOperation } from './state.js';
import { createRecord, reconcile } from './api.js';
import { escape as e, statusBadge, detailItem, dateTime, notify } from './components.js';
import { icon } from './icons.js';
import { eventReceipt } from './events-receipt.js';
import { typeLabel } from './events-model.js';

// Localiza a janela de cadastro.
const dialog=()=>document.querySelector('#record-dialog');
// onChange ignora alterações até a inicialização dos diálogos.
// onRefresh ignora pedidos de atualização até a inicialização dos diálogos.
let activeDraft=null;let sending=false;let onChange=()=>{};let onRefresh=()=>{};
// Envolve o conteúdo no cabeçalho da janela de cadastro.
function shell(title,subtitle,content,kicker='MEDLOG · CADASTROS') { return `<div class="dialog-heading"><div><div class="section-kicker">${e(kicker)}</div><h2 id="dialog-title">${e(title)}</h2><p>${e(subtitle)}</p></div><button class="icon-button" data-dialog-close aria-label="Fechar janela">${icon('close')}</button></div>${content}`; }
// Atualiza e exibe a janela modal.
function show(markup) { dialog().innerHTML=markup;if(!dialog().open)dialog().showModal(); }
// Monta um campo obrigatório com limite de caracteres.
const field=(name,label,placeholder,max,wide=false)=>`<label class="form-field ${wide?'wide':''}">${e(label)}<input name="${name}" required maxlength="${max}" placeholder="${e(placeholder)}" autocomplete="off"></label>`;
// Abre o formulário do tipo de cadastro escolhido.
export function openCreate(resource) {
  if(!state.session?.permissions?.canManageCatalog)return;
  if(sending){notify('Aguarde a confirmação do cadastro em andamento.','info');return;}
  if(state.operations.filter(operation=>operation.status==='UNKNOWN').length>=100){notify('Há 100 cadastros aguardando confirmação nesta aba. Consulte as operações pendentes antes de enviar novos cadastros.','info');return;}
  const medication=resource==='medications';
  activeDraft={resource,operationId:opaqueId(),resourceId:medication?opaqueId():null};
  show(shell(medication?'Novo medicamento':'Nova unidade',medication?'Cadastre uma apresentação para compartilhar com a rede.':'Adicione um ponto de recebimento e distribuição.',`<form id="record-form"><div class="form-grid">${medication?
    field('name','Nome do medicamento','Ex.: Dipirona',160,true)+field('activeIngredient','Princípio ativo','Ex.: Dipirona sódica',160,true)+field('strength','Concentração','Ex.: 500 mg',80)+field('dosageForm','Forma farmacêutica','Ex.: Comprimido',80)+field('unit','Unidade de estoque','Ex.: comprimido',40,true):
    field('name','Nome da unidade','Ex.: UBS Centro',160,true)+field('id','Identificador','Ex.: UBS-CENTRO',32)+`<label class="form-field">Tipo<select name="type"><option value="UBS">Unidade de saúde (UBS)</option><option value="ALMOX">Almoxarifado</option></select></label>`}</div><p class="form-hint">${medication?'Cada concentração e forma corresponde a um cadastro. A unidade de estoque será usada nas quantidades.':'Use um identificador único, com letras maiúsculas, números e hífens. O primeiro cadastro deve ser o almoxarifado ALMOX.'}</p><div id="form-error" class="form-error" role="alert" hidden></div><div class="notice subtle form-note">${icon('shield')}<p>O cadastro aparecerá na rede após a confirmação. Confira os dados: a edição de cadastros ainda não está disponível.</p></div><div class="dialog-actions"><button type="button" class="button secondary" data-dialog-close>Cancelar</button><button class="button primary" type="submit">${icon('check')}Confirmar cadastro</button></div></form>`));
  setTimeout(()=>dialog().querySelector('input')?.focus(),0);
}
// Converte a falha em mensagem para o formulário.
function errorText(message) { const target=dialog().querySelector('#form-error');if(target){target.hidden=false;target.textContent=message;} }
// Confere os campos antes do envio.
function validateForm(form,resource) {
  const values=Object.fromEntries(new FormData(form));
  for(const [key,value] of Object.entries(values)) { if(typeof value!=='string'||!value.trim()||value!==value.trim()||/[\u0000-\u001f\u007f]/.test(value))throw new Error('Preencha os campos sem espaços no início ou no final.');values[key]=value; }
  if(resource==='units') {if(!/^[A-Z][A-Z0-9-]{1,31}$/.test(values.id))throw new Error('O identificador deve começar com uma letra e ter de 2 a 32 caracteres: letras maiúsculas, números ou hífens.');values.mspId=values.type==='ALMOX'?'Org1MSP':'Org2MSP';}
  else values.id=activeDraft.resourceId;
  return values;
}
// Envia o cadastro e registra o resultado da operação.
async function submit(event) {
  event.preventDefault();if(sending||!activeDraft)return;const form=event.target;let payload;
  if(state.operations.filter(operation=>operation.status==='UNKNOWN').length>=100){errorText('Consulte as operações pendentes antes de enviar outro cadastro. Nenhuma tentativa foi descartada.');return;}
  try{payload=validateForm(form,activeDraft.resource);}catch(error){errorText(error.message);return;}
  const draft={...activeDraft};const operation={operationId:draft.operationId,resource:{type:draft.resource==='units'?'unit':'medication',id:payload.id},label:payload.name,status:'UNKNOWN',createdAt:new Date().toISOString(),payload};
  if(!saveOperation(operation)){state.operations=state.operations.filter(op=>op.operationId!==operation.operationId);errorText('O armazenamento desta aba não está disponível. O cadastro não foi enviado. Libere espaço ou permita o armazenamento antes de tentar novamente.');return;}
  sending=true;for(const element of form.elements)element.disabled=true;
  form.querySelector('button[type="submit"]').innerHTML='<span class="spinner"></span>Confirmando…';onChange();
  try {
    const result=await createRecord(draft.resource,draft.operationId,payload);
    if(!['VALID','INVALID','UNKNOWN'].includes(result?.status)||result.operationId!==operation.operationId)throw new Error('Confirmação inesperada.');
    const updated={...operation,...result};if(!saveOperation(updated))notify('A confirmação foi recebida, mas não foi possível atualizar o histórico salvo da aba. Guarde o comprovante.','info');
    if(dialog().open)openOperation(operation.operationId);
    notify(result.status==='VALID'?'Cadastro confirmado e disponível na rede.':result.status==='UNKNOWN'?'Cadastro enviado. A confirmação ainda está pendente.':'O cadastro não foi confirmado.',result.status==='VALID'?'success':result.status==='UNKNOWN'?'info':'error');
    if(result.status==='VALID')await onRefresh();
  } catch(error) {
    const rejected=[400,401,403,404,409,413,415,422,429].includes(error.status)&&error.code!=='UNEXPECTED_RESPONSE';
    saveOperation({...operation,status:rejected?'REJECTED':'UNKNOWN',message:rejected?error.message:'A conexão foi interrompida antes de obter a confirmação. Consulte esta operação; não envie outro cadastro para os mesmos dados.'});
    if(dialog().open)openOperation(operation.operationId);
    notify(rejected?error.message:'A confirmação ainda é desconhecida. A tentativa foi preservada nesta aba.',rejected?'error':'info');
  } finally {sending=false;activeDraft=null;onChange();}
}
// Exibe os detalhes da operação selecionada.
export function openOperation(operationId) {
  const operation=state.operations.find(op=>op.operationId===operationId);if(!operation)return;
  const pending=operation.status==='UNKNOWN';
  if(operation.resource?.type==='event'){show(shell('Comprovante do evento',typeLabel(operation.resource.tipo)+' · '+operation.resource.id,`<div class="dialog-content">${eventReceipt(operation)}</div>`,'MEDLOG · EVENTOS'));return;}
  show(shell('Comprovante do cadastro',operation.label??operation.resource.id,`<div class="dialog-content"><div class="receipt-status">${statusBadge(operation.status)}</div>${pending?`<div class="notice warning">${icon('clock')}<p>Ainda não há confirmação desta tentativa. Consulte o resultado usando o mesmo comprovante. Fechar esta janela não cancela o envio.</p></div>`:''}${operation.message?`<p class="receipt-message">${e(operation.message)}</p>`:''}<dl class="detail-grid">${detailItem('Cadastro',operation.resource.type==='unit'?'Unidade de saúde':'Medicamento')}${detailItem('Enviado em',dateTime(operation.createdAt))}${detailItem('Identificador do cadastro',operation.resource.id,true)}${detailItem('Operação',operation.operationId,true)}${detailItem('Transação',operation.transactionId??'Aguardando identificação',true)}</dl></div><div class="dialog-actions"><button class="button secondary" data-copy-operation="${e(operation.operationId)}">${icon('copy')}Copiar operação</button>${pending?`<button class="button primary" data-reconcile="${e(operation.operationId)}">${icon('refresh')}Consultar confirmação</button>`:`<button class="button primary" data-dialog-close>Concluir</button>`}</div>`));
}
// Mostra os dados de um cadastro.
export function openRecord(type,id) {
  const record=(type==='medication'?state.medications:state.units).find(r=>r.id===id);if(!record)return;
  const metadata=type==='medication'?detailItem('Princípio ativo',record.activeIngredient)+detailItem('Concentração',record.strength)+detailItem('Forma farmacêutica',record.dosageForm)+detailItem('Unidade de estoque',record.unit):detailItem('Tipo',record.type==='ALMOX'?'Almoxarifado':'Unidade de saúde')+detailItem('Identificador',record.id);
  show(shell(record.name,type==='medication'?'Detalhes da apresentação cadastrada':'Detalhes da unidade cadastrada',`<div class="dialog-content"><dl class="detail-grid">${metadata}${detailItem('Situação',record.active===false?'Inativo':'Ativo')}${detailItem('Registrado em',dateTime(record.recordedAt))}</dl><details class="technical-details"><summary>Ver identificação do registro</summary><dl>${detailItem('Identificador',record.id,true)}${detailItem('Transação de origem',record.transactionId,true)}</dl></details></div><div class="dialog-actions"><button class="button primary" data-dialog-close>Fechar</button></div>`));
}
const reconciling=new Set();
// Consulta a confirmação e atualiza o registro local.
export async function reconcileOperation(id,button) {
  if(reconciling.has(id))return;reconciling.add(id);if(button)button.disabled=true;
  try {
    const result=await reconcile(id);
    if(!['VALID','INVALID','UNKNOWN'].includes(result?.status)||result.operationId!==id)throw new Error('Resposta inesperada ao consultar a confirmação.');
    const previous=state.operations.find(op=>op.operationId===id);if(!previous)return;
    saveOperation({...previous,...result,message:undefined});onChange();if(dialog().open)openOperation(id);
    const noun=previous.resource?.type==='event'?'Evento':'Cadastro';
    notify(result.status==='VALID'?noun+' confirmado. O comprovante foi atualizado.':result.status==='UNKNOWN'?'A confirmação segue pendente. Nada foi reenviado.':'A rede não confirmou esta operação.',result.status==='VALID'?'success':'info');
    if(result.status==='VALID')await onRefresh();
  } catch(error) {notify(error.status===404?'A confirmação ainda não foi localizada. A tentativa segue preservada para consulta.':error.message,'info');}
  finally{reconciling.delete(id);if(button?.isConnected)button.disabled=false;}
}
// Conecta os controles dos diálogos às ações de cadastro.
export function initializeDialogs(change,refresh) {
  onChange=change;onRefresh=refresh;
  dialog().addEventListener('submit',submit);
  dialog().addEventListener('click',async event=>{
    const close=event.target.closest('[data-dialog-close]');if(close){dialog().close();return;}
    const query=event.target.closest('[data-reconcile]');if(query){await reconcileOperation(query.dataset.reconcile,query);return;}
    const copy=event.target.closest('[data-copy-operation]');if(copy){try{await navigator.clipboard.writeText(copy.dataset.copyOperation);notify('Identificador da operação copiado.');}catch{notify('Não foi possível copiar. Selecione o identificador no comprovante.','info');}}
  });
}
