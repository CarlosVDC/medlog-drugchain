# Funções e caminhos comuns aos scripts de demonstração (scripts/demo/*.sh).
# Não é executável sozinho: os outros scripts fazem `source` deste arquivo.
# Nunca imprime tokens, segredos ou chaves.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export MEDLOG_RUNTIME_DIR="${MEDLOG_RUNTIME_DIR:-$HOME/medlog-runtime/ca}"
RUNTIME="$MEDLOG_RUNTIME_DIR"
PROJECT=medlog-ca
EXPECTED_CONTAINERS=10
API_URL=http://127.0.0.1:3000
UI_URL=http://127.0.0.1:5173
AMBIENTE="$ROOT/scripts/experimento/ambiente.sh"
# Legados simulados do fluxo das capturas do slide 19 (usados só em cópia pelo adulterar.sh).
DEMO_LEGADOS="${MEDLOG_DEMO_LEGADOS:-$(dirname "$RUNTIME")/demo-slide19}"
# Capturas do plano B (slide 19). Ficam fora do Git; se não existirem, os scripts só avisam.
PLANO_B_DIR="${MEDLOG_PLANO_B_DIR:-$ROOT/entrega-final/prints-sistema}"
PLANO_B=("$PLANO_B_DIR/02-fluxo.png" "$PLANO_B_DIR/07-alerta-reconciliador.png")
LOG_DEMO="$RUNTIME/demo-preparar.log"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  VERDE=$'\033[32m'; VERMELHO=$'\033[31m'; AMARELO=$'\033[33m'; AZUL=$'\033[36m'; NEGRITO=$'\033[1m'; CINZA=$'\033[2m'; FIM=$'\033[0m'
else
  VERDE=; VERMELHO=; AMARELO=; AZUL=; NEGRITO=; CINZA=; FIM=
fi

passo() { printf '%s▸ %s%s\n' "$NEGRITO" "$*" "$FIM"; }
ok()    { printf '  %s✔ %s%s\n' "$VERDE" "$*" "$FIM"; }
falha() { printf '  %s✘ %s%s\n' "$VERMELHO" "$*" "$FIM"; }
aviso() { printf '  %s! %s%s\n' "$AMARELO" "$*" "$FIM"; }
info()  { printf '  %s%s%s\n' "$CINZA" "$*" "$FIM"; }

docker_ligado() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }
containers_no_ar() { docker ps -q --filter "label=com.docker.compose.project=$PROJECT" 2>/dev/null | wc -l | tr -d ' '; }
api_up() { curl -fsS -m 3 "$API_URL/health" 2>/dev/null | grep -q '"up"'; }
ui_up() { [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$UI_URL/" 2>/dev/null)" = 200 ]; }

# Perfil ativo no servidor da interface (BFF), ou vazio.
perfil_ui() {
  curl -fsS -m 3 -H "Host: 127.0.0.1:5173" "$UI_URL/ui-api/session" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).id??"")}catch{}})'
}

# Troca o perfil ativo da interface (mesma chamada que o seletor da barra lateral faz).
trocar_perfil_ui() {
  curl -fsS -m 5 -o /dev/null -X POST "$UI_URL/ui-api/session/profile" \
    -H "Origin: $UI_URL" -H 'Content-Type: application/json' --data "{\"perfil\":\"$1\"}"
}

# Caminho do api.lock, lido de operationStorePath na configuração da API.
caminho_lock() {
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(require("path").join(c.operationStorePath,"api.lock"))' \
    "$RUNTIME/api/config.json" 2>/dev/null
}

# Arquivo:linha dos quatro trechos de código do slide 20 (calculados, para não desatualizar).
linha_de() { grep -n -m1 -- "$2" "$ROOT/$1" | cut -d: -f1; }
arquivos_codigo() {
  printf '%s:%s\n' \
    chaincode/poc/events_record.go "$(linha_de chaincode/poc/events_record.go 'func (c \*Contract) RecordEvent(')" \
    chaincode/poc/events_validation.go "$(linha_de chaincode/poc/events_validation.go 'func authorizeEventType(')" \
    api/src/canonical-json.ts "$(linha_de api/src/canonical-json.ts 'export function canonicalize(')" \
    experimento/legados/reconciliador.mjs "$(linha_de experimento/legados/reconciliador.mjs 'export async function compararUmaVez(')"
}
