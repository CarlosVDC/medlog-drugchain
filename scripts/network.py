#!/usr/bin/env python3
"""Gerencia os perfis locais da rede Fabric."""
import argparse
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASELINE_COMMIT = "59cd89e"
# Runtime privado da rede CA (chaves, MSP, bancos das CAs, config/tokens da API).
# Fica fora do /tmp porque o macOS limpa o /tmp periodicamente e isso destrói a rede.
CA_RUNTIME = pathlib.Path(os.environ.get("MEDLOG_RUNTIME_DIR") or pathlib.Path.home() / "medlog-runtime" / "ca").expanduser()
PROFILES = {
    "baseline": {"runtime": "/tmp/medlog-poc-clean-runtime", "project": "medlog-poc-clean", "offset": "10000", "evidence": "poc-clean"},
    "ca": {"runtime": str(CA_RUNTIME), "project": "medlog-ca", "offset": "20000", "evidence": "ca"},
}


def baseline_source():
    """Prepara uma cópia limpa dos fontes de referência."""
    destination = pathlib.Path("/tmp/medlog-poc-clean-source")
    files = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", BASELINE_COMMIT, "chaincode/poc"], cwd=ROOT, text=True).splitlines()
    if not files:
        raise RuntimeError("Historical baseline commit unavailable")
    if destination.exists():
        for filename in files:
            expected = subprocess.check_output(["git", "show", f"{BASELINE_COMMIT}:{filename}"], cwd=ROOT)
            target = destination / filename
            if not target.is_file() or target.read_bytes() != expected:
                raise RuntimeError("Historical source snapshot differs from its Git commit; inspect without resetting it")
        expected_names = set(files)
        for target in (destination / "chaincode/poc").rglob("*"):
            if target.is_file() and "vendor" not in target.parts and str(target.relative_to(destination)) not in expected_names:
                raise RuntimeError("Unexpected file in historical source snapshot")
        return destination
    destination.mkdir(mode=0o700)
    for filename in files:
        target = destination / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(subprocess.check_output(["git", "show", f"{BASELINE_COMMIT}:{filename}"], cwd=ROOT))
    return destination


def main():
    """Interpreta a ação solicitada e controla a rede de teste."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", choices=PROFILES)
    parser.add_argument("action", choices=["up", "start", "deploy", "verify", "audit", "all", "status", "stop"])
    args = parser.parse_args()
    if args.profile == "ca" and args.action in ["verify", "audit", "all"]:
        parser.error("The CA profile uses API integration tests, not the historical fixture. Use up, deploy, start, status or stop.")
    profile = PROFILES[args.profile]
    if args.profile == "ca":
        CA_RUNTIME.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = os.environ.copy()
    env.update({"MEDLOG_POC_RUNTIME": profile["runtime"], "MEDLOG_POC_PROJECT": profile["project"], "MEDLOG_POC_PORT_OFFSET": profile["offset"], "MEDLOG_POC_EVIDENCE": os.environ.get("MEDLOG_NETWORK_EVIDENCE") or str(ROOT / "evidencias" / profile["evidence"]), "MEDLOG_POC_SOURCE_ROOT": str(ROOT)})
    if args.profile == "baseline":
        env.pop("MEDLOG_POC_IDENTITY_MODE", None)
        env["MEDLOG_POC_SOURCE_ROOT"] = str(baseline_source())
    else:
        env["MEDLOG_POC_IDENTITY_MODE"] = "ca"
    result = subprocess.run([sys.executable, ROOT / "scripts/poc.py", args.action], env=env, cwd=ROOT)
    raise SystemExit(result.returncode)


if __name__ == "__main__":
    main()
