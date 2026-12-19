"""Offline checks for release packaging: notes, rollout, the release gate, resumed deltas and the download record."""
import base64
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import package  # noqa: E402

FEED = """<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel><item>
<sparkle:version>901</sparkle:version>{extra}
<enclosure url="https://withaux.com/downloads/Aux-1.0.0-901.zip" length="3" sparkle:edSignature="c2ln"/>
</item></channel></rss>
"""


def signature(**overrides):
    assembly = {'commit': 'a' * 40, 'stage': 'unsigned-release', 'cloudProfile': 'production', 'version': '1.0.0',
                'build': 901}
    value = {'format': package.SIGN_FORMAT, 'identity': 'developer-id', 'identitySha1': 'B' * 40,
             'assembly': assembly, 'pqRelease': {'registry': {}, 'registrySha256': 'c' * 64,
                                                 'updaterReceiptSha256': 'd' * 64}}
    for key, item in overrides.items():
        if key in assembly:
            assembly[key] = item
        else:
            value[key] = item
    return value


class Notes(unittest.TestCase):
    def test_items_under_headings(self):
        self.assertEqual(package.parse_notes('## Fixes\n- one\n\n## New\n- two\n'), ['one', 'two'])

    def test_refuses_loose_text_items_before_a_heading_and_empty_notes(self):
        for text in ('Some prose\n', '- early item\n## Fixes\n- one\n', '## Only a heading\n', ''):
            with self.subTest(text=text), self.assertRaises(SystemExit):
                package.parse_notes(text)


class Rollout(unittest.TestCase):
    def check(self, extra, critical):
        with tempfile.TemporaryDirectory() as directory:
            feed = Path(directory) / 'appcast.xml'
            feed.write_text(FEED.format(extra=extra))
            package.check_rollout(feed, critical)

    def test_phased_by_default_and_critical_on_request(self):
        self.assertEqual(package.rollout_options(False), ['--phased-rollout-interval', '86400'])
        self.assertEqual(package.rollout_options(True), ['--critical-update-version', ''])
        self.check('<sparkle:phasedRolloutInterval>86400</sparkle:phasedRolloutInterval>', False)
        self.check('<sparkle:criticalUpdate></sparkle:criticalUpdate>', True)

    def test_refuses_the_wrong_rollout(self):
        for extra, critical in (('', False), ('', True),
                                ('<sparkle:phasedRolloutInterval>86400</sparkle:phasedRolloutInterval>'
                                 '<sparkle:criticalUpdate></sparkle:criticalUpdate>', False),
                                ('<sparkle:criticalUpdate sparkle:version="900"></sparkle:criticalUpdate>', True),
                                ('<sparkle:phasedRolloutInterval>86400</sparkle:phasedRolloutInterval>'
                                 '<sparkle:criticalUpdate></sparkle:criticalUpdate>', True)):
            with self.subTest(extra=extra, critical=critical), self.assertRaises(SystemExit):
                self.check(extra, critical)

    def test_signed_enclosure_by_url(self):
        with tempfile.TemporaryDirectory() as directory:
            feed = Path(directory) / 'appcast.xml'
            feed.write_text(FEED.format(extra=''))
            self.assertEqual(package.signed_enclosure(feed, 'https://withaux.com/downloads/Aux-1.0.0-901.zip'), 'c2ln')
            with self.assertRaises(SystemExit):
                package.signed_enclosure(feed, 'https://withaux.com/downloads/other.zip')


class ReleaseGate(unittest.TestCase):
    def test_a_release_passes(self):
        self.assertEqual(package.unreleasable(signature(), origin_main=lambda commit: None), [])

    def test_each_refusal_is_named(self):
        cases = {'identity': ('adhoc', 'adhoc identity'), 'stage': ('unsigned-development', 'official browser'),
                 'cloudProfile': ('development', 'cloud profile'), 'pqRelease': (None, 'post-quantum')}
        for key, (value, reason) in cases.items():
            with self.subTest(key=key):
                reasons = package.unreleasable(signature(**{key: value}), origin_main=lambda commit: None)
                self.assertEqual(len(reasons), 1)
                self.assertIn(reason, reasons[0])

    def test_commit_must_be_on_origin_main(self):
        reasons = package.unreleasable(signature(), origin_main=lambda commit: f'its commit {commit[:12]} is not on it')
        self.assertEqual(reasons, ['its commit aaaaaaaaaaaa is not on it'])
        self.assertIn('no source commit', package.unreleasable(signature(commit=None), origin_main=lambda c: None)[-1])

    def test_origin_main_is_fetched(self):
        with tempfile.TemporaryDirectory() as directory:
            def git(*args, cwd):
                return subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()
            upstream, clone = Path(directory) / 'upstream', Path(directory) / 'clone'
            upstream.mkdir()
            git('init', '-q', '-b', 'main', cwd=upstream)
            git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one', cwd=upstream)
            git('clone', '-q', str(upstream), str(clone), cwd=directory)
            on_main = git('rev-parse', 'HEAD', cwd=clone)
            git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'local', cwd=clone)
            local = git('rev-parse', 'HEAD', cwd=clone)
            self.assertIsNone(package.on_origin_main(on_main, clone))
            self.assertIn('not on origin/main', package.on_origin_main(local, clone))
            git('remote', 'set-url', 'origin', str(Path(directory) / 'missing'), cwd=clone)
            self.assertIn('could not be fetched', package.on_origin_main(on_main, clone))

    def test_update_settings_must_be_in_the_app(self):
        info = {'CFBundleIdentifier': 'dev.aux.browser', 'SUPublicEDKey': 'key',
                'SUFeedURL': 'https://withaux.com/updates/appcast.xml', 'SURequireSignedFeed': True,
                'SUVerifyUpdateBeforeExtraction': True}
        package.require_update_settings(info, 'key')
        for change in ({'SUPublicEDKey': 'other'}, {'SURequireSignedFeed': False}, {'SUFeedURL': 'http://x/'}):
            with self.subTest(change=change), self.assertRaises(SystemExit):
                package.require_update_settings({**info, **change}, 'key')


