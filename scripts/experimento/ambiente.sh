#!/usr/bin/env bash
# Sobe, derruba e inspeciona o ambiente do experimento MedLog (rede CA + API + BFF).
#
#   scripts/experimento/ambiente.sh up      # idempotente: sobe só o que falta e semeia
#   scripts/experimento/ambiente.sh down    # para BFF, API e containers; preserva ledger e chaves
#   scripts/experimento/ambiente.sh status  # containers, /health, BFF e identidades de sistema
#   scripts/experimento/ambiente.sh reset --confirmar
#                                           # APAGA ledger e volumes medlog-ca; o runtime é movido
#                                           # para ~/medlog-runtime/descartado-<data> (não é apagado)
#
# Variáveis: MEDLOG_RUNTIME_DIR (padrão ~/medlog-runtime/ca), MEDLOG_SKIP_SEED=1 (não semeia),
# MEDLOG_SEED_EVIDENCE_DIR (padrão $MEDLOG_RUNTIME_DIR/evidencias, fora do Git),
# MEDLOG_NETWORK_EVIDENCE (padrão: evidencias/experimento/rede-ca na criação/deploy da rede;
# $MEDLOG_RUNTIME_DIR/evidencias/rede-ca nos starts rotineiros).
# Nunca imprime tokens, segredos ou chaves.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export MEDLOG_RUNTIME_DIR="${MEDLOG_RUNTIME_DIR:-$HOME/medlog-runtime/ca}"
RUNTIME="$MEDLOG_RUNTIME_DIR"
PROJECT=medlog-ca
API_URL=http://127.0.0.1:3000
BFF_URL=http://127.0.0.1:5173
NPM="$ROOT/.local/npm/node_modules/npm/bin/npm-cli.js"
EXPECTED_CONTAINERS=10
# Por padrão, a criação grava evidências no projeto e as reinicializações usam o diretório da rede.
EVIDENCE_REPO="${MEDLOG_NETWORK_EVIDENCE:-$ROOT/evidencias/experimento/rede-ca}"
export MEDLOG_NETWORK_EVIDENCE="${MEDLOG_NETWORK_EVIDENCE:-$RUNTIME/evidencias/rede-ca}"

# Identifica as mensagens do ambiente no terminal.
log() { printf '[ambiente] %s\n' "$*"; }
# Exibe o motivo da falha e encerra o script.
die() { printf '[ambiente] ERRO: %s\n' "$*" >&2; exit 1; }

# Conta os contêineres do projeto conforme os filtros.
containers() { docker ps "$@" -q --filter "label=com.docker.compose.project=$PROJECT" | wc -l | tr -d ' '; }
# Confere a saúde da API.
api_up() { curl -fsS -m 3 "$API_URL/health" 2>/dev/null | grep -q '"up"'; }
# Verifica se a interface responde com HTTP 200.
bff_up() { [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$BFF_URL/" 2>/dev/null)" = 200 ]; }

# PID do processo node que escuta na porta, só se o comando for o esperado (evita matar outro projeto).
listener_pid() {
  local port=$1 pattern=$2 pid
  for pid in $(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null); do
    if ps -o command= -p "$pid" | grep -q -- "$pattern"; then echo "$pid"; return; fi
  done
}

# Repete a verificação até o sucesso ou o fim do prazo.
wait_for() {
  local what=$1 check=$2 tries=${3:-60}
  for _ in $(seq "$tries"); do $check && return 0; sleep 1; done
  die "$what não respondeu a tempo (ver logs em $RUNTIME)."
}

# Cria ou retoma a rede Fabric e verifica a instalação do contrato.
network_up() {
  command -v docker >/dev/null || die "Docker não encontrado."
  docker info >/dev/null 2>&1 || die "Docker (OrbStack) não está ligado."
  if [ ! -d "$RUNTIME" ]; then
    if [ "$(containers -a)" != 0 ] || docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" | grep -q .; then
      die "Há containers/volumes $PROJECT sem runtime em $RUNTIME. Eles não sobem sem as chaves; use 'reset --confirmar'."
    fi
    log "Criando rede do zero em $RUNTIME"
    MEDLOG_NETWORK_EVIDENCE="$EVIDENCE_REPO" python3 "$ROOT/scripts/network.py" ca up
  elif [ "$(containers)" -lt "$EXPECTED_CONTAINERS" ]; then
    log "Iniciando containers existentes da rede $PROJECT"
    local since
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    python3 "$ROOT/scripts/network.py" ca start
    # Logo após o start o orderer ainda elege o líder Raft e recusa transações (SERVICE_UNAVAILABLE).
    log "Aguardando o orderer aceitar transações"
    for _ in $(seq 90); do
      docker logs --since "$since" "$PROJECT-orderer" 2>&1 | grep -q "Start accepting requests as Raft leader" && break
      sleep 1
    done
    docker logs --since "$since" "$PROJECT-orderer" 2>&1 | grep -q "Start accepting requests as Raft leader" || die "orderer sem líder Raft."
    sleep 5   # tempo para os peers reconectarem ao deliver do orderer
  else
    log "Rede $PROJECT já está no ar ($(containers) containers)"
  fi
  if [ ! -f "$RUNTIME/package-ids.json" ]; then
    log "Implantando o chaincode medlog"
    MEDLOG_NETWORK_EVIDENCE="$EVIDENCE_REPO" python3 "$ROOT/scripts/network.py" ca deploy
  fi
}

