#!/usr/bin/env python3
"""Build the memory helper's transliteration table from the upstream deunicode crate."""

import argparse
import hashlib
import io
import tarfile
from pathlib import Path
from urllib.request import urlopen

VERSION = '1.6.2'
URL = f'https://static.crates.io/crates/deunicode/deunicode-{VERSION}.crate'
SHA256 = 'abd57806937c9cc163efc8ea3910e00a62e2aeb0b8119f1793a978088f8f6b04'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    with urlopen(URL, timeout=30) as source:
        package = source.read()
    if hashlib.sha256(package).hexdigest() != SHA256:
        raise ValueError('deunicode crate did not match the publisher archive pin')
    with tarfile.open(fileobj=io.BytesIO(package), mode='r:gz') as archive:
        prefix = f'deunicode-{VERSION}/'
        for name in ('src/pointers.bin', 'src/mapping.txt', 'LICENSE'):
            member = archive.extractfile(prefix + name)
            if member is None:
                raise ValueError(f'Missing package file: {name}')
            args.output.mkdir(parents=True, exist_ok=True)
            (args.output / Path(name).name).write_bytes(member.read())


if __name__ == '__main__':
    main()
