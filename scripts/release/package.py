#!/usr/bin/env python3
"""Notarize, staple and package a signed Aux release. Stops before anything is uploaded.

    package.py --release DIR --notes NOTES.md (--sparkle-archive Sparkle-2.10.0.tar.xz | --sparkle-bin DIR)
               --symbols OUT [--previous DIR ...] [--critical] [--downloads URL] [--upload-symbols]
               [--pq-acceptance FILE] [--skip-notarize] [--override-release-checks]

DIR is the output of scripts/release/sign.py: the signed Aux.app and sign-receipt.json. Packaging writes, beside
them: Aux-<version>-<build>.dmg (signed, notarized, stapled), Aux-<version>-<build>.zip (the update archive of the
stapled app), a signed delta from each --previous release's archive, updates/appcast.xml signed with Aux's EdDSA
key and its ML-DSA-65 release root, latest.json for the website's download page and package-receipt.json.

Secrets come from the environment, never from the command line:

  AUX_NOTARY_PROFILE                 notarytool Keychain profile (xcrun notarytool store-credentials), or
  AUX_NOTARY_KEY_PATH, AUX_NOTARY_KEY_ID, AUX_NOTARY_ISSUER
                                     an App Store Connect API key (.p8 file, key ID, issuer ID)
  AUX_SPARKLE_ED_KEY_FILE            Sparkle's EdDSA private key as `generate_keys -x` exports it; unset, the
                                     login Keychain account dev.aux.browser.sparkle signs
  AUX_PQ_RELEASE_KEY_FILE            the ML-DSA-65 release root's PKCS#8 PEM (scripts/release/pq-release-trust.md)
  AUX_SIGN_KEYCHAIN                  optional Keychain holding the signing identity, for the DMG signature
  SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT   with --upload-symbols

Only a release is packaged: the sign receipt must show the Developer ID identity and an assembly of the official
browser (stage unsigned-release) for the production service, made from one clean commit that is on origin/main,
which is fetched to check. --override-release-checks is the deliberate exception (a dry run of a development or
ad hoc signed assembly): what it overrode is printed and recorded in package-receipt.json. --skip-notarize
packages without Apple or symbols, for a dry run; its archives are never reused by a real run.

--symbols is the official browser build's out folder (<chromium>/out/AuxRelease). A notarized release needs the
dSYMs the assembly recorded there, each with the UUIDs it recorded, the framework's matching the shipped one.

A notarized release that carries the post-quantum updater also needs its acceptance (--pq-acceptance, default
<DIR>/pq-acceptance.json): the record of a guest that installed this build and let its own updater take a later
build through its real floor broker, bound to the updater receipt this build carries. A broken broker would
otherwise show only when everyone on this build tries to leave it.

--critical is for a security release: the feed marks the update critical for every earlier build and has no
phased rollout. Without it the rollout is phased over Sparkle's seven groups, one a day.

package-receipt.json is rewritten atomically after each stage, so a stopped run keeps its notary ids and a rerun
picks up where it stopped: a stapled app or DMG is never rebuilt, the archive is kept while it is the one recorded,
and a delta is kept only when it was made from this archive and the same --previous archives.
"""
import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'chromium'))
import dmg_layout  # noqa: E402
import prepare_sparkle  # noqa: E402
from sign import check_build_paths  # noqa: E402

SPARKLE_ACCOUNT = 'dev.aux.browser.sparkle'
BUNDLE_ID = 'dev.aux.browser'
DOWNLOADS = 'https://withaux.com/downloads'
SITE = 'https://withaux.com'
PHASED_ROLLOUT_SECONDS = 86400
SPARKLE_XML = '{http://www.andymatuschak.org/xml-namespaces/sparkle}'
ORIGIN_MAIN = 'refs/remotes/origin/main'
SIGN_FORMAT = 'aux.release-signature.v1'
PQ_ACCEPTANCE_FORMAT = 'aux-pq-guest-acceptance-v1'
SENTRY_CLI = HERE / 'sentry-cli'
# generate_appcast notes a delta it judged not worth making as <name>..ignore here, by file name alone, and never
# tries that pair again, even when the archives behind the name have changed.
SPARKLE_CACHE = Path.home() / 'Library/Caches/Sparkle_generate_appcast'

