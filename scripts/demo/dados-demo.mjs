#!/usr/bin/env node
// Confere pela API se o ledger contém os dados necessários aos cinco passos da demonstração.
//
//   node scripts/demo/dados-demo.mjs            # completo (o rastreio do passo 4 leva ~20 s)
//   node scripts/demo/dados-demo.mjs --rapido   # sem o rastreio completo: poucos segundos
//
// Os tokens vêm de $MEDLOG_RUNTIME_DIR/api/tokens.json e nunca são impressos.
// A verificação de integridade (POST .../verify) é uma consulta (evaluate): não grava nada.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const API = process.env.MEDLOG_API_URL || 'http://127.0.0.1:3000';
const RUNTIME = process.env.MEDLOG_RUNTIME_DIR || join(homedir(), 'medlog-runtime', 'ca');
const LEGADOS = process.env.MEDLOG_DEMO_LEGADOS || join(dirname(RUNTIME), 'demo-slide19');
const cor = process.stdout.isTTY && !process.env.NO_COLOR;
// Aplica cor quando o terminal permite.
const pinta = (codigo, texto) => (cor ? `\x1b[${codigo}m${texto}\x1b[0m` : texto);
// Mostra a verificação aprovada.
const ok = (texto) => console.log('  ' + pinta(32, '✔ ' + texto));
// Exibe a falha e incrementa o total.
const falha = (texto) => { console.log('  ' + pinta(31, '✘ ' + texto)); falhas++; };
// Destaca um aviso sem contar falha.
const aviso = (texto) => console.log('  ' + pinta(33, '! ' + texto));
let falhas = 0;
const rapido = process.argv.includes('--rapido');

const DIPIRONA = createHash('sha256').update('medlog-demo:dipirona-500mg-comprimido').digest('hex').slice(0, 32);
const ID = { requisicao: 'compras-req-2026-0001', processo: 'compras-proc-2026-0012', empenhoA: 'compras-emp-2026-0007',
  recebimentoA1: 'almox-rec-2026-0101', dispensacao2: 'ubsa-disp-2026-0002', correcao: 'ubsa-corr-2026-0001' };
const payloadDispensacao2 = { prontuario: 'SYNTHETIC-PRONT-0002', prescritor: 'SYNTHETIC-CRM-0002', posologia: '8/8h', observacao: 'Dispensação sintética para a demonstração' };

let tokens;
try {
  tokens = new Map(JSON.parse(readFileSync(join(RUNTIME, 'api', 'tokens.json'), 'utf8')).map((e) => [e.id, e.token]));
} catch {
  falha('não consegui ler a configuração de tokens da API no runtime');
  process.exit(1);
}

// Consulta a API para obter os dados da demonstração.
async function call(perfil, metodo, caminho, corpo) {
  const headers = { Authorization: `Bearer ${tokens.get(perfil)}` };
  if (corpo !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const r = await fetch(API + caminho, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo), signal: AbortSignal.timeout(45000) });
    const texto = await r.text();
    let body; try { body = JSON.parse(texto); } catch { body = undefined; }
    return { status: r.status, body };
  } catch { return { status: 0 }; }
}

// Passo 1: linha do tempo, com autor vindo do certificado.
const req = await call('almox-finance', 'GET', `/v1/events/${ID.requisicao}`);
const corr = await call('almox-finance', 'GET', `/v1/events?${new URLSearchParams({ medicamentoId: DIPIRONA, pageSize: '100' })}`);
const autor = req.body?.author ?? req.body?.autor;
if (req.status === 200 && corr.status === 200 && (corr.body?.items?.length ?? 0) >= 8) {
  ok(`passo 1 · linha do tempo: ${corr.body.items.length} eventos da dipirona; requisição com autor ${autor?.mspId ?? autor?.msp ?? 'do certificado'}`);
} else falha(`passo 1 · linha do tempo: requisição HTTP ${req.status}, lista HTTP ${corr.status}`);

