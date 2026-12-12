import { request, allPages } from './api.js';
import { state } from './state.js';
import { navigation, renderView, allViews } from './views.js';
import { initializeDialogs, openCreate, openRecord, openOperation, reconcileOperation } from './dialogs.js';
import { isEventView, renderEventView, leaveEventView, initializeEventViews } from './events-views.js';
import { applySession, initializeProfile, renderOperator } from './profile.js';
import { copyHandler } from './events-detail.js';

// Atualiza a tela conforme a rota e o estado atual.
function render() {
  const main=document.querySelector('#main-content');
  if(isEventView(state.view)){renderEventView(main,state.view,state.params);}
  else{
    const input=document.activeElement;const searchFocused=input?.id==='catalog-search';const selection=searchFocused?input.selectionStart:null;
    if(main.dataset.eventView)leaveEventView(main);
    main.innerHTML=renderView();
    if(searchFocused){const next=document.querySelector('#catalog-search');next?.focus();if(next&&selection!==null)try{next.setSelectionRange(selection,selection);}catch{}}
  }
  document.querySelector('#navigation').innerHTML=navigation();
  const title=allViews.find(view=>view[0]===state.view)?.[1]??'Visão geral';document.querySelector('#breadcrumb-current').textContent=title;document.title=title+' · MedLog';
  const connection=document.querySelector('#connection');connection.className='connection '+(state.loading?'connecting':state.errors.length?'disconnected':'connected');
  connection.innerHTML='<span class="connection-dot"></span><span>'+(state.loading?'Consultando':state.errors.length?'Consulta parcial':'Rede conectada')+'</span>';
}
// Confere a estrutura do inventário recebido.
function validateInventory(data,unit) {
  if(data?.location!==unit.id||!Array.isArray(data.items))throw new Error('Formato de estoque inválido para '+unit.id);
  for(const item of data.items){
    if(typeof item.medicationId!=='string'||typeof item.entryId!=='string'||!['available','blockedExpired','quantity'].every(key=>Number.isSafeInteger(item[key])&&item[key]>=0)||!Number.isSafeInteger(item.available+item.blockedExpired)||item.available+item.blockedExpired!==item.quantity)throw new Error('Saldo inválido ou fora dos limites seguros em '+unit.id);
  }
  return data;
}
let refreshing=false;
// Recarrega os dados da interface e reúne falhas de consulta.
async function refresh() {
  if(refreshing)return;refreshing=true;state.loading=true;state.errors=[];render();
  try {
    if(!state.session){applySession(await request('/session'));}
    const lists=await Promise.allSettled([allPages('medications'),allPages('units')]);
    for(const [index,result]of lists.entries()){
      const key=index===0?'medications':'units';const complete=index===0?'medicationComplete':'unitComplete';
      if(result.status==='fulfilled'){state[key]=result.value.items;state[complete]=result.value.complete;}else{state[complete]=false;state.errors.push((index===0?'Catálogo':'Unidades')+': '+result.reason.message);}
    }
    const units=state.unitComplete?state.units.slice(0,40):[];const inventories=new Map();let cursor=0;
    await Promise.all(Array.from({length:Math.min(4,units.length)},async()=>{
      while(cursor<units.length){const unit=units[cursor++];try{inventories.set(unit.id,validateInventory(await request('/units/'+encodeURIComponent(unit.id)+'/inventory'),unit));}catch(error){state.errors.push('Estoque de '+unit.id+': '+error.message);}}
    }));
    state.inventories=inventories;state.inventoryComplete=state.unitComplete&&state.units.length<=40&&inventories.size===state.units.length;
    if(state.units.length>40)state.errors.push('A consulta de estoque está limitada a 40 unidades; somas da rede indisponíveis.');
    if(!state.selectedMedication||!state.medications.some(m=>m.id===state.selectedMedication)){
      // Abre no medicamento citado em mais eventos (primeira página visível ao perfil) e, em empate, com mais estoque na rede; o catálogo desempata.
      const stock=new Map();for(const inventory of inventories.values())for(const item of inventory.items)stock.set(item.medicationId,(stock.get(item.medicationId)??0)+item.quantity);
      const events=new Map();
      try{const page=await request('/events?pageSize=100');for(const record of Array.isArray(page?.items)?page.items:[])for(const item of Array.isArray(record?.nucleoPublico?.itens)?record.nucleoPublico.itens:[])events.set(item.medicamentoId,(events.get(item.medicamentoId)??0)+1);}catch{/* sem eventos visíveis: usa só o estoque */}
      const ranked=[...state.medications].sort((a,b)=>(events.get(b.id)??0)-(events.get(a.id)??0)||(stock.get(b.id)??0)-(stock.get(a.id)??0));
      state.selectedMedication=ranked[0]?.id??'';
    }
    if(state.selectedUnit&&!state.units.some(unit=>unit.id===state.selectedUnit))state.selectedUnit='';
    state.loaded=true;if(!state.errors.length)state.updatedAt=new Date().toISOString();
  }catch(error){state.errors.push(error.message);}finally{state.loading=false;refreshing=false;render();}
}
const mobileNavigation=window.matchMedia('(max-width:720px)');
// Abre ou recolhe o menu de navegação.
function toggleMenu(open){
  document.body.classList.toggle('menu-open',open);document.querySelector('#menu-toggle').setAttribute('aria-expanded',String(open));
  const sidebar=document.querySelector('#sidebar');sidebar.inert=mobileNavigation.matches&&!open;
  if(open)sidebar.querySelector('a.nav-link')?.focus();
}
// Muda a tela conforme a rota selecionada.
function navigate(){
  const [candidate,query='']=location.hash.slice(1).split('?');
  const known=allViews.some(view=>view[0]===candidate);
  state.view=known?candidate:'visao-geral';state.params=new URLSearchParams(known?query:'');state.search='';state.formFilter='';
  for(const open of document.querySelectorAll('dialog[open]'))open.close();
  toggleMenu(false);render();
  if(isEventView(state.view))document.querySelector('#main-content').focus({preventScroll:true});
}
document.querySelector('#current-date').textContent=new Intl.DateTimeFormat('pt-BR',{day:'numeric',month:'short',year:'numeric'}).format(new Date());
document.querySelector('#current-date').dateTime=new Date().toISOString().slice(0,10);
document.querySelector('#menu-toggle').addEventListener('click',()=>toggleMenu(!document.body.classList.contains('menu-open')));
document.querySelector('#sidebar-shade').addEventListener('click',()=>toggleMenu(false));
document.addEventListener('keydown',event=>{if(event.key==='Escape'&&document.body.classList.contains('menu-open')){toggleMenu(false);document.querySelector('#menu-toggle').focus();}});
mobileNavigation.addEventListener('change',()=>toggleMenu(false));
document.querySelector('.skip-link').addEventListener('click',event=>{event.preventDefault();document.querySelector('#main-content').focus();});
document.querySelector('#main-content').addEventListener('click',event=>{
  const target=event.target.closest('button');if(!target)return;
  if(target.hasAttribute('data-refresh'))refresh();
  else if(target.dataset.create)openCreate(target.dataset.create);
  else if(target.dataset.detailMedication)openRecord('medication',target.dataset.detailMedication);
  else if(target.dataset.detailUnit)openRecord('unit',target.dataset.detailUnit);
  else if(target.dataset.operationDetail)openOperation(target.dataset.operationDetail);
  else if(target.dataset.reconcile)reconcileOperation(target.dataset.reconcile,target);
  else if(target.dataset.unitStock){state.selectedUnit=target.dataset.unitStock;location.hash='estoques';}
});
document.querySelector('#main-content').addEventListener('input',event=>{if(event.target.hasAttribute('data-search')){state.search=event.target.value;render();}});
document.querySelector('#main-content').addEventListener('change',event=>{
  if(event.target.hasAttribute('data-medication-selection'))state.selectedMedication=event.target.value;
  else if(event.target.hasAttribute('data-unit-selection'))state.selectedUnit=event.target.value;
  else if(event.target.hasAttribute('data-form-filter'))state.formFilter=event.target.value;
  else return;render();
});
// Cópia de identificadores e links internos dentro dos diálogos (fecham o diálogo ao navegar).
document.addEventListener('click',event=>{
  const copy=event.target.closest('[data-copy-value]');if(copy){copyHandler(copy);return;}
  const link=event.target.closest('#record-dialog a[href^="#"]');if(link)document.querySelector('#record-dialog').close();
});
initializeProfile(()=>{state.selectedUnit='';renderOperator();render();refresh();});
window.addEventListener('hashchange',navigate);initializeDialogs(render,refresh);initializeEventViews();navigate();refresh();
