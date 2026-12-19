"""Prepare the native tools with the reviewed Aux signing identity."""
import argparse
import json
from pathlib import Path
import re
import shutil
import sys

from replay import Delta, HERE, checked_path, digest, local_path, require, unique_keys


def render(team):
    require(re.fullmatch(r'[A-Z0-9]{10}', team), 'Expected a ten-character Apple team ID')
    pins = json.loads((HERE / 'identity.json').read_text(), object_pairs_hook=unique_keys)
    rendered = {}
    for path, pin in pins.items():
        local_path(path)
        template = checked_path(HERE / 'identity', path + '.in').read_bytes()
        source = template.replace(b'@SIGNING_TEAM@', team.encode())
        require(digest(source) == pin, f'Identity or template mismatch for {path}')
        rendered[path] = source
    return rendered


def configure(directory, team):
    tree = HERE / 'tree'
    Delta(tree)
    files = render(team)
    directory = directory.resolve()
    require(not directory.is_relative_to(HERE.parent), 'Choose an output outside the repository')
    manifest = json.loads((tree / 'manifest.json').read_text(), object_pairs_hook=unique_keys)
    require(not files.keys() & manifest['files'].keys(), 'Duplicate configured source')
    shutil.copytree(tree, directory)
    for path, data in files.items():
        target = directory / 'overlay' / path
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as output:
            output.write(data)
        manifest['files'][path] = digest(data)
    (directory / 'manifest.json').write_text(json.dumps(manifest, sort_keys=True, indent=2) + '\n')
    Delta(directory)
    print(f'Prepared {len(files)} identity-bound sources in {directory}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--team', required=True, help='TeamIdentifier of a verified Aux release')
    parser.add_argument('directory', type=Path, help='New directory for the configured delta')
    args = parser.parse_args()
    try:
        configure(args.directory, args.team)
    except (OSError, ValueError) as error:
        sys.exit(str(error))
