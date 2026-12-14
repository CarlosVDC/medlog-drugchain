#!/usr/bin/env bash
# Confere, só lendo, se a demonstração ao vivo está pronta. Leva poucos segundos.
#
#   scripts/demo/conferir.sh              # rápido (poucos segundos)
#   scripts/demo/conferir.sh --completo   # inclui o rastreio do passo 4 de verdade (~20 s a mais)
#
# Verde = ok. Vermelho = falta algo: rode scripts/demo/preparar.sh (ou, na banca, use o plano B).
# Não liga, não desliga e não grava nada. Nunca imprime segredos.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/comum.sh"
MODO=--rapido
case "${1:-}" in
  "") ;;
  --completo) MODO= ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac

problemas=0
# Registra a falha e incrementa a contagem de problemas.
ruim() { falha "$1"; problemas=$((problemas + 1)); }

printf '%sMedLog · conferência da demonstração ao vivo%s\n\n' "$NEGRITO" "$FIM"

passo "Ambiente"
if docker_ligado; then
  ok "Docker ligado"
  n="$(containers_no_ar)"
  if [ "$n" -ge "$EXPECTED_CONTAINERS" ]; then ok "Rede Fabric $PROJECT: $n de $EXPECTED_CONTAINERS containers no ar"
  else ruim "Rede Fabric $PROJECT: só $n de $EXPECTED_CONTAINERS containers no ar"; fi
else
  ruim "Docker desligado (rede fora do ar)"
fi
if api_up; then ok "API respondendo ($API_URL/health)"; else ruim "API fora do ar ($API_URL)"; fi
if ui_up; then
  ok "Interface respondendo ($UI_URL)"
  perfil="$(perfil_ui)"
  case "$perfil" in
    almox-finance) ok "Perfil ativo na interface: Financeiro do almoxarifado (certo para começar)" ;;
    "") ruim "Não consegui ler o perfil ativo da interface" ;;
    *) ruim "Perfil ativo na interface: $perfil. Para começar, escolha \"Financeiro do almoxarifado\" no fim da barra lateral" ;;
  esac
else
  ruim "Interface fora do ar ($UI_URL)"
fi

passo "Dados das 5 abas"
if api_up; then
  node "$ROOT/scripts/demo/dados-demo.mjs" $MODO || problemas=$((problemas + 1))
else
  ruim "Sem API, não dá para conferir os dados"
fi

passo "Plano B"
achadas=0
for f in "${PLANO_B[@]}"; do [ -f "$f" ] && achadas=$((achadas + 1)); done
if [ "$achadas" = "${#PLANO_B[@]}" ]; then ok "Capturas do slide 19 encontradas ($PLANO_B_DIR)"
else aviso "Capturas do slide 19 não encontradas em $PLANO_B_DIR (estão também no próprio slide 19)"; fi

echo
if [ "$problemas" = 0 ]; then
  printf '%s%s✔ TUDO PRONTO para a demonstração.%s\n' "$VERDE" "$NEGRITO" "$FIM"
else
  printf '%s%s✘ Há %s problema(s).%s Se der tempo, rode scripts/demo/preparar.sh. Se não, use o plano B (slide 19 e código).\n' "$VERMELHO" "$NEGRITO" "$problemas" "$FIM"
  exit 1
fi
