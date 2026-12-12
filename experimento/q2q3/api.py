"""Cliente HTTP sequencial, reconciliação e publicação pela fila SQLite."""

from collections import defaultdict, deque
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .cenarios import PERFIS
from .oraculos import Resposta, exigir


def json_texto(objeto):
    """Serializa o valor como texto JSON."""
    return json.dumps(objeto, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True)


class SemRedirecionamento(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        """Impede que o cliente siga redirecionamentos."""
        return None


class Api:
    def __init__(self, base, tokens):
        """Configura o endereço e as credenciais por identidade."""
        self.base = base.rstrip("/")
        self.tokens = tokens
        self.acessos = defaultdict(deque)
        self.pedidos = []
        self.opener = build_opener(SemRedirecionamento())

    def limitar(self, identidade, prazo=None):
        """Aguarda uma vaga na janela de requisições da identidade."""
        acessos = self.acessos[identidade]
        while True:
            agora = time.monotonic()
            while acessos and acessos[0] <= agora - 60:
                acessos.popleft()
            if prazo is not None and agora >= prazo:
                return False
            if len(acessos) < 100:
                acessos.append(agora)
                return True
            espera = acessos[0] + 60 - agora
            if prazo is not None and agora + espera >= prazo:
                return False
            time.sleep(espera)

    def pedir(self, identidade, metodo, endpoint, corpo=None, chave=None, ao_enviar=None, prazo=None):
        """Envia a requisição autenticada e captura o resultado."""
        headers = {"Authorization": f"Bearer {self.tokens[identidade]}"}
        dados = None
        if corpo is not None:
            headers["Content-Type"] = "application/json"
            dados = json_texto(corpo).encode("utf-8")
        if chave is not None:
            headers["Idempotency-Key"] = chave
        req = Request(self.base + endpoint, data=dados, headers=headers, method=metodo)
        if not self.limitar(identidade, prazo):
            return None
        if ao_enviar:
            ao_enviar(True)

        status, request_id, resposta, falha = None, None, None, None
        try:
            timeout = 30 if prazo is None else max(0.01, prazo - time.monotonic())
            try:
                http = self.opener.open(req, timeout=timeout)
            except HTTPError as erro:
                http = erro
            with http:
                status, request_id = http.code, http.headers.get("X-Request-Id")
                candidato = json.loads(http.read())
                if isinstance(candidato, dict):
                    resposta = candidato
                else:
                    falha = "Resposta JSON fora do formato"
        except (URLError, OSError, ValueError) as erro:
            falha = type(erro).__name__
            if ao_enviar and isinstance(getattr(erro, "reason", erro), ConnectionRefusedError):
                ao_enviar(False)
        res = Resposta(status, resposta, request_id)
        recibo = {k: resposta[k] for k in (
            "operationId", "transactionId", "status", "validationCode", "resource", "replayed"
        ) if k in (resposta or {})}
        self.pedidos.append({
            "identidade": identidade, "metodo": metodo, "endpoint": endpoint, "request_id": request_id,
            "http_status": status, "codigo_http": res.codigo, "recibo": recibo or None,
            "chave_idempotente": chave, "corpo_sintetico": corpo, "falha": falha,
        })
        return res

    @staticmethod
    def exigir_leitura(res, etapa):
        """Confere se a resposta de leitura pode ser usada."""
        exigir(res.http == 200 and res.corpo is not None, f"{etapa}: HTTP {res.http}/{res.codigo}")
        return res.corpo

    def ler(self, identidade, endpoint):
        """Consulta a API com a identidade escolhida."""
        return self.exigir_leitura(self.pedir(identidade, "GET", endpoint), endpoint)

    def conciliar(self, identidade, chave, resposta):
        """Consulta o estado de uma operação sem reenviar a escrita."""
        if resposta.commit != "UNKNOWN":
            return resposta
        prazo = time.monotonic() + 30
        while time.monotonic() + 1 < prazo:
            time.sleep(1)
            consulta = self.pedir(identidade, "GET", f"/v1/operations/{chave}", prazo=prazo)
            if consulta is None:
                break
            if consulta.commit in {"VALID", "INVALID"}:
                return consulta
        return resposta

    def escrever(self, identidade, endpoint, chave, corpo, ao_enviar=None):
        """Submete uma escrita e acompanha o resultado da operação."""
        post = self.pedir(identidade, "POST", endpoint, corpo, chave, ao_enviar)
        return post, self.conciliar(identidade, chave, post)


class Origens:
    """Cada identidade de sistema persiste seu fato sintético no próprio SQLite."""

    def __init__(self, diretorio: Path):
        """Define onde guardar os bancos dos sistemas de origem."""
        self.diretorio = diretorio

    def carregar(self, evento):
        """Relê o fato no banco do sistema ou usa o corpo quando não há sistema."""
        sistema = PERFIS[evento.identidade][0]
        if sistema is None:
            return evento.corpo
        env, nucleo, payload = (json_texto(evento.corpo[k]) for k in ("envelope", "nucleo", "payload"))
        with closing(sqlite3.connect(self.diretorio / f"{sistema.lower()}.sqlite")) as db:
            with db:
                db.execute("""CREATE TABLE IF NOT EXISTS fatos (
                    evento_id TEXT PRIMARY KEY, chave TEXT UNIQUE NOT NULL,
                    envelope TEXT NOT NULL, nucleo TEXT NOT NULL, payload TEXT NOT NULL
                )""")
                db.execute("INSERT INTO fatos VALUES (?, ?, ?, ?, ?)", (evento.id, evento.chave, env, nucleo, payload))
            linha = db.execute("SELECT envelope, nucleo, payload FROM fatos WHERE evento_id = ? AND chave = ?",
                               (evento.id, evento.chave)).fetchone()
        return {k: json.loads(v) for k, v in zip(("envelope", "nucleo", "payload"), linha, strict=True)}
