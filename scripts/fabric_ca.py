"""Prepara a autoridade certificadora e as identidades da rede.

Os atributos usam :ecert conforme o guia oficial do Fabric CA.
https://hyperledger-fabric-ca.readthedocs.io/en/latest/users-guide.html#attribute-based-access-control
As evidências omitem as credenciais.
"""
import hashlib
import json
import pathlib
import secrets
import shutil
import subprocess
import time

CAPABILITIES = ["canPurchase", "canApprove", "canStock", "canDispense", "canFinanceRead", "canAudit", "canManageCatalog"]
OPERATORS = [
    (1, "User1", "almox-admin", "ALMOX", ["canManageCatalog", "canAudit"], True),
    (1, "User2", "almox-finance", "ALMOX", ["canPurchase", "canApprove", "canFinanceRead"], True),
    (1, "User3", "almox-stock", "ALMOX", ["canStock"], True),
    (2, "User1", "ubs-a", "UBS-A", ["canStock", "canDispense"], True),
    (2, "User2", "ubs-b", "UBS-B", ["canStock", "canDispense"], True),
    (2, "User3", "ubs-c", "UBS-C", ["canStock", "canDispense"], True),
    (2, "User4", "outsider", "", [], True),
    (2, "User5", "network-reader", "UBS-A", ["canAudit"], True),
    (2, "User6", "inactive", "UBS-A", ["canStock"], False),
]