class Symbols(unittest.TestCase):
    """The dSYMs come from the out folder given, by the names and UUIDs the assembly recorded."""

    def check(self, recorded, on_disk, shipped):
        rows = [{'name': name, 'uuids': uuids} for name, uuids in recorded.items()]
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            for name in on_disk:
                (folder / name).mkdir()
            uuids = {**{str(folder / name): set(ids) for name, ids in on_disk.items()}, 'app': set(shipped)}
            original = package.dsym_uuids
            package.dsym_uuids = lambda path: uuids['app' if 'Aux.app' in str(path) else str(path)]
            try:
                return [path.name for path in package.check_symbols({'symbols': rows}, folder / 'Aux.app', folder)]
            finally:
                package.dsym_uuids = original

    def test_recorded_symbols_with_their_uuids(self):
        recorded = {'Aux Framework.dSYM': ['F'], 'Aux Helper.dSYM': ['H']}
        self.assertEqual(self.check(recorded, recorded, ['F']), ['Aux Framework.dSYM', 'Aux Helper.dSYM'])

    def test_refuses_missing_rebuilt_or_mismatched_symbols(self):
        recorded = {'Aux Framework.dSYM': ['F'], 'Aux Helper.dSYM': ['H']}
        for on_disk, shipped in (({'Aux Framework.dSYM': ['F']}, ['F']),
                                 ({'Aux Framework.dSYM': ['F'], 'Aux Helper.dSYM': ['X']}, ['F']),
                                 (recorded, ['G'])):
            with self.subTest(on_disk=on_disk, shipped=shipped), self.assertRaises(SystemExit):
                self.check(recorded, on_disk, shipped)
        with self.assertRaises(SystemExit):
            self.check({'Aux Helper.dSYM': ['H']}, {'Aux Helper.dSYM': ['H']}, ['F'])


class Acceptance(unittest.TestCase):
    def problem(self, **receipt):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'pq-acceptance.json'
            if receipt:
                path.write_text(json.dumps({'format': package.PQ_ACCEPTANCE_FORMAT, 'result': 'updated',
                                            'fromBuild': 901, 'toBuild': 902,
                                            'updaterReceiptSha256': 'd' * 64, **receipt}))
            return package.pq_acceptance_problem(signature(), path)

    def test_accepts_an_update_through_this_updater(self):
        self.assertIsNone(self.problem(result='updated'))

    def test_refuses_missing_failed_backwards_or_other_updater(self):
        self.assertIn('no guest acceptance', self.problem())
        for change in ({'result': 'failed'}, {'toBuild': 901}, {'format': 'other'}):
            with self.subTest(change=change):
                self.assertIn('later build', self.problem(**change))
        self.assertIn('another updater', self.problem(updaterReceiptSha256='e' * 64))


