export const state = {
  view: 'visao-geral', params: new URLSearchParams(), session: null, medications: [], units: [], inventories: new Map(),
  medicationComplete: false, unitComplete: false, inventoryComplete: false, loading: true, loaded: false,
  errors: [], updatedAt: null, selectedMedication: '', selectedUnit: '', search: '', formFilter: '', operations: [],
};
let storageKey = 'medlog.operations.unassigned';
// Seleciona as operações que devem permanecer no histórico.
function retainedOperations(records) {
  const completed = new Set(records.filter(record=>record.status!=='UNKNOWN').slice(0,100).map(record=>record.operationId));
  return records.filter(record=>record.status==='UNKNOWN'||completed.has(record.operationId));
}
// Restaura o histórico local de operações.
export function initializeOperations(operatorId) {
  storageKey = 'medlog.operations.' + operatorId;
  try {
    const records = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    state.operations = Array.isArray(records) ? retainedOperations(records.filter(x => x&&/^[a-f0-9]{32}$/.test(x.operationId) && ['VALID','INVALID','UNKNOWN','REJECTED'].includes(x.status))) : [];
  } catch { state.operations = []; }
}
// Atualiza o histórico e persiste a operação.
export function saveOperation(operation) {
  const index = state.operations.findIndex(item => item.operationId === operation.operationId);
  if (index === -1) state.operations.unshift(operation); else state.operations[index] = { ...state.operations[index], ...operation };
  state.operations=retainedOperations(state.operations);
  try { sessionStorage.setItem(storageKey, JSON.stringify(state.operations)); return true; }
  catch { return false; }
}
// Gera um identificador aleatório sem hífens.
export const opaqueId = () => crypto.randomUUID().replaceAll('-', '');
// Busca o medicamento selecionado no catálogo local.
export const selectedMedication = () => state.medications.find(item => item.id === state.selectedMedication);
// Soma quantidades verificando os limites de precisão.
export function safeSum(values) { const sum=values.reduce((a,b)=>a+b,0); return values.every(value=>Number.isSafeInteger(value)&&value>=0)&&Number.isSafeInteger(sum)?sum:null; }
// Reúne o estoque do medicamento por unidade.
export function rowsForMedication(medicationId = state.selectedMedication) {
  return state.units.map(unit => {
    const inventory = state.inventories.get(unit.id);
    const items = inventory?.items.filter(item => item.medicationId === medicationId) ?? [];
    const available=safeSum(items.map(item=>item.available)); const expired=safeSum(items.map(item=>item.blockedExpired)); const quantity=safeSum(items.map(item=>item.quantity));
    return { unit, available, expired, quantity, known: Boolean(inventory)&&available!==null&&expired!==null&&quantity!==null, items };
  });
}
