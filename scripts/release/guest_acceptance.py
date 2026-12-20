#!/usr/bin/env python3
"""Accept the post-quantum updater an earlier Aux build carries, in a disposable macOS guest.

    guest_acceptance.py run --base-vm IMAGE --from EARLIER --to LATER [--sign-receipt FILE] [--output FILE]
                            [--evidence DIR] [--access exec|ssh] [--ssh-user USER] [--ssh-key FILE] [--keep-guest]
    guest_acceptance.py make-ca --base-vm IMAGE [--access exec|ssh] [--ssh-user USER] [--ssh-key FILE]

package.py notarizes a build that carries the post-quantum updater only with its pq-acceptance.json: the record of
a guest in which that build's own updater, through its real floor broker, installed a later build from the real
origin. `run` writes that record.

EARLIER is the build being accepted: its package.py output folder (its update ZIP is installed), or its update ZIP
or DMG, with the build's sign-receipt.json beside it or named by --sign-receipt. LATER is a later build's package.py
output folder, packaged with --previous EARLIER so its feed carries a delta from it. Either may be packaged with
--skip-notarize. The record goes to --output, by default pq-acceptance.json beside EARLIER's sign-receipt.json, which
is where package.py looks for it.

IMAGE is a Tart macOS 15 or later VM prepared once (docs/releasing.md, "Guest acceptance"): an admin user that is
logged in at boot and has passwordless sudo, /usr/bin/python3 (the Command Line Tools), the Tart Guest Agent for
--access exec (the default) or SSH with a key for --access ssh, no Aux installed, and an acceptance CA made by
`make-ca` in the image and trusted there by hand. `make-ca` works on IMAGE itself, which must be running
(`tart run IMAGE`); it prints the one command a person then runs in the guest's Terminal.

`run` never uses IMAGE itself. It clones it, runs the clone headless with a read-only shared folder, and stops and
deletes the clone when it ends, whatever happened (--keep-guest keeps the stopped clone to inspect). It refuses to
start while another acceptance guest runs, or when two guests already run. In the clone:

  1. LATER's feed, update archive and delta must be the files package-receipt.json records, signed with the EdDSA key
     the app carries; they are laid out as the feed's origin (https://withaux.com for a release) publishes them.
  2. EARLIER is installed from its ZIP or DMG, and must be that build, pointed at LATER's feed URL.
  3. The origin is served inside the guest only: /etc/hosts and a scoped resolver point its name at the guest's
     loopback, where guest-acceptance/origin.py answers DNS and HTTPS with a one-day certificate from the guest's
     acceptance CA. curl over IPv4 and over IPv6 and an NSURLSession probe must each reach that server and nothing
     else, so the update can't come from the public origin.
  4. EARLIER is opened, with Sparkle's automatic checks and installs on and its last check long ago, and left at its
     setup screen: its updater starts at launch and needs no clicks. Its own updater must fetch the feed and the
     delta from the guest's origin, not the full archive, and wait to install.
  5. Aux is quit with SIGINT, as Quit does, and Sparkle installs. The installed app must then be LATER's build with
     the CDHash of LATER's packaged app and an intact signature, open to its setup screen and quit cleanly, with no
     crash report.

Only when every step passed is the record written. Each step's output, a summary.md and the record go to the evidence
folder (by default beside the record). Nothing runs on this Mac's own Aux or its data, and Aux is only ever quit with
SIGINT.
"""
import argparse
import json
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import package  # noqa: E402
from tart_guest import SHARE, Access, DisposableGuest, GuestError, Tart  # noqa: E402

KIT = HERE / 'guest-acceptance'
PREFIX = 'aux-acceptance-'
CA_DIR = '$HOME/aux-acceptance-ca'
ORIGIN_DIR = '$HOME/aux-acceptance-origin'
TRUST = ('sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain '
         '~/aux-acceptance-ca/ca.pem')
HOST_NAME = re.compile(r'[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+')
KIT_SH = f'{SHARE}/kit'
# Group 7 is phased rollout group 0 (7 % 7), so a phased feed offers the update at once.
SPARKLE_DEFAULTS = ('SUEnableAutomaticChecks -bool YES', 'SUAutomaticallyUpdate -bool YES',
                    'SUUpdateGroupIdentifier -int 7', 'SULastCheckTime -date "2001-01-01 00:00:00 +0000"')