class Resume(unittest.TestCase):
    def test_kept_deltas_need_the_same_archive_and_sources(self):
        last = {'update': {'sha256': 'z'}, 'deltaSources': {'Aux-1.0.0-900.zip': 'y'}, 'deltas': [{'name': 'Aux901-900.delta'}]}
        self.assertEqual(package.kept_deltas(last, 'z', {'Aux-1.0.0-900.zip': 'y'}), last['deltas'])
        self.assertEqual(package.kept_deltas(last, 'other', {'Aux-1.0.0-900.zip': 'y'}), [])
        self.assertEqual(package.kept_deltas(last, 'z', {'Aux-1.0.0-899.zip': 'y'}), [])
        self.assertEqual(package.kept_deltas({}, 'z', {}), [])

    def test_skipped_delta_marks_for_this_build_are_cleared(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory)
            for name in ('Aux901-900.delta..ignore', 'Aux901-899.delta..ignore', 'Aux900-899.delta..ignore'):
                (cache / name).touch()
            package.forget_skipped_deltas('901', ['900', '899'], cache)
            self.assertEqual([p.name for p in cache.iterdir()], ['Aux900-899.delta..ignore'])

    def test_receipt_writes_atomically(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'package-receipt.json'
            receipt = package.Receipt(path, {'notarization': {}})
            receipt.update(build='901')
            receipt.notarization('app', {'id': 'x', 'status': 'Accepted'})
            receipt.notarization('dmg', None)
            self.assertEqual(json.loads(path.read_text()), {'notarization': {'app': {'id': 'x', 'status': 'Accepted'}},
                                                            'build': '901'})
            self.assertEqual([p.name for p in Path(directory).iterdir()], ['package-receipt.json'])


class Records(unittest.TestCase):
    def test_latest_manifest_shape(self):
        with tempfile.TemporaryDirectory() as directory:
            dmg = Path(directory) / 'Aux-1.0.0-901.dmg'
            dmg.write_bytes(b'dmg')
            latest = package.latest_manifest('1.0.0', '901', '15.0', dmg, 'https://withaux.com/downloads', ['one'])
        self.assertEqual(sorted(latest), ['build', 'minimumSystemVersion', 'notes', 'publishedAt', 'sha256', 'size',
                                          'url', 'version'])
        self.assertEqual(latest['url'], 'https://withaux.com/downloads/Aux-1.0.0-901.dmg')
        self.assertEqual((latest['size'], latest['build'], latest['notes']), (3, '901', ['one']))
        self.assertEqual(latest['sha256'], package.hashlib.sha256(b'dmg').hexdigest())
        self.assertEqual(package.url_origin('https://withaux.com/downloads'), 'https://withaux.com')


class Credentials(unittest.TestCase):
    def test_notary_profile_or_api_key(self):
        self.assertEqual(package.notary_options({'AUX_NOTARY_PROFILE': 'aux'}), ['--keychain-profile', 'aux'])
        key = {'AUX_NOTARY_KEY_PATH': '/k.p8', 'AUX_NOTARY_KEY_ID': 'ID', 'AUX_NOTARY_ISSUER': 'ISS'}
        self.assertEqual(package.notary_options(key), ['--key', '/k.p8', '--key-id', 'ID', '--issuer', 'ISS'])
        with self.assertRaises(SystemExit):
            package.notary_options({'AUX_NOTARY_KEY_PATH': '/k.p8'})

    def test_sparkle_key_file_or_keychain_account(self):
        self.assertEqual(package.sparkle_key({}), ['--account', 'dev.aux.browser.sparkle'])
        with tempfile.NamedTemporaryFile() as key:
            self.assertEqual(package.sparkle_key({'AUX_SPARKLE_ED_KEY_FILE': key.name}), ['--ed-key-file', key.name])
        with self.assertRaises(SystemExit):
            package.sparkle_key({'AUX_SPARKLE_ED_KEY_FILE': '/missing/key'})

    def test_only_the_pinned_sparkle_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / 'Sparkle-2.10.0.tar.xz'
            archive.write_bytes(b'not sparkle')
            with self.assertRaises(SystemExit):
                package.sparkle_tools(archive, Path(directory) / 'out')


class EdSignatures(unittest.TestCase):
    """The Sparkle key file format and signature check package.py uses in place of the Keychain."""

    def test_key_file_signature_and_length(self):
        script = HERE / 'ed25519.mjs'
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            seed = bytes(range(32))
            (directory / 'key').write_text(base64.b64encode(seed).decode() + '\n')
            public = subprocess.run(['node', script, 'public', directory / 'key'], capture_output=True, text=True,
                                    check=True).stdout.strip()
            feed = directory / 'feed'
            feed.write_bytes(b'signed bytes')
            sign = ("import {createPrivateKey, sign} from 'node:crypto'; import {readFileSync} from 'node:fs';"
                    "const k = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420',"
                    "'hex'), Buffer.from(process.argv[1], 'hex')]), format: 'der', type: 'pkcs8'});"
                    "console.log(sign(null, readFileSync(process.argv[2]), k).toString('base64'))")
            signature_ = subprocess.run(['node', '--input-type=module', '-e', sign, seed.hex(), feed],
                                        capture_output=True, text=True, check=True).stdout.strip()
            package.verify_signature(public, signature_, feed)
            feed.write_bytes(b'signed bytes and a trailer')
            package.verify_signature(public, signature_, feed, len(b'signed bytes'))
            with self.assertRaises(SystemExit):
                package.verify_signature(public, signature_, feed)


if __name__ == '__main__':
    unittest.main()
