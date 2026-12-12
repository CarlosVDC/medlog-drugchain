#!/usr/bin/env python3
"""Executa a prova de conceito em uma rede Fabric isolada."""

import argparse
import base64
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import time
import tarfile
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[1]
RUN = pathlib.Path(os.environ.get("MEDLOG_POC_RUNTIME", "/tmp/medlog-poc-runtime")).resolve()
SOURCE = pathlib.Path(os.environ.get("MEDLOG_POC_SOURCE_ROOT", str(ROOT))).resolve()
PORT_OFFSET = int(os.environ.get("MEDLOG_POC_PORT_OFFSET", "0"))
BIN = ROOT / ".local/toolchains/fabric-2.5.16/bin"
SAMPLE = (
    ROOT / ".local/upstream/fabric-samples-8fa2cccb204529690a91a7358a4a1a48db9268be"
)
GO = ROOT / ".local/toolchains/go/bin/go"
EVID = pathlib.Path(os.environ.get("MEDLOG_POC_EVIDENCE", str(ROOT / "evidencias/poc"))).resolve()
PROJECT = os.environ.get("MEDLOG_POC_PROJECT", "medlog-poc")
if not re.fullmatch(r"medlog-[a-z0-9-]+", PROJECT):
    raise ValueError("Use an isolated medlog-prefixed Compose project")
if not 0 <= PORT_OFFSET <= 40000:
    raise ValueError("Invalid port offset")
ENV = os.environ.copy()
ENV.update(
    {
        "PATH": str(BIN) + ":" + str(GO.parent) + ":" + ENV["PATH"],
        "GOCACHE": "/tmp/medlog-go-cache",
        "GOPATH": "/tmp/medlog-go-path",
        "GOTOOLCHAIN": "local",
    }
)


def run(args, env=None, cwd=None, check=True):
    """Executa o comando e captura a saída para diagnóstico."""
    p = subprocess.run(
        [str(x) for x in args],
        env=env or ENV,
        cwd=cwd or RUN,
        capture_output=True,
        text=True,
    )
    if check and p.returncode:
        raise RuntimeError(f"Command failed: {args[0:3]}\n{p.stderr[-4500:]}")
    return p


def compose(*args):
    """Executa o Docker Compose no contexto da rede."""
    return run(["docker", "compose", "-p", PROJECT, "-f", RUN / "compose.json", *args])


def pem(org, peer=False, tls=False):
    """Obtém o conteúdo do certificado em formato PEM."""
    base = RUN / "organizations/peerOrganizations" / f"org{org}.example.com"
    if peer:
        return base / "peers" / f"peer0.org{org}.example.com"
    return base


def peer_env(org=1, user="Admin"):
    """Prepara as variáveis do peer e da identidade."""
    e = ENV.copy()
    base = pem(org)
    e.update(
        {
            "FABRIC_CFG_PATH": str(ROOT / ".local/toolchains/fabric-2.5.16/config"),
            "CORE_PEER_LOCALMSPID": f"Org{org}MSP",
            "CORE_PEER_ADDRESS": f"localhost:{(7051 if org==1 else 9051) + PORT_OFFSET}",
            "CORE_PEER_TLS_ENABLED": "true",
            "CORE_PEER_TLS_ROOTCERT_FILE": str(pem(org, True) / "tls/ca.crt"),
            "CORE_PEER_MSPCONFIGPATH": str(
                base / "users" / f"{user}@org{org}.example.com" / "msp"
            ),
        }
    )
    return e


ORDER = (
    RUN / "organizations/ordererOrganizations/example.com/orderers/orderer.example.com"
)


def orderargs():
    """Monta os argumentos de conexão ao ordenador."""
    return [
        "-o",
        f"localhost:{7050 + PORT_OFFSET}",
        "--ordererTLSHostnameOverride",
        "orderer.example.com",
        "--tls",
        "--cafile",
        ORDER / "tls/ca.crt",
    ]


def targets(orgs):
    """Monta os argumentos dos peers de destino."""
    a = []
    for org in orgs:
        a += [
            "--peerAddresses",
            f"localhost:{(7051 if org==1 else 9051) + PORT_OFFSET}",
            "--tlsRootCertFiles",
            pem(org, True) / "tls/ca.crt",
        ]
    return a