class Refused(Exception):
    """A measured fact was false: no record is written. The message says which."""


@dataclass(frozen=True)
class Earlier:
    build: int
    file: Path
    kind: str  # zip or dmg
    signature: Path
    updater: str


@dataclass(frozen=True)
class Later:
    folder: Path
    build: int
    app: Path
    bundle: str
    feed: str
    downloads: str
    appcast: Path
    archive: Path
    delta: Path


def sh_quote(value) -> str:
    return "'" + str(value).replace("'", "'\\''") + "'"


def read_json(path: Path, what: str) -> dict:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise Refused(f'{path}: not a readable {what} ({error})') from error


def require_file(path: Path, sha: str | None = None) -> Path:
    if not path.is_file():
        raise Refused(f'{path} is missing')
    if sha and package.sha256(path) != sha:
        raise Refused(f'{path} is not the file package-receipt.json records')
    return path


def read_earlier(path: Path, sign_receipt: Path | None) -> Earlier:
    path = path.resolve()
    if path.is_dir():
        update = read_json(path / 'package-receipt.json', 'package receipt').get('update') or {}
        if not update.get('name'):
            raise Refused(f'{path}: package-receipt.json records no update archive')
        file, kind = require_file(path / update['name'], update.get('sha256')), 'zip'
        signature = sign_receipt or path / 'sign-receipt.json'
    elif path.suffix in ('.zip', '.dmg'):
        file, kind = require_file(path), path.suffix[1:]
        signature = sign_receipt or path.parent / 'sign-receipt.json'
    else:
        raise Refused(f'{path}: give a package.py output folder, an update ZIP or a DMG')
    receipt = read_json(signature, 'sign receipt')
    if receipt.get('format') != package.SIGN_FORMAT:
        raise Refused(f'{signature} is not from scripts/release/sign.py')
    updater = (receipt.get('pqRelease') or {}).get('updaterReceiptSha256')
    if not updater:
        raise Refused(f'{signature}: this build carries no post-quantum updater, so there is nothing to accept')
    build = (receipt.get('assembly') or {}).get('build')
    if not isinstance(build, int):
        raise Refused(f'{signature} records no build number')
    return Earlier(build, file, kind, signature.resolve(), updater)


def read_later(folder: Path, from_build: int) -> Later:
    folder = folder.resolve()
    receipt = read_json(folder / 'package-receipt.json', 'package receipt')
    build = int(receipt.get('build') or 0)
    if build <= from_build:
        raise Refused(f'{folder} is build {build}, not later than {from_build}')
    if not receipt.get('appcast') or not receipt.get('downloads'):
        raise Refused(f'{folder}: package.py did not finish packaging it')
    app = folder / 'Aux.app'
    info = plistlib.loads(require_file(app / 'Contents/Info.plist').read_bytes())
    delta_name = package.delta_name(str(build), str(from_build))
    delta = next((d for d in receipt.get('deltas', []) if d.get('name') == delta_name), None)
    if not delta:
        raise Refused(f'{folder} has no delta from build {from_build}: package it with --previous for that build')
    later = Later(folder, build, app, info.get('CFBundleIdentifier', ''), info.get('SUFeedURL', ''),
                  receipt['downloads'].rstrip('/'),
                  require_file(folder / 'updates/appcast.xml', receipt['appcast'].get('sha256')),
                  require_file(folder / receipt['update']['name'], receipt['update'].get('sha256')),
                  require_file(folder / 'updates' / delta_name, delta.get('sha256')))
    feed, downloads = urlsplit(later.feed), urlsplit(later.downloads)
    if feed.scheme != 'https' or not HOST_NAME.fullmatch(feed.hostname or '') or feed.port:
        raise Refused(f'the app\'s feed URL {later.feed!r} is not an https URL on a named host')
    if (downloads.scheme, downloads.netloc) != (feed.scheme, feed.netloc):
        raise Refused(f'the downloads ({later.downloads}) are not on the feed\'s origin ({feed.netloc})')
    if not re.fullmatch(r'[A-Za-z0-9.-]+', later.bundle):
        raise Refused(f'unexpected bundle identifier {later.bundle!r}')
    return later


def site_path(site: Path, url: str) -> Path:
    relative = urlsplit(url).path.lstrip('/')
    if not relative or '..' in Path(relative).parts:
        raise Refused(f'{url} has no usable path')
    return site / relative


