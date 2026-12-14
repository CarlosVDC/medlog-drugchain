// Abre no Ego Lite as 5 abas do slide 20 com tudo preenchido. NUNCA envia formulário.
// Roda no Node embutido do Ego Lite, chamado pelo preparar.sh:
//
//   sed "s|__UI_URL__|http://127.0.0.1:5173|" scripts/demo/abas-ego.mjs | ego-browser nodejs
//
// Usa um espaço próprio do Ego Lite, "MedLog · demonstração", e nunca mexe nos outros espaços nem
// nas abas que não são da interface do MedLog. Rodar de novo reaproveita as mesmas 5 abas.
// No fim devolve o espaço a quem apresenta, com as 5 abas abertas na ordem dos passos.
// Os IDs são os de dados-demo.mjs; lote, fabricante e validade do passo 2 são os do roteiro da demonstração.
// Imprime uma linha "ok ..." por aba e, por último, "RESULTADO ok" ou "RESULTADO falha".

const UI = '__UI_URL__';
const NOME = 'MedLog · demonstração';
const ID = { requisicao: 'compras-req-2026-0001', empenhoA: 'compras-emp-2026-0007',
  recebimentoA1: 'almox-rec-2026-0101', dispensacao2: 'ubsa-disp-2026-0002' };
const DIPIRONA = 'eaccf4f6034029294ec4563a57f17c8d';
const RECEBIMENTO = { lote: 'L-A3', fabricante: 'Laboratório Sintético', validade: '2027-12-31', embalagens: '1', porEmbalagem: '1' };
const ROTAS = [
  `${UI}/#eventos`,
  `${UI}/#registrar-evento?tipo=RECEBIMENTO&ref=${ID.empenhoA}`,
  `${UI}/#registrar-evento?tipo=REQUISICAO&medicamentoId=${DIPIRONA}`,
  `${UI}/#rastrear?evento=${ID.recebimentoA1}`,
  `${UI}/#verificar?evento=${ID.dispensacao2}`,
];
let falhas = 0;
const ok = (texto) => console.log('ok ' + texto);
const falha = (texto) => { console.log('falha ' + texto); falhas++; };

// 1. Espaço da demonstração: cria na primeira vez; depois retoma o mesmo (devolvido ao usuário no fim da última vez).
const existente = (await listTaskSpaces()).find((s) => s.name === NOME);
const task = !existente ? await taskSpace(NOME)
  : existente.ownership === 'user' ? await claimTaskSpace(existente.id)
  : existente.ownership === 'agentDelegatedToUser' ? await takeOverTaskSpace(existente.id)
  : await taskSpace(existente.id);

// 2. Cinco abas, na ordem: reaproveita as abas do MedLog deste espaço; as demais ficam como estão.
const abas = (await task.tabs()).filter((t) => t.url.startsWith(UI) || (t.label && t.url === 'about:blank'));
const paginas = [];
for (const aba of abas) {
  const page = aba.label ? task.page(aba.label) : await task.adopt(aba.page);
  if (paginas.length < ROTAS.length) paginas.push(page);
  else if (aba.openedBy === 'agent') await page.close(); // sobra de uma execução anterior
}
while (paginas.length < ROTAS.length) paginas.push(await task.newPage());