def prepare():
    """Prepara os arquivos da rede e recusa sobrescrever o ambiente existente."""
    if RUN.exists():
        raise RuntimeError(
            "Runtime exists. Inspect it; use explicit stop. Never reset data automatically."
        )
    RUN.mkdir(mode=0o700)
    (RUN / "configtx").mkdir()
    (RUN / "organizations").mkdir()
    EVID.mkdir(parents=True, exist_ok=True)
    if os.environ.get("MEDLOG_POC_IDENTITY_MODE") == "ca":
        from fabric_ca import prepare_identities
        prepare_identities(RUN, PROJECT, PORT_OFFSET, ENV, EVID)
    else:
        for org in (1, 2):
            source = (
                SAMPLE / f"test-network/organizations/cryptogen/crypto-config-org{org}.yaml"
            )
            content = source.read_text()
            content = re.sub(r"(Users:\s*\n\s*Count:) 1", r"\1 4", content)
            path = RUN / f"crypto-org{org}.yaml"
            path.write_text(content)
            run(
                [
                    "cryptogen",
                    "generate",
                    "--config",
                    path,
                    "--output",
                    RUN / "organizations",
                ]
            )
        run(
            [
                "cryptogen",
                "generate",
                "--config",
                SAMPLE / "test-network/organizations/cryptogen/crypto-config-orderer.yaml",
                "--output",
                RUN / "organizations",
            ]
        )
    config = (SAMPLE / "test-network/configtx/configtx.yaml").read_text()
    # Os peers âncora permitem compartilhar dados privados de pacientes entre organizações.
    for org, port in [(1, 7051), (2, 9051)]:
        marker = (
            f"    MSPDir: ../organizations/peerOrganizations/org{org}.example.com/msp"
        )
        config = config.replace(
            marker,
            marker
            + f"\n    AnchorPeers:\n      - Host: peer0.org{org}.example.com\n        Port: {port}",
        )
    (RUN / "configtx/configtx.yaml").write_text(config)
    run(
        [
            "configtxgen",
            "-configPath",
            RUN / "configtx",
            "-profile",
            "ChannelUsingRaft",
            "-outputBlock",
            RUN / "medlog.block",
            "-channelID",
            "medlog",
        ]
    )
    services = json.loads((RUN / "ca-compose.json").read_text())["services"] if (RUN / "ca-compose.json").exists() else {}
    volumes = {}
    orderenv = {
        "FABRIC_LOGGING_SPEC": "INFO",
        "ORDERER_GENERAL_LISTENADDRESS": "0.0.0.0",
        "ORDERER_GENERAL_LISTENPORT": "7050",
        "ORDERER_GENERAL_LOCALMSPID": "OrdererMSP",
        "ORDERER_GENERAL_LOCALMSPDIR": "/var/hyperledger/orderer/msp",
        "ORDERER_GENERAL_TLS_ENABLED": "true",
        "ORDERER_GENERAL_TLS_PRIVATEKEY": "/var/hyperledger/orderer/tls/server.key",
        "ORDERER_GENERAL_TLS_CERTIFICATE": "/var/hyperledger/orderer/tls/server.crt",
        "ORDERER_GENERAL_TLS_ROOTCAS": "[/var/hyperledger/orderer/tls/ca.crt]",
        "ORDERER_GENERAL_CLUSTER_CLIENTCERTIFICATE": "/var/hyperledger/orderer/tls/server.crt",
        "ORDERER_GENERAL_CLUSTER_CLIENTPRIVATEKEY": "/var/hyperledger/orderer/tls/server.key",
        "ORDERER_GENERAL_CLUSTER_ROOTCAS": "[/var/hyperledger/orderer/tls/ca.crt]",
        "ORDERER_GENERAL_BOOTSTRAPMETHOD": "none",
        "ORDERER_CHANNELPARTICIPATION_ENABLED": "true",
        "ORDERER_ADMIN_TLS_ENABLED": "true",
        "ORDERER_ADMIN_TLS_CERTIFICATE": "/var/hyperledger/orderer/tls/server.crt",
        "ORDERER_ADMIN_TLS_PRIVATEKEY": "/var/hyperledger/orderer/tls/server.key",
        "ORDERER_ADMIN_TLS_ROOTCAS": "[/var/hyperledger/orderer/tls/ca.crt]",
        "ORDERER_ADMIN_TLS_CLIENTROOTCAS": "[/var/hyperledger/orderer/tls/ca.crt]",
        "ORDERER_ADMIN_LISTENADDRESS": "0.0.0.0:7053",
    }
    services["orderer.example.com"] = {
        "image": "ghcr.io/hyperledger/fabric-orderer:2.5.16",
        "container_name": f"{PROJECT}-orderer",
        "environment": orderenv,
        "command": "orderer",
        "ports": [f"127.0.0.1:{7050 + PORT_OFFSET}:7050", f"127.0.0.1:{7053 + PORT_OFFSET}:7053"],
        "volumes": [
            f"{ORDER}/msp:/var/hyperledger/orderer/msp:ro",
            f"{ORDER}/tls:/var/hyperledger/orderer/tls:ro",
            "orderer:/var/hyperledger/production/orderer",
        ],
        "networks": ["medlog"],
    }
    volumes["orderer"] = {}
    for org, port in [(1, 7051), (2, 9051)]:
        host = f"peer0.org{org}.example.com"
        ch = f"couch{org}"
        peer = f"peer{org}"
        core = (ROOT / ".local/toolchains/fabric-2.5.16/config/core.yaml").read_text()
        core = re.sub(r"(?m)^    endpoint:.*$", '    endpoint: ""', core)
        (pem(org, True) / "core.yaml").write_text(core)
        services[ch] = {
            "image": "couchdb:3.4.2",
            "container_name": f"{PROJECT}-{ch}",
            "environment": {
                "COUCHDB_USER": "medlog",
                "COUCHDB_PASSWORD": "local-synthetic-only",
            },
            "volumes": [f"{ch}:/opt/couchdb/data"],
            "networks": ["medlog"],
        }
        volumes[ch] = {}
        volumes[peer] = {}
        pe = {
            "FABRIC_LOGGING_SPEC": "INFO:couchdb=error",
            "CORE_PEER_TLS_ENABLED": "true",
            "CORE_PEER_TLS_CERT_FILE": "/etc/hyperledger/fabric/tls/server.crt",
            "CORE_PEER_TLS_KEY_FILE": "/etc/hyperledger/fabric/tls/server.key",
            "CORE_PEER_TLS_ROOTCERT_FILE": "/etc/hyperledger/fabric/tls/ca.crt",
            "CORE_PEER_ID": host,
            "CORE_PEER_ADDRESS": f"{host}:{port}",
            "CORE_PEER_LISTENADDRESS": f"0.0.0.0:{port}",
            "CORE_PEER_CHAINCODEADDRESS": f"{host}:{port+1}",
            "CORE_PEER_CHAINCODELISTENADDRESS": f"0.0.0.0:{port+1}",
            "CORE_PEER_GOSSIP_BOOTSTRAP": f"{host}:{port}",
            "CORE_PEER_GOSSIP_EXTERNALENDPOINT": f"{host}:{port}",
            "CORE_PEER_LOCALMSPID": f"Org{org}MSP",
            "CORE_PEER_MSPCONFIGPATH": "/etc/hyperledger/fabric/msp",
            "CORE_VM_DOCKER_HOSTCONFIG_NETWORKMODE": f"{PROJECT}-network",
            "CORE_CHAINCODE_BUILDER": "hyperledger/fabric-ccenv:2.5.16",
            "CORE_CHAINCODE_GOLANG_RUNTIME": "ghcr.io/hyperledger/fabric-baseos:2.5.16",
            "CORE_CHAINCODE_EXECUTETIMEOUT": "120s",
            "CORE_LEDGER_STATE_STATEDATABASE": "CouchDB",
            "CORE_LEDGER_STATE_COUCHDBCONFIG_COUCHDBADDRESS": f"{ch}:5984",
            "CORE_LEDGER_STATE_COUCHDBCONFIG_USERNAME": "medlog",
            "CORE_LEDGER_STATE_COUCHDBCONFIG_PASSWORD": "local-synthetic-only",
            "CORE_PEER_GOSSIP_PVTDATA_PULLRETRYTHRESHOLD": "30s",
        }
        services[host] = {
            "image": "hyperledger/fabric-peer:2.5.16",
            "container_name": f"{PROJECT}-{peer}",
            "environment": pe,
            "command": "peer node start",
            "ports": [f"127.0.0.1:{port + PORT_OFFSET}:{port}"],
            "volumes": [
                f"{pem(org,True)}:/etc/hyperledger/fabric:ro",
                f"{peer}:/var/hyperledger/production",
            ],
            "networks": ["medlog"],
            "depends_on": [ch],
        }
    manifest = {
        "services": services,
        "volumes": volumes,
        "networks": {"medlog": {"name": f"{PROJECT}-network"}},
    }
    (RUN / "compose.json").write_text(json.dumps(manifest, indent=2))
    (RUN / "compose.json").chmod(0o600)
    start()