def lay_out_site(later: Later, site: Path) -> list:
    """The origin as the release publishes it: the feed at its URL's path and the archive and delta under the
    downloads path, byte for byte, each checked against the app's EdDSA key. Returns what was checked."""
    key = plistlib.loads((later.app / 'Contents/Info.plist').read_bytes()).get('SUPublicEDKey')
    if not key:
        raise Refused('the later app carries no SUPublicEDKey')
    package.verify_feed(key, later.appcast)
    checked = ['feed: package-receipt.json bytes, EdDSA signature verified']
    placed = [(later.appcast, later.feed)]
    for path in (later.archive, later.delta):
        url = f'{later.downloads}/{path.name}'
        package.verify_signature(key, package.signed_enclosure(later.appcast, url), path)
        checked.append(f'{path.name}: package-receipt.json bytes, EdDSA signature verified')
        placed.append((path, url))
    for path, url in placed:
        target = site_path(site, url)
        target.parent.mkdir(parents=True, exist_ok=True)
        clone(path, target)
    return checked


def clone(source: Path, target: Path):
    """A copy-on-write clone where the volume allows it, so a release archive takes no new space."""
    if subprocess.run(['cp', '-c', str(source), str(target)], capture_output=True).returncode:
        shutil.copyfile(source, target)


def package_cdhash(app: Path) -> str:
    output = subprocess.run(['codesign', '-dvvv', str(app)], capture_output=True, text=True).stderr
    match = re.search(r'^CDHash=([0-9a-f]+)$', output, re.M)
    if not match:
        raise Refused(f'no CDHash for {app}')
    return match.group(1)


def last_line(output: str, prefix: str) -> str:
    """A guest script's verdict: its last line starting with `prefix`."""
    lines = [line.strip() for line in output.splitlines() if line.startswith(prefix)]
    return lines[-1] if lines else f'{prefix} FAIL (no verdict; output ended {output.strip()[-200:]!r})'


def requested_paths(log: str) -> list:
    """The paths of the GET requests in the origin's log, without their queries."""
    return [parts[1].split('?', 1)[0] for parts in map(str.split, log.splitlines())
            if len(parts) >= 2 and parts[0] == 'GET']


class Evidence:
    """Each step's output and verdict, kept as small text files; summary.md is rewritten after every step."""

    def __init__(self, folder: Path, title: str):
        self.folder, self.title = folder, title
        self.steps: list = []
        folder.mkdir(parents=True, exist_ok=True)

    def keep(self, name: str, text: str) -> str:
        file = f'{len(self.steps) + 1:02d}-{name}.txt'
        (self.folder / file).write_text(text)
        return file

    def step(self, name: str, ok: bool, detail: str, output: str = ''):
        file = self.keep(name, output) if output else ''
        self.steps.append((name, ok, detail, file))
        print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}", flush=True)
        self.write()
        if not ok:
            raise Refused(f'{name}: {detail}')

    def write(self, outcome: str = ''):
        failed = any(not ok for _, ok, _, _ in self.steps)
        lines = [f'# {self.title}', '', f"**{outcome or ('FAIL' if failed else 'running')}**", '',
                 '| Step | Result | Detail | Output |', '|---|---|---|---|']
        for name, ok, detail, file in self.steps:
            cells = (name, 'PASS' if ok else 'FAIL', detail, file)
            lines.append('| ' + ' | '.join(c.replace('|', '\\|').replace('\n', ' ') for c in cells) + ' |')
        (self.folder / 'summary.md').write_text('\n'.join(lines) + '\n')