# The disk image's window (assets/dmg/background.html): 660×400 points, Aux.app and Applications on its line.
# The picture is taller than that and ends in DMG_SURFACE, the color Finder paints under it (dmg_layout.py
# says why: how much of the window is content depends on the bars each person's Finder shows).
DMG_ART = ROOT / 'assets/dmg'
DMG_WINDOW = (660, 400)
DMG_ICONS = {'Aux.app': (180, 230), 'Applications': (480, 230)}
DMG_SURFACE = (233, 235, 242)


def run(command, **kwargs):
    result = subprocess.run([str(part) for part in command], capture_output=True, text=True, **kwargs)
    if result.returncode:
        raise SystemExit(f'{Path(str(command[0])).name} failed ({result.returncode}): '
                         f'{(result.stderr or result.stdout).strip()[:2000]}')
    return result


def sha256(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def file_record(path: Path) -> dict:
    return {'name': path.name, 'bytes': path.stat().st_size, 'sha256': sha256(path)}


def write_json(path: Path, data: dict):
    temporary = path.with_name(f'.{path.name}.{os.getpid()}')
    temporary.write_text(json.dumps(data, indent=1) + '\n')
    temporary.replace(path)


# Credentials

def notary_options(environ=os.environ) -> list:
    """notarytool's credentials: a Keychain profile, or an App Store Connect API key."""
    if environ.get('AUX_NOTARY_PROFILE'):
        return ['--keychain-profile', environ['AUX_NOTARY_PROFILE']]
    key = [environ.get(name) for name in ('AUX_NOTARY_KEY_PATH', 'AUX_NOTARY_KEY_ID', 'AUX_NOTARY_ISSUER')]
    if all(key):
        return ['--key', key[0], '--key-id', key[1], '--issuer', key[2]]
    raise SystemExit('Set AUX_NOTARY_PROFILE, or AUX_NOTARY_KEY_PATH, AUX_NOTARY_KEY_ID and AUX_NOTARY_ISSUER')


def sparkle_key(environ=os.environ) -> list:
    """How Sparkle's tools find the EdDSA key: a key file, or the login Keychain account."""
    path = environ.get('AUX_SPARKLE_ED_KEY_FILE')
    if path:
        if not Path(path).is_file():
            raise SystemExit(f'AUX_SPARKLE_ED_KEY_FILE {path} is not a file')
        return ['--ed-key-file', path]
    return ['--account', SPARKLE_ACCOUNT]


def sparkle_public_key(key: list, sparkle_bin: Path) -> str:
    if key[0] == '--ed-key-file':
        return run(['node', HERE / 'ed25519.mjs', 'public', key[1]]).stdout.strip()
    return run([sparkle_bin / 'generate_keys', '--account', SPARKLE_ACCOUNT, '-p']).stdout.strip()


def release_key(environ=os.environ) -> str:
    path = environ.get('AUX_PQ_RELEASE_KEY_FILE')
    if not path or not Path(path).is_file():
        raise SystemExit('Set AUX_PQ_RELEASE_KEY_FILE to the ML-DSA-65 release root PEM')
    return Path(path).read_text()


# Sparkle tools

def sparkle_tools(archive: Path, target: Path) -> Path:
    """bin/ of the pinned Sparkle publisher archive, checked against its digest."""
    if sha256(archive) != prepare_sparkle.ARCHIVE_SHA256:
        raise SystemExit(f'{archive} is not the pinned Sparkle 2.10.0 archive')
    with tarfile.open(archive) as source:
        members = [m for m in source.getmembers() if m.name.removeprefix('./').startswith('bin/')]
        source.extractall(target, members=members, filter='data')
    return target / 'bin'


def verify_signature(public_key: str, signature: str, path: Path, length: int | None = None):
    """With the key the app embeds, so the check needs no Keychain."""
    result = subprocess.run(['node', str(HERE / 'ed25519.mjs'), 'verify', public_key, signature, str(path),
                             *([str(length)] if length else [])], capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(f'{path.name}: the EdDSA signature does not verify with the app\'s SUPublicEDKey')


def verify_feed(public_key: str, appcast: Path):
    """The signature generate_appcast embeds covers the file up to the length beside it."""
    match = re.search(r'edSignature: ([A-Za-z0-9+/=]+)\s+length: (\d+)', appcast.read_text())
    if not match:
        raise SystemExit('The appcast is not signed')
    verify_signature(public_key, match.group(1), appcast, int(match.group(2)))


def require_update_settings(info: dict, public_key: str):
    """The app itself must carry what its updates depend on, whatever the sources say."""
    expected = {'CFBundleIdentifier': BUNDLE_ID, 'SUPublicEDKey': public_key, 'SUFeedURL': f'{SITE}/updates/appcast.xml',
                'SURequireSignedFeed': True, 'SUVerifyUpdateBeforeExtraction': True}
    wrong = sorted(name for name, value in expected.items() if info.get(name) != value)
    if wrong:
        raise SystemExit(f'Aux.app does not carry the release update settings: {wrong}')


def rollout_options(critical: bool) -> list:
    """Phased, one more of Sparkle's seven groups each interval, or for a security release critical from every
    earlier build (the empty version) and not phased."""
    return ['--critical-update-version', ''] if critical else ['--phased-rollout-interval', str(PHASED_ROLLOUT_SECONDS)]


def check_rollout(appcast: Path, critical: bool):
    """The feed must carry the rollout that was asked for, and not the other one."""
    root = ET.parse(appcast).getroot()
    phased = root.find(f'.//{SPARKLE_XML}phasedRolloutInterval') is not None
    marks = root.findall(f'.//{SPARKLE_XML}criticalUpdate')
    if critical:
        # A criticalUpdate that names a version is critical only for builds up to it.
        if not marks or any(mark.get(f'{SPARKLE_XML}version') for mark in marks):
            raise SystemExit('The appcast does not mark the update critical for every earlier build')
        if phased:
            raise SystemExit('The critical appcast has a phased rollout')
    elif not phased:
        raise SystemExit('The appcast has no phased rollout')
    elif marks:
        raise SystemExit('The appcast marks the update critical; a security release is packaged with --critical')


def signed_enclosure(appcast: Path, url: str) -> str:
    for enclosure in ET.parse(appcast).getroot().iter('enclosure'):
        if enclosure.get('url') == url:
            return enclosure.get(f'{SPARKLE_XML}edSignature')
    raise SystemExit(f'{url} has no signed enclosure in the appcast')


def delta_name(build: str, previous: str) -> str:
    return f'Aux{build}-{previous}.delta'


def forget_skipped_deltas(build: str, previous: list, cache: Path = SPARKLE_CACHE):
    """Clear generate_appcast's marks for this build's deltas: they name pairs, not the bytes now being packaged."""
    for old in previous:
        (cache / f'{delta_name(build, old)}..ignore').unlink(missing_ok=True)


def pq_sign_appcast(appcast: Path, archives: list, registry: dict, key: str, origin: str, sparkle_bin: Path,
                    ed_key: list):
    """Embed an ML-DSA bundle for each archive, have Sparkle Ed-sign that XML again, then sign the exact feed body."""
    registry_file = appcast.with_name('.pq-registry.json')
    registry_file.write_text(json.dumps(registry))
    try:
        run(['node', HERE / 'pq-sign-appcast.mjs', '--appcast', appcast, '--registry', registry_file,
             '--origin', origin, '--sign-update', sparkle_bin / 'sign_update', *ed_key, *archives], input=key)
    finally:
        registry_file.unlink()


def url_origin(url: str) -> str:
    scheme, _, rest = url.partition('://')
    return f'{scheme}://{rest.split("/", 1)[0]}'


# Notes and manifests

def parse_notes(text: str) -> list:
    """The items of a release notes file: `## ` headings and `- ` items, nothing else."""
    items, headed = [], False
    for line in filter(None, map(str.strip, text.splitlines())):
        if line.startswith('## '):
            headed = True
        elif line.startswith('- ') and headed:
            items.append(line[2:])
        else:
            raise SystemExit(f'Unexpected line in release notes: {line}')
    if not items:
        raise SystemExit('The release notes are empty')
    return items


def latest_manifest(version: str, build: str, minimum: str, dmg: Path, downloads: str, notes: list) -> dict:
    """The download page's release record (release/latest.json on the website)."""
    return {'version': version, 'build': build, 'publishedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
            'url': f'{downloads}/{dmg.name}', 'size': dmg.stat().st_size, 'sha256': sha256(dmg),
            'minimumSystemVersion': minimum, 'notes': notes}


# Gates

def on_origin_main(commit: str, checkout: Path = ROOT) -> str | None:
    """Why the commit is not shown to be on origin/main, as fetched now; None when it is."""
    def git(*command) -> bool:
        try:
            return subprocess.run(['git', '-C', str(checkout), *command], capture_output=True, timeout=300,
                                  env={**os.environ, 'GIT_TERMINAL_PROMPT': '0'}).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            return False
    if not git('fetch', '--quiet', '--no-tags', 'origin', f'+refs/heads/main:{ORIGIN_MAIN}'):
        return f'origin/main could not be fetched, so commit {commit[:12]} is not shown to be on it'
    if not git('merge-base', '--is-ancestor', commit, ORIGIN_MAIN):
        return f'its commit {commit[:12]} is not on origin/main'
    return None


def unreleasable(signature: dict, origin_main=on_origin_main) -> list:
    """Why a signed assembly is not a release; empty when it is one. Assembly refuses a checkout that changed while
    it ran, so the receipt's commit names exactly what was built."""
    reasons = []
    if signature.get('identity') != 'developer-id':
        reasons.append(f"it is signed with the {signature.get('identity')} identity, not Developer ID")
    assembly = signature.get('assembly') or {}
    if assembly.get('stage') != 'unsigned-release':
        reasons.append(f"its assembly is {assembly.get('stage')}, not the official browser (build.py --release)")
    if assembly.get('cloudProfile') != 'production':
        reasons.append(f"its cloud profile is {assembly.get('cloudProfile')}, not production")
    if not signature.get('pqRelease'):
        reasons.append('it does not carry the post-quantum updater')
    commit = assembly.get('commit')
    if not commit:
        return [*reasons, 'its receipt records no source commit']
    problem = origin_main(commit)
    return [*reasons, problem] if problem else reasons


def pq_acceptance_problem(signature: dict, path: Path) -> str | None:
    """Why `path` does not show this build's updater installing a later build through its real broker; None when
    it does."""
    updater = (signature.get('pqRelease') or {}).get('updaterReceiptSha256')
    try:
        receipt = json.loads(path.read_text())
    except (OSError, ValueError):
        return f'no guest acceptance at {path}'
    if (receipt.get('format') != PQ_ACCEPTANCE_FORMAT or receipt.get('result') != 'updated' or
            not isinstance(receipt.get('fromBuild'), int) or not isinstance(receipt.get('toBuild'), int) or
            receipt['toBuild'] <= receipt['fromBuild']):
        return f'{path} does not record an update to a later build'
    if not updater or receipt.get('updaterReceiptSha256') != updater:
        return f'{path} accepted another updater than this build carries'
    return None


def kept_deltas(last: dict, archive_sha: str, sources: dict) -> list:
    """The deltas the last run recorded that are still right: made from this archive and the same previous
    archives. A dry run's deltas come from the unstapled app, so a real run never keeps them."""
    if last.get('update', {}).get('sha256') != archive_sha or last.get('deltaSources') != sources:
        return []
    return last.get('deltas', [])


# Apple

def notarize(path: Path, credentials: list) -> dict:
    submit = path
    if path.suffix == '.app':
        submit = path.with_suffix('.notarize.zip')
        run(['ditto', '-c', '-k', '--sequesterRsrc', '--keepParent', path, submit])
    result = json.loads(run(['xcrun', 'notarytool', 'submit', submit, *credentials, '--wait',
                             '--output-format', 'json'], timeout=6 * 3600).stdout)
    if submit != path:
        submit.unlink()
    if result.get('status') != 'Accepted':
        raise SystemExit(f"notarization {result.get('id')} ended {result.get('status')}; see notarytool log")
    run(['xcrun', 'stapler', 'staple', path])
    run(['xcrun', 'stapler', 'validate', path])
    return {'id': result.get('id'), 'status': result['status']}


def stapled(path: Path) -> bool:
    return subprocess.run(['xcrun', 'stapler', 'validate', str(path)], capture_output=True).returncode == 0


def styled_dmg(staging: Path, dmg: Path):
    """The installer window: the background behind Aux.app and an Applications link, laid out in a writable HFS+
    image (dmg_layout.py writes Finder's .DS_Store) that becomes the compressed one."""
    art = staging / '.background'
    art.mkdir()
    run(['tiffutil', '-cathidpicheck', DMG_ART / 'background.png', DMG_ART / 'background@2x.png',
         '-out', art / 'background.tiff'])
    writable = dmg.with_name(dmg.stem + '-rw.dmg')
    run(['hdiutil', 'create', '-volname', 'Aux', '-srcfolder', staging, '-fs', 'HFS+', '-format', 'UDRW', '-ov',
         writable])
    attached = plistlib.loads(run(['hdiutil', 'attach', '-readwrite', '-noverify', '-noautoopen', '-nobrowse',
                                   '-plist', writable]).stdout.encode())
    mount = next(Path(entity['mount-point']) for entity in attached['system-entities'] if 'mount-point' in entity)
    try:
        # The background's alias names the volume, so it has to be the one a person will mount.
        if mount != Path('/Volumes/Aux'):
            raise SystemExit(f'Eject the other volume named Aux first; this image mounted at {mount}.')
        dmg_layout.layout(mount, DMG_WINDOW, DMG_ICONS, mount / '.background/background.tiff', DMG_SURFACE)
    finally:
        run(['hdiutil', 'detach', mount])
    run(['hdiutil', 'convert', writable, '-format', 'ULFO', '-ov', '-o', dmg])
    writable.unlink()


# Symbols

def dsym_uuids(path: Path) -> set:
    return set(re.findall(r'UUID: ([0-9A-F-]{36})', run(['dwarfdump', '--uuid', path]).stdout))


def check_symbols(assembly: dict, app: Path, folder: Path) -> list:
    """The dSYMs the assembly recorded, found in the build's out folder with the UUIDs it recorded; the framework's
    must match the shipped framework."""
    rows = assembly.get('symbols', [])
    if 'Aux Framework.dSYM' not in {row['name'] for row in rows}:
        raise SystemExit('the assembly recorded no Aux Framework.dSYM; assemble the official build (build.py --release)')
    dsyms = []
    for row in rows:
        path = folder / row['name']
        if not path.is_dir() or dsym_uuids(path) != set(row['uuids']):
            raise SystemExit(f'{path}: not the {row["name"]} the assembly recorded; give the out folder of the build '
                             'that made this assembly')
        dsyms.append(path)
    if not dsym_uuids(app / 'Contents/Frameworks/Aux Framework.framework/Aux Framework') <= dsym_uuids(folder / 'Aux Framework.dSYM'):
        raise SystemExit('Aux Framework.dSYM does not match the framework in Aux.app')
    return dsyms


def sentry_cli(cache: Path) -> Path:
    """The pinned Sentry CLI, installed from its lockfile without install scripts and without the token."""
    cache.mkdir(parents=True, exist_ok=True)
    for name in ('package.json', 'package-lock.json'):
        shutil.copy2(SENTRY_CLI / name, cache / name)
    environment = {name: value for name, value in os.environ.items() if not name.startswith('SENTRY_')}
    run(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd=cache, env=environment)
    binary = cache / 'node_modules/@sentry/cli-darwin/bin/sentry-cli'
    if not binary.is_file():
        raise SystemExit(f'{binary} is missing: {SENTRY_CLI}/package-lock.json must pin @sentry/cli-darwin')
    return binary


def upload_symbols(dsyms: list, app: Path, cache: Path):
    """dSYMs supply names and lines; the shipped Mach-O files supply unwind tables."""
    missing = [name for name in ('SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT') if not os.environ.get(name)]
    if missing:
        raise SystemExit(f'--upload-symbols needs {", ".join(missing)}')
    cli = sentry_cli(cache)
    run([cli, 'debug-files', 'upload', '--org', os.environ['SENTRY_ORG'], '--project', os.environ['SENTRY_PROJECT'],
         '--wait', *dsyms, app])


class Receipt:
    """package-receipt.json, rewritten atomically whenever a stage adds to it; the DMG thread shares it."""

    def __init__(self, path: Path, data: dict):
        self.path, self.data, self.lock = path, data, threading.Lock()

    def update(self, **fields):
        with self.lock:
            self.data.update(fields)
            write_json(self.path, self.data)

    def notarization(self, name: str, result: dict | None):
        if result:
            with self.lock:
                self.data['notarization'][name] = result
                write_json(self.path, self.data)


def load_signature(release: Path) -> dict:
    signature = json.loads((release / 'sign-receipt.json').read_text())
    if signature.get('format') != SIGN_FORMAT or not isinstance(signature.get('assembly'), dict):
        raise SystemExit(f'{release}: sign-receipt.json is not from scripts/release/sign.py')
    return signature


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--release', type=Path, required=True, help='output of scripts/release/sign.py')
    parser.add_argument('--notes', type=Path, required=True, help='release notes: ## headings and - items')
    tools = parser.add_mutually_exclusive_group(required=True)
    tools.add_argument('--sparkle-archive', type=Path, help='the pinned Sparkle-2.10.0.tar.xz (build.py downloads it)')
    tools.add_argument('--sparkle-bin', type=Path, help="a folder with Sparkle's generate_appcast and sign_update")
    parser.add_argument('--downloads', default=DOWNLOADS, help='where the archives will live; a test feed passes its own')
    parser.add_argument('--previous', type=Path, action='append', default=[],
                        help='an earlier packaged release folder; a delta from its update archive is made (repeatable)')
    parser.add_argument('--critical', action='store_true',
                        help='a security release: critical for every earlier build, no phased rollout')
    parser.add_argument('--symbols', type=Path,
                        help="the official browser build's out folder with its dSYMs (needed to notarize)")
    parser.add_argument('--upload-symbols', action='store_true', help='send the dSYMs to Sentry')
    parser.add_argument('--pq-acceptance', type=Path, help='default: <release>/pq-acceptance.json')
    parser.add_argument('--skip-notarize', action='store_true', help='local dry run: package without Apple or dSYMs')
    parser.add_argument('--override-release-checks', action='store_true',
                        help='package what is not a release; what was overridden is recorded in package-receipt.json')
    args = parser.parse_args()
    if args.skip_notarize and args.upload_symbols:
        parser.error('--upload-symbols needs a notarized release')
    if not args.skip_notarize and not args.symbols:
        parser.error("a notarized release needs --symbols, the official browser build's out folder")

    release = args.release.resolve()
    app = release / 'Aux.app'
    signature = load_signature(release)
    assembly = signature['assembly']
    overridden = unreleasable(signature)
    if overridden and not args.override_release_checks:
        raise SystemExit(f'package: {release} is not a release: {"; ".join(overridden)}. Pass '
                         '--override-release-checks for a deliberate exception, which package-receipt.json records')
    if signature['identity'] != 'developer-id' and not args.skip_notarize:
        raise SystemExit('only a Developer ID signature can be notarized; pass --skip-notarize for a dry run')
    for reason in overridden:
        print(f'package: overridden by --override-release-checks: {reason}', file=sys.stderr)
    if signature['identity'] == 'developer-id':
        check_build_paths(app)
    pq = signature.get('pqRelease')
    acceptance_path = args.pq_acceptance or release / 'pq-acceptance.json'
    unaccepted = None if args.skip_notarize or not pq else pq_acceptance_problem(signature, acceptance_path)
    if unaccepted:
        raise SystemExit(f'package: {unaccepted}. Package this build and a later one with --skip-notarize, let a '
                         "guest install this build and update to the later one with this build's updater, then "
                         'package this build again with that acceptance (scripts/release/guest_acceptance.py)')

    receipt_path = release / 'package-receipt.json'
    last = json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
    if last.get('published'):
        raise SystemExit(f'{release}: this build is published; a fix is a new build number')
    if args.skip_notarize and last.get('notarized'):
        raise SystemExit(f'{release}: already notarized; a dry run would replace its archive')
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    version, build = info['CFBundleShortVersionString'], info['CFBundleVersion']
    if (version, int(build)) != (assembly.get('version'), assembly.get('build')):
        raise SystemExit(f'Aux.app is {version} ({build}); its assembly receipt says {assembly.get("version")} '
                         f'({assembly.get("build")})')
    downloads = args.downloads.rstrip('/')
    notes = parse_notes(args.notes.read_text())
    credentials = [] if args.skip_notarize else notary_options()
    ed_key = sparkle_key()
    pq_key = release_key() if pq else None
    # What a rerun resumes from stays on disk until this run replaces it; the finished outputs come at the end.
    resumable = {key: last[key] for key in ('update', 'deltas', 'deltaSources') if key in last}
    receipt = Receipt(receipt_path, {
        **resumable, 'format': 'aux.release-package.v3', 'version': version, 'build': build,
        'notarization': dict(last.get('notarization', {})),
        'critical': args.critical, 'overriddenReleaseChecks': overridden, 'identity': signature['identity'],
        'signReceiptSha256': sha256(release / 'sign-receipt.json'),
        **({'pqAcceptance': file_record(acceptance_path)} if pq and not args.skip_notarize else {})})
    if overridden:
        # On disk before anything is notarized or signed, so a stopped run keeps the record too.
        receipt.update()

    # Earlier archives sit beside the new one only as delta sources: --versions keeps them out of the feed.
    previous_receipts = [json.loads((previous / 'package-receipt.json').read_text()) for previous in args.previous]
    earlier = [previous.resolve() / receipt_['update']['name']
               for previous, receipt_ in zip(args.previous, previous_receipts)]
    earlier_builds = [receipt_['build'] for receipt_ in previous_receipts]
    sources = {old.name: sha256(old) for old in earlier}
    if last.get('uploaded') and sources != last.get('deltaSources'):
        raise SystemExit(f'{release}: its files are uploaded; a rerun must use the same --previous archives')

    with tempfile.TemporaryDirectory(prefix='aux-package-') as work:
        work = Path(work)
        sparkle_bin = args.sparkle_bin.resolve() if args.sparkle_bin else sparkle_tools(args.sparkle_archive, work)
        require_update_settings(info, sparkle_public_key(ed_key, sparkle_bin))
        dsyms = [] if args.skip_notarize else check_symbols(assembly, app, args.symbols.resolve())
        run(['codesign', '--verify', '--deep', '--strict', app])
        # A notarized file is never rebuilt: a rerun picks up where the last one stopped.
        fresh = args.skip_notarize or not stapled(app)
        if not args.skip_notarize:
            if fresh:
                receipt.notarization('app', notarize(app, credentials))
            run(['spctl', '--assess', '--type', 'execute', app])
            receipt.update(notarized=True)

        # Sparkle update archive of the stapled app, kept while it is the archive the last run recorded.
        name = f'Aux-{version}-{build}'
        archive = release / f'{name}.zip'
        if fresh or not archive.is_file() or sha256(archive) != last.get('update', {}).get('sha256'):
            partial = archive.with_name(f'{archive.name}.partial')
            run(['ditto', '-c', '-k', '--sequesterRsrc', '--keepParent', app, partial])
            partial.replace(archive)
        update = file_record(archive)
        receipt.update(update=update)

        # Disk image: the installer window with an Applications link. Built and notarized while the deltas are made.
        dmg = release / f'{name}.dmg'

        def disk_image() -> Path:
            if fresh or not stapled(dmg):
                staging = release / 'dmg'
                shutil.rmtree(staging, ignore_errors=True)
                staging.mkdir()
                run(['ditto', app, staging / 'Aux.app'])
                (staging / 'Applications').symlink_to('/Applications')
                styled_dmg(staging, dmg)
                shutil.rmtree(staging)
                if not args.skip_notarize:
                    keychain = os.environ.get('AUX_SIGN_KEYCHAIN')
                    run(['codesign', '--force', '--sign', signature['identitySha1'], '--timestamp',
                         *(['--keychain', keychain] if keychain else []), dmg])
                    receipt.notarization('dmg', notarize(dmg, credentials))
            if not args.skip_notarize:
                run(['spctl', '--assess', '--type', 'open', '--context', 'context:primary-signature', dmg])
            return dmg

        with ThreadPoolExecutor(max_workers=1) as pool:
            disk_image_done = pool.submit(disk_image)

            # generate_appcast takes the notes from the file named after the archive and rewrites what it finds, so
            # each run starts empty, keeping only the deltas the last run made from this archive and these sources.
            updates = release / 'updates'
            kept, keep = [], release / 'updates-kept'
            if updates.is_dir():
                shutil.rmtree(keep, ignore_errors=True)
                keep.mkdir()
                for delta in kept_deltas(last, update['sha256'], sources):
                    path = updates / delta['name']
                    if path.is_file() and sha256(path) == delta['sha256']:
                        shutil.move(path, keep / delta['name'])
                        kept.append(delta['name'])
            shutil.rmtree(updates, ignore_errors=True)
            updates.mkdir()
            for delta_name in kept:
                shutil.move(keep / delta_name, updates / delta_name)
            shutil.rmtree(keep, ignore_errors=True)
            shutil.copy2(archive, updates / archive.name)
            shutil.copy2(args.notes, updates / f'{name}.md')
            for old in earlier:
                shutil.copy2(old, updates / old.name)
            appcast = updates / 'appcast.xml'
            forget_skipped_deltas(build, earlier_builds)
            run([sparkle_bin / 'generate_appcast', *ed_key, '--download-url-prefix', f'{downloads}/',
                 '--embed-release-notes', '--link', SITE, *rollout_options(args.critical),
                 '--versions', build, '--maximum-deltas', str(len(earlier)), '-o', appcast, updates])
            for old in earlier:
                (updates / old.name).unlink()
            check_rollout(appcast, args.critical)
            public_key = info['SUPublicEDKey']
            verify_signature(public_key, signed_enclosure(appcast, f'{downloads}/{archive.name}'), archive)
            deltas = sorted(updates.glob('*.delta'))
            if len(deltas) != len(earlier):
                skipped = [old for old in earlier_builds if not (updates / delta_name(build, old)).is_file()]
                raise SystemExit(f'expected {len(earlier)} deltas, generate_appcast made {len(deltas)}; none from '
                                 f'{", ".join(skipped)} (Sparkle makes no delta it judges larger than worthwhile)')
            for delta in deltas:
                verify_signature(public_key, signed_enclosure(appcast, f'{downloads}/{delta.name}'), delta)
            verify_feed(public_key, appcast)
            if pq:
                pq_sign_appcast(appcast, [updates / archive.name, *deltas], pq['registry'], pq_key,
                                url_origin(downloads), sparkle_bin, ed_key)
                # Sparkle signed the XML again: the feed and each enclosure still verify with the app's key.
                verify_feed(public_key, appcast)
                for path in [archive, *deltas]:
                    verify_signature(public_key, signed_enclosure(appcast, f'{downloads}/{path.name}'), path)
            (updates / archive.name).unlink()
            (updates / f'{name}.md').unlink()
            delta_records = [file_record(d) for d in deltas]
            receipt.update(deltas=delta_records, deltaSources=sources, keptDeltas=kept, appcast=file_record(appcast),
                           pqRelease={'registrySha256': pq['registrySha256']} if pq else None)
            disk_image_done.result()

        latest = latest_manifest(version, build, info['LSMinimumSystemVersion'], dmg, downloads, notes)
        write_json(release / 'latest.json', latest)
        if args.upload_symbols:
            upload_symbols(dsyms, app, work / 'sentry-cli')
    artifacts = [file_record(dmg), update, *delta_records]
    receipt.update(symbols=[d.name for d in dsyms], latest=latest, artifacts=artifacts, downloads=downloads,
                   notarized=not args.skip_notarize, symbolsUploaded=args.upload_symbols, published=False)
    print(json.dumps({'dmg': str(dmg), 'notarized': not args.skip_notarize, 'critical': args.critical,
                      'overriddenReleaseChecks': overridden, 'published': False}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
