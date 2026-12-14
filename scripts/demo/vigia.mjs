import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as esperar } from 'node:timers/promises';
import { clientes } from '../../experimento/legados/api-cliente.mjs';
import { ledgerDaApi, varrerBancos } from '../../experimento/legados/reconciliador.mjs';
import { PERFIS } from '../../experimento/legados/sistemas.mjs';

const [dir, origem] = process.argv.slice(2);
const perfis = Object.values(PERFIS);
const api = clientes(perfis.map(p => p.identidade));
const ledgers = Object.fromEntries(perfis.map(p => [p.sistema, ledgerDaApi(api[p.identidade])]));
const varrer = () => varrerBancos({ diretorio: dir, ledgers });

// A captura do slide 19 deixou a dispensação alterada. Alinha só a cópia.
if (!existsSync(dir)) {
  const pasta = dir + '.' + process.pid;
  mkdirSync(pasta, { mode: 0o700 });
  for (const { arquivo } of perfis) {
    const db = new DatabaseSync(join(origem, arquivo), { readOnly: true });
    db.prepare('VACUUM INTO ?').run(join(pasta, arquivo));
    db.close();
  }
  const db = new DatabaseSync(join(pasta, 's3.sqlite'));
  db.exec("UPDATE dispensacao_item SET quantidade=21 WHERE evento_id='dispensacao-2508af-disp' AND ordem=0 AND quantidade=22");
  db.close();
  renameSync(pasta, dir);
}

console.log('\x1b]0;MedLog · Reconciliador\x07MedLog · Reconciliador em vigia · SQLite × Fabric');
let anterior;
for (;;) {
  let mensagem;
  try {
    const eventos = await varrer();
    const erros = eventos.filter(e => !e.ok);
    const alertas = eventos.filter(e => e.divergente);
    const linhas = [];
    for (const e of alertas) {
      linhas.push(`⚠ ALERTA · ${e.sistema} · ${e.eventoId} · ${e.divergentes.join(', ')}`);
      for (const d of e.projecao.diferencas)
        linhas.push(`  ${d.campo} · ledger ${d.observado} · SQLite ${d.esperado}`);
      linhas.push(`  Hash do núcleo no ledger  ${e.hashes.nucleo.esperado.slice(0,20)}…`,
                  `  Hash do núcleo no SQLite  ${e.hashes.nucleo.calculado.slice(0,20)}…`);
    }
    if (erros.length || eventos.length < 6) linhas.push('Conferência incompleta. Tentando novamente…');
    mensagem = linhas.join('\n') || `✔ Tudo confere · ${eventos.length} eventos conferidos · 0 divergentes`;
  } catch {
    mensagem = 'Falha na leitura dos legados. Tentando novamente…';
  }
  const hora = new Date().toLocaleTimeString('pt-BR');
  if (mensagem !== anterior) {
    console.log(`\n\x1b[${mensagem.startsWith('✔') ? 32 : 31}m${mensagem}\x1b[0m`);
    anterior = mensagem;
  }
  process.stdout.write(`\rÚltima varredura às ${hora} · vigia ativa`);
  writeFileSync(join(dir,'status.tmp'), mensagem);
  renameSync(join(dir,'status.tmp'), join(dir,'status'));
  await esperar(3000);
}