// A API aceita 120 requisições por minuto por perfil, e cada aba da interface faz ~33 ao carregar
// (catálogo, unidades, estoques). Por isso as abas carregam uma de cada vez e, se alguma levar
// HTTP 429, espera a janela do limite virar e recarrega só ela.
const LIMITE = Date.now() + 150000;
let avisouLimite = false;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
async function carregar(page, url) {
  // Aba que já está na interface: troca o endereço sem disparar a tela (replaceState) e recarrega,
  // para começar do zero com uma carga só. Aba nova: um goto basta.
  if ((await page.url()).startsWith(UI)) {
    await page.evaluate((u) => history.replaceState(null, '', u), url);
    await page.reload({ timeout: 20000 });
  } else await page.goto(url, { timeout: 20000 });
  await page.waitForSelector('loc=css:.event-screen', { timeout: 20000 });
  // Espera as chamadas à API pararem por 1,5 s e conta as recusadas por limite.
  await page.waitForFunction(() => {
    const n = performance.getEntriesByType('resource').filter((e) => e.name.includes('/ui-api/')).length;
    const w = (window.__demoRede ??= { n: -1, t: 0 });
    if (n !== w.n) { w.n = n; w.t = performance.now(); return false; }
    return n > 0 && performance.now() - w.t > 1500;
  }, undefined, { timeout: 30000, polling: 250 });
  return page.evaluate(() => performance.getEntriesByType('resource').filter((e) => e.name.includes('/ui-api/') && e.responseStatus === 429).length);
}
async function carregarComLimite(page, url, nome) {
  for (let tentativa = 1; ; tentativa++) {
    let recusadas;
    try { recusadas = await carregar(page, url); } catch (erro) { recusadas = -1; console.log(`info ${nome}: ${erro.message.split('\n')[0]}; tentando de novo…`); }
    if (recusadas === 0) return true;
    if (Date.now() > LIMITE) { falha(`${nome}: a aba não carregou direito (${recusadas > 0 ? 'limite de requisições da API' : 'navegação'})`); return false; }
    if (recusadas > 0 && !avisouLimite) { avisouLimite = true; console.log('info limite de requisições por minuto da API atingido; aguardando a janela virar…'); }
    await espera(recusadas > 0 ? 10000 : 2000);
  }
}
const [aba1, aba2, aba3, aba4, aba5] = paginas;
const NOMES = ['aba 1 · Eventos', 'aba 2 · Registrar', 'aba 3 · Requisição', 'aba 4 · Rastrear', 'aba 5 · Verificar'];
// A aba 4 primeiro: o rastreio leva ~20 s e começa sozinho ao abrir a aba.
await carregarComLimite(aba4, ROTAS[3], NOMES[3]);
const rastreioPronto = () => aba4.waitForFunction(() => {
  const r = document.querySelector('#trace-result');
  return r && !r.querySelector('.loading-state') && r.textContent.trim().length > 0;
}, undefined, { timeout: 90000, polling: 500 }).then(() => true, () => false);
let rastreio = rastreioPronto();
for (const i of [0, 1, 2, 4]) await carregarComLimite(paginas[i], ROTAS[i], NOMES[i]);

// Passo 1: a linha do tempo, com o cartão da requisição à vista e o foco no botão Detalhes dele.
try {
  const detalhes = `[data-open-event="${ID.requisicao}"][aria-label^="Detalhes"]`;
  await aba1.waitForSelector('loc=css:' + detalhes, { timeout: 30000 });
  await aba1.evaluate((seletor) => {
    const botao = document.querySelector(seletor);
    botao.scrollIntoView({ block: 'center' });
    botao.focus({ preventScroll: true });
  }, detalhes);
  ok(`aba 1 · Eventos: linha do tempo com ${ID.requisicao} à vista (falta só clicar em Detalhes)`);
} catch (erro) { falha(`aba 1 · Eventos: cartão de ${ID.requisicao} não apareceu (${erro.message})`); }

// Passo 2: recebimento citando o empenho A, todos os campos preenchidos. O botão "Registrar na rede"
// fica para a banca: aqui só há fill() e o botão de preencher o medicamento (type="button").
try {
  await aba2.waitForFunction((id) => {
    const marcado = [...document.querySelectorAll('input[name=ref]')].some((i) => i.checked && i.value === id);
    const manual = document.querySelector('[name=refManual]')?.value === id;
    return document.querySelector('input[name=tipo][value=RECEBIMENTO]')?.checked && (marcado || manual);
  }, ID.empenhoA, { timeout: 30000 });
  // O botão busca o empenho na API; se a busca cair no limite de requisições, tenta de novo.
  for (;;) {
    await aba2.click("loc=css:button[data-action='fill-from-ref']", { label: 'medicamento do empenho A' });
    const preenchido = await aba2.waitForFunction(() => document.querySelector('[name=medicamentoId]')?.value, undefined, { timeout: 15000 }).then(() => true, () => false);
    if (preenchido) break;
    if (Date.now() > LIMITE) throw new Error('o medicamento do empenho não carregou');
    await espera(10000);
  }
  await aba2.fill('loc=css:input[name=lote]', RECEBIMENTO.lote);
  await aba2.fill('loc=css:input[name=fabricante]', RECEBIMENTO.fabricante);
  await aba2.fill('loc=css:input[name=validade]', RECEBIMENTO.validade);
  await aba2.fill('loc=css:input[name=quantidadeEmbalagens]', RECEBIMENTO.embalagens);
  await aba2.fill('loc=css:input[name=unidadesPorEmbalagem]', RECEBIMENTO.porEmbalagem);
  await aba2.waitForFunction(() => /Pronto para enviar/.test(document.querySelector('#preview-issues')?.textContent ?? ''), undefined, { timeout: 10000 });
  const estado = await aba2.evaluate(() => {
    const botao = document.querySelector('#event-form button[type=submit]');
    botao?.scrollIntoView({ block: 'center' });
    return { med: document.querySelector('[name=medicamentoId]').selectedOptions[0]?.textContent?.trim(), enviado: !document.querySelector('#event-form') };
  });
  if (estado.enviado) falha('aba 2 · Registrar: o formulário sumiu (nada deveria ter sido enviado)');
  else ok(`aba 2 · Registrar: Recebimento de ${estado.med} citando ${ID.empenhoA}, lote ${RECEBIMENTO.lote}, 1 × 1; Pronto para enviar (não enviado)`);
} catch (erro) { falha(`aba 2 · Registrar: não consegui preencher (${erro.message})`); }