class Acceptance:
    """The steps in the guest, in order. Each one either records a passing fact or raises Refused."""

    def __init__(self, guest: DisposableGuest, earlier: Earlier, later: Later, package_hash: str,
                 evidence: Evidence, update_timeout: int):
        self.guest, self.earlier, self.later, self.package_hash = guest, earlier, later, package_hash
        self.evidence, self.update_timeout = evidence, update_timeout
        self.host = urlsplit(later.feed).hostname
        self.feed_path = urlsplit(later.feed).path
        self.downloads_path = urlsplit(later.downloads).path.rstrip('/')

    def sh(self, step: str, script: str, timeout: float = 120) -> tuple[int, str]:
        return self.guest.sh(step, script, timeout)

    def kit(self, step: str, script: str, *args, timeout: float = 120) -> str:
        return self.sh(step, f'sh {sh_quote(f"{KIT_SH}/{script}")} {" ".join(map(sh_quote, args))}', timeout)[1]

    def requests(self) -> str:
        return self.sh('requests', f'cat "{ORIGIN_DIR}/requests.log" 2>/dev/null; true', 60)[1]

    def run(self) -> dict:
        self.preflight()
        self.install()
        self.serve_origin()
        self.update()
        cdhash = self.updated_app()
        fetched = [path for path in requested_paths(self.requests()) if path.startswith(self.downloads_path + '/')]
        return {'cdhash': cdhash, 'fetched': fetched}

    def preflight(self):
        rc, output = self.sh('preflight', f"""
            fail() {{ echo "PREFLIGHT: FAIL $*"; exit 0; }}
            [ "$(sysctl -n kern.hv_vmm_present)" = 1 ] || fail not a guest
            version=$(sw_vers -productVersion); echo "macOS $version"
            [ "${{version%%.*}}" -ge 15 ] || fail "macOS $version; the guest needs macOS 15 or later"
            sudo -n true 2>/dev/null || fail "$(id -un) has no passwordless sudo"
            xcode-select -p >/dev/null 2>&1 && /usr/bin/python3 -c 'import ssl' || \
                fail "/usr/bin/python3 needs the Command Line Tools (xcode-select --install)"
            [ -f "{CA_DIR}/ca.pem" ] && [ -f "{CA_DIR}/ca.key" ] || \
                fail "no acceptance CA in the image: guest_acceptance.py make-ca, then trust it"
            [ -d {sh_quote(SHARE)} ] || fail "the shared folder is not mounted at {SHARE}"
            echo "PREFLIGHT: PASS"
        """)
        verdict = last_line(output, 'PREFLIGHT:')
        self.evidence.step('preflight', verdict == 'PREFLIGHT: PASS', verdict, output)

    def install(self):
        output = self.kit('install', 'install.sh', self.earlier.kind, f'{SHARE}/{self.earlier.file.name}',
                          timeout=900)
        verdict = last_line(output, 'INSTALL:')
        parts = verdict.split()
        if not verdict.startswith('INSTALL: PASS') or len(parts) < 4:
            self.evidence.step('install', False, verdict, output)
        if parts[2] != str(self.earlier.build):
            self.evidence.step('install', False, f'installed build {parts[2]}, expected {self.earlier.build}', output)
        self.evidence.step('install', True, f'build {parts[2]} from its {self.earlier.kind.upper()}, CDHash {parts[3]}',
                           output)
        plist = '/Applications/Aux.app/Contents/Info.plist'
        _, output = self.sh('identity', f"""
            echo "feed=$(/usr/libexec/PlistBuddy -c 'Print :SUFeedURL' {plist})"
            echo "bundle=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' {plist})"
        """, 60)
        found = dict(line.split('=', 1) for line in output.splitlines() if '=' in line)
        same = found.get('feed') == self.later.feed and found.get('bundle') == self.later.bundle
        self.evidence.step('identity', same,
                           f"feed {found.get('feed')}, bundle {found.get('bundle')}; the later build's are "
                           f'{self.later.feed}, {self.later.bundle}', output)

    def serve_origin(self):
        host, escaped = self.host, self.host.replace('.', '\\.')
        defaults = '\n'.join(f'defaults write {self.later.bundle} {value}' for value in SPARKLE_DEFAULTS)
        rc, output = self.sh('origin', f"""
            set -e
            {defaults}
            origin="{ORIGIN_DIR}"; ca="{CA_DIR}"
            rm -rf "$origin"; mkdir -p "$origin"; chmod 700 "$origin"
            cp -R {sh_quote(SHARE + '/site')} "$origin/site"
            cp {sh_quote(KIT_SH + '/origin.py')} "$origin/origin.py"
            cd "$origin"
            openssl ecparam -name prime256v1 -genkey -noout -out leaf.key
            openssl req -new -key leaf.key -subj /CN={host} -out leaf.csr
            printf 'subjectAltName=DNS:{host}\\nextendedKeyUsage=serverAuth\\nkeyUsage=critical,digitalSignature\\n' \
                > leaf.ext
            openssl x509 -req -sha256 -in leaf.csr -CA "$ca/ca.pem" -CAkey "$ca/ca.key" -CAcreateserial \
                -CAserial leaf.srl -days 1 -extfile leaf.ext -out leaf.pem 2>/dev/null
            security verify-cert -q -c leaf.pem -p ssl -s {host} >/dev/null 2>&1 || {{
                echo "ORIGIN: FAIL the acceptance CA is not trusted in this image"; exit 0; }}
            sudo -n sed -i '' '/[[:space:]]{escaped}$/d' /etc/hosts
            printf '127.0.0.1 {host}\\n::1 {host}\\n' | sudo -n tee -a /etc/hosts >/dev/null
            sudo -n mkdir -p /etc/resolver
            printf 'nameserver 127.0.0.1\\n' | sudo -n tee /etc/resolver/{host} >/dev/null
            # launchctl submit in a login session can drop privileges before binding ports 53 and 443.
            sudo -n /bin/sh -c '
                nohup /usr/bin/python3 ./origin.py --root ./site --cert ./leaf.pem --key ./leaf.key \
                    --log ./requests.log --dns-name {host} >server.log 2>&1 </dev/null &
                echo $! >server.pid
                sleep 2
                kill -0 "$!"
            ' || {{ cat server.log; echo "ORIGIN: FAIL server exited"; exit 1; }}
            sudo -n dscacheutil -flushcache; sudo -n killall -HUP mDNSResponder
            sleep 1
            echo "ORIGIN: STARTED"
        """)
        verdict = last_line(output, 'ORIGIN:')
        if 'not trusted' in verdict:
            verdict += f'. Once, in the base image: guest_acceptance.py make-ca, then in its Terminal: {TRUST}'
        self.evidence.step('origin', rc == 0 and verdict == 'ORIGIN: STARTED',
                           f'https://{host} in the guest: {verdict}', output)
        # Both address families must reach this server, and so must NSURLSession, which Sparkle uses and which reads
        # more than A and AAAA records: any of them reaching the public origin would test the public release instead.
        for family, loopback in (('4', '127.0.0.1'), ('6', '::1')):
            _, reply = self.sh(f'reach-ipv{family}', f'curl -{family} -sS --max-time 10 -o /dev/null '
                               f'-w "%{{http_code}} %{{remote_ip}}" https://{host}/ 2>&1; true', 60)
            answered = reply.strip() in (f'200 {loopback}', f'404 {loopback}')
            self.evidence.step(f'reach-ipv{family}', answered,
                               f'https://{host}/ over IPv{family}: {reply.strip()!r} (must answer from {loopback})',
                               reply)
        probe = f'/aux-acceptance-probe-{uuid.uuid4().hex}'
        self.sh('reach-nsurlsession', f'nscurl -o /dev/null https://{host}{probe} >/dev/null 2>&1; true', 60)
        self.evidence.step('reach-nsurlsession', probe in requested_paths(self.requests()),
                           f'NSURLSession request for https://{host}{probe} reached the guest\'s origin')

    def update(self):
        launched = self.kit('launch-earlier', 'launch.sh')
        self.gate('gate-earlier', launched)
        # Autoupdate starts before extraction. Quitting during extraction cancels the install.
        rc, waited = self.sh('installer', f"""
            . {sh_quote(KIT_SH + '/lib.sh')}
            for i in $(seq 1 {self.update_timeout}); do
                if installer_running && staged_update {self.later.bundle} {self.package_hash}; then
                    echo "installer ready after ${{i}}s"; exit 0
                fi
                sleep 1
            done
            echo "installer did not stage a verified app"; exit 1
        """, self.update_timeout + 60)
        self.evidence.step('installer', rc == 0, f'{waited.strip()}: Sparkle downloaded an update and waits to install',
                           waited)
        log = self.requests()
        paths = requested_paths(log)
        delta, archive = (f'{self.downloads_path}/{path.name}' for path in (self.later.delta, self.later.archive))
        self.evidence.step('fetched', self.feed_path in paths and delta in paths and archive not in paths,
                           f'from the guest\'s origin: feed {self.feed_path in paths}, delta {self.later.delta.name} '
                           f'{delta in paths}, full archive {archive in paths} (must be false)', log)
        output = self.kit('quit-earlier', 'quit.sh', timeout=90)
        verdict = last_line(output, 'QUIT:')
        self.evidence.step('quit-earlier', verdict.startswith('QUIT: PASS'), f'SIGINT quit of build '
                           f'{self.earlier.build}: {verdict}', output)
        rc, installed = self.sh('installed', f'. {sh_quote(KIT_SH + "/lib.sh")}; for i in $(seq 1 240); do '
                                f'[ "$(build)" = {self.later.build} ] && ! installer_running && '
                                '{ echo "build $(build) after ${i}s"; exit 0; }; sleep 1; done; '
                                'echo "still build $(build)"; exit 1', 300)
        self.evidence.step('installed', rc == 0, installed.strip(), installed)

    def gate(self, name: str, before: str = ''):
        output = self.kit(name, 'gate.sh', 'setup', timeout=150)
        verdict = last_line(output, 'GATE setup:')
        self.evidence.step(name, verdict == 'GATE setup: PASS', verdict, before + output)

    def updated_app(self) -> str:
        launched = self.kit('launch-later', 'launch.sh')
        self.gate('gate-later', launched)
        _, output = self.sh('signature', 'app=/Applications/Aux.app; codesign --verify --deep --strict "$app" && '
                            'echo "codesign strict deep: ok"; spctl -a -vv "$app" 2>&1; '
                            'codesign -dvvv "$app" 2>&1 | grep "^CDHash="', 60)
        found = re.search(r'^CDHash=([0-9a-f]+)', output, re.M)
        cdhash = found.group(1) if found else None
        self.evidence.step('signature', 'codesign strict deep: ok' in output and cdhash == self.package_hash,
                           f'installed CDHash {cdhash}, the packaged app\'s {self.package_hash}', output)
        output = self.kit('quit-later', 'quit.sh', timeout=90)
        verdict = last_line(output, 'QUIT:')
        _, reports = self.sh('crashes', 'ls ~/Library/Logs/DiagnosticReports /Library/Logs/DiagnosticReports '
                             '2>/dev/null; true', 30)
        crashes = [line for line in reports.splitlines() if re.search(r'\b(Aux|aux-daemon)\b', line)]
        self.evidence.step('quit-later', verdict.startswith('QUIT: PASS') and not crashes,
                           f"{verdict}; crash reports: {', '.join(crashes) or 'none'}", output + reports)
        return cdhash