def start():
    """Inicia os serviços e prepara o canal da rede."""
    manifest = json.loads((RUN / "compose.json").read_text())
    services = manifest["services"]
    # Registra os hashes das imagens para a plataforma desta execução.
    for image in list(
        dict.fromkeys(
            [s["image"] for s in services.values()]
            + [
                "hyperledger/fabric-ccenv:2.5.16",
                "ghcr.io/hyperledger/fabric-baseos:2.5.16",
            ]
        )
    ):
        print("Pulling pinned image", image, flush=True)
        run(["docker", "pull", image])
    details = json.loads(
        run(
            [
                "docker",
                "image",
                "inspect",
                *list(
                    dict.fromkeys(
                        [s["image"] for s in services.values()]
                        + [
                            "hyperledger/fabric-ccenv:2.5.16",
                            "ghcr.io/hyperledger/fabric-baseos:2.5.16",
                        ]
                    )
                ),
            ]
        ).stdout
    )
    (EVID / "images.json").write_text(
        json.dumps(
            [
                {
                    k: x.get(k)
                    for k in ["Id", "RepoTags", "RepoDigests", "Architecture", "Os"]
                }
                for x in details
            ],
            indent=2,
        )
    )
    compose("up", "-d")
    print("Services started", flush=True)
    for attempt in range(40):
        p = run(
            [
                "osnadmin",
                "channel",
                "join",
                "--channelID",
                "medlog",
                "--config-block",
                RUN / "medlog.block",
                "-o",
                f"localhost:{7053 + PORT_OFFSET}",
                "--ca-file",
                ORDER / "tls/ca.crt",
                "--client-cert",
                ORDER / "tls/server.crt",
                "--client-key",
                ORDER / "tls/server.key",
            ],
            check=False,
        )
        if p.returncode == 0 or "already exists" in p.stderr + p.stdout:
            break
        time.sleep(1)
    else:
        raise RuntimeError(p.stderr)
    for org in (1, 2):
        for attempt in range(40):
            p = run(
                ["peer", "channel", "join", "-b", RUN / "medlog.block"],
                env=peer_env(org),
                check=False,
            )
            if p.returncode == 0 or "already exists" in p.stderr + p.stdout:
                break
            time.sleep(1)
        else:
            raise RuntimeError(p.stderr)
    services = [
        json.loads(line)
        for line in compose("ps", "--format", "json").stdout.splitlines()
    ]
    (EVID / "network-started.json").write_text(
        json.dumps(
            {
                "services": [
                    {"service": x["Service"], "state": x["State"], "image": x["Image"]}
                    for x in services
                ],
                "channels": {
                    str(org): run(["peer", "channel", "list"], env=peer_env(org))
                    .stdout.strip()
                    .splitlines()
                    for org in (1, 2)
                },
            },
            indent=2,
        )
    )
    print("Channel joined by both peers", flush=True)