def prepare_identities(runtime, project, offset, env, evidence):
    """Cria três raízes certificadoras locais independentes e emite as credenciais MSP e TLS."""
    def execute(args, check=True):
        """Executa o comando de administração da autoridade certificadora."""
        p = subprocess.run([str(x) for x in args], env=env, cwd=runtime, capture_output=True, text=True)
        if check and p.returncode:
            # Os diagnósticos ficam locais porque a saída de erro pode conter URLs e segredos de inscrição.
            error = runtime / "ca-bootstrap-error.log"
            error.write_text(p.stderr)
            error.chmod(0o600)
            raise RuntimeError(f"CA bootstrap command failed; restricted diagnostics: {error}")
        return p

    ca_base = runtime / "organizations/fabric-ca"
    ca_base.mkdir(parents=True, mode=0o700)
    creds = {}
    services = {}
    for index, name in enumerate(["org1", "org2", "orderer"]):
        home = ca_base / name
        home.mkdir(mode=0o700)
        secret = secrets.token_hex(24)
        creds[name] = {"admin": secret}
        server_config = {
            "version": "1.5.22", "port": 7054,
            "tls": {"enabled": True}, "ca": {"name": f"ca-{name}"},
            "csr": {"cn": f"ca-{name}", "hosts": ["localhost", f"ca-{name}"]},
            "registry": {"maxenrollments": -1, "identities": [{
                "name": "admin", "pass": secret, "type": "client", "affiliation": "",
                "attrs": {"hf.Registrar.Roles": "*", "hf.Registrar.DelegateRoles": "*", "hf.Registrar.Attributes": "*", "hf.Revoker": True, "hf.GenCRL": True, "hf.AffiliationMgr": True, "hf.IntermediateCA": True},
            }]},
            "db": {"type": "sqlite3", "datasource": "fabric-ca-server.db"},
            # Sem os perfis explícitos do Fabric CA, o uso das chaves fica restrito a CertSign e CRLSign.
            # Nesse caso, clientes OpenSSL como o gRPC da API recusam o certificado TLS do servidor.
            "signing": {
                "default": {"usage": ["digital signature"], "expiry": "8760h"},
                "profiles": {
                    "ca": {"usage": ["cert sign", "crl sign"], "expiry": "43800h", "caconstraint": {"isca": True, "maxpathlen": 0}},
                    "tls": {"usage": ["signing", "key encipherment", "server auth", "client auth", "key agreement"], "expiry": "8760h"},
                },
            },
        }
        config = home / "fabric-ca-server-config.yaml"
        # O Viper aceita JSON como YAML. O registro na configuração evita expor o segredo pela opção -b.
        config.write_text(json.dumps(server_config, indent=2))
        config.chmod(0o600)
        services[f"ca-{name}"] = {
            "image": "hyperledger/fabric-ca:1.5.22",
            "container_name": f"{project}-ca-{name}",
            "environment": {
                "FABRIC_CA_HOME": "/etc/hyperledger/fabric-ca-server",
                "FABRIC_CA_SERVER_CA_NAME": f"ca-{name}",
                "FABRIC_CA_SERVER_TLS_ENABLED": "true",
                "FABRIC_CA_SERVER_PORT": "7054",
                "FABRIC_CA_SERVER_CSR_HOSTS": f"localhost,ca-{name}",
            },
            "command": ["fabric-ca-server", "start"],
            "ports": [f"127.0.0.1:{7054 + index * 1000 + offset}:7054"],
            "volumes": [f"{home}:/etc/hyperledger/fabric-ca-server", f"{runtime}:/work"],
            "networks": ["medlog"],
        }
    manifest = {"services": services, "networks": {"medlog": {"name": f"{project}-network"}}}
    compose = runtime / "ca-compose.json"
    compose.write_text(json.dumps(manifest, indent=2))
    compose.chmod(0o600)
    execute(["docker", "compose", "-p", project, "-f", compose, "up", "-d"])

    def client(name, args, home=None, check=True):
        """Chama o cliente da autoridade certificadora."""
        home = home or runtime / "ca-admins" / name
        inside = lambda p: "/work/" + str(p.relative_to(runtime))
        return execute([
            "docker", "exec", "-e", "FABRIC_CA_CLIENT_HOME=" + inside(home),
            f"{project}-ca-{name}", "fabric-ca-client", *args,
            "--caname", f"ca-{name}", "--tls.certfiles", f"/work/organizations/fabric-ca/{name}/ca-cert.pem",
        ], check=check)

    def enroll(name, ident, destination, kind=None, hosts=None):
        """Obtém o certificado da identidade registrada."""
        args = ["enroll", "-u", f"https://{ident}:{creds[name][ident]}@localhost:7054", "-M", "/work/" + str(destination.relative_to(runtime))]
        if kind:
            args += ["--enrollment.profile", kind]
        for host in hosts or []:
            args += ["--csr.hosts", host]
        client(name, args)

    def register(name, ident, kind, attrs=None):
        """Registra a identidade e seus atributos na autoridade certificadora."""
        creds[name][ident] = secrets.token_hex(24)
        args = ["register", "-u", "https://localhost:7054", "--id.name", ident, "--id.secret", creds[name][ident], "--id.type", kind]
        if attrs:
            args += ["--id.attrs", ",".join(f"{key}={value}:ecert" for key, value in attrs.items())]
        client(name, args)

    def ou_config(msp):
        """Gera a configuração das unidades organizacionais."""
        cert = next((msp / "cacerts").glob("*"))
        text = "NodeOUs:\n  Enable: true\n"
        for role in ["Client", "Peer", "Admin", "Orderer"]:
            text += f"  {role}OUIdentifier:\n    Certificate: cacerts/{cert.name}\n    OrganizationalUnitIdentifier: {role.lower()}\n"
        (msp / "config.yaml").write_text(text)

    def tls_files(folder):
        """Prepara os certificados e as chaves de transporte."""
        for subdir, filename in [("tlscacerts", "ca.crt"), ("signcerts", "server.crt"), ("keystore", "server.key")]:
            shutil.copyfile(next((folder / subdir).glob("*")), folder / filename)
        (folder / "server.key").chmod(0o600)

    identities = []
    certificates = []
    for name in ["org1", "org2", "orderer"]:
        print("Enrolling identities from", name, flush=True)
        for attempt in range(60):
            if (ca_base / name / "ca-cert.pem").exists():
                p = client(name, ["enroll", "-u", f"https://admin:{creds[name]['admin']}@localhost:7054"], check=False)
                if p.returncode == 0:
                    break
            time.sleep(0.5)
        else:
            raise RuntimeError(f"CA {name} did not become ready")
        is_orderer = name == "orderer"
        domain = "example.com" if is_orderer else f"{name}.example.com"
        base = runtime / "organizations" / ("ordererOrganizations" if is_orderer else "peerOrganizations") / domain
        base.mkdir(parents=True)
        # O MSP da organização contém apenas as raízes públicas e a configuração de NodeOU.
        msp = base / "msp"
        (msp / "cacerts").mkdir(parents=True)
        (msp / "tlscacerts").mkdir()
        shutil.copyfile(ca_base / name / "ca-cert.pem", msp / "cacerts/ca-cert.pem")
        shutil.copyfile(ca_base / name / "ca-cert.pem", msp / "tlscacerts/ca.crt")
        ou_config(msp)
        host = "orderer.example.com" if is_orderer else f"peer0.{domain}"
        node = base / ("orderers" if is_orderer else "peers") / host
        register(name, "node", "orderer" if is_orderer else "peer")
        enroll(name, "node", node / "msp")
        ou_config(node / "msp")
        enroll(name, "node", node / "tls", "tls", [host, "localhost"])
        tls_files(node / "tls")
        register(name, "orgadmin", "admin")
        admin = base / "users" / f"Admin@{domain}" / "msp"
        enroll(name, "orgadmin", admin)
        ou_config(admin)
        if is_orderer:
            continue
        org = int(name[-1])
        cc = runtime / f"ccaas-org{org}"
        cc.mkdir(mode=0o700)
        register(name, "chaincode", "client")
        enroll(name, "chaincode", cc, "tls", [f"medlog-chaincode{org}"])
        tls_files(cc)
        for operator_org, user, ident, location, capabilities, active in OPERATORS:
            if operator_org != org:
                continue
            attrs = {} if ident == "outsider" else {
                "medlog.active": str(active).lower(), "medlog.participant": "true", "medlog.location": location,
                **{"medlog." + key: str(key in capabilities).lower() for key in CAPABILITIES},
            }
            register(name, ident, "client", attrs)
            destination = base / "users" / f"{user}@{domain}" / "msp"
            enroll(name, ident, destination)
            ou_config(destination)
            cert = next((destination / "signcerts").glob("*"))
            key = next((destination / "keystore").glob("*"))
            key.chmod(0o600)
            identities.append({"id": ident, "mspId": f"Org{org}MSP", "certificatePath": str(cert), "privateKeyPath": str(key), "tlsCertificatePath": str(node / "tls/ca.crt"), "peerEndpoint": f"localhost:{(7051 if org==1 else 9051) + offset}", "peerHostAlias": host})
            decoded = execute(["openssl", "x509", "-in", cert, "-text", "-noout"]).stdout
            for key_name, value in attrs.items():
                assert f'"{key_name}":"{value}"' in decoded, f"Missing signed attribute {key_name}"
            certificates.append({"id": ident, "mspId": f"Org{org}MSP", "signedAttributes": attrs, "certificateSHA256": hashlib.sha256(cert.read_bytes()).hexdigest()})
    # Após a emissão das credenciais, remova a montagem temporária do cliente antes de iniciar a rede.
    for service in services.values():
        service["volumes"] = [volume for volume in service["volumes"] if not volume.endswith(":/work")]
    compose.write_text(json.dumps(manifest, indent=2))
    compose.chmod(0o600)
    execute(["docker", "compose", "-p", project, "-f", compose, "up", "-d"])
    target = runtime / "gateway-identities.json"
    target.write_text(json.dumps({"channelName": "medlog", "chaincodeName": "medlog", "identities": identities}, indent=2))
    target.chmod(0o600)
    private = runtime / "ca-enrollment-secrets.json"
    private.write_text(json.dumps(creds))
    private.chmod(0o600)
    (evidence / "identities.json").write_text(json.dumps({"caVersion": "1.5.22", "identities": certificates, "tlsVerified": True, "operatorSigningModel": "Fabric CA enrollment certificates; private keys server-side in local restricted runtime"}, indent=2))
    print("Signed operator identities exported; no secrets emitted", flush=True)
