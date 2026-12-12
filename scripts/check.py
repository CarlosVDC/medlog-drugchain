#!/usr/bin/env python3
"""Verifica o código local sem alterar a rede."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import py_compile
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]


def main():
    """Executa as verificações locais do projeto."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--format', action='store_true', help='Apply gofmt to Go sources before checking; no TypeScript formatter is configured')
    parser.add_argument('--evidence', type=Path, default=ROOT / 'evidencias/quality/local-checks.json')
    args = parser.parse_args()
    pins = dict(line.split('=', 1) for line in (ROOT / 'network/versions.env').read_text().splitlines() if line and not line.startswith('#'))
    go = ROOT / '.local/toolchains/go/bin/go'
    gofmt = go.with_name('gofmt')
    npm = ROOT / '.local/npm/node_modules/npm/bin/npm-cli.js'
    if not all(path.is_file() for path in [go, gofmt, npm]):
        raise RuntimeError('Prepare Go and npm as described in README.md before running checks')
    output = ROOT / '.local/checks'
    output.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.update({'PATH': str(go.parent) + os.pathsep + env.get('PATH', ''), 'GOCACHE': '/tmp/medlog-go-cache', 'GOPATH': '/tmp/medlog-go-path', 'GOTOOLCHAIN': 'local'})
    checks = []

    def run(name, command, cwd=ROOT):
        """Executa uma verificação e captura o diagnóstico."""
        print(name, flush=True)
        result = subprocess.run([str(arg) for arg in command], cwd=cwd, env=env, capture_output=True, text=True)
        checks.append({'name': name, 'exitCode': result.returncode, 'passed': result.returncode == 0})
        if result.returncode:
            print(result.stdout, end='')
            print(result.stderr, end='', file=sys.stderr)
            raise RuntimeError(name + ' failed')
        return result.stdout.strip()

    versions = {'python': sys.version.split()[0], 'go': run('go version', [go, 'version']), 'node': run('node version', ['node', '--version']), 'npm': run('npm version', ['node', npm, '--version'])}
    if f'go{pins["GO_VERSION"]} ' not in versions['go'] or versions['node'] != 'v' + pins['NODE_VERSION'] or versions['npm'] != pins['NPM_VERSION']:
        raise RuntimeError('Installed Go/Node/npm versions differ from network/versions.env')
    go_files = sorted((ROOT / 'chaincode/poc').glob('*.go'))
    if args.format:
        run('gofmt apply', [gofmt, '-w', *go_files])
    formatting = run('gofmt check', [gofmt, '-l', *go_files])
    if formatting:
        raise RuntimeError('Go formatting differs; run python3 scripts/check.py --format')
    run('go vet', [go, 'vet', './...'], ROOT / 'chaincode/poc')
    run('go test', [go, 'test', './...'], ROOT / 'chaincode/poc')
    run('go build', [go, 'build', '-o', output / 'medlog-poc', '.'], ROOT / 'chaincode/poc')
    run('TypeScript check', ['node', npm, 'run', 'check'], ROOT / 'api')
    run('API build and HTTP/service tests', ['node', npm, 'test'], ROOT / 'api')
    frontend_scripts = sorted((ROOT / 'frontend').rglob('*.js')) + sorted((ROOT / 'frontend').rglob('*.mjs'))
    for source in frontend_scripts:
        run('JavaScript syntax: ' + str(source.relative_to(ROOT)), ['node', '--check', source])
    python_files = sorted((ROOT / 'scripts').glob('*.py'))
    for source in python_files:
        py_compile.compile(str(source), cfile=str(output / (source.stem + '.pyc')), doraise=True)
    checks.append({'name': 'Python syntax compilation', 'files': len(python_files), 'passed': True})
    frontend_assets = [source for source in [ROOT / 'frontend/index.html', ROOT / 'frontend/styles.css'] if source.is_file()]
    sources = go_files + python_files + sorted((ROOT / 'api/src').glob('*.ts')) + sorted((ROOT / 'api/test').glob('*.ts')) + sorted((ROOT / 'api/test').glob('*.mjs')) + sorted((ROOT / 'api/scripts').glob('*.mjs')) + frontend_scripts + frontend_assets + [ROOT / 'api/package.json', ROOT / 'api/package-lock.json', ROOT / 'api/tsconfig.json', ROOT / 'api/openapi.json', ROOT / 'chaincode/poc/go.mod', ROOT / 'chaincode/poc/go.sum']
    evidence = {'schemaVersion': 1, 'executedAtUTC': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'passed': True, 'baseCommit': run('Git base revision', ['git', 'rev-parse', 'HEAD']), 'versions': versions, 'checks': checks, 'sourceSHA256': {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in sources}, 'scope': 'Local formatting/static checks/build/unit and HTTP service/BFF tests, plus frontend JS/MJS syntax. Go formatting only; TypeScript compiler, no dedicated TS/JS formatter/linter. HTML/CSS hashes identify assets; browser QA, Fabric E2E and experiments are separate evidence.'}
    args.evidence.parent.mkdir(parents=True, exist_ok=True)
    args.evidence.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + '\n')
    print('All local checks passed. Evidence: ' + str(args.evidence), flush=True)


if __name__ == '__main__':
    main()