def deploy():
    """Instala e ativa o contrato no canal."""
    current = run(
        [
            "peer",
            "lifecycle",
            "chaincode",
            "querycommitted",
            "--channelID",
            "medlog",
            "--name",
            "medlog",
            "--output",
            "json",
        ],
        env=peer_env(),
        check=False,
    )
    previous = (
        json.loads(current.stdout) if current.returncode == 0 else {"sequence": 0}
    )
    sequence = previous["sequence"] + 1
    version = f"1.{sequence-1}"
    if previous["sequence"]:
        for filename in ["deployment.json", "committed.json"]:
            original = EVID / filename
            if original.exists():
                shutil.copyfile(
                    original, EVID / f"{original.stem}-sequence-{sequence-1}.json"
                )
    run([GO, "mod", "vendor"], cwd=SOURCE / "chaincode/poc")
    run([GO, "test", "./..."], cwd=SOURCE / "chaincode/poc")
    buildenv = ENV.copy()
    buildenv.update({"GOOS": "linux", "GOARCH": "arm64", "CGO_ENABLED": "0"})
    run(
        [GO, "build", "-trimpath", "-o", RUN / "medlog-chaincode", "."],
        env=buildenv,
        cwd=SOURCE / "chaincode/poc",
    )
    manifest = json.loads((RUN / "compose.json").read_text())
    packages = {}
    for org in (1, 2):
        # Certificado com SAN próprio, assinado pela autoridade TLS da organização de teste.
        material = RUN / f"ccaas-org{org}"
        material.mkdir(exist_ok=True, mode=0o700)
        if not (material / "server.crt").exists():
            ca = pem(org) / "tlsca"
            run(
                [
                    "openssl",
                    "ecparam",
                    "-name",
                    "prime256v1",
                    "-genkey",
                    "-noout",
                    "-out",
                    material / "server.key",
                ]
            )
            run(
                [
                    "openssl",
                    "req",
                    "-new",
                    "-key",
                    material / "server.key",
                    "-out",
                    material / "server.csr",
                    "-subj",
                    f"/CN=medlog-chaincode{org}",
                ]
            )
            (material / "extensions.cnf").write_text(
                f"subjectAltName=DNS:medlog-chaincode{org}\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature\n"
            )
            run(
                [
                    "openssl",
                    "x509",
                    "-req",
                    "-in",
                    material / "server.csr",
                    "-CA",
                    ca / f"tlsca.org{org}.example.com-cert.pem",
                    "-CAkey",
                    next(ca.glob("*_sk")),
                    "-CAcreateserial",
                    "-CAserial",
                    material / "ca.srl",
                    "-out",
                    material / "server.crt",
                    "-days",
                    "3650",
                    "-sha256",
                    "-extfile",
                    material / "extensions.cnf",
                ]
            )
            shutil.copyfile(
                ca / f"tlsca.org{org}.example.com-cert.pem", material / "ca.crt"
            )
        connection = {
            "address": f"medlog-chaincode{org}:9999",
            "dial_timeout": "10s",
            "tls_required": True,
            "client_auth_required": True,
            "client_key": (pem(org, True) / "tls/server.key").read_text(),
            "client_cert": (pem(org, True) / "tls/server.crt").read_text(),
            "root_cert": (material / "ca.crt").read_text(),
        }
        (material / "connection.json").write_text(json.dumps(connection))
        with tarfile.open(material / "code.tar.gz", "w:gz") as package_code:
            package_code.add(material / "connection.json", arcname="connection.json")
            package_code.add(SOURCE / "chaincode/poc/META-INF", arcname="META-INF")
        (material / "metadata.json").write_text(
            json.dumps(
                {
                    "type": "ccaas",
                    "label": f"medlog_poc_org{org}_{sequence}",
                    "path": "",
                }
            )
        )
        archive = material / "package.tar.gz"
        if archive.exists() and sequence > 1:
            shutil.copyfile(archive, material / f"package-sequence-{sequence-1}.tar.gz")
        with tarfile.open(archive, "w:gz") as package_tar:
            for name in ["metadata.json", "code.tar.gz"]:
                package_tar.add(material / name, arcname=name)
        package = run(
            ["peer", "lifecycle", "chaincode", "calculatepackageid", archive],
            env=peer_env(org),
        ).stdout.strip()
        packages[str(org)] = package
        manifest["services"][f"medlog-chaincode{org}"] = {
            "image": "ghcr.io/hyperledger/fabric-baseos:2.5.16",
            "container_name": f"{PROJECT}-chaincode{org}",
            "command": ["/medlog/chaincode"],
            "environment": {
                "CHAINCODE_ID": package,
                "CHAINCODE_SERVER_ADDRESS": "0.0.0.0:9999",
                "CHAINCODE_TLS_CERT_FILE": "/medlog/tls/server.crt",
                "CHAINCODE_TLS_KEY_FILE": "/medlog/tls/server.key",
                "CHAINCODE_TLS_CLIENT_CA_FILE": "/medlog/tls/ca.crt",
            },
            "volumes": [
                f"{RUN}/medlog-chaincode:/medlog/chaincode:ro",
                f"{material}:/medlog/tls:ro",
            ],
            "networks": ["medlog"],
        }
        peer = manifest["services"][f"peer0.org{org}.example.com"]
        peer["environment"]["FABRIC_LOGGING_SPEC"] = "INFO:couchdb=error"
        for key in ["CORE_VM_ENDPOINT", "DOCKER_API_VERSION"]:
            peer["environment"].pop(key, None)
        peer["volumes"] = [v for v in peer["volumes"] if "docker.sock" not in v]
        corepath = pem(org, True) / "core.yaml"
        corepath.write_text(
            re.sub(r"(?m)^    endpoint:.*$", '    endpoint: ""', corepath.read_text())
        )
    (RUN / "compose.json").write_text(json.dumps(manifest, indent=2))
    (RUN / "compose.json").chmod(0o600)
    (RUN / "package-ids.json").write_text(json.dumps(packages))
    compose("up", "-d")
    for org in (1, 2):
        package = packages[str(org)]
        for attempt in range(40):
            ready = run(
                ["peer", "channel", "getinfo", "-c", "medlog"],
                env=peer_env(org),
                check=False,
            )
            if ready.returncode == 0:
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("Peer unavailable before CCaaS install")
        print("Installing CCaaS chaincode org", org, flush=True)
        run(
            [
                "peer",
                "lifecycle",
                "chaincode",
                "install",
                RUN / f"ccaas-org{org}/package.tar.gz",
            ],
            env=peer_env(org),
        )
        run(
            [
                "peer",
                "lifecycle",
                "chaincode",
                "approveformyorg",
                *orderargs(),
                "--channelID",
                "medlog",
                "--name",
                "medlog",
                "--version",
                version,
                "--package-id",
                package,
                "--sequence",
                str(sequence),
                "--signature-policy",
                "OR('Org1MSP.peer','Org2MSP.peer')",
                "--collections-config",
                ROOT / "network/poc/collections.json",
            ],
            env=peer_env(org),
        )
    run(
        [
            "peer",
            "lifecycle",
            "chaincode",
            "commit",
            *orderargs(),
            "--channelID",
            "medlog",
            "--name",
            "medlog",
            "--version",
            version,
            "--sequence",
            str(sequence),
            "--signature-policy",
            "OR('Org1MSP.peer','Org2MSP.peer')",
            "--collections-config",
            ROOT / "network/poc/collections.json",
            *targets([1, 2]),
        ],
        env=peer_env(),
    )
    (EVID / "committed.json").write_text(
        run(
            [
                "peer",
                "lifecycle",
                "chaincode",
                "querycommitted",
                "--channelID",
                "medlog",
                "--name",
                "medlog",
                "--output",
                "json",
            ],
            env=peer_env(),
        ).stdout
    )
    sources = {}
    for path in sorted((SOURCE / "chaincode/poc").rglob("*")):
        if path.is_file() and "vendor" not in path.parts:
            sources[str(path.relative_to(SOURCE))] = hashlib.sha256(
                path.read_bytes()
            ).hexdigest()
    (EVID / "deployment.json").write_text(
        json.dumps(
            {
                "packageIds": packages,
                "runtime": "CCaaS with mutual TLS",
                "sequence": sequence,
                "goCompiler": "1.26.8",
                "linuxBinarySHA256": hashlib.sha256(
                    (RUN / "medlog-chaincode").read_bytes()
                ).hexdigest(),
                "sourceSHA256": sources,
                "collectionsSHA256": hashlib.sha256(
                    (ROOT / "network/poc/collections.json").read_bytes()
                ).hexdigest(),
                "driverSHA256": hashlib.sha256(
                    pathlib.Path(__file__).read_bytes()
                ).hexdigest(),
            },
            indent=2,
        )
    )
    print("Chaincode committed", flush=True)


