"""Offline checks for release publishing: request signing, create-only puts, the read-back and the upload plan."""
import datetime
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import publish  # noqa: E402
import github_assets  # noqa: E402

# AWS's published Signature Version 4 examples for S3 (the GET with a Range header and the PUT of
# "Welcome to Amazon S3."), with their documented signatures.
KEY_ID, SECRET = 'AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
WHEN = datetime.datetime(2013, 5, 24, tzinfo=datetime.timezone.utc)
EMPTY = hashlib.sha256(b'').hexdigest()


class GitHubAssets(unittest.TestCase):
    image = 'Aux-1.2.3-55.dmg'
    archive = 'Aux-1.2.3-55.zip'

    def sums(self, *files):
        return ''.join(f'{EMPTY}  {name}\n' for name in files)

    def test_rejects_mixed_builds_duplicates_and_non_archives(self):
        for extra in [self.image, 'Aux-1.2.3-54.zip', '../secret', 'Aux55-55.delta', 'Aux54-53.delta']:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                github_assets.manifest(self.sums(self.image, self.archive, extra))
        with self.assertRaises(ValueError):
            github_assets.manifest(self.sums(self.image))

    @patch('github_assets.urllib.request.urlopen')
    def test_every_asset_must_match(self, fetch):
        sums = self.sums(self.image, self.archive, 'Aux55-54.delta')
        with tempfile.TemporaryDirectory() as d:
            fetch.side_effect = lambda *args, **kw: io.BytesIO(b'')
            self.assertEqual(github_assets.stage(sums, Path(d)/'ok'), '1.2.3-55')
            self.assertEqual((Path(d)/'ok/SHA256SUMS').read_text(), sums)
            for call in fetch.call_args_list:
                self.assertEqual(call.args[0].get_header('User-agent'), publish.USER_AGENT)
            fetch.side_effect = lambda *args, **kw: io.BytesIO(b'wrong')
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                github_assets.stage(sums, Path(d)/'wrong')


class Signing(unittest.TestCase):
    def test_get_vector(self):
        headers = publish.sign_request('GET', 'examplebucket.s3.amazonaws.com', '/test.txt', {}, {'Range': 'bytes=0-9'},
                                       EMPTY, KEY_ID, SECRET, WHEN, region='us-east-1')
        self.assertEqual(headers['authorization'],
                         'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
                         'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, '
                         'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')

    def test_put_vector(self):
        payload = hashlib.sha256(b'Welcome to Amazon S3.').hexdigest()
        headers = publish.sign_request('PUT', 'examplebucket.s3.amazonaws.com', '/test%24file.text', {},
                                       {'Date': 'Fri, 24 May 2013 00:00:00 GMT',
                                        'x-amz-storage-class': 'REDUCED_REDUNDANCY'},
                                       payload, KEY_ID, SECRET, WHEN, region='us-east-1')
        self.assertTrue(headers['authorization'].endswith(
            'Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd'))


class Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def r2():
    return publish.R2('aux-downloads', {'AUX_R2_ACCOUNT_ID': 'acct', 'AUX_R2_ACCESS_KEY_ID': KEY_ID,
                                        'AUX_R2_SECRET_ACCESS_KEY': SECRET})


