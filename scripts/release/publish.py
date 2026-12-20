#!/usr/bin/env python3
"""Upload a packaged Aux release's downloads to Cloudflare R2 and check each public copy.

    publish.py --release DIR [--dry-run] [--bucket aux-downloads] [--sums-only]

DIR is a folder scripts/release/package.py finished. Its DMG, update ZIP and deltas, exactly as
package-receipt.json recorded them (name, size, SHA-256), are sent create-only to the bucket as
downloads/<name> and then read back from the URL the receipt names (<downloads>/<name>) until the
public SHA-256 matches. Nothing else is sent: the feed (updates/appcast.xml) and latest.json are the
website's to serve, deployed after the downloads read back. SHA256SUMS, written beside the files, is
for a GitHub release of the same build.

Credentials come from the environment: AUX_R2_ACCOUNT_ID, AUX_R2_ACCESS_KEY_ID and AUX_R2_SECRET_ACCESS_KEY,
an R2 API token with Object Read & Write on the bucket (AUX_R2_BUCKET, default aux-downloads). --dry-run checks
the files and prints the plan without credentials or network.

Each PutObject carries If-None-Match: *, which R2 evaluates atomically, so a published file is never replaced,
even by two uploads at once. The receipt notes a file under unverifiedUploads before it is sent; a rerun that
finds the note and the key does not send it again, only reads it back. Wrangler's `r2 object put` refuses files
over 300 MiB, so this sends one S3 PutObject (R2 takes up to 4.995 GiB in one part) straight from the file.
"""
import argparse
import datetime
import hashlib
import hmac
import http.client
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PART = 64 * 1024 * 1024
MAXIMUM = 4995 * 1024 * 1024  # R2's single-part limit
PREFIX = 'downloads/'
DEFAULT_BUCKET = 'aux-downloads'
# Cloudflare refuses Python's default User-Agent in front of a website Worker.
USER_AGENT = 'aux-release-check/1'