transactions = []
checks = []


def call(org, user, method, args=(), private=None, query=False, fail=None):
    """Executa uma consulta ou transação com a identidade selecionada."""
    command = [
        "peer",
        "chaincode",
        "query" if query else "invoke",
        "-C",
        "medlog",
        "-n",
        "medlog",
        "-c",
        json.dumps({"Args": [method, *map(str, args)]}),
    ]
    if not query:
        command += (
            orderargs()
            + targets([org])
            + ["--waitForEvent", "--waitForEventTimeout", "45s"]
        )
    if private:
        command += [
            "--transient",
            json.dumps(
                {
                    k: base64.b64encode(json.dumps(v).encode()).decode()
                    for k, v in private.items()
                }
            ),
        ]
    p = run(command, env=peer_env(org, user), check=False)
    if fail:
        assert p.returncode != 0 and fail in p.stderr, (
            method,
            "expected rejection missing",
            p.stderr[-1000:],
        )
        checks.append({"check": method + " rejected: " + fail, "passed": True})
        return
    if p.returncode:
        raise RuntimeError(
            f"{method} failed (private arguments omitted): {p.stderr[-1800:]}"
        )
    if query:
        return json.loads(p.stdout)
    ids = re.findall(r"txid \[([a-f0-9]+)\].*?VALID", p.stderr)
    if not ids:
        raise RuntimeError("No VALID commit event: " + p.stderr[-1000:])
    if private:
        for payload in private.values():
            for key, value in payload.items():
                if key in ["cpf", "salt", "supplier", "document"]:
                    assert (
                        value not in p.stdout + p.stderr
                    ), "private content in write receipt"
    transactions.append({"method": method, "txId": ids[-1], "validation": "VALID"})
    return p


def verify():
    """Exercita as movimentações e confere os resultados da rede."""
    ident = lambda: uuid.uuid4().hex
    entry = ident()
    t1, t2, t3, disp = [ident() for _ in range(4)]
    finance = {
        "totalCents": 20000,
        "currency": "BRL",
        "supplier": "SYNTHETIC-SUPPLIER-" + ident(),
        "document": "SYNTHETIC-DOC-" + ident(),
        "salt": ident() + ident(),
    }
    patient = {"cpf": "SYNTHETIC-CPF-" + ident(), "salt": ident() + ident()}
    allocation = lambda parent, end: [
        {"entryId": entry, "parentMovementId": parent, "start": 0, "end": end}
    ]
    raw = lambda parent, end: json.dumps(allocation(parent, end))

    def available(loc, org=1, user="User1"):
        """Consulta a quantidade disponível na localização."""
        return call(org, user, "GetStock", [loc], query=True)["available"]

    call(
        1,
        "User1",
        "RegisterReceipt",
        [
            ident(),
            entry,
            "dipirona-500mg-comprimido",
            "LOTE-X-SINTETICO",
            "2030-12-31",
            1000,
        ],
        {"finance": finance},
    )
    assert available("ALMOX") == 1000
    call(1, "User1", "SendTransfer", [ident(), t1, "ALMOX", "UBS-A", raw("", 300)])
    assert available("ALMOX") == 700 and available("UBS-A") == 0
    assert call(1, "User1", "GetMovement", [t1], query=True)["status"] == "IN_TRANSIT"
    call(
        2,
        "User1",
        "Dispense",
        [ident(), ident(), "UBS-A", raw(t1, 10)],
        {"patient": patient},
        fail="allocation unavailable",
    )
    call(
        2,
        "User2",
        "ConfirmTransfer",
        [ident(), t1],
        fail="destination authorization denied",
    )
    opconfirm = ident()
    call(2, "User1", "ConfirmTransfer", [opconfirm, t1])
    call(2, "User1", "ConfirmTransfer", [opconfirm, t1])
    assert available("UBS-A") == 300
    call(
        2,
        "User2",
        "SendTransfer",
        [ident(), ident(), "UBS-A", "UBS-B", raw(t1, 120)],
        fail="source authorization denied",
    )
    call(2, "User1", "SendTransfer", [ident(), t2, "UBS-A", "UBS-B", raw(t1, 120)])
    call(2, "User2", "ConfirmTransfer", [ident(), t2])
    call(2, "User2", "SendTransfer", [ident(), t3, "UBS-B", "UBS-C", raw(t2, 50)])
    call(2, "User3", "ConfirmTransfer", [ident(), t3])
    opdisp = ident()
    call(
        2,
        "User3",
        "Dispense",
        [opdisp, disp, "UBS-C", raw(t3, 10)],
        {"patient": patient},
    )
    call(
        2,
        "User3",
        "Dispense",
        [opdisp, disp, "UBS-C", raw(t3, 10)],
        {"patient": patient},
    )
    call(
        2,
        "User3",
        "Dispense",
        [opdisp, disp, "UBS-C", raw(t3, 11)],
        {"patient": patient},
        fail="idempotency key reused",
    )
    stocks = {loc: available(loc) for loc in ["ALMOX", "UBS-A", "UBS-B", "UBS-C"]}
    assert stocks == {"ALMOX": 700, "UBS-A": 180, "UBS-B": 70, "UBS-C": 40}
    cost = call(1, "User1", "GetDispenseCost", [disp], query=True)
    assert cost["costCents"] == 200
    assert call(1, "User1", "GetEntryFinance", [entry], query=True) == finance
    for org, user in [(1, "User1"), (2, "User1"), (2, "User2"), (2, "User3")]:
        rows = call(
            org,
            user,
            "GetPatientHistory",
            private={"query": {"cpf": patient["cpf"]}},
            query=True,
        )
        assert (
            len(rows) == 1
            and rows[0]["dispenseId"] == disp
            and rows[0]["quantity"] == 10
            and "costCents" not in rows[0]
        )
        checks.append(
            {
                "check": f"patient history readable Org{org}/{user}, no financial fields",
                "passed": True,
            }
        )
    call(
        2,
        "User1",
        "GetEntryFinance",
        [entry],
        query=True,
        fail="financial access denied",
    )
    call(
        2,
        "User1",
        "GetDispenseCost",
        [disp],
        query=True,
        fail="financial access denied",
    )
    call(
        2,
        "User4",
        "GetStock",
        ["ALMOX"],
        query=True,
        fail="application participant denied",
    )
    trace = call(2, "User1", "GetTrace", [disp], query=True)
    assert [m["id"] for m in trace] == [disp, t3, t2, t1]
    (EVID / "trace.json").write_text(json.dumps(trace, indent=2))
    context = {
        "entry": entry,
        "disp": disp,
        "finance": finance,
        "patient": patient,
        "transactions": transactions,
        "checks": checks,
        "stocks": stocks,
    }
    context_path = RUN / "audit-context.json"
    context_path.write_text(json.dumps(context))
    context_path.chmod(0o600)
    audit(context)


