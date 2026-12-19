"""Inspect the proposed source tree or package one clean commit, including its file inventory."""
import argparse
from collections import Counter
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PROJECT = 'computer-use' if (ROOT / 'Sources/AuxComputerUseKit').is_dir() else 'browser'
DENIED = {'.git', 'node_modules', '.build', '.DS_Store', 'DerivedData', 'xcuserdata', '.ssh', '.gnupg'}
SUFFIXES = {'.p8', '.p12', '.key', '.pem', '.mobileprovision', '.provisionprofile', '.keychain-db',
            '.xcuserstate', '.db', '.sqlite', '.dmg', '.ipa', '.zip', '.tgz', '.tar', '.log', '.xcarchive'}
ACTIONS = re.compile(r'^\s*(?:-\s*)?uses:\s*(\S+)', re.M)


# The one workflow that holds release credentials: it runs only when someone dispatches it (docs/releasing.md).
RELEASE_WORKFLOW = '.github/workflows/release.yml'
# The only person who may start or re-run it, and only from main (.github/settings/README.md).
MAINTAINER = 'robzilla1738'
RELEASE_GUARD = re.compile(r'^    if: ' + re.escape(
    f"github.actor == '{MAINTAINER}' && github.triggering_actor == '{MAINTAINER}' && github.ref == 'refs/heads/main'")
    + r'(?: && [^|\n]+)?[ \t]*$', re.M)
# Secrets its build and package jobs may read without a reviewer: signing, notarization, feed keys and the crash
# reporter. Anything else, publishing included, waits for the release environment's reviewers.
UNREVIEWED_SECRETS = {
    'AUX_DEVELOPER_ID_P12', 'AUX_DEVELOPER_ID_P12_PASSWORD', 'AUX_DAEMON_PROFILE', 'AUX_PQ_BROKER_PROFILE',
    'AUX_CRASH_DSN', 'AUX_NOTARY_KEY', 'AUX_NOTARY_KEY_ID', 'AUX_NOTARY_ISSUER', 'AUX_SPARKLE_ED_KEY',
    'AUX_PQ_RELEASE_KEY', 'SENTRY_AUTH_TOKEN'}


def manual_only(text):
    """Whether a workflow runs only on a manual dispatch with read-only defaults, every job runs only for the maintainer
    on main, and every job that can write to the repository or read a publishing secret waits for the release
    environment's reviewers."""
    text = re.sub(r'(?m)^[ \t]*#.*\n|[ \t]+#.*$', '', text)
    triggers = re.search(r'^on:\n((?:[ \t]+.*\n|\n)*)', text, re.M)
    events = re.findall(r'^  (\w+):', triggers.group(1), re.M) if triggers else []
    head, jobs_header, body = text.partition('\njobs:\n')
    defaults = re.search(r'^permissions:\n((?:[ \t]+.*\n)+)', head, re.M)
    rest = head.replace(defaults.group(0), '') if defaults else head
    if (events != ['workflow_dispatch'] or not jobs_header or re.search(r'pull_request_target|write-all', text)
            or not defaults or 'write' in defaults.group(1) or re.search(r'\$\{\{[^}]*\bsecrets\b|:\s*write\b', rest)):
        return False
    jobs = re.split(r'^  (?=[\w-]+:\s*$)', body, flags=re.M)
    if jobs[0].strip():
        return False
    for job in jobs[1:]:
        # Every job starts only for the maintainer on main. An `||` after the guard could reopen it, so none may follow.
        if len(re.findall(r'^    if:', job, re.M)) != 1 or not RELEASE_GUARD.search(job):
            return False
        if re.search(r'^    environment: release[ \t]*$', job, re.M):
            continue
        used = [name for expression in re.findall(r'\$\{\{(.*?)\}\}', job, re.S)
                for name in re.findall(r'\bsecrets\b(?:\.(\w+))?', expression)]
        if re.search(r':\s*write\b', job) or any(name not in UNREVIEWED_SECRETS for name in used):
            return False
    return True


def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT)


