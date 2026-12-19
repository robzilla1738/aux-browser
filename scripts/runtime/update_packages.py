#!/usr/bin/env python3
"""Install the publisher-pinned npm payload for the Aux task runtime."""
import shutil
import tarfile
from pathlib import Path

from runtime_common import fetch

PACKAGES = {
    'npm': {'name': 'npm', 'version': '11.21.1', 'url': 'https://registry.npmjs.org/npm/-/npm-11.21.1.tgz',
            'sha256': 'dd77c48eb845f4856c2cdba347cfb52bd877a2655a1ea48ff0c4796e3df9dd7b'},
    'undici': {'name': 'undici', 'version': '6.29.1', 'url': 'https://registry.npmjs.org/undici/-/undici-6.29.1.tgz',
               'sha256': '29c4b8e0b2d86cb8795571c1959012ce057a14ecfd34858335f47c31e770a04f'},
    'ip-address': {'name': 'ip-address', 'version': '10.7.5', 'url': 'https://registry.npmjs.org/ip-address/-/ip-address-10.7.5.tgz',
                   'sha256': '13411b6b3bb984844bd04eba6543a5adf22c1e8749f721dc2d56af4339ba93a4'},
    'pip': {'name': 'pip', 'version': '26.2.2', 'sha256': 'fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70',
            'url': 'https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl'},
}
PIP_VERSION = PACKAGES['pip']['version']
NPM = 'node/lib/node_modules/npm'


def unpack_npm_package(archive: Path, target: Path):
    """An npm tarball's package/ into `target`, with a release tree's modes."""
    shutil.rmtree(target, ignore_errors=True)
    target.mkdir(parents=True)
    with tarfile.open(archive) as tar:
        for member in tar.getmembers():
            relative = Path(member.name).relative_to('package')
            if not member.isfile() or '..' in relative.parts:
                raise SystemExit(f'{archive.name}: unexpected entry {member.name}')
            path = target / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(tar.extractfile(member).read())
            path.chmod(0o755 if member.mode & 0o111 else 0o644)


def install_npm(stage: Path, folder: Path):
    folder.mkdir(parents=True, exist_ok=True)
    npm = stage / NPM
    unpack_npm_package(fetch(PACKAGES['npm'], folder), npm)
    for name in ('undici', 'ip-address'):
        unpack_npm_package(fetch(PACKAGES[name], folder), npm / 'node_modules' / name)
    for path in (npm / 'bin/npm-cli.js', npm / 'bin/npx-cli.js'):
        path.chmod(0o755)