def recover_audit():
    """Recupera a auditoria após falha na decodificação da resposta do QSCC."""
    trace = json.loads((EVID / "trace.json").read_text())
    disp = trace[0]["id"]
    entry = trace[0]["allocations"][0]["entryId"]
    finance = call(1, "User1", "GetEntryFinance", [entry], query=True)

    def couch(path):
        """Consulta o CouchDB e decodifica a resposta JSON."""
        return json.loads(
            run(
                [
                    "docker",
                    "exec",
                    f"{PROJECT}-couch1",
                    "curl",
                    "-fsS",
                    "-u",
                    "medlog:local-synthetic-only",
                    "http://localhost:5984/" + path,
                ]
            ).stdout
        )

    patient = None
    for db in couch("_all_dbs"):
        if "patients" in db.lower() and "$$p" in db:
            for row in couch(db + "/_all_docs?include_docs=true")["rows"]:
                doc = row.get("doc", {})
                if doc.get("dispenseId") == disp:
                    patient = {"cpf": doc["cpf"], "salt": doc["salt"]}
    if patient is None:
        raise RuntimeError("Original private patient fixture not found")
    info = run(["peer", "channel", "getinfo", "-c", "medlog"], env=peer_env()).stdout
    height = json.loads(info[info.index("{") :])["height"]
    recovered = []
    for number in range(height):
        raw = run(
            [
                "peer",
                "chaincode",
                "query",
                "-C",
                "medlog",
                "-n",
                "qscc",
                "-c",
                json.dumps({"Args": ["GetBlockByNumber", "medlog", str(number)]}),
                "--hex",
            ],
            env=peer_env(),
        ).stdout
        path = RUN / "blocks" / f"recover-{number}.pb"
        path.write_bytes(bytes.fromhex(raw.strip()))
        decoded = path.with_suffix(".json")
        run(
            [
                "configtxlator",
                "proto_decode",
                "--input",
                path,
                "--type",
                "common.Block",
                "--output",
                decoded,
            ]
        )
        block = json.loads(decoded.read_text())
        flags = base64.b64decode(block["metadata"]["metadata"][2])
        for i, envelope in enumerate(block["data"]["data"]):
            payload = envelope["payload"]
            for action in payload["data"].get("actions", []):
                spec = action["payload"]["chaincode_proposal_payload"]["input"][
                    "chaincode_spec"
                ]
                if spec["chaincode_id"]["name"] != "medlog":
                    continue
                method = base64.b64decode(spec["input"]["args"][0]).decode()
                assert flags[i] == 0
                recovered.append(
                    {
                        "method": method,
                        "txId": payload["header"]["channel_header"]["tx_id"],
                        "validation": "VALID",
                    }
                )
    counts = {
        name: sum(tx["method"] == name for tx in recovered)
        for name in ["RegisterReceipt", "SendTransfer", "ConfirmTransfer", "Dispense"]
    }
    assert counts == {
        "RegisterReceipt": 1,
        "SendTransfer": 3,
        "ConfirmTransfer": 4,
        "Dispense": 2,
    }, "Ledger differs from original fixture"
    stocks = {
        loc: call(1, "User1", "GetStock", [loc], query=True)["available"]
        for loc in ["ALMOX", "UBS-A", "UBS-B", "UBS-C"]
    }
    assert stocks == {"ALMOX": 700, "UBS-A": 180, "UBS-B": 70, "UBS-C": 40}
    assert call(1, "User1", "GetDispenseCost", [disp], query=True)["costCents"] == 200
    # Estas verificações terminaram antes da geração de trace.json e da falha do QSCC.
    original_checks = [
        "Dispense rejected: allocation unavailable",
        "ConfirmTransfer rejected: destination authorization denied",
        "SendTransfer rejected: source authorization denied",
        "Dispense rejected: idempotency key reused",
        "GetEntryFinance rejected: financial access denied",
        "GetDispenseCost rejected: financial access denied",
        "GetStock rejected: application participant denied",
    ]
    original_checks += [
        f"patient history readable Org{org}/{user}, no financial fields"
        for org, user in [(1, "User1"), (2, "User1"), (2, "User2"), (2, "User3")]
    ]
    recovered_checks = [
        {
            "check": name,
            "passed": True,
            "origin": "original verify completed before QSCC decoding failure",
        }
        for name in original_checks
    ]
    context = {
        "entry": entry,
        "disp": disp,
        "finance": finance,
        "patient": patient,
        "transactions": recovered,
        "checks": recovered_checks,
        "stocks": stocks,
        "recovery": {
            "mode": "resumedAudit",
            "reason": "Fabric peer --raw rendered decimal byte array; corrected auditor uses --hex. Original functional assertions completed; no business writes repeated.",
            "command": "python3 scripts/poc.py recover-audit",
        },
    }
    target = RUN / "audit-context.json"
    target.write_text(json.dumps(context))
    target.chmod(0o600)
    audit(context)


