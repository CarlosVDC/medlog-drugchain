#!/usr/bin/env python3
"""Emite e registra na Fabric CA as três identidades de sistema do experimento.

As identidades representam sistemas municipais independentes (não operadores):
  sys-compras      Org1, ALMOX, compra/aprovação/empenho e leitura financeira
  sys-almox        Org1, ALMOX, estoque (envio, confirmação, perda)
  sys-dispensacao  Org2, UBS-A, dispensação

Idempotente: identidade já emitida (certificado e chave presentes e listada em
gateway-identities.json) não é emitida de novo. Se a API já foi provisionada,
acrescenta as identidades que faltam em api/config.json e api/tokens.json,
preservando os tokens existentes (a API precisa ser reiniciada para carregá-las).

Nenhum segredo é impresso. Uso, a partir da raiz do repositório:
  python3 scripts/experimento/identidades-sistema.py
Variáveis: MEDLOG_RUNTIME_DIR (padrão ~/medlog-runtime/ca),
MEDLOG_SYSTEM_IDS_EVIDENCE (padrão evidencias/experimento/identidades-sistema.json).
"""
import hashlib
import json
import os
import pathlib
import secrets
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from fabric_ca import CAPABILITIES  # noqa: E402  mesma lista do bootstrap da rede

RUNTIME = pathlib.Path(os.environ.get("MEDLOG_RUNTIME_DIR") or pathlib.Path.home() / "medlog-runtime" / "ca").expanduser()
PROJECT = "medlog-ca"
NETWORK = f"{PROJECT}-network"
CA_IMAGE = "hyperledger/fabric-ca:1.5.22"
EVIDENCE = pathlib.Path(os.environ.get("MEDLOG_SYSTEM_IDS_EVIDENCE") or ROOT / "evidencias/experimento/identidades-sistema.json")

# (org, id, unidade assinada, capacidades, papel no experimento)
SYSTEMS = [
    (1, "sys-compras", "ALMOX", ["canPurchase", "canApprove", "canFinanceRead"],
     "Aquisição e empenho: REQUISICAO, PROCESSO_COMPRA, EMPENHO e RECEBIMENTO; lê saldo de compra e custos"),
    (1, "sys-almox", "ALMOX", ["canStock"],
     "Almoxarifado: ENVIO (transferência), CONFIRMACAO no destino ALMOX e PERDA"),
    (2, "sys-dispensacao", "UBS-A", ["canDispense"],
     "Dispensação na UBS-A: DISPENSACAO a paciente"),
]


def attrs_for(location, capabilities):
    """Monta os atributos certificados do sistema."""
    return {"medlog.active": "true", "medlog.participant": "true", "medlog.location": location,
            **{"medlog." + cap: str(cap in capabilities).lower() for cap in CAPABILITIES}}


def ca_client(org, args, check=True):
    """fabric-ca-client num container efêmero na rede da CA, com o runtime montado em /work."""
    cmd = ["docker", "run", "--rm", "--network", NETWORK, "-v", f"{RUNTIME}:/work",
           "-e", f"FABRIC_CA_CLIENT_HOME=/work/ca-admins/org{org}", CA_IMAGE,
           "fabric-ca-client", *args, "--caname", f"ca-org{org}",
           "--tls.certfiles", f"/work/organizations/fabric-ca/org{org}/ca-cert.pem"]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if check and p.returncode:
        # stderr pode conter URL de enrollment com segredo: grava só em arquivo privado.
        log = RUNTIME / "identidades-sistema-error.log"
        log.write_text(p.stderr)
        log.chmod(0o600)
        raise SystemExit(f"fabric-ca-client falhou ({args[0]}); diagnóstico restrito em {log}")
    return p


def write_private(path, data):
    """Grava o arquivo com acesso restrito."""
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.chmod(0o600)
    tmp.replace(path)


def ou_config(msp):
    """Gera a configuração das unidades organizacionais."""
    cert = next((msp / "cacerts").glob("*"))
    text = "NodeOUs:\n  Enable: true\n"
    for role in ["Client", "Peer", "Admin", "Orderer"]:
        text += f"  {role}OUIdentifier:\n    Certificate: cacerts/{cert.name}\n    OrganizationalUnitIdentifier: {role.lower()}\n"
    (msp / "config.yaml").write_text(text)