def files():
    entries = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').decode().split('\0')[:-1]
    if len(set(entries)) != len(entries):
        raise ValueError('Unmerged source files')
    folded = set()
    for name in sorted(entries):
        path = Path(name)
        if (name.casefold() in folded or path.is_absolute() or '..' in path.parts or any(ord(c) < 32 for c in name)
                or set(path.parts) & DENIED or path.suffix.lower() in SUFFIXES or path.parts[0] in {'out', 'dist'}
                or (path.name.startswith('.env') and path.name != '.env.example')):
            raise ValueError('Check unexpected source path ' + repr(name))
        folded.add(name.casefold())
        f = ROOT / path
        if f.is_symlink() or not f.is_file() or f.resolve() != f:
            raise ValueError('Expected a regular file at ' + name)
        if name.startswith('.github/workflows/'):
            text = f.read_text()
            for action in ACTIONS.findall(text):
                if not re.fullmatch(r'[\w./-]+@[0-9a-f]{40}', action):
                    raise ValueError('Pin the action to a commit in ' + name)
            privileged = re.search(r'pull_request_target|self-hosted|secrets\.|write-all|contents:\s*write', text)
            if privileged and not (name == RELEASE_WORKFLOW and manual_only(text)):
                raise ValueError('Unprivileged source checks only in ' + name)
        yield name, f


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verify(stage):
    inventory = {}
    for name, f in files():
        data = f.read_bytes()
        dest = stage / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        inventory[name] = [digest(data), len(data), 0o755 if f.stat().st_mode & 0o111 else 0o644]
    for required in ['LICENSE', 'NOTICE', 'README.md', 'SECURITY.md', 'CONTRIBUTING.md']:
        if required not in inventory:
            raise ValueError('Missing ' + required)
    if b'Apache License' not in (stage / 'LICENSE').read_bytes():
        raise ValueError('Review root license')
    config = stage.parent / 'rules.toml'
    config.write_text('[extend]\nuseDefault = true\n')
    result = subprocess.run(['gitleaks', 'dir', str(stage), '--ignore-gitleaks-allow', '--no-banner',
                             '--redact=100', '--config', str(config), '--gitleaks-ignore-path', str(stage.parent),
                             '--exit-code', '0', '-f', 'json', '-r', '-'], cwd=stage.parent, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        raise RuntimeError('Source scan did not complete')
    matches = Counter()
    for lead in json.loads(result.stdout) or []:
        path = Path(lead['File'])
        name = str(path.relative_to(stage) if path.is_absolute() else path)
        matches[name, lead['RuleID'], inventory[name][0]] += 1
    expected = json.loads((stage / 'scripts/scan-reviews.json').read_text())
    for review in expected:
        key = review['path'], review['rule'], review['sha256']
        if not review['reason'] or matches.get(key) != review['count']:
            raise ValueError('Recheck changed scan review in ' + key[0])
        del matches[key]
    if matches:
        for name, rule, _ in matches:
            print('Review', rule, 'in', name)
        raise ValueError('Review pending. Findings have been redacted.')
    print('Checked', len(inventory), 'source files and', len(expected), 'file-specific reviews')
    return inventory


def package(stage, inventory, directory):
    if git('status', '--porcelain', '-z', '--untracked-files=all'):
        raise ValueError('Packaging requires an unchanged checkout')
    revision = git('rev-parse', '--verify', 'HEAD').decode().strip()
    if not re.fullmatch('[a-f0-9]{40}', revision):
        raise ValueError('Expected a full revision')
    directory = directory.resolve()
    if directory.is_relative_to(ROOT):
        raise ValueError('Choose an output directory outside the source tree')
    directory.mkdir(parents=True, exist_ok=True)
    prefix = PROJECT + '-' + revision
    archive = directory / (prefix + '.tar.gz')
    manifest = directory / (prefix + '.json')
    # Archive the exact bytes that passed review. Ignore archive attributes and local ownership.
    with archive.open('xb') as out, gzip.GzipFile(fileobj=out, mode='wb', filename='', mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode='w|') as tar:
            for name, (sha, size, mode) in inventory.items():
                blob = (stage / name).read_bytes()
                if digest(blob) != sha:
                    raise ValueError('Input changed during packaging')
                entry = tarfile.TarInfo(prefix + '/' + name)
                entry.mode, entry.size = mode, size
                tar.addfile(entry, io.BytesIO(blob))
    with tarfile.open(archive) as tar:
        if tar.getnames() != [prefix + '/' + name for name in inventory]:
            raise ValueError('Unexpected archive entries')
        for member, expected in zip(tar.getmembers(), inventory.values(), strict=True):
            if not member.isfile() or digest(tar.extractfile(member).read()) != expected[0]:
                raise ValueError('Archive mismatch')
    with manifest.open('x') as out:
        json.dump({'project': PROJECT, 'commit': revision, 'columns': ['sha256', 'bytes', 'mode'],
                   'files': inventory}, out, indent=2)
        out.write('\n')
    with (directory / (prefix + '.sha256')).open('x') as sums:
        for f in [archive, manifest]:
            print(digest(f.read_bytes()), ' ' + f.name, file=sums)
    print('Verified', archive.name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--package', type=Path, metavar='OUTPUT')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='source-check-') as work:
        stage = Path(work) / 'source'
        inventory = verify(stage)
        if args.package:
            package(stage, inventory, args.package)
