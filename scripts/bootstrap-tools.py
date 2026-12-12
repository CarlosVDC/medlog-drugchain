#!/usr/bin/env python3
"""Prepara as ferramentas nas versões fixadas para macOS ARM64."""
import hashlib
import json
import pathlib
import platform
import subprocess
import sys
import tarfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
LOCAL = ROOT / '.local'
EVIDENCE = ROOT / 'network/ferramentas'


def digest(path):
    """Calcula o resumo do arquivo em blocos."""
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def obtain(url, archive, expected_hash):
    """Obtém o arquivo e confere seu hash antes do uso."""
    if not archive.exists():
        partial = archive.with_suffix(archive.suffix + '.partial')
        subprocess.run([
            'curl', '--fail', '--show-error', '--location', '--retry', '2',
            '--connect-timeout', '20', '--max-time', '300',
            '--output', str(partial), url,
        ], check=True)
        if digest(partial) != expected_hash:
            raise RuntimeError(f'Checksum mismatch: {partial}. Nothing extracted.')
        partial.replace(archive)
    if digest(archive) != expected_hash:
        raise RuntimeError(f'Checksum mismatch: {archive}. Nothing extracted.')
    print(f'Verified SHA256: {archive.name}', flush=True)


def main():
    """Prepara as ferramentas necessárias para executar o projeto."""
    if sys.version_info < (3, 12):
        raise RuntimeError('Python >=3.12 is required for safe tar extraction.')
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise RuntimeError('These fixed artifacts target Darwin ARM64 only.')
    pins = dict(line.split('=', 1) for line in (ROOT / 'network/versions.env').read_text().splitlines()
                if line and not line.startswith('#'))
    go = json.loads((EVIDENCE / 'go-download.json').read_text())
    fabric = json.loads((EVIDENCE / 'fabric-download.json').read_text())
    assert go['version'] == 'go' + pins['GO_VERSION']
    assert fabric['name'] == f"hyperledger-fabric-darwin-arm64-{pins['FABRIC_VERSION']}.tar.gz"
    assert fabric['sample_commit'] == pins['FABRIC_SAMPLES_COMMIT']
    downloads = LOCAL / 'downloads'
    downloads.mkdir(parents=True, exist_ok=True)
    toolchains = LOCAL / 'toolchains'
    toolchains.mkdir(exist_ok=True)
    upstream = LOCAL / 'upstream'
    upstream.mkdir(exist_ok=True)
    cases = [
        ('https://go.dev/dl/' + go['filename'], downloads / go['filename'], go['sha256'],
         toolchains, toolchains / 'go/bin/go'),
        (fabric['url'], downloads / fabric['name'], fabric['sha256'],
         toolchains / ('fabric-' + pins['FABRIC_VERSION']),
         toolchains / ('fabric-' + pins['FABRIC_VERSION']) / 'bin/peer'),
        ('https://codeload.github.com/hyperledger/fabric-samples/tar.gz/' + fabric['sample_commit'],
         downloads / 'fabric-samples.tar.gz', fabric['sample_sha256'], upstream,
         upstream / ('fabric-samples-' + fabric['sample_commit'])),
    ]
    for url, archive, sha, destination, marker in cases:
        obtain(url, archive, sha)
        if marker.exists():
            print(f'Preserved existing installation: {marker}', flush=True)
            continue
        destination.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive) as source:
            source.extractall(destination, filter='data')
    checks = [
        (toolchains / 'go/bin/go',
         f"go version go{pins['GO_VERSION']} darwin/arm64"),
        (toolchains / ('fabric-' + pins['FABRIC_VERSION']) / 'bin/peer',
         f"Version: v{pins['FABRIC_VERSION']}"),
    ]
    for binary, expected in checks:
        output = subprocess.run([str(binary), 'version'], check=True,
                                capture_output=True, text=True).stdout
        lines = {line.strip() for line in output.splitlines()}
        if expected not in lines:
            raise RuntimeError(f'Installed version differs from pin: {binary}; '
                               f'expected {expected!r}. Existing installation preserved.')
        if binary.name == 'peer' and 'OS/Arch: darwin/arm64' not in lines:
            raise RuntimeError(f'Unexpected architecture: {binary}. Existing installation preserved.')
        print(output, end='' if output.endswith('\n') else '\n')
    print('Tools prepared. Docker startup and POC are separate commands.')


if __name__ == '__main__':
    main()
