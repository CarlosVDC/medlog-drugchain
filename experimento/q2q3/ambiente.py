"""Validação da configuração local e coleta dos metadados públicos da rede."""

from base64 import b64encode
from hashlib import sha256
import json
import platform
import re
import sqlite3
import subprocess

from .cenarios import COMPRAS, PERFIS, hash_hex
from .oraculos import exigir


def comando(*args):
    """Executa um comando para inspecionar o ambiente."""
    return subprocess.check_output(args, stderr=subprocess.DEVNULL, text=True, timeout=15).strip()


def ler_json(caminho):
    """Carrega um documento JSON do disco."""
    return json.loads(caminho.read_text(encoding="utf-8"))


def perfis(runtime, arquivo_tokens):
    """Reúne os perfis usados no experimento."""
    tokens = {i["id"]: i["token"] for i in ler_json(arquivo_tokens)}
    config = ler_json(runtime / "api/config.json")
    gateway = ler_json(runtime / "gateway-identities.json")
    certificados = {}
    for identidade, (_, msp, unidade, _, capacidades) in PERFIS.items():
        perfil = next((i for i in config["identities"] if i["id"] == identidade), None)
        inscricao = next((i for i in gateway["identities"] if i["id"] == identidade), None)
        token = tokens.get(identidade, "")
        erro = f"Credencial do experimento ausente ou divergente: {identidade}"
        exigir(perfil and inscricao and re.fullmatch(r"[A-Za-z0-9_-]{43}", token), erro)
        exigir(perfil["mspId"] == inscricao["mspId"] == msp
               and perfil["certificatePath"] == inscricao["certificatePath"]
               and hash_hex(token) == perfil["tokenSha256"], erro)
        cert = perfil["certificatePath"]
        texto = comando("openssl", "x509", "-in", cert, "-text", "-noout")
        atributos = dict(re.findall(r'"(medlog\.[^"]+)":"([^"]+)"', texto))
        exigir(atributos.get("medlog.active") == atributos.get("medlog.participant") == "true"
               and atributos.get("medlog.location") == unidade, erro)
        ativas = {k.removeprefix("medlog.") for k, v in atributos.items() if k.startswith("medlog.can") and v == "true"}
        permitidas = capacidades | ({"canFinanceRead"} if identidade == COMPRAS else set())
        exigir(capacidades <= ativas <= permitidas, erro)
        subject, issuer = comando("openssl", "x509", "-in", cert, "-noout", "-subject",
                                  "-issuer", "-nameopt", "RFC2253").splitlines()
        subject = subject.split("=", 1)[1].strip()
        issuer = issuer.split("=", 1)[1].strip()
        exigir(f"CN={identidade}" in subject.split(","), erro)
        autor = b64encode(f"x509::{subject}::{issuer}".encode()).decode()
        der = subprocess.check_output(["openssl", "x509", "-in", cert, "-outform", "DER"],
                                      stderr=subprocess.DEVNULL, timeout=15)
        certificados[identidade] = {"autor": {"mspId": msp, "id": autor},
                                   "atributos_assinados": atributos, "sha256_der": sha256(der).hexdigest()}
    return tokens, certificados, config


def metadados(raiz, runtime, evidencias, config):
    """Registra as características do ambiente de execução."""
    docker = json.loads(comando("docker", "info", "--format",
                                '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memoria":{{json .MemTotal}}}'))
    docker["contexto"] = comando("docker", "context", "show")
    containers = comando("docker", "ps", "-q", "--filter", "label=com.docker.compose.project=medlog-ca").splitlines()
    exigir(len(containers) == 10, "Esperados dez containers ativos no projeto medlog-ca")
    imagens = {}
    for linha in comando("docker", "inspect", "--format", "{{.Name}} {{.Config.Image}} {{.Image}}", *containers).splitlines():
        nome, referencia, digest = linha.split()
        if referencia not in imagens:
            repos = json.loads(comando("docker", "image", "inspect", "--format", "{{json .RepoDigests}}", digest))
            imagens[referencia] = {"id": digest, "digests_repositorio": repos, "containers": []}
        imagens[referencia]["containers"].append(nome.lstrip("/"))
    versoes = {}
    for componente, trecho in {"Fabric": "fabric-peer:", "CA": "fabric-ca:", "CouchDB": "couchdb:"}.items():
        imagem = next((nome for nome in imagens if trecho in nome), None)
        exigir(imagem is not None, f"Imagem do {componente} ausente")
        versoes[componente] = imagem.rsplit(":", 1)[1]

    deployment = ler_json(evidencias / "deployment.json")
    committed = ler_json(evidencias / "committed.json")
    colecoes = raiz / "network/poc/collections.json"
    exigir(deployment["packageIds"] == ler_json(runtime / "package-ids.json")
           and deployment["sequence"] == committed["sequence"]
           and deployment["linuxBinarySHA256"] == sha256((runtime / "medlog-chaincode").read_bytes()).hexdigest()
           and deployment["collectionsSHA256"] == sha256(colecoes.read_bytes()).hexdigest(),
           "Evidência de implantação diverge do runtime ou das coleções do checkout")
    for arquivo, digest in deployment["sourceSHA256"].items():
        exigir(sha256((raiz / arquivo).read_bytes()).hexdigest() == digest,
               f"Arquivo do contrato diverge da implantação: {arquivo}")

    return {
        "plataforma": platform.platform(),
        "docker": docker, "imagens": imagens,
        "versoes": dict(versoes, sqlite=sqlite3.sqlite_version, python=platform.python_version(),
                        api=ler_json(raiz / "api/package.json")["version"]),
        "rede": {"canal": config["channelName"], "chaincode": config["chaincodeName"],
                 "packages": deployment["packageIds"], "sequencia": committed["sequence"],
                 "binario_sha256": deployment["linuxBinarySHA256"],
                 "colecoes_sha256": deployment["collectionsSHA256"],
                 "politica_codificada": committed["validation_parameter"]},
    }
