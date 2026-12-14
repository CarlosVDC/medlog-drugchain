#!/usr/bin/env bash
# Prepara tudo para a demonstração ao vivo. Pode rodar quantas vezes quiser:
# o que já está no ar fica como está.
#
#   scripts/demo/preparar.sh             # sobe o que faltar, confere os dados e abre as janelas
#   scripts/demo/preparar.sh --sem-abrir # o mesmo, sem abrir navegador, editor e capturas
#   scripts/demo/preparar.sh --sem-ego   # abre as abas no navegador padrão, sem preencher
#
# O que faz: confere o Docker (liga o OrbStack se estiver desligado), sobe rede, API e interface
# com `ambiente.sh up` (nunca reset), limpa a trava da API só se o processo dono dela já morreu,
# aquece o contrato, garante o cenário de exemplo (seed idempotente) e confere os dados dos
# 5 passos. No fim abre as 5 abas no Ego Lite (espaço "MedLog · demonstração") já preenchidas,
# sem enviar nada (abas-ego.mjs), o editor com os 4 trechos de código e as capturas do plano B.
# Sem o Ego Lite, abre as abas no navegador padrão, para preencher à mão como antes.
# Detalhes de cada etapa vão para $MEDLOG_RUNTIME_DIR/demo-preparar.log. Nunca imprime segredos.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/comum.sh"

ABRIR=1
EGO=1
for arg in "$@"; do
  case "$arg" in
    --sem-abrir) ABRIR=0 ;;
    --sem-ego) EGO=0 ;;
    *) sed -n '2,15p' "$0"; exit 2 ;;
  esac
done

# Trata a falha na preparação da demonstração.
erro() {
  falha "$1"
  [ -n "${2:-}" ] && info "$2"
  [ -f "$LOG_DEMO" ] && { info "Últimas linhas de $LOG_DEMO:"; tail -n 15 "$LOG_DEMO" | sed 's/^/    /'; }
  printf '\n%sNão deu para preparar tudo. Na banca, use o plano B: capturas do slide 19 e o código.%s\n' "$VERMELHO" "$FIM"
  exit 1
}

inicio=$(date +%s)
t_etapa=$inicio
# Exibe a duração da etapa e reinicia a contagem.
tempo() { local agora; agora=$(date +%s); info "($(( agora - t_etapa )) s)"; t_etapa=$agora; }
printf '%sMedLog · preparando a demonstração ao vivo%s\n\n' "$NEGRITO" "$FIM"
[ -d "$RUNTIME" ] || erro "Runtime da rede não encontrado em $RUNTIME." "Sem ele não há chaves da rede. Não rode reset; peça ajuda."
alteracao_demo recuperar
mkdir -p "$(dirname "$LOG_DEMO")"
printf '\n===== preparar.sh %s =====\n' "$(date '+%Y-%m-%d %H:%M:%S')" >>"$LOG_DEMO"

# 1. Docker
passo "Docker"
if ! docker_ligado; then
  command -v docker >/dev/null 2>&1 || erro "Docker não está instalado."
  if [ -d /Applications/OrbStack.app ]; then
    info "Docker desligado; abrindo o OrbStack…"
    open -a OrbStack
  elif [ -d /Applications/Docker.app ]; then
    info "Docker desligado; abrindo o Docker Desktop…"
    open -a Docker
  fi
  for _ in $(seq 90); do docker_ligado && break; sleep 1; done
  docker_ligado || erro "Docker não ligou em 90 s." "Abra o OrbStack (ou o Docker Desktop) e rode este script de novo."
fi
ok "Docker ligado"
tempo

# 2. Trava obsoleta da API (só se o processo dono já não existe)
passo "API: trava de execução"
LOCK="$(caminho_lock)"
if api_up; then
  ok "API já está no ar; trava em uso pelo processo dela"
elif [ -n "$LOCK" ] && [ -f "$LOCK" ]; then
  pid="$(tr -cd '0-9' <"$LOCK")"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
    case "$cmd" in
      *dist/src/main.js*) info "A API (PID $pid) está iniciando; aguardando…"
        for _ in $(seq 30); do api_up && break; sleep 1; done
        api_up || erro "A API (PID $pid) existe mas não responde." "Rode scripts/demo/encerrar.sh e depois este script de novo." ;;
      *) erro "A trava aponta para o PID $pid, que está vivo e não é a API." "Não removi a trava. Feche esse programa ou peça ajuda." ;;
    esac
  else
    (cd "$ROOT/api" && node scripts/recover-lock.mjs "$RUNTIME/api/config.json") >>"$LOG_DEMO" 2>&1 \
      || erro "Não consegui remover a trava obsoleta."
    ok "Trava obsoleta removida (o processo ${pid:-?} já não existia); diário de operações preservado"
  fi
else
  ok "Sem trava pendente"
fi
tempo

# 3. Rede, API e interface (ambiente.sh up, sem seed aqui; o seed vem no passo 5)
passo "Rede Fabric, API e interface"
antes="$(containers_no_ar)"
info "Rodando ambiente.sh up (pode levar alguns minutos se a rede estava desligada)…"
MEDLOG_SKIP_SEED=1 "$AMBIENTE" up >>"$LOG_DEMO" 2>&1 || erro "ambiente.sh up falhou."
n="$(containers_no_ar)"
[ "$n" -ge "$EXPECTED_CONTAINERS" ] || erro "Só $n de $EXPECTED_CONTAINERS containers da rede estão no ar."
if [ "$antes" -ge "$EXPECTED_CONTAINERS" ]; then ok "Rede $PROJECT já estava no ar ($n containers)"; else ok "Rede $PROJECT ligada ($n containers; ledger preservado)"; fi
for _ in $(seq 60); do api_up && break; sleep 1; done
api_up || erro "A API não respondeu em $API_URL/health."
ok "API no ar ($API_URL)"
for _ in $(seq 30); do ui_up && break; sleep 1; done
ui_up || erro "A interface não respondeu em $UI_URL."
ok "Interface no ar ($UI_URL)"
tempo