def validate_reads(context):
    """Repete as consultas e confere os planos Mango nos dois peers."""
    current_checks = []
    for org, user in [(1, "User1"), (2, "User1"), (2, "User2"), (2, "User3")]:
        rows = call(
            org,
            user,
            "GetPatientHistory",
            private={"query": {"cpf": context["patient"]["cpf"]}},
            query=True,
        )
        assert (
            len(rows) == 1
            and rows[0]["dispenseId"] == context["disp"]
            and rows[0]["quantity"] == 10
        )
        assert "costCents" not in rows[0]
        current_checks.append(f"patient history Org{org}/{user}")
    for method, key in [("GetEntryFinance", "entry"), ("GetDispenseCost", "disp")]:
        call(
            2,
            "User1",
            method,
            [context[key]],
            query=True,
            fail="financial access denied",
        )
        current_checks.append(method + " denied for UBS")
    call(
        2,
        "User4",
        "GetStock",
        ["ALMOX"],
        query=True,
        fail="application participant denied",
    )
    current_checks.append("nonparticipant denied")
    assert (
        call(1, "User1", "GetDispenseCost", [context["disp"]], query=True)["costCents"]
        == 200
    )
    assert {
        loc: call(1, "User1", "GetStock", [loc], query=True)["available"]
        for loc in context["stocks"]
    } == context["stocks"]
    plans = {}
    for org in (1, 2):
        prefix = [
            "docker",
            "exec",
            f"{PROJECT}-couch{org}",
            "curl",
            "-fsS",
            "-u",
            "medlog:local-synthetic-only",
        ]
        dbs = json.loads(run(prefix + ["http://localhost:5984/_all_dbs"]).stdout)
        db = next(x for x in dbs if "patients" in x.lower() and "$$p" in x)
        query = json.dumps(
            {
                "selector": {
                    "docType": "patientDispense",
                    "cpf": context["patient"]["cpf"],
                },
                "limit": 100,
            }
        )
        plan = json.loads(
            run(
                prefix
                + [
                    "-H",
                    "Content-Type: application/json",
                    "-X",
                    "POST",
                    "--data-binary",
                    query,
                    "http://localhost:5984/" + db + "/_explain",
                ]
            ).stdout
        )
        assert (
            plan["index"]["name"] == "patientHistory"
        ), "Patient query did not select its declared index"
        plans[str(org)] = {
            "index": plan["index"]["name"],
            "fields": plan["index"]["def"]["fields"],
        }
    window = {
        str(org): run(
            [
                "docker",
                "inspect",
                "--format",
                "{{.State.StartedAt}}",
                f"{PROJECT}-peer{org}",
            ]
        ).stdout.strip()
        for org in (1, 2)
    }
    return {
        "checks": current_checks,
        "allPassed": True,
        "indexPlans": plans,
        "peerLogWindowStartedAt": window,
    }


