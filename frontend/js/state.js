export const state = {
  view: 'visao-geral', params: new URLSearchParams(), session: null, medications: [], units: [], inventories: new Map(),
  medicationComplete: false, unitComplete: false, inventoryComplete: false, loading: true, loaded: false,
  errors: [], updatedAt: null, selectedMedication: '', selectedUnit: '', search: '', formFilter: '', operations: [],
};
let storageKey = 'medlog.operations.unassigned';
function retainedOperations(records) {
  const completed = new Set(records.filter(record=>record.status!=='UNKNOWN').slice(0,100).map(record=>record.operationId));
  return records.filter(record=>record.status==='UNKNOWN'||completed.has(record.operationId));
}
export function initializeOperations(operatorId) {
  storageKey = 'medlog.operations.' + operatorId;
  try {
    const records = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    state.operations = Array.isArray(records) ? retainedOperations(records.filter(x => x&&/^[a-f0-9]{32}$/.test(x.operationId) && ['VALID','INVALID','UNKNOWN','REJECTED'].includes(x.status))) : [];
  } catch { state.operations = []; }
}
export function saveOperation(operation) {
  const index = state.operations.findIndex(item => item.operationId === operation.operationId);
  if (index === -1) state.operations.unshift(operation); else state.operations[index] = { ...state.operations[index], ...operation };
  state.operations=retainedOperations(state.operations);
  try { sessionStorage.setItem(storageKey, JSON.stringify(state.operations)); return true; }
  catch { return false; }
}
export const opaqueId = () => crypto.randomUUID().replaceAll('-', '');
export const selectedMedication = () => state.medications.find(item => item.id === state.selectedMedication);
export function safeSum(values) { const sum=values.reduce((a,b)=>a+b,0); return values.every(value=>Number.isSafeInteger(value)&&value>=0)&&Number.isSafeInteger(sum)?sum:null; }
export function rowsForMedication(medicationId = state.selectedMedication) {
  return state.units.map(unit => {
    const inventory = state.inventories.get(unit.id);
    const items = inventory?.items.filter(item => item.medicationId === medicationId) ?? [];
    const available=safeSum(items.map(item=>item.available)); const expired=safeSum(items.map(item=>item.blockedExpired)); const quantity=safeSum(items.map(item=>item.quantity));
    return { unit, available, expired, quantity, known: Boolean(inventory)&&available!==null&&expired!==null&&quantity!==null, items };
  });
}
