#!/usr/bin/env node
// Q1 ao vivo, no terminal: altera um campo no SQLite de um legado simulado e mostra o reconciliador
// detectando; depois desfaz e mostra que volta a conferir. Chamado por scripts/demo/adulterar.sh,
// que passa uma CÓPIA dos bancos em --dir (os bancos originais nunca são tocados).
//
//   node scripts/demo/q1-ao-vivo.mjs --dir <pasta com a cópia de s1/s2/s3.sqlite> [--rapido]
//
// Usa as mesmas funções do experimento: injetar() de experimento/legados/injetor.mjs (o UPDATE)
// e varrerBancos() de experimento/legados/reconciliador.mjs (releitura, JCS, SHA-256 e comparação
// com o ledger pela API, com a identidade de cada sistema). Só lê o ledger; nunca imprime tokens.
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { clientes } from '../../experimento/legados/api-cliente.mjs';
import { injetar } from '../../experimento/legados/injetor.mjs';
import { ledgerDaApi, varrerBancos } from '../../experimento/legados/reconciliador.mjs';
import { PERFIS } from '../../experimento/legados/sistemas.mjs';

const { values } = parseArgs({ options: { dir: { type: 'string' }, rapido: { type: 'boolean', default: false } } });
if (!values.dir) { console.error('Uso: q1-ao-vivo.mjs --dir <cópia dos SQLite> [--rapido]'); process.exit(2); }
const DIR = values.dir;

const cor = process.stdout.isTTY && !process.env.NO_COLOR;
// Cria um formatador com a cor indicada.
const c = (codigo) => (texto) => (cor ? `\x1b[${codigo}m${texto}\x1b[0m` : String(texto));
const verde = c(32); const vermelho = c(31); const amarelo = c(33); const azul = c(36); const negrito = c(1); const cinza = c(2);
// Aguarda 1,2 s ou cede a execução no modo rápido.
const pausa = () => new Promise((resolve) => setTimeout(resolve, values.rapido ? 0 : 1200));

const api = clientes(Object.values(PERFIS).map((p) => p.identidade));
const ledgers = Object.fromEntries(Object.values(PERFIS).map((p) => [p.sistema, ledgerDaApi(api[p.identidade])]));
// Compara os eventos publicados na cópia com o ledger.
const varrer = () => varrerBancos({ diretorio: DIR, ledgers });
const ITENS = { DISPENSACAO: 'dispensacao_item', TRANSFERENCIA_ENVIO: 'envio_item', PERDA: 'perda_item' };

// Conta os eventos, separa divergências e interrompe a execução se a leitura falhar.
function contar(resultados) {
  const erros = resultados.filter((r) => !r.ok);
  if (erros.length) throw new Error(`O reconciliador não conseguiu consultar o ledger (${erros[0].erro ?? 'erro'}). A API está no ar?`);
  return { total: resultados.length, divergentes: resultados.filter((r) => r.divergente) };
}

// Formata uma linha com o resultado da comparação.
function linhaResumo(rotulo, { total, divergentes }) {
  const n = divergentes.length;
  const parte = n === 0 ? verde('0 divergentes ✔') : vermelho(`${n} divergente${n > 1 ? 's' : ''}`);
  console.log(`   ${cinza(rotulo)} ${total} eventos conferidos · ${parte}`);
}

// Abre o banco para a operação e fecha a conexão ao terminar.
function sqlite(caminho, corpo) {
  const db = new DatabaseSync(caminho);
  try { db.exec('PRAGMA busy_timeout = 5000;'); return corpo(db); } finally { db.close(); }
}

// 0. A cópia precisa partir do que foi publicado. Se o banco de origem ficou com uma alteração
//    de uma demonstração anterior (só em quantidade de item), a cópia é alinhada ao ledger.
let antes = contar(await varrer());
if (antes.divergentes.length) {
  for (const r of antes.divergentes) {
    const caminho = join(DIR, PERFIS[r.sistema].arquivo);
    const tipo = sqlite(caminho, (db) => db.prepare('SELECT tipo FROM evento WHERE evento_id = ?').get(r.eventoId)?.tipo);
    const tabela = ITENS[tipo];
    const difs = r.projecao?.diferencas ?? [];
    if (!tabela || difs.length === 0 || difs.some((d) => d.campo !== 'quantidade' || !d.chave)) {
      throw new Error(`A cópia de ${r.eventoId} difere do ledger de um jeito que não sei alinhar; use outra pasta em MEDLOG_DEMO_LEGADOS.`);
    }
    sqlite(caminho, (db) => { for (const d of difs) db.prepare(`UPDATE ${tabela} SET quantidade = ? WHERE evento_id = ? AND recebimento_id = ?`).run(d.observado, r.eventoId, d.chave.recebimentoId); });
  }
  antes = contar(await varrer());
  if (antes.divergentes.length) throw new Error('A cópia continua diferente do ledger depois do alinhamento.');
  console.log(cinza('   (cópia alinhada ao que foi publicado no ledger)'));
}

