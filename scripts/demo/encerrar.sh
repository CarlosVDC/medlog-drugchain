#!/usr/bin/env bash
# Desliga a demonstração depois da banca: para interface, API e containers da rede.
# Ledger, volumes, chaves e o cenário de exemplo ficam preservados; para religar,
# basta rodar scripts/demo/preparar.sh de novo.
#
#   scripts/demo/encerrar.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/comum.sh"
[ $# -eq 0 ] || { sed -n '2,6p' "$0"; exit 2; }

printf '%sMedLog · encerrando a demonstração%s\n\n' "$NEGRITO" "$FIM"
mkdir -p "$(dirname "$LOG_DEMO")"
printf '\n===== encerrar.sh %s =====\n' "$(date '+%Y-%m-%d %H:%M:%S')" >>"$LOG_DEMO"
alteracao_demo recuperar
if vigia_ativa; then kill "$(cat "$PID_VIGIA")"; ok "Reconciliador parado"; fi
passo "Parando interface, API e rede (ambiente.sh down)"
if ! docker_ligado; then
  aviso "Docker já está desligado; só a interface e a API serão paradas"
fi
if "$AMBIENTE" down >>"$LOG_DEMO" 2>&1; then
  ui_up && falha "A interface ainda responde" || ok "Interface parada"
  api_up && falha "A API ainda responde" || ok "API parada"
  if docker_ligado; then ok "Rede $PROJECT parada ($(containers_no_ar) containers no ar)"; fi
  printf '\n%s✔ Encerrado.%s Ledger, chaves e dados preservados. Para religar: scripts/demo/preparar.sh\n' "$VERDE" "$FIM"
else
  falha "ambiente.sh down falhou; veja $LOG_DEMO"
  tail -n 15 "$LOG_DEMO" | sed 's/^/    /'
  exit 1
fi