# 4. O seed idempotente testa a recusa sem gravar a requisição da aba 3.
passo "Aquecimento e dados da demonstração"
seed_ok=0
for tentativa in 1 2 3; do
  if MEDLOG_SEED_EVIDENCE_DIR="$RUNTIME/evidencias" node "$ROOT/scripts/seed-demo-eventos.mjs" >>"$LOG_DEMO" 2>&1; then seed_ok=1; break; fi
  info "Tentativa $tentativa do cenário de exemplo não fechou; aguardando a rede e repetindo…"
  sleep 10
done
[ "$seed_ok" = 1 ] || erro "O cenário de exemplo não fechou depois de 3 tentativas."
resumo="$(grep -E '^(Eventos novos|Verificações)' "$LOG_DEMO" | tail -n 2 | tr '\n' ' ')"
ok "Cenário de exemplo garantido (${resumo% })"
node "$ROOT/scripts/demo/dados-demo.mjs" --rapido || erro "Os dados da demonstração não conferem."
tempo

# 5. Perfil da interface: Financeiro do almoxarifado (serve para os 5 passos)
trocar_perfil_ui almox-finance || erro "Não consegui escolher o perfil inicial da interface."
ok "Perfil da interface: Financeiro do almoxarifado"

# 6. Abrir janelas
if [ "$ABRIR" = 1 ] && command -v open >/dev/null 2>&1; then
  passo "Abrindo janelas"
  # Uma aba por passo, na ordem. Com o Ego Lite, as 5 ficam preenchidas e o rastreio já carregado;
  # se ele não estiver aberto ou a automação falhar, abre no navegador padrão (preencher à mão).
  ego=falhou
  if [ "$EGO" = 1 ]; then
    info "Abrindo e preenchendo as 5 abas no Ego Lite (cerca de 1 minuto; nada é enviado)…"
    ego="$(abrir_abas_ego)"
  fi
  case "$ego" in
    ok) ok "Ego Lite, espaço \"$ESPACO_EGO\": 5 abas preenchidas, nada enviado (1 Eventos · 2 Registrar (recusa por saldo) · 3 Registrar (requisição válida) · 4 Rastrear, já rastreado · 5 Verificar)" ;;
    parcial) aviso "Ego Lite, espaço \"$ESPACO_EGO\": as 5 abas abriram, mas o que está em amarelo acima ficou para preencher à mão" ;;
    *)
      [ "$EGO" = 1 ] && aviso "Não consegui usar o Ego Lite; abrindo as abas no navegador padrão, para preencher à mão"
      for rota in "#eventos" "#registrar-evento?tipo=RECEBIMENTO&ref=compras-emp-2026-0007" \
                  "#registrar-evento?tipo=REQUISICAO&medicamentoId=eaccf4f6034029294ec4563a57f17c8d" "#rastrear?evento=almox-rec-2026-0101" "#verificar?evento=ubsa-disp-2026-0002"; do
        open "$UI_URL/$rota"
        sleep 1
      done
      ok "Navegador com 5 abas: 1 Eventos · 2 Registrar (empenho A já citado) · 3 Registrar (requisição válida) · 4 Rastrear (carregando) · 5 Verificar" ;;
  esac
  alvos=()
  while IFS= read -r alvo; do alvos+=("$ROOT/$alvo"); done < <(arquivos_codigo)
  if command -v code >/dev/null 2>&1; then
    # Abre (ou reaproveita) a janela do projeto e depois os 4 arquivos na linha da função.
    if code "$ROOT" >/dev/null 2>&1 && sleep 2 && code --goto "${alvos[@]}" >/dev/null 2>&1; then ok "Editor (VS Code) com os 4 arquivos nas linhas certas"; else aviso "Não consegui abrir o VS Code"; fi
  else
    while IFS= read -r alvo; do open -t "$ROOT/${alvo%%:*}"; done < <(arquivos_codigo)
    ok "Editor de texto com os 4 arquivos (sem VS Code, abre no começo do arquivo)"
  fi
  if abrir_vigia; then ok "Reconciliador em vigia no terminal"; else aviso "Reconciliador indisponível. Confira o terminal."; fi
  existentes=()
  for f in "${PLANO_B[@]}"; do [ -f "$f" ] && existentes+=("$f"); done
  if [ "${#existentes[@]}" -gt 0 ]; then open "${existentes[@]}"; ok "Capturas do plano B (slide 19) abertas"; else aviso "Capturas do plano B não encontradas em $PLANO_B_DIR"; fi
fi

printf '\n%s%s✔ PRONTO%s em %ss\n' "$VERDE" "$NEGRITO" "$FIM" "$(( $(date +%s) - inicio ))"
cat <<EOF
  Rede Fabric $PROJECT: $(containers_no_ar) containers no ar (ledger do experimento preservado)
  API:        $API_URL
  Interface:  $UI_URL  (perfil Financeiro do almoxarifado)
  Código:
$(arquivos_codigo | sed 's/^/    /')
  Antes de entrar na banca: scripts/demo/conferir.sh
EOF