def sha256(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def write_json(path: Path, data: dict):
    temporary = path.with_name(f'.{path.name}.{os.getpid()}')
    temporary.write_text(json.dumps(data, indent=1) + '\n')
    temporary.replace(path)


def signing_key(secret: str, day: str, region: str = 'auto', service: str = 's3') -> bytes:
    key = hmac.new(('AWS4' + secret).encode(), day.encode(), hashlib.sha256).digest()
    for part in (region, service, 'aws4_request'):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    return key


def sign_request(method: str, host: str, uri: str, query: dict, headers: dict, payload: str, key_id: str,
                 secret: str, now: datetime.datetime, region: str = 'auto', service: str = 's3') -> dict:
    """AWS Signature Version 4: the headers to send, authorization included."""
    amz, day = now.strftime('%Y%m%dT%H%M%SZ'), now.strftime('%Y%m%d')
    signed = {k.lower(): str(v).strip() for k, v in headers.items()} | {
        'host': host, 'x-amz-date': amz, 'x-amz-content-sha256': payload}
    names = sorted(signed)
    canonical_query = '&'.join(f'{urllib.parse.quote(k, safe="-_.~")}={urllib.parse.quote(v, safe="-_.~")}'
                               for k, v in sorted(query.items()))
    canonical = '\n'.join([method, uri, canonical_query, ''.join(f'{n}:{signed[n]}\n' for n in names),
                           ';'.join(names), payload])
    scope = f'{day}/{region}/{service}/aws4_request'
    to_sign = '\n'.join(['AWS4-HMAC-SHA256', amz, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    signature = hmac.new(signing_key(secret, day, region, service), to_sign.encode(), hashlib.sha256).hexdigest()
    signed['authorization'] = (f'AWS4-HMAC-SHA256 Credential={key_id}/{scope}, SignedHeaders={";".join(names)}, '
                               f'Signature={signature}')
    return signed


class R2:
    def __init__(self, bucket: str, environ=os.environ):
        missing = [n for n in ('AUX_R2_ACCOUNT_ID', 'AUX_R2_ACCESS_KEY_ID', 'AUX_R2_SECRET_ACCESS_KEY') if not environ.get(n)]
        if missing:
            raise SystemExit(f'Set {", ".join(missing)} (an R2 API token with Object Read & Write on {bucket})')
        self.key_id, self.secret = environ['AUX_R2_ACCESS_KEY_ID'], environ['AUX_R2_SECRET_ACCESS_KEY']
        self.host = f"{environ['AUX_R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
        self.bucket = bucket

    def call(self, method: str, key: str, body=None, headers=None, payload=None):
        uri = '/' + urllib.parse.quote(f'{self.bucket}/{key}')
        payload = payload or hashlib.sha256(b'').hexdigest()
        signed = sign_request(method, self.host, uri, {}, headers or {}, payload, self.key_id, self.secret,
                              datetime.datetime.now(datetime.timezone.utc))
        request = urllib.request.Request(f'https://{self.host}{uri}', data=body, method=method, headers=signed)
        try:
            with urllib.request.urlopen(request, timeout=3600) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                raise SystemExit(f'R2 refused the credentials ({method} {uri}: HTTP {error.code}); the token may have '
                                 'expired or lack write access to the bucket') from None
            raise

    def exists(self, key: str) -> bool:
        try:
            self.call('HEAD', key)
            return True
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return False
            raise

    def put(self, path: Path, key: str, digest: str):
        """Create-only: R2 answers 412 when the key exists."""
        size = path.stat().st_size
        headers = {'content-type': 'application/octet-stream', 'content-length': str(size), 'if-none-match': '*'}
        with path.open('rb') as body:
            try:
                self.call('PUT', key, body=body, headers=headers, payload=digest)
            except urllib.error.HTTPError as error:
                if error.code == 412:
                    raise SystemExit(f'{key} already exists; published files are never replaced') from None
                raise


def download_request(url: str) -> urllib.request.Request:
    return urllib.request.Request(url, headers={'Cache-Control': 'no-cache', 'User-Agent': USER_AGENT})


def read_back(url: str, want: str) -> str | None:
    """Why the public copy isn't shown to be the file with SHA-256 want; None when it is."""
    digest = hashlib.sha256()
    request = download_request(url)
    try:
        with urllib.request.urlopen(request, timeout=600) as response:
            while chunk := response.read(PART):
                digest.update(chunk)
    except (OSError, http.client.HTTPException) as error:
        return f'{url} could not be read back ({error})'
    if digest.hexdigest() != want:
        return f'{url} SHA-256 {digest.hexdigest()} does not match {want}'
    return None


def location(release: Path, name: str) -> Path:
    """Where package.py leaves a recorded download: the DMG and ZIP in the folder, deltas in updates/."""
    return release / ('updates' if name.endswith('.delta') else '') / name


def plan(release: Path) -> list:
    """What to send: each download the package recorded, checked against its bytes on disk now."""
    receipt = json.loads((release / 'package-receipt.json').read_text())
    if not receipt.get('notarized'):
        raise SystemExit(f'{release}: a dry-run package (--skip-notarize) is never uploaded')
    if receipt.get('overriddenReleaseChecks'):
        raise SystemExit(f'{release}: packaged with --override-release-checks '
                         f'({"; ".join(receipt["overriddenReleaseChecks"])}); only a release is uploaded')
    if receipt.get('published'):
        raise SystemExit(f'{release}: already published; a fix is a new build number')
    downloads = receipt.get('downloads', '').rstrip('/')
    if not downloads.startswith('https://'):
        raise SystemExit(f'{release}: the receipt records no https downloads URL')
    rows = []
    for artifact in receipt.get('artifacts') or []:
        name = artifact['name']
        if '/' in name or name.startswith('.'):
            raise SystemExit(f'{release}: unexpected artifact name {name!r}')
        path = location(release, name)
        if not path.is_file() or path.stat().st_size != artifact['bytes'] or sha256(path) != artifact['sha256']:
            raise SystemExit(f'{path}: not the file package-receipt.json recorded')
        if artifact['bytes'] > MAXIMUM:
            raise SystemExit(f'{path} is over R2\'s single-part limit')
        rows.append({**artifact, 'path': path, 'key': PREFIX + name, 'url': f'{downloads}/{name}'})
    if not any(row['name'].endswith('.dmg') for row in rows) or not any(row['name'].endswith('.zip') for row in rows):
        raise SystemExit(f'{release}: the receipt records no DMG and update ZIP')
    return rows


def write_sums(release: Path, rows: list) -> Path:
    """SHA256SUMS in shasum's format, for a GitHub release of the same files."""
    sums = release / 'SHA256SUMS'
    sums.write_text(''.join(f"{row['sha256']}  {row['name']}\n" for row in rows))
    return sums


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--release', type=Path, required=True)
    parser.add_argument('--bucket', default=os.environ.get('AUX_R2_BUCKET') or DEFAULT_BUCKET)
    parser.add_argument('--dry-run', action='store_true', help='check and print the plan; no credentials or network')
    args = parser.parse_args()
    release = args.release.resolve()
    rows = plan(release)
    sums = write_sums(release, rows)
    if args.dry_run:
        for row in rows:
            print(f"would put {row['path'].relative_to(release)} -> r2://{args.bucket}/{row['key']} "
                  f"({row['bytes']} bytes, {row['sha256']}), then read back {row['url']}")
        print(f'wrote {sums}')
        return 0

    receipt_path = release / 'package-receipt.json'
    r2 = R2(args.bucket)
    for row in rows:
        receipt = json.loads(receipt_path.read_text())
        sent = {'sha256': row['sha256'], 'key': row['key'], 'bucket': args.bucket}
        uploaded = receipt.get('uploads', {}).get(row['name'])
        if uploaded and all(uploaded.get(k) == v for k, v in sent.items()):
            print(f"{row['key']}: already uploaded and verified")
            continue
        notes = receipt.setdefault('unverifiedUploads', {})
        resumed = all(notes.get(row['name'], {}).get(k) == v for k, v in sent.items())
        if r2.exists(row['key']):
            if not resumed:
                raise SystemExit(f"{row['key']} already exists; published files are never replaced")
        else:
            # Noted first: a run that stops after this leaves a rerun the way to the read-back.
            notes[row['name']] = {**sent, 'reason': 'the upload did not finish'}
            write_json(receipt_path, receipt)
            r2.put(row['path'], row['key'], row['sha256'])
        reason = read_back(row['url'], row['sha256'])
        receipt = json.loads(receipt_path.read_text())
        notes = receipt.setdefault('unverifiedUploads', {})
        if reason:
            notes[row['name']] = {**sent, 'reason': reason}
            write_json(receipt_path, receipt)
            raise SystemExit(f"{row['key']}: sent, but its public copy is not verified: {reason}. Run this again to "
                             'check it; the file is not sent twice.')
        notes.pop(row['name'], None)
        if not notes:
            receipt.pop('unverifiedUploads')
        receipt.setdefault('uploads', {})[row['name']] = {**sent, 'url': row['url'],
            'at': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')}
        write_json(receipt_path, receipt)
        print(f"{row['key']}: {row['bytes']} bytes, public SHA-256 matches")
    receipt = json.loads(receipt_path.read_text())
    receipt['uploaded'] = True
    write_json(receipt_path, receipt)
    print(f'uploaded; wrote {sums}. Next: deploy latest.json, then updates/appcast.xml, on the website')
    return 0


if __name__ == '__main__':
    sys.exit(main())
