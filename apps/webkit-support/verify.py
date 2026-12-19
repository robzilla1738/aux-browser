"""Check the optional module against the same identity and hash Aux will load."""

import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import re
import subprocess

IDENTIFIER = 'dev.aux.browser.webkit.v1'


def checked(*command):
    return subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          check=True, text=True).stdout


def verify(app, *, team, distribution):
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        raise ValueError("Expected a ten-character Apple team identifier")
    module = app / 'Contents/Frameworks/AuxWebKit.dylib'
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    if module.is_symlink() or not module.is_file():
        raise ValueError('Expected a regular signed module')
    digest = hashlib.sha256(module.read_bytes()).digest()
    if info.get('AuxWebKitSHA256') != digest:
        raise ValueError('The app does not pin the signed WebKit bridge')
    checked('codesign', '--verify', '--strict',
            f'-R=anchor apple generic and identifier "{IDENTIFIER}" and certificate leaf[subject.OU] = "{team}"',
            str(module))
    info = checked('codesign', '-dv', '--verbose=4', str(module))
    if '(runtime)' not in info:
        raise ValueError('The signed module needs hardened runtime')
    if distribution and not re.search(r'^Timestamp=', info, re.M):
        raise ValueError('The distribution module needs a secure signing timestamp')
    if checked('lipo', '-archs', str(module)).strip() != 'arm64':
        raise ValueError('Expected the Apple silicon distribution binary')
    if checked('nm', '-gjU', str(module)).splitlines() != ['_AuxWebKitV1']:
        raise ValueError('The module must export the V1 entry point only')
    return {'component': IDENTIFIER, 'sha256': digest.hex(), 'size': module.stat().st_size}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('--team', required=True, help='Expected Apple team identifier')
    parser.add_argument('--distribution', action='store_true')
    args = parser.parse_args()
    print(json.dumps(verify(args.app, team=args.team, distribution=args.distribution), indent=2))
