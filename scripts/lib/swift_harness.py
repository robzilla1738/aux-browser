#!/usr/bin/env python3
"""Build a test harness with swiftc once per input, not once per test run.

    python3 scripts/lib/swift_harness.py <name> [swiftc flags and sources...]

Prints the path of a cached executable. The cache key is the sha256 of the harness name, every
argument, the bytes of every argument that names a file, `swiftc --version` and the SDK version, so
any change to a source, a flag or the toolchain builds again. Builds take no lock: each one writes a
temporary file in its own key folder and renames it into place, so parallel tests that ask for the
same harness at most build it twice. Python tests import build().

The cache lives in ~/Library/Caches/aux-repo-tests/swift-harness (AUX_TEST_CACHE overrides the
parent folder), never under Aux's own state. Delete the folder to start over.
"""
import hashlib
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_TOOLCHAIN = None


def cache_root() -> Path:
    base = os.environ.get('AUX_TEST_CACHE') or Path.home() / 'Library/Caches/aux-repo-tests'
    return Path(base) / 'swift-harness'


def toolchain() -> str:
    global _TOOLCHAIN
    if _TOOLCHAIN is None:
        version = subprocess.run(['xcrun', 'swiftc', '--version'], capture_output=True, text=True, check=True)
        sdk = subprocess.run(['xcrun', '--sdk', 'macosx', '--show-sdk-version'], capture_output=True, text=True, check=True)
        _TOOLCHAIN = version.stdout + version.stderr + sdk.stdout
    return _TOOLCHAIN


def key(name: str, arguments: list) -> str:
    digest = hashlib.sha256(f'{name}\0{toolchain()}'.encode())
    for argument in map(str, arguments):
        digest.update(f'\0{argument}'.encode())
        path = Path(argument)
        if path.is_file():
            digest.update(b'\0' + hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def build(name: str, arguments: list) -> Path:
    """The executable `xcrun swiftc <arguments> -o <it>` makes, built only if this input is new."""
    folder = cache_root() / key(name, arguments)
    binary = folder / name
    if binary.is_file():
        return binary
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder) as scratch:
        output = Path(scratch, name)
        built = subprocess.run(['xcrun', 'swiftc', *map(str, arguments),
                                '-module-cache-path', str(cache_root() / 'module-cache'), '-o', str(output)],
                               capture_output=True, text=True)
        if built.returncode:
            raise SystemExit(f'swiftc failed for {name} ({built.returncode}):\n{built.stderr[-4000:]}')
        output.replace(binary)
    return binary


if __name__ == '__main__':
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    print(build(sys.argv[1], sys.argv[2:]))
