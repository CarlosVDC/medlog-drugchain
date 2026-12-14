import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';

const [dir, acao, dono] = process.argv.slice(2);
const tabelas = ['recebimento', 'envio_item', 'dispensacao_item'];
const db = new DatabaseSync(':memory:');
db.exec('PRAGMA busy_timeout=5000');
for (const [i] of tabelas.entries()) {
  db.prepare(`ATTACH ? AS s${i+1}`).run(join(dir, `s${i+1}.sqlite`));
}

// A alteração e o valor original ficam no mesmo arquivo SQLite.
db.exec('BEGIN IMMEDIATE');
try {
  for (const [i, tabela] of tabelas.entries()) {
    const banco = 's' + (i+1);
    db.exec(`CREATE TABLE IF NOT EXISTS ${banco}.demo_original
      (pid INTEGER, linha INTEGER, campo TEXT, antes, depois)`);
    const registro = db.prepare(`SELECT * FROM ${banco}.demo_original`).get();
    if (!registro) continue;
    const {pid, linha, campo, antes, depois} = registro;
    if (acao === 'desfazer' && pid !== Number(dono)) continue;
    if (acao === 'alterar') {
      let ativo = true;
      try { process.kill(pid, 0); } catch (erro) {
        if (erro.code !== 'ESRCH') throw erro;
        ativo = false;
      }
      if (ativo) throw Error('Já existe uma adulteração em andamento.');
    }
    if (!['quantidade','lote'].includes(campo)) throw Error('Campo inesperado.');
    const r = db.prepare(`UPDATE ${tabela} SET ${campo}=? WHERE rowid=? AND ${campo}=?`).run(antes,linha,depois);
    if (!r.changes) throw Error('Outra alteração detectada. Original preservado em demo_original.');
    db.exec(`DELETE FROM ${banco}.demo_original`);
    console.log(`Restaurado · ${campo}: ${depois} → ${antes}`);
  }
  if (acao === 'alterar') {
    const candidatos = tabelas.flatMap((tabela,i) => {
      const banco = 's' + (i+1);
      return db.prepare(`SELECT t.rowid AS linha,t.evento_id,t.quantidade,t.lote
        FROM ${tabela} t JOIN ${banco}.publicacao p USING(evento_id) WHERE p.status='VALID'`)
        .all().map(r => ({...r,tabela,banco}));
    });
    const alvo = candidatos[randomInt(candidatos.length)];
    const {banco,tabela,linha,evento_id} = alvo;
    const campo = randomInt(2) ? 'quantidade' : 'lote';
    const antes = alvo[campo];
    const depois = campo === 'quantidade' ? antes + 1 : antes + '-X';
    db.prepare(`INSERT INTO ${banco}.demo_original VALUES (?,?,?,?,?)`).run(Number(dono),linha,campo,antes,depois);
    db.prepare(`UPDATE ${tabela} SET ${campo}=? WHERE rowid=?`).run(depois,linha);
    console.log(`SQLite · ${banco.toUpperCase()} · ${evento_id} · ${campo}: ${antes} → ${depois}`);
    console.log(`\nCole no Rastrear: ${evento_id}\n`);
  }
  db.exec('COMMIT');
} finally { db.close(); }
