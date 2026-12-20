"""Verify the exact Aux archives before mirroring them to GitHub."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import sys
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
from publish import download_request  # noqa: E402


def manifest(text):
    rows = {}
    for line in text.splitlines():
        digest, _, name = line.partition('  ')
        if not re.fullmatch('[0-9a-f]{64}', digest) or name in rows:
            raise ValueError('Expected a unique SHA256SUMS entry for each file')
        rows[name] = digest
    images = [m for name in rows if (m := re.fullmatch(r'Aux-(\d+\.\d+\.\d+)-([1-9]\d*)\.dmg', name, re.ASCII))]
    if len(images) != 1:
        raise ValueError('Expected one versioned Aux disk image')
    version, build = images[0].groups()
    release = f'{version}-{build}'
    pair = {f'Aux-{release}.dmg', f'Aux-{release}.zip'}
    if not pair <= rows.keys():
        raise ValueError('Missing matching update ZIP')
    for name in rows.keys() - pair:
        delta = re.fullmatch(rf'Aux{build}-([1-9][0-9]*)\.delta', name)
        if not delta or int(delta[1]) >= int(build):
            raise ValueError('Expected a delta from a previous build')
    return release, rows


def stage(text, directory):
    release, rows = manifest(text)
    directory.mkdir()
    for name, expected in rows.items():
        path = directory / name
        url = f'https://withaux.com/downloads/{name}'
        with urllib.request.urlopen(download_request(url), timeout=600) as response, path.open('xb') as output:
            shutil.copyfileobj(response, output)
        with path.open('rb') as file:
            if hashlib.file_digest(file, 'sha256').hexdigest() != expected:
                raise ValueError(f'Download digest mismatch for {name}')
    (directory / 'SHA256SUMS').write_text(''.join(f'{digest}  {name}\n' for name, digest in rows.items()))
    return release


if __name__ == '__main__':
    print(stage(os.environ['CHECKSUMS'], Path(sys.argv[1])))