// Alvo: a dispensação publicada pelo S3.
const s3 = join(DIR, PERFIS.S3.arquivo);
const alvo = sqlite(s3, (db) => db.prepare(`SELECT e.evento_id AS id FROM evento e JOIN publicacao p ON p.evento_id = e.evento_id
  WHERE e.tipo = 'DISPENSACAO' AND p.status = 'VALID' ORDER BY e.evento_id LIMIT 1`).get()?.id);
if (!alvo) throw new Error('Nenhuma dispensação publicada no banco do S3 da cópia.');

console.log(`\n${negrito('1) Reconciliador antes da alteração')}`);
linhaResumo('antes da alteração: ', antes);
await pausa();

console.log(`\n${negrito('2) Alteração direta no SQLite do legado S3 (fora da aplicação)')}`);
const inj = injetar({ caminhoBanco: s3, sistema: 'S3', tipo: 'DISPENSACAO', campo: 'nucleo.itens[0].quantidade', chave: { evento_id: alvo, ordem: 0 } });
const sqlMostrado = inj.parametros.reduce((sql, p) => sql.replace('?', typeof p === 'number' ? String(p) : `'${p}'`), inj.sql);
console.log(`   ${amarelo(sqlMostrado)}`);
console.log(`   quantidade dispensada: ${inj.valorAntes} → ${vermelho(inj.valorDepois)}   ${cinza(`(${inj.linhasAfetadas} linha alterada; o recibo VALID continua na tabela publicacao)`)}`);
await pausa();

console.log(`\n${negrito('3) Reconciliador depois da alteração')}`);
const depois = contar(await varrer());
linhaResumo('depois da alteração:', depois);
const a = depois.divergentes.find((r) => r.eventoId === alvo);
if (!a) throw new Error('O reconciliador não acusou a alteração; algo está errado no ambiente.');
// Marca o resultado de cada comparação.
const marca = (igual) => (igual ? verde('✓') : vermelho('✗'));
const difQtd = (a.projecao?.diferencas ?? []).find((d) => d.campo === 'quantidade');
console.log(`   ${vermelho('⚠ ALERTA')}  legado ${negrito(a.sistema)} · evento ${azul(a.eventoId)}`);
console.log(`   transação no ledger  ${azul(a.transacaoId)}`);
console.log(`   nucleoHash   esperado (ledger)   ${verde(a.hashes.nucleo.esperado)}`);
console.log(`                encontrado (SQLite) ${(a.canais.nucleoHash ? verde : vermelho)(a.hashes.nucleo.calculado)} ${marca(a.canais.nucleoHash)}`);
console.log(`   payloadHash  ${a.canais.payloadHash ? 'confere' : 'não confere'} ${marca(a.canais.payloadHash)}`);
if (difQtd) console.log(`   quantidade   ledger ${verde(difQtd.observado)} · SQLite ${vermelho(difQtd.esperado)} ${marca(false)}`);
console.log(`   canais divergentes: ${amarelo(a.divergentes.join(', '))}`);
await pausa();

console.log(`\n${negrito('4) Desfazendo a alteração no SQLite')}`);
sqlite(s3, (db) => db.prepare('UPDATE dispensacao_item SET quantidade = ? WHERE evento_id = ? AND ordem = 0').run(inj.valorAntes, alvo));
console.log(`   quantidade dispensada: ${inj.valorDepois} → ${verde(inj.valorAntes)}`);
await pausa();

console.log(`\n${negrito('5) Reconciliador de novo')}`);
const fim = contar(await varrer());
linhaResumo('depois de desfazer: ', fim);
if (fim.divergentes.length) throw new Error('Depois de desfazer, ainda há divergência.');