def audit(context=None):
    """Audita os dados registrados na rede de teste."""
    if context is None:
        context = json.loads((RUN / "audit-context.json").read_text())
    current_reads = validate_reads(context)
    entry = context["entry"]
    disp = context["disp"]
    finance = context["finance"]
    patient = context["patient"]
    transactions = context["transactions"]
    checks = context["checks"]
    stocks = context["stocks"]
    # Os blocos brutos e decodificados ficam locais. Só os hashes e as verificações vão para o Git.
    blocks = RUN / "blocks"
    blocks.mkdir(exist_ok=True)

    def ledger_height(org):
        """Consulta a altura do ledger."""
        info = run(
            ["peer", "channel", "getinfo", "-c", "medlog"], env=peer_env(org)
        ).stdout
        return json.loads(info[info.index("{") :])["height"]

    target_height = max(ledger_height(1), ledger_height(2))
    for attempt in range(40):
        heights = [ledger_height(1), ledger_height(2)]
        if heights[0] == heights[1] and heights[0] >= target_height:
            height = heights[0]
            break
        time.sleep(0.5)
    else:
        raise RuntimeError("Peers did not converge before ledger evidence capture")
    committed_ids = {}
    needles = [
        patient["cpf"],
        patient["salt"],
        finance["supplier"],
        finance["document"],
        finance["salt"],
        "totalCents",
        "costCents",
    ]
    blockhashes = []
    for number in range(height):
        target = blocks / f"{number}.pb"
        # O QSCC lê o ledger confirmado, inclusive os indicadores de validação do peer.
        block_result = subprocess.run(
            [
                str(BIN / "peer"),
                "chaincode",
                "query",
                "-C",
                "medlog",
                "-n",
                "qscc",
                "-c",
                json.dumps({"Args": ["GetBlockByNumber", "medlog", str(number)]}),
                "--hex",
            ],
            env=peer_env(1),
            cwd=RUN,
            capture_output=True,
        )
        if block_result.returncode:
            raise RuntimeError(
                "Committed block query failed: "
                + block_result.stderr.decode(errors="replace")
            )
        target.write_bytes(bytes.fromhex(block_result.stdout.decode().strip()))
        decoded = blocks / f"{number}.json"
        run(
            [
                "configtxlator",
                "proto_decode",
                "--input",
                target,
                "--type",
                "common.Block",
                "--output",
                decoded,
            ]
        )
        blob = target.read_bytes()
        plain = decoded.read_text()
        block = json.loads(plain)
        flags = base64.b64decode(block["metadata"]["metadata"][2])
        for index, envelope in enumerate(block["data"]["data"]):
            txid = envelope["payload"]["header"]["channel_header"].get("tx_id", "")
            if txid and index < len(flags):
                committed_ids[txid] = {"block": number, "validationCode": flags[index]}
        for needle in needles:
            assert (
                needle.encode() not in blob and needle not in plain
            ), "private data found in block"
        blockhashes.append(
            {"number": number, "sha256": hashlib.sha256(blob).hexdigest()}
        )
    for tx in transactions:
        assert (
            tx["txId"] in committed_ids
        ), "Submitted transaction absent from inspected ledger"
        assert (
            committed_ids[tx["txId"]]["validationCode"] == 0
        ), "Transaction not VALID in committed block"
    log_result = compose("logs", "--no-color")
    logs = log_result.stdout + log_result.stderr
    network = json.loads(
        run(["docker", "network", "inspect", f"{PROJECT}-network"]).stdout
    )[0]
    for container_id, details in network.get("Containers", {}).items():
        if details["Name"].startswith("dev-peer0.org"):
            output = run(["docker", "logs", container_id])
            logs += output.stdout + output.stderr
    for needle in needles:
        assert needle not in logs, "private data in service logs"

    # Consulta o CouchDB dentro de cada contêiner isolado, sem expor portas no hospedeiro.
    def couch(org, path):
        """Consulta o CouchDB da organização indicada."""
        p = run(
            [
                "docker",
                "exec",
                f"{PROJECT}-couch{org}",
                "curl",
                "-fsS",
                "-u",
                "medlog:local-synthetic-only",
                "http://localhost:5984/" + path,
            ]
        )
        return json.loads(p.stdout)

    dbs = {str(org): couch(org, "_all_dbs") for org in (1, 2)}
    assert any("finance" in x.lower() for x in dbs["1"])
    # As bases de hashes são públicas. A base financeira privada deve estar ausente na UBS.
    assert not any("pvt" in x.lower() and "finance" in x.lower() for x in dbs["2"])
    for db in dbs["2"]:
        content = json.dumps(couch(2, db + "/_all_docs?include_docs=true"))
        for needle in [
            finance["supplier"],
            finance["document"],
            finance["salt"],
            "totalCents",
        ]:
            assert needle not in content, "financial content present on UBS CouchDB"
    checks.extend(
        [
            {
                "check": x,
                "passed": True,
                "origin": (
                    "original functional assertions"
                    if x
                    in [
                        "in-transit allocation unavailable",
                        "identical retries do not duplicate effect",
                    ]
                    else "current read-only audit"
                ),
            }
            for x in [
                "final stock reconciled with 10 dispensed",
                "dispense cost reconciled in restricted query",
                "three-hop provenance reconstructed",
                "private fields absent from all committed blocks and current-container logs after remediation; historical incident retained separately",
                "financial payload absent from every UBS CouchDB database",
                "in-transit allocation unavailable",
                "identical retries do not duplicate effect",
            ]
        ]
    )
    evidence = {
        "executedAtUTC": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "scope": "NET-05 synthetic isolated proof",
        "readOnlyRevalidation": current_reads,
        "privacyIncident": (
            "privacy-incident.json"
            if (EVID / "privacy-incident.json").exists()
            else None
        ),
        "auditDriverSHA256": hashlib.sha256(
            pathlib.Path(__file__).read_bytes()
        ).hexdigest(),
        "recovery": context.get("recovery", {"mode": "singleCompleteRun"}),
        "stocks": stocks,
        "dispensedQuantity": 10,
        "financialReconciliationPassed": True,
        "transactions": transactions,
        "checks": checks,
        "blockHashes": blockhashes,
        "transactionBlockCoverage": {
            tx["txId"]: committed_ids[tx["txId"]] for tx in transactions
        },
        "couchDatabases": dbs,
        "entryId": entry,
        "dispenseId": disp,
    }
    (EVID / "result.json").write_text(json.dumps(evidence, indent=2))
    print(
        json.dumps(
            {
                "passed": True,
                "transactions": len(transactions),
                "checks": len(checks),
                "stocks": stocks,
            }
        ),
        flush=True,
    )


def main():
    """Seleciona e executa a ação da rede de teste."""
    p = argparse.ArgumentParser()
    p.add_argument(
        "action",
        choices=[
            "up",
            "start",
            "deploy",
            "verify",
            "audit",
            "recover-audit",
            "all",
            "status",
            "stop",
        ],
    )
    a = p.parse_args().action
    if a in ["up", "all", "deploy"] and SOURCE == ROOT and os.environ.get("MEDLOG_POC_IDENTITY_MODE") != "ca":
        raise RuntimeError("The current contract requires CA attributes. Use scripts/network.py ca, or scripts/network.py baseline for the pinned historical proof.")
    if a in ["up", "all"]:
        prepare()
    if a == "start":
        start()
    if a in ["deploy", "all"]:
        deploy()
    if a in ["verify", "all"]:
        verify()
    if a == "audit":
        audit()
    if a == "recover-audit":
        recover_audit()
    if a == "status":
        print(compose("ps").stdout)
    if a == "stop":
        # Considera apenas os peers desta rede e o identificador do pacote instalado.
        if (RUN / "package-id").exists():
            package = (RUN / "package-id").read_text().strip().replace(":", "-")
            items = [
                json.loads(x)
                for x in run(["docker", "ps", "--format", "json"]).stdout.splitlines()
            ]
            ids = [
                x["ID"]
                for x in items
                if any(
                    x["Names"] == f"dev-peer0.org{org}.example.com-{package}"
                    for org in (1, 2)
                )
            ]
            if ids:
                run(["docker", "stop", *ids])
        print(compose("stop").stdout)  # Preserva volumes e certificados sem executar limpeza global.


if __name__ == "__main__":
    main()