// Passo 3: pedido novo, independente dos empenhos já recebidos.
try {
  const eventoId = await aba3.evaluate(() => {
    const id = document.querySelector('[name=eventoId]').value;
    return id.replace(/-[a-f0-9]{6}$/, '-' + crypto.randomUUID().replaceAll('-', ''));
  });
  await aba3.fill('loc=css:input[name=eventoId]', eventoId);
  await aba3.waitForFunction((id) => document.querySelector('.kind-req select[data-field=medicamentoId]')?.value === id,
    DIPIRONA, { timeout: 15000 });
  await aba3.fill('loc=css:.kind-req input[data-field=quantidade]', '1');
  await aba3.waitForFunction(() => /Pronto para enviar/.test(document.querySelector('#preview-issues')?.textContent ?? ''), undefined, { timeout: 10000 });
  await aba3.evaluate(() => document.querySelector('#event-form button[type=submit]').scrollIntoView({ block: 'center' }));
  ok(`aba 3 · Registrar: Requisição ${eventoId}, 1 comprimido de Dipirona 500 mg, sem referência; Pronto para enviar (não enviado)`);
} catch (erro) { falha(`aba 3 · Registrar: não consegui preencher (${erro.message.slice(0, 180)})`); }

// Passo 5: o evento já vem da rota; espera o payload registrado carregar (o mesmo que o botão "Usar o payload registrado").
try {
  await aba5.waitForFunction(() => {
    const texto = document.querySelector('textarea[name=payload]')?.value.trim();
    try { return !!texto && typeof JSON.parse(texto) === 'object'; } catch { return false; }
  }, undefined, { timeout: 20000 });
  ok(`aba 5 · Verificar: ${ID.dispensacao2} com o payload registrado carregado (falta só clicar em Verificar)`);
} catch {
  // O perfil pode não ler a parte privada: quem apresenta clica em "Usar o payload registrado" na hora.
  const evento = await aba5.evaluate(() => document.querySelector('input[name=evento]')?.value).catch(() => '');
  if (evento === ID.dispensacao2) ok(`aba 5 · Verificar: ${ID.dispensacao2} preenchido; o payload não carregou sozinho, clique em "Usar o payload registrado"`);
  else falha(`aba 5 · Verificar: o evento ${ID.dispensacao2} não ficou preenchido`);
}

// Se o rastreio caiu no limite de requisições, refaz só ele.
if ((await rastreio) && /Muitas requisições|limite local de requisições/i.test(await aba4.evaluate(() => document.querySelector('#trace-result')?.innerText ?? ''))) {
  console.log('info aba 4 · Rastrear: o rastreio caiu no limite de requisições; refazendo…');
  await carregarComLimite(aba4, ROTAS[3], NOMES[3]);
  rastreio = rastreioPronto();
}
if (await rastreio) {
  const resumo = await aba4.evaluate(() => document.querySelector('#trace-result')?.innerText.replace(/\s+/g, ' ').slice(0, 160));
  if (/Dispensações alcançadas/i.test(resumo)) ok(`aba 4 · Rastrear: ${ID.recebimentoA1} já rastreado (${resumo.match(/Dispensações alcançadas\s*\d+|\d+\s*Dispensações alcançadas/i)?.[0] ?? 'resultado na tela'})`);
  else falha(`aba 4 · Rastrear: o rastreio terminou sem o resultado esperado: ${resumo}`);
} else falha(`aba 4 · Rastrear: o rastreio de ${ID.recebimentoA1} não terminou em 90 s`);

// Deixa a aba 1 na frente e devolve o espaço ao usuário com as 5 abas.
await aba1.cdp('Page.bringToFront').catch(() => {});
await task.finish({ keep: paginas.map((p) => p.label) });
console.log(`espaco ${task.spaceId} ${NOME}`);
console.log(falhas === 0 ? 'RESULTADO ok' : 'RESULTADO falha');