class Puts(unittest.TestCase):
    def test_credentials_come_from_the_environment(self):
        with self.assertRaises(SystemExit) as refused:
            publish.R2('aux-downloads', {'AUX_R2_ACCOUNT_ID': 'acct'})
        self.assertIn('AUX_R2_ACCESS_KEY_ID', str(refused.exception))

    def test_put_is_create_only_and_signs_the_file_digest(self):
        sent = []
        with tempfile.NamedTemporaryFile() as file, \
                patch('urllib.request.urlopen', lambda request, timeout: sent.append(request) or Response(b'')):
            Path(file.name).write_bytes(b'archive')
            digest = hashlib.sha256(b'archive').hexdigest()
            r2().put(Path(file.name), 'downloads/Aux-1.0.0-901.zip', digest)
        request = sent[0]
        self.assertEqual((request.get_method(), request.full_url),
                         ('PUT', 'https://acct.r2.cloudflarestorage.com/aux-downloads/downloads/Aux-1.0.0-901.zip'))
        headers = {k.lower(): v for k, v in request.header_items()}
        self.assertEqual(headers['if-none-match'], '*')
        self.assertEqual(headers['x-amz-content-sha256'], digest)
        self.assertIn('if-none-match', headers['authorization'])

    def test_an_existing_key_is_never_replaced(self):
        def exists(request, timeout):
            raise urllib.error.HTTPError(request.full_url, 412, 'Precondition Failed', {}, io.BytesIO())
        with tempfile.NamedTemporaryFile() as file, patch('urllib.request.urlopen', exists), \
                self.assertRaises(SystemExit) as refused:
            r2().put(Path(file.name), 'downloads/x.zip', EMPTY)
        self.assertIn('never replaced', str(refused.exception))

    def test_read_back_compares_the_public_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'Aux-1.0.0-901.dmg'
            path.write_bytes(b'dmg')
            self.assertIsNone(publish.read_back(path.as_uri(), hashlib.sha256(b'dmg').hexdigest()))
            self.assertIn('does not match', publish.read_back(path.as_uri(), EMPTY))
            self.assertIn('could not be read back', publish.read_back((Path(directory) / 'gone').as_uri(), EMPTY))


class Plan(unittest.TestCase):
    def release(self, directory, **receipt):
        release = Path(directory)
        (release / 'updates').mkdir()
        files = {'Aux-1.0.0-901.dmg': b'dmg', 'Aux-1.0.0-901.zip': b'zip', 'updates/Aux901-900.delta': b'delta'}
        for name, data in files.items():
            (release / name).write_bytes(data)
        artifacts = [{'name': Path(name).name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
                     for name, data in files.items()]
        (release / 'package-receipt.json').write_text(json.dumps({
            'notarized': True, 'overriddenReleaseChecks': [], 'published': False,
            'downloads': 'https://withaux.com/downloads', 'artifacts': artifacts, **receipt}))
        return release

    def test_only_recorded_files_under_downloads(self):
        with tempfile.TemporaryDirectory() as directory:
            release = self.release(directory)
            (release / 'updates/appcast.xml').write_text('feed')
            (release / 'latest.json').write_text('{}')
            rows = publish.plan(release)
            self.assertEqual([(row['key'], row['url']) for row in rows], [
                ('downloads/Aux-1.0.0-901.dmg', 'https://withaux.com/downloads/Aux-1.0.0-901.dmg'),
                ('downloads/Aux-1.0.0-901.zip', 'https://withaux.com/downloads/Aux-1.0.0-901.zip'),
                ('downloads/Aux901-900.delta', 'https://withaux.com/downloads/Aux901-900.delta')])
            sums = publish.write_sums(release, rows)
            self.assertEqual(sums.read_text().splitlines()[0],
                             f"{hashlib.sha256(b'dmg').hexdigest()}  Aux-1.0.0-901.dmg")

    def test_refuses_what_is_not_a_finished_release(self):
        for receipt, reason in (({'notarized': False}, 'dry-run'), ({'overriddenReleaseChecks': ['x']}, 'override'),
                                ({'published': True}, 'published'), ({'downloads': 'http://x'}, 'https'),
                                ({'artifacts': []}, 'no DMG'),
                                ({'artifacts': [{'name': '../Aux.dmg', 'bytes': 1, 'sha256': EMPTY}]}, 'unexpected')):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory, \
                    self.assertRaises(SystemExit) as refused:
                publish.plan(self.release(directory, **receipt))
            self.assertIn(reason, str(refused.exception))

    def test_refuses_a_file_that_changed_since_packaging(self):
        with tempfile.TemporaryDirectory() as directory:
            release = self.release(directory)
            (release / 'updates/Aux901-900.delta').write_bytes(b'other')
            with self.assertRaises(SystemExit) as refused:
                publish.plan(release)
            self.assertIn('not the file package-receipt.json recorded', str(refused.exception))


if __name__ == '__main__':
    unittest.main()
