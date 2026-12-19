#!/usr/bin/env python3
"""Package the recorder's corresponding source and exact build instructions."""
import hashlib
import io
import json
import tarfile
from pathlib import Path

from runtime_common import fetch, sha256

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'out/runtime/recording'
RECIPE_FILES = ('scripts/runtime/build-recording.py', 'scripts/runtime/runtime_common.py',
                'scripts/runtime/recording-macos15.json', 'scripts/runtime/recording-NOTICE.txt',
                'scripts/runtime/recording-source-README.txt', 'scripts/runtime/package-recording-source.py')


def main():
    manifest = json.loads((ROOT / 'scripts/runtime/recording-macos15.json').read_text())
    files = {name: (ROOT / name).read_bytes() for name in RECIPE_FILES}
    recipe = hashlib.sha256(b''.join(name.encode() + b'\0' + data for name, data in sorted(files.items()))).hexdigest()
    for source in manifest['sources']:
        archive = fetch(source, OUT / 'sources')
        files[str(archive.relative_to(ROOT))] = archive.read_bytes()
    files['README.txt'] = files['scripts/runtime/recording-source-README.txt']
    target = OUT / f'Aux-recording-runtime-{recipe[:16]}-source.tar.xz'
    with tarfile.open(target, 'w:xz', format=tarfile.PAX_FORMAT) as archive:
        for name, data in sorted(files.items()):
            entry = tarfile.TarInfo(f'Aux-recording-source/{name}')
            entry.size, entry.mode, entry.mtime = len(data), 0o644, 0
            archive.addfile(entry, io.BytesIO(data))
    receipt = {'name': target.name, 'bytes': target.stat().st_size, 'sha256': sha256(target),
               'recipeSha256': recipe, 'url': f'https://withaux.com/downloads/{target.name}'}
    (OUT / 'source-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps(receipt))


if __name__ == '__main__':
    main()
