#!/usr/bin/env python3
"""Compose, sign and pin the agent runtime the release app ships.

    sign.py --runtime BUILT --identity SHA-1|- [--keychain KEYCHAIN] [--downloads DIR] --out NEW

Every Mach-O in the runtime is signed with the identifier and entitlements its native build manifest names. OUT holds
agent-runtime/, its inventory runtime-source-pins.json and runtime-text-root.json (the files the app carries beside the
daemon), the daemon's compiled table source/AuxRuntimeCachePins.inc and pins.json for the daemon link. The daemon
seeds a runtime only if every file matches the table it was built with, so a new signature needs a new daemon.
An identity of - signs ad hoc, for local checks only.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import tempfile

from clean_runtime import clean_runtime
from distribution import BASE, SOURCE_VERSION, TEXT_ROOT, _compose, native_inputs, record_wheels

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'apps/daemon/native/owner/archives'))
import tables  # noqa: E402

PUBLICATION = ROOT / 'apps/daemon/native/owner/src/AuxRuntimePublication.inc'
MACHO_MAGIC = {b'\xcf\xfa\xed\xfe', b'\xca\xfe\xba\xbe', b'\xfe\xed\xfa\xcf', b'\xbe\xba\xfe\xca'}


def macho(path: Path) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    with path.open('rb') as stream:
        return stream.read(4) in MACHO_MAGIC


def codesign(path: Path, entry: dict, identity: str, keychain: Path | None, work: Path):
    """Sign with hardened runtime, the manifest's identifier and entitlements, and a secure timestamp unless ad hoc."""
    identifier = entry.get('identifier', path.stem)
    rights = dict.fromkeys(entry.get('entitlements', []), True)
    command = ['codesign', '--force', '--sign', identity, *(['--keychain', str(keychain)] if keychain else []),
               '--options', 'runtime', '--timestamp=none' if identity == '-' else '--timestamp',
               '--identifier', identifier]
    if rights:
        plist = work / f'{identifier}.{hashlib.sha256(bytes(path)).hexdigest()[:12]}.entitlements'
        plist.write_bytes(plistlib.dumps(rights))
        command += ['--entitlements', str(plist)]
    subprocess.run([*command, str(path)], check=True, capture_output=True, text=True)
    subprocess.run(['codesign', '--verify', '--strict', str(path)], check=True, capture_output=True)
    detail = subprocess.run(['codesign', '-dvv', str(path)], check=True, capture_output=True, text=True).stderr
    signed = subprocess.run(['codesign', '-d', '--entitlements', '-', '--xml', str(path)],
                            check=True, capture_output=True).stdout
    flags = re.search(r'^CodeDirectory .* flags=0x[0-9a-f]+\(([a-z,-]*)\)', detail, re.M)
    if (f'Identifier={identifier}\n' not in detail or not flags or 'runtime' not in flags[1].split(',')
            or (identity != '-' and 'Timestamp=' not in detail)
            or (plistlib.loads(signed) if signed else {}) != rights):
        raise SystemExit(f'{path}: signature lacks its identifier, hardened runtime, timestamp or entitlements')


def sign_runtime(stage: Path, native: dict, identity: str, keychain: Path | None, work: Path) -> int:
    binaries = sorted(path for path in stage.rglob('*') if macho(path))
    unexpected = [path.relative_to(stage).as_posix() for path in binaries
                  if path.relative_to(stage).as_posix() not in native]
    if unexpected:
        raise SystemExit(f'compiled files outside the native build manifests: {unexpected[:5]}')
    # One at a time: codesign prompts for keychain access once, and a parallel first use can race that prompt.
    for path in binaries:
        codesign(path, native[path.relative_to(stage).as_posix()], identity, keychain, work)
    return len(binaries)