def stop_origin(guest: DisposableGuest):
    """Best effort: the clone is stopped next anyway, and a failure here must not hide why the run stopped."""
    try:
        guest.sh('stop-origin', f"""
            cd "{ORIGIN_DIR}" || exit 0
            pid=$(cat server.pid 2>/dev/null)
            case "$pid" in ''|*[!0-9]*) exit 0;; esac
            if ps -p "$pid" -o command= | grep -Fq ' ./origin.py --root ./site '; then
                sudo -n kill "$pid" || true
            fi
        """, 60)
    except GuestError:
        pass


def write_record(path: Path, record: dict):
    temporary = path.with_name(f'.{path.name}.partial')
    temporary.write_text(json.dumps(record, indent=1) + '\n')
    temporary.replace(path)


def accept(args, tart: Tart) -> Path:
    earlier = read_earlier(args.earlier, args.sign_receipt)
    later = read_later(args.later, earlier.build)
    output = (args.output or earlier.signature.parent / 'pq-acceptance.json').resolve()
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    evidence = Evidence((args.evidence or output.parent / 'pq-acceptance-evidence' /
                         f'{earlier.build}-to-{later.build}-{stamp}').resolve(),
                        f'Guest acceptance of build {earlier.build} updating to {later.build}')
    print(f'Evidence: {evidence.folder}', flush=True)
    package_hash = package_cdhash(later.app)
    name = f'{PREFIX}{earlier.build}-{later.build}-{stamp}'
    with tempfile.TemporaryDirectory(prefix='aux-acceptance-') as work:
        work = Path(work)
        try:
            checked = lay_out_site(later, work / 'site')
        except SystemExit as error:  # package.py's verifiers refuse with SystemExit
            evidence.step('feed', False, str(error))
        evidence.step('feed', True, '; '.join(checked))
        shutil.copytree(KIT, work / 'kit')
        clone(earlier.file, work / earlier.file.name)
        try:
            with DisposableGuest(tart, args.base_vm, name, PREFIX, work, evidence.folder / 'tart-run.log',
                                 keep=args.keep_guest) as guest:
                try:
                    facts = Acceptance(guest, earlier, later, package_hash, evidence, args.update_timeout).run()
                finally:
                    stop_origin(guest)
        except GuestError as error:
            evidence.step('guest', False, str(error))
    record = {'format': package.PQ_ACCEPTANCE_FORMAT, 'result': 'updated', 'fromBuild': earlier.build,
              'toBuild': later.build, 'updaterReceiptSha256': earlier.updater, 'install': 'user',
              'origin': f'https://{urlsplit(later.feed).netloc}', 'feed': later.feed, 'fetched': facts['fetched'],
              'installedCdhash': facts['cdhash'], 'guest': name, 'baseVm': args.base_vm,
              'evidence': str(evidence.folder), 'at': datetime.now().astimezone().isoformat(timespec='seconds')}
    write_record(output, record)
    shutil.copy2(output, evidence.folder / 'pq-acceptance.json')
    evidence.write(f'PASS: {output}')
    return output