# Inicia a API do experimento.
api_start() {
  python3 "$ROOT/scripts/experimento/identidades-sistema.py"
  if [ ! -f "$RUNTIME/api/config.json" ]; then
    log "Provisionando configuração e tokens da API"
    (cd "$ROOT/api" && node scripts/create-runtime-config.mjs "$RUNTIME/gateway-identities.json" "$RUNTIME/api")
    python3 "$ROOT/scripts/experimento/identidades-sistema.py" >/dev/null
  fi
  [ -d "$ROOT/api/node_modules" ] || (cd "$ROOT/api" && node "$NPM" ci --no-audit --no-fund)
  if api_up; then
    log "API já responde em $API_URL"
  else
    log "Compilando e iniciando a API"
    (cd "$ROOT/api" && node "$NPM" run --silent build)
    # O subshell inteiro vai para o log: nada herda o stdout de quem chamou (pipes não ficam presos).
    (cd "$ROOT/api" && MEDLOG_API_CONFIG="$RUNTIME/api/config.json" exec nohup node dist/src/main.js) </dev/null >>"$RUNTIME/api-server.log" 2>&1 &
    disown
    wait_for "API" api_up
  fi
  if bff_up; then
    log "BFF já responde em $BFF_URL"
  else
    log "Iniciando o BFF (interface) com troca de perfil"
    (cd "$ROOT" && MEDLOG_UI_PROFILE_SWITCH=1 MEDLOG_UI_PROFILE=almox-finance MEDLOG_API_CONFIG="$RUNTIME/api/config.json" \
      exec nohup node frontend/server.mjs) </dev/null >>"$RUNTIME/bff-server.log" 2>&1 &
    disown
    wait_for "BFF" bff_up 30
  fi
}

# Carrega os dados iniciais da execução.
seed() {
  [ "${MEDLOG_SKIP_SEED:-0}" = 1 ] && { log "Seed ignorado (MEDLOG_SKIP_SEED=1)"; return; }
  log "Semeando o cenário de referência (idempotente)"
  MEDLOG_SEED_EVIDENCE_DIR="${MEDLOG_SEED_EVIDENCE_DIR:-$RUNTIME/evidencias}" node "$ROOT/scripts/seed-demo-eventos.mjs" | tail -n 12
}

# Encerra o processo Node do serviço indicado.
stop_node() {
  local name=$1 port=$2 pattern=$3 pid
  pid=$(listener_pid "$port" "$pattern")
  if [ -n "$pid" ]; then
    log "Parando $name (PID $pid)"
    kill "$pid"   # SIGTERM: a API remove o próprio lock
    for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
    die "$name (PID $pid) não terminou com SIGTERM."
  else
    log "$name não está rodando"
  fi
}

# Mostra o estado dos serviços do experimento.
status() {
  echo "Runtime: $RUNTIME $( [ -d "$RUNTIME" ] && echo '(presente)' || echo '(ausente)')"
  echo "Containers $PROJECT: $(containers) no ar de $(containers -a) ($EXPECTED_CONTAINERS esperados)"
  docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '  {{.Names}}\t{{.Status}}' | sort
  if api_up; then echo "API: up ($API_URL/health)"; else echo "API: fora do ar"; fi
  if bff_up; then echo "BFF: up ($BFF_URL)"; else echo "BFF: fora do ar"; fi
  if [ -f "$RUNTIME/gateway-identities.json" ]; then
    python3 -c 'import json,sys; ids=[i["id"] for i in json.load(open(sys.argv[1]))["identities"]]; print("Identidades:", ", ".join(ids))' "$RUNTIME/gateway-identities.json"
  fi
}

case "${1:-}" in
  up)
    network_up
    api_start
    seed
    status
    ;;
  down)
    stop_node BFF 5173 "frontend/server.mjs"
    stop_node API 3000 "dist/src/main.js"
    if [ -d "$RUNTIME" ] && [ "$(containers -a)" != 0 ]; then python3 "$ROOT/scripts/network.py" ca stop >/dev/null; fi
    log "Ambiente parado; ledger, volumes e chaves preservados. Suba de novo com: $0 up"
    ;;
  status)
    status
    ;;
  reset)
    [ "${2:-}" = "--confirmar" ] || die "reset apaga o ledger da rede $PROJECT. Repita com: $0 reset --confirmar"
    stop_node BFF 5173 "frontend/server.mjs"
    stop_node API 3000 "dist/src/main.js"
    docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker rm -f >/dev/null
    docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker volume rm >/dev/null
    docker network rm "$PROJECT-network" >/dev/null 2>&1 || true
    if [ -d "$RUNTIME" ]; then
      dest="$(dirname "$RUNTIME")/descartado-$(date +%Y%m%d-%H%M%S)"
      mv "$RUNTIME" "$dest"
      log "Runtime antigo movido para $dest (apague manualmente quando não precisar mais)"
    fi
    log "Rede $PROJECT removida. Suba do zero com: $0 up"
    ;;
  *)
    sed -n '2,15p' "$0"
    exit 2
    ;;
esac