// Passo 2: o empenho A já foi todo recebido, então qualquer recebimento novo citando-o é recusado.
const saldo = await call('almox-finance', 'GET', `/v1/purchases/${ID.processo}/balance`);
const linhaA = saldo.body?.itens?.find((i) => i.fornecedor === 'SYNTHETIC-FORNECEDOR-A');
if (saldo.status === 200 && linhaA && linhaA.empenhado === 600 && linhaA.recebido === 600 && linhaA.pendente === 0) {
  ok(`passo 2 · empenho A (${ID.empenhoA}): 600 empenhados, 600 recebidos, pendente 0 → recebimento novo será recusado`);
} else falha(`passo 2 · saldo do processo ${ID.processo}: HTTP ${saldo.status}, linha A ${JSON.stringify(linhaA ?? null)}`);

// Passo 3: a requisição exige medicamento ativo, sem referência ou saldo.
const med = await call('almox-finance', 'GET', `/v1/medications/${DIPIRONA}`);
if (med.status === 200 && med.body?.active && med.body.id === DIPIRONA) {
  ok('passo 3 · Dipirona 500 mg ativa: requisição de 1 comprimido sem referência, independente de saldo');
} else falha(`passo 3 · Dipirona indisponível ou inativa (HTTP ${med.status})`);

// Passo 4: rastreio do recebimento A1 até as dispensações. A consulta completa leva ~20 s com o
// ledger do experimento; no modo rápido, só confere que as duas pontas do caminho existem.
if (rapido) {
  const raiz = await call('almox-finance', 'GET', `/v1/events/${ID.recebimentoA1}`);
  const ponta = await call('ubs-a', 'GET', `/v1/events/${ID.dispensacao2}`);
  if (raiz.status === 200 && ponta.status === 200) ok(`passo 4 · ${ID.recebimentoA1} e ${ID.dispensacao2} no ledger (na tela, o rastreio leva ~20 s; conferir.sh --completo testa de verdade)`);
  else falha(`passo 4 · eventos do rastreio: HTTP ${raiz.status}/${ponta.status}`);
} else {
  const inicio = Date.now();
  const trace = await call('almox-finance', 'GET', `/v1/events/${ID.recebimentoA1}/trace`);
  const segundos = Math.round((Date.now() - inicio) / 1000);
  const anc = trace.body?.ancestrais?.length ?? 0;
  const desc = (trace.body?.descendentes ?? []).map((n) => n.eventoId);
  if (trace.status === 200 && anc === 3 && desc.includes(ID.dispensacao2)) {
    ok(`passo 4 · rastreio de ${ID.recebimentoA1}: ${anc} anteriores (compra) e ${desc.length} posteriores (até as dispensações), em ${segundos} s`);
  } else falha(`passo 4 · rastreio de ${ID.recebimentoA1}: HTTP ${trace.status} ${trace.body?.error?.code ?? ''} em ${segundos} s`);
}

// Passo 5: integridade da dispensação de 10 (original confere, adulterado não).
const original = await call('ubs-a', 'POST', `/v1/events/${ID.dispensacao2}/verify`, { payload: payloadDispensacao2,
  nucleo: { cpf: 'SYNTHETIC-CPF-0002', itens: [{ medicamentoId: DIPIRONA, quantidade: 10 }] } });
const adulterado = await call('ubs-a', 'POST', `/v1/events/${ID.dispensacao2}/verify`, { payload: { ...payloadDispensacao2, posologia: '6/6h' } });
if (original.status === 200 && original.body?.payloadHash?.confere === true && adulterado.status === 200 && adulterado.body?.payloadHash?.confere === false) {
  ok(`passo 5 · integridade de ${ID.dispensacao2}: original confere (bloco ${original.body.blockNumber}), adulterado não confere`);
} else falha(`passo 5 · integridade de ${ID.dispensacao2}: HTTP ${original.status}/${adulterado.status}`);

// Extra: legados da demonstração para o adulterar.sh (opcional).
const bancos = ['s1.sqlite', 's2.sqlite', 's3.sqlite'].every((f) => existsSync(join(LEGADOS, f)));
if (bancos) {
  const disp = await call('ubs-a', 'GET', '/v1/events/dispensacao-2508af-disp');
  if (disp.status === 200) ok('extra · legados do slide 19 presentes e a dispensação deles está no ledger (adulterar.sh pronto)');
  else aviso(`extra · legados do slide 19 presentes, mas a dispensação não respondeu (HTTP ${disp.status}); adulterar.sh pode falhar`);
} else aviso('extra · legados do slide 19 não encontrados: adulterar.sh indisponível (os 5 passos não dependem dele)');

process.exit(falhas === 0 ? 0 : 1);