def make_ca(args, tart: Tart):
    """The acceptance CA, made once in the base image itself, which must be running. Its key stays in the image."""
    if args.base_vm not in tart.running():
        raise Refused(f'{args.base_vm} is not running: start it with `tart run {args.base_vm}`, so that its Terminal '
                      'is at hand to trust the CA')
    rc, output = tart.sh(args.base_vm, f""": step=make-ca
        set -e
        mkdir -p "{CA_DIR}"; chmod 700 "{CA_DIR}"; cd "{CA_DIR}"
        if [ ! -f ca.pem ]; then
            openssl ecparam -name prime256v1 -genkey -noout -out ca.key
            chmod 600 ca.key
            openssl req -x509 -new -sha256 -key ca.key -days 3650 \
                -subj "/CN=Aux guest acceptance CA ($(scutil --get LocalHostName))" \
                -addext basicConstraints=critical,CA:TRUE,pathlen:0 -addext keyUsage=critical,keyCertSign -out ca.pem
            echo made
        fi
        openssl x509 -in ca.pem -noout -subject -fingerprint -sha256
    """)
    if rc:
        raise Refused(f'{args.base_vm}: making the CA failed:\n{output}')
    print(output.strip())
    print(f'\nThe CA is in {args.base_vm} at ~/aux-acceptance-ca. macOS trusts a new root only with a person\'s '
          f'consent, so once, in that guest\'s Terminal, run:\n\n  {TRUST}\n\nthen shut the guest down. Every clone '
          'of the image inherits the CA and its trust; nothing else does.')