def emit(org, ident, location, capabilities, creds):
    """Produz os arquivos da identidade do sistema."""
    attrs = attrs_for(location, capabilities)
    domain = f"org{org}.example.com"
    msp = RUNTIME / "organizations/peerOrganizations" / domain / "users" / f"{ident}@{domain}" / "msp"
    secret = secrets.token_hex(24)
    attr_arg = ",".join(f"{k}={v}:ecert" for k, v in attrs.items())
    reg = ca_client(org, ["register", "-u", f"https://ca-org{org}:7054", "--id.name", ident, "--id.secret", secret,
                          "--id.type", "client", "--id.attrs", attr_arg], check=False)
    if reg.returncode:
        if "already registered" not in reg.stderr:
            ca_client(org, ["register", "-u", f"https://ca-org{org}:7054", "--id.name", ident])  # reporta o erro
        # Registro existente (execução anterior interrompida): redefine segredo e atributos.
        ca_client(org, ["identity", "modify", ident, "-u", f"https://ca-org{org}:7054", "--secret", secret,
                        "--attrs", attr_arg])
    if msp.exists():
        for old in msp.rglob("*"):
            if old.is_file():
                old.unlink()
    inside = "/work/" + str(msp.relative_to(RUNTIME))
    ca_client(org, ["enroll", "-u", f"https://{ident}:{secret}@ca-org{org}:7054", "-M", inside])
    ou_config(msp)
    key = next((msp / "keystore").glob("*_sk"))
    key.chmod(0o600)
    creds.setdefault(f"org{org}", {})[ident] = secret
    return msp


def main():
    """Prepara as identidades dos sistemas usados no experimento."""
    manifest_path = RUNTIME / "gateway-identities.json"
    if not manifest_path.exists():
        raise SystemExit(f"Rede CA não provisionada em {RUNTIME} (falta gateway-identities.json).")
    manifest = json.loads(manifest_path.read_text())
    secrets_path = RUNTIME / "ca-enrollment-secrets.json"
    creds = json.loads(secrets_path.read_text())
    by_id = {i["id"]: i for i in manifest["identities"]}
    evidence = []
    for org, ident, location, capabilities, role in SYSTEMS:
        current = by_id.get(ident)
        if current and pathlib.Path(current["certificatePath"]).is_file() and pathlib.Path(current["privateKeyPath"]).is_file():
            print(f"{ident}: já emitida", flush=True)
            cert = pathlib.Path(current["certificatePath"])
        else:
            msp = emit(org, ident, location, capabilities, creds)
            write_private(secrets_path, creds)
            template = next(i for i in manifest["identities"] if i["mspId"] == f"Org{org}MSP")
            cert = next((msp / "signcerts").glob("*"))
            entry = {"id": ident, "mspId": f"Org{org}MSP", "certificatePath": str(cert),
                     "privateKeyPath": str(next((msp / "keystore").glob("*_sk"))),
                     "tlsCertificatePath": template["tlsCertificatePath"],
                     "peerEndpoint": template["peerEndpoint"], "peerHostAlias": template["peerHostAlias"]}
            manifest["identities"] = [i for i in manifest["identities"] if i["id"] != ident] + [entry]
            by_id[ident] = entry
            write_private(manifest_path, manifest)
            print(f"{ident}: emitida e registrada na ca-org{org}", flush=True)
        attrs = attrs_for(location, capabilities)
        decoded = subprocess.run(["openssl", "x509", "-in", str(cert), "-text", "-noout"], capture_output=True, text=True, check=True).stdout
        for k, v in attrs.items():
            if f'"{k}":"{v}"' not in decoded:
                raise SystemExit(f"{ident}: atributo assinado ausente ou divergente: {k}")
        evidence.append({"id": ident, "mspId": f"Org{org}MSP", "papel": role, "signedAttributes": attrs,
                         "certificateSHA256": hashlib.sha256(cert.read_bytes()).hexdigest()})

    sync_api(manifest)
    EVIDENCE.parent.mkdir(parents=True, exist_ok=True)
    EVIDENCE.write_text(json.dumps({"caVersion": "1.5.22", "identidadesDeSistema": evidence,
                                    "observacao": "Atributos conferidos no certificado emitido; segredos e chaves não exportados."},
                                   indent=2, ensure_ascii=False) + "\n")
    print(f"Evidência sem segredos: {EVIDENCE.relative_to(ROOT) if EVIDENCE.is_relative_to(ROOT) else EVIDENCE}")


def sync_api(manifest):
    """Acrescenta à config da API (se já existir) as identidades do manifesto que faltam."""
    api = RUNTIME / "api"
    config_path, tokens_path = api / "config.json", api / "tokens.json"
    if not config_path.exists():
        print("API ainda não provisionada: create-runtime-config.mjs incluirá as identidades de sistema.")
        return
    config = json.loads(config_path.read_text())
    tokens = json.loads(tokens_path.read_text())
    known = {i["id"] for i in config["identities"]}
    added = []
    for identity in manifest["identities"]:
        if identity["id"] in known:
            continue
        token = secrets.token_urlsafe(32)
        tokens.append({"id": identity["id"], "token": token})
        config["identities"].append({**identity, "tokenSha256": hashlib.sha256(token.encode()).hexdigest()})
        added.append(identity["id"])
    if added:
        write_private(tokens_path, tokens)
        write_private(config_path, config)
        print("API: identidades acrescentadas à configuração (reinicie a API):", ", ".join(added))
    else:
        print("API: configuração já contém todas as identidades.")


if __name__ == "__main__":
    main()
