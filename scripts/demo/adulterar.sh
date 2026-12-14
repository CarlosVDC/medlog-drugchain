#!/usr/bin/env bash
# Altera a cópia vigiada até Enter ou Ctrl+C.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/comum.sh"
case "${1:-}" in --rapido|"") ;; *) echo "Uso: $0 [--rapido]"; exit 2 ;; esac
vigia_ativa && api_up && [ -s "$BANCOS/status" ] || {
  falha "Rode scripts/demo/preparar.sh para abrir o reconciliador."; exit 1;
}
trap 'alteracao_demo desfazer' EXIT
trap 'exit 0' INT TERM HUP
alteracao_demo alterar
info "Aguarde o ALERTA no reconciliador. Enter ou Ctrl+C desfaz a alteração."
if [ "${1:-}" = --rapido ]; then sleep 5; else read -r || true; fi