def main(argv=None, tart: Tart | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)
    run = commands.add_parser('run', help="accept the earlier build's updater")
    ca = commands.add_parser('make-ca', help='make the acceptance CA in the running base image')
    for command in (run, ca):
        command.add_argument('--base-vm', required=True, help='the prepared Tart base image')
        command.add_argument('--access', choices=('exec', 'ssh'), default='exec', help='how scripts reach the guest')
        command.add_argument('--ssh-user', default='admin', help='the guest admin user, for --access ssh')
        command.add_argument('--ssh-key', type=Path, help='its private key, for --access ssh')
        command.add_argument('--tart', default='tart', help='the tart executable')
    run.add_argument('--from', dest='earlier', type=Path, required=True,
                     help="the build being accepted: its package.py folder, update ZIP or DMG")
    run.add_argument('--to', dest='later', type=Path, required=True,
                     help='a later build\'s package.py folder, with a delta from --from')
    run.add_argument('--sign-receipt', type=Path, help="--from's sign-receipt.json, if not beside its ZIP or DMG")
    run.add_argument('--output', type=Path, help="default: pq-acceptance.json beside --from's sign-receipt.json")
    run.add_argument('--evidence', type=Path, help='default: pq-acceptance-evidence/<from>-to-<to>-<time> beside it')
    run.add_argument('--update-timeout', type=int, default=300,
                     help='seconds to wait for the updater to download the update (default 300)')
    run.add_argument('--keep-guest', action='store_true', help='keep the stopped clone to inspect, not delete it')
    args = parser.parse_args(argv)
    tart = tart or Tart(args.tart, Access(args.access, args.ssh_user, args.ssh_key))
    try:
        if args.command == 'make-ca':
            make_ca(args, tart)
            return 0
        output = accept(args, tart)
    except (Refused, GuestError) as error:
        print(f'guest acceptance: no record written: {error}', file=sys.stderr)
        return 1
    print(f'PASS: {output}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
