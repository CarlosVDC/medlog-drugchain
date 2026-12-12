#!/usr/bin/env bash
# Q1 ao vivo no terminal (opcional): adultera um campo no SQLite de um legado simulado, roda o
# reconciliador e mostra o alerta; depois desfaz e mostra que volta a conferir.
#
#   scripts/demo/adulterar.sh            # com pausas curtas entre as etapas, para narrar
#   scripts/demo/adulterar.sh --rapido   # sem pausas
#
# Trabalha numa CÓPIA temporária dos bancos do fluxo das capturas do slide 19
# (padrão: ~/medlog-runtime/demo-slide19; outra pasta com MEDLOG_DEMO_LEGADOS). Os bancos
# originais e os dados do experimento nunca são alterados, e o ledger só é lido.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/comum.sh"
case "${1:-}" in --rapido|"") ;; *) sed -n '2,10p' "$0"; exit 2 ;; esac

printf '%sMedLog · Q1 ao vivo: alterar o banco legado e ver o reconciliador detectar%s\n' "$NEGRITO" "$FIM"
api_up || { falha "API fora do ar. Rode scripts/demo/preparar.sh (ou mostre a captura 07 do slide 19)."; exit 1; }
for f in s1.sqlite s2.sqlite s3.sqlite; do
  [ -f "$DEMO_LEGADOS/$f" ] || { falha "Bancos dos legados não encontrados em $DEMO_LEGADOS."; exit 1; }
done

COPIA="$(mktemp -d "${TMPDIR:-/tmp}/medlog-q1-demo.XXXXXX")"
trap 'rm -rf "$COPIA"' EXIT
for f in s1 s2 s3; do
  cp "$DEMO_LEGADOS/$f.sqlite" "$COPIA/"
  # Um WAL não vazio guarda escritas ainda não levadas ao arquivo principal: copia junto.
  [ -s "$DEMO_LEGADOS/$f.sqlite-wal" ] && cp "$DEMO_LEGADOS/$f.sqlite-wal" "$COPIA/"
done
info "Cópia de demonstração dos 3 legados (S1 compras, S2 almoxarifado, S3 dispensação) em pasta temporária;"
info "os bancos originais não são tocados."

if node --disable-warning=ExperimentalWarning "$ROOT/scripts/demo/q1-ao-vivo.mjs" --dir "$COPIA" "$@"; then
  printf '\n%s✔ Alterar o banco legado não passa despercebido; desfeita a alteração, tudo volta a conferir.%s\n' "$VERDE" "$FIM"
else
  falha "A demonstração da Q1 não terminou. Mostre a captura 07 do slide 19."
  exit 1
fi
