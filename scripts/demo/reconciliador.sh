#!/usr/bin/env bash
# Reabre somente a vigia da demonstração.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/comum.sh"

# O iTerm2 pode fechar a janela alguns segundos antes de encerrar o Node.
if vigia_ativa && { [ -d /Applications/iTerm.app ] || [ -d "$HOME/Applications/iTerm.app" ]; }; then
  tty_vigia=$(ps -p "$(cat "$PID_VIGIA")" -o tty= | tr -d '[:space:]' || true)
  sessoes=$(osascript -e 'tell application "iTerm2" to get tty of every session of every tab of every window' 2>/dev/null || true)
  if [[ "$sessoes" != *"/dev/$tty_vigia"* ]]; then
    for _ in {1..10}; do
      vigia_ativa || break
      sleep 1
    done
  fi
fi

if vigia_ativa; then
  info "O reconciliador já está rodando. Confira a janela do iTerm2."
elif abrir_vigia; then
  ok "Reconciliador em vigia no terminal."
else
  falha "Não consegui iniciar o reconciliador. Confira o terminal."
  exit 1
fi