def inventory(runtime: Path) -> list[dict]:
    """Every entry of the runtime in path order, the rows of runtime-source-pins.json."""
    rows = []
    for path in sorted(runtime.rglob('*')):
        relative = path.relative_to(runtime).as_posix()
        status = path.lstat()
        row = {'path': relative, 'mode': stat.S_IMODE(status.st_mode)}
        if stat.S_ISLNK(status.st_mode):
            target = path.readlink()
            if target.is_absolute() or not path.exists() or not path.resolve().is_relative_to(runtime.resolve()):
                raise SystemExit(f'{relative}: runtime links must resolve inside the runtime')
            row.update(type='symlink', linkTarget=target.as_posix())
        elif stat.S_ISDIR(status.st_mode):
            row['type'] = 'directory'
        else:
            if not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
                raise SystemExit(f'{relative}: expected an ordinary file')
            data = path.read_bytes()
            row.update(type='file', size=len(data), sourceSha256=hashlib.sha256(data).hexdigest())
            if count := data.count(TEXT_ROOT.encode()):
                row['anchors'] = [{'kind': 'integration', 'find': TEXT_ROOT, 'replacement': 'runtimeRoot',
                                   'count': count}]
        if row['type'] != 'symlink' and row['mode'] & 0o7022:
            raise SystemExit(f'{relative}: privileged or writable by another account')
        rows.append(row)
    return rows


def pin(out: Path, signed: int = 0, cleaned: int = 0) -> dict:
    """Write the inventory, text root, daemon table and link pins for OUT/agent-runtime."""
    if f'kBundledTextRoot[] = {json.dumps(TEXT_ROOT)};' not in PUBLICATION.read_text():
        raise SystemExit(f'{PUBLICATION.name}: the compiled text root differs from {TEXT_ROOT}')
    rows = inventory(out / 'agent-runtime')
    manifest = json.dumps({'version': 1, 'sourceVersion': SOURCE_VERSION, 'files': rows},
                          separators=(',', ':')).encode()
    text_root = (json.dumps({'format': 'aux.runtime-text-root.v1', 'runtimeRoot': TEXT_ROOT}, indent=2) + '\n').encode()
    table, pins = tables.runtime_table(manifest)
    (out / 'runtime-source-pins.json').write_bytes(manifest)
    (out / 'runtime-text-root.json').write_bytes(text_root)
    (out / 'source').mkdir()
    (out / 'source/AuxRuntimeCachePins.inc').write_bytes(table)
    record = {**pins, 'format': 'aux.release-runtime.v1', 'textRoot': TEXT_ROOT, 'sourceVersion': SOURCE_VERSION,
              'inventory': len(rows), 'files': sum(row['type'] == 'file' for row in rows),
              'relocated': sum('anchors' in row for row in rows),
              'textRootSha256': hashlib.sha256(text_root).hexdigest(), 'signed': signed, 'cleaned': cleaned}
    (out / 'pins.json').write_text(json.dumps(record, indent=2) + '\n')
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--runtime', type=Path, required=True, help='directory containing the three native builds')
    parser.add_argument('--identity', required=True, help='SHA-1 of the signing identity, or - for ad hoc')
    parser.add_argument('--keychain', type=Path, help='keychain holding the identity (default: the search list)')
    parser.add_argument('--downloads', type=Path, help='cache for verified publisher archives')
    parser.add_argument('--out', type=Path, required=True, help='new output directory')
    args = parser.parse_args()
    if args.identity != '-' and not (len(args.identity) == 40 and all(c in '0123456789ABCDEFabcdef' for c in args.identity)):
        parser.error('--identity takes a 40-character SHA-1 or -')
    built = args.runtime.resolve()
    downloads = (args.downloads or built / 'packages').resolve()
    out = args.out.absolute()
    if out.exists() or out.is_symlink():
        parser.error(f'{out} already exists. Choose a new output directory.')
    os.umask(0o022)
    manifests, _ = native_inputs(built, [])
    out.mkdir(parents=True)
    stage = out / 'agent-runtime'
    with tempfile.TemporaryDirectory(dir=out) as temporary:
        work = Path(temporary)
        native, provenance = _compose(stage, built, downloads, work, manifests)
        cleaned = clean_runtime(stage, stage / BASE / 'bin/python3')
        signed = sign_runtime(stage, native, args.identity, args.keychain, work)
        record_wheels(stage)
    record = pin(out, signed, len(cleaned))
    (out / 'provenance.json').write_text(json.dumps({**provenance, 'pinsSha256': record['pinsSha256']}, indent=2) + '\n')
    print(json.dumps(record))


if __name__ == '__main__':
    main()
