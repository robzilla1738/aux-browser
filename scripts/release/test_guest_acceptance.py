"""Offline checks for the guest acceptance: a fake tart and guest stand in for Tart and macOS, so no VM is touched."""
import contextlib
import io
import json
import plistlib
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / 'guest-acceptance'))
import guest_acceptance  # noqa: E402
import origin  # noqa: E402
import package  # noqa: E402
from tart_guest import Access, GuestError, Tart  # noqa: E402

UPDATER = 'd' * 64
PACKAGE_CDHASH = 'c' * 40
FEED = 'https://withaux.com/updates/appcast.xml'
APPCAST = """<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel><item>
<sparkle:version>902</sparkle:version>
<enclosure url="https://withaux.com/downloads/Aux-1.0.0-902.zip" length="3" sparkle:edSignature="ZnVsbA=="/>
<sparkle:deltas><enclosure url="https://withaux.com/downloads/Aux902-901.delta" sparkle:deltaFrom="901" length="5"
 sparkle:edSignature="ZGVsdGE="/></sparkle:deltas>
</item></channel></rss>
"""


def record(path: Path, data: bytes) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return {'name': path.name, 'sha256': package.sha256(path)}


def make_releases(root: Path) -> tuple[Path, Path]:
    """Build 901, the one being accepted, as sign.py and package.py leave it, and build 902 with a delta from it."""
    earlier, later = root / '901', root / '902'
    update = record(earlier / 'Aux-1.0.0-901.zip', b'old')
    (earlier / 'package-receipt.json').write_text(json.dumps({'build': '901', 'update': update}))
    (earlier / 'sign-receipt.json').write_text(json.dumps({
        'format': package.SIGN_FORMAT, 'identity': 'developer-id', 'assembly': {'build': 901},
        'pqRelease': {'registry': {}, 'registrySha256': 'e' * 64, 'updaterReceiptSha256': UPDATER}}))
    info = later / 'Aux.app/Contents/Info.plist'
    info.parent.mkdir(parents=True)
    info.write_bytes(plistlib.dumps({'CFBundleIdentifier': 'dev.aux.browser', 'CFBundleVersion': '902',
                                     'SUFeedURL': FEED, 'SUPublicEDKey': 'a2V5'}))
    receipt = {'build': '902', 'downloads': 'https://withaux.com/downloads',
               'update': record(later / 'Aux-1.0.0-902.zip', b'new'),
               'deltas': [record(later / 'updates/Aux902-901.delta', b'delta')],
               'appcast': record(later / 'updates/appcast.xml', APPCAST.encode())}
    (later / 'package-receipt.json').write_text(json.dumps(receipt))
    return earlier, later


class FakeProcess:
    def __init__(self):
        self.terminated = False

    def wait(self, timeout=None):
        return 0

    def terminate(self):
        self.terminated = True


class FakeTart(Tart):
    """tart's command line and a guest that behaves as a good build 901 updating to 902 would. A test changes one
    step's answer to break one fact."""

    def __init__(self, vms=('aux-base',), running=()):
        super().__init__('tart')
        self.vms_ = {name: name in running for name in vms}
        self.calls, self.steps, self.log = [], [], []
        self.answers = {
            'ready': lambda s: (0, ''),
            'preflight': lambda s: (0, 'macOS 15.5\nPREFLIGHT: PASS\n'),
            'install': lambda s: (0, 'codesign strict deep: ok\nINSTALL: PASS 901 ' + 'b' * 40 + '\n'),
            'identity': lambda s: (0, f'feed={FEED}\nbundle=dev.aux.browser\n'),
            'origin': lambda s: (0, 'ORIGIN: STARTED\n'),
            'reach-ipv4': lambda s: (0, '200 127.0.0.1'),
            'reach-ipv6': lambda s: (0, '200 ::1'),
            'reach-nsurlsession': self.nsurlsession,
            'requests': lambda s: (0, ''.join(f'GET {path} 200\n' for path in self.log)),
            'launch-earlier': lambda s: (0, 'launched\n'),
            'gate-earlier': lambda s: (0, 'GATE setup: PASS\n'),
            'installer': self.update_downloaded,
            'quit-earlier': lambda s: (0, 'QUIT: PASS 3s\n'),
            'installed': lambda s: (0, 'build 902 after 4s\n'),
            'launch-later': lambda s: (0, 'launched\n'),
            'gate-later': lambda s: (0, 'GATE setup: PASS\n'),
            'signature': lambda s: (0, f'codesign strict deep: ok\nCDHash={PACKAGE_CDHASH}\n'),
            'crashes': lambda s: (0, ''),
            'quit-later': lambda s: (0, 'QUIT: PASS 2s\n'),
            'stop-origin': lambda s: (0, ''),
        }

    def nsurlsession(self, script):
        self.log.append(script.split('https://withaux.com', 1)[1].split()[0])
        return 0, ''

    def update_downloaded(self, script):
        self.log += ['/updates/appcast.xml', '/downloads/Aux902-901.delta']
        return 0, 'installer ready after 9s\n'

    def call(self, argv, input=None, timeout=None):
        argv = [str(a) for a in argv]
        self.calls.append(argv)
        out, rc = '', 0
        if argv[1:3] == ['list', '--format']:
            out = json.dumps([{'Name': name, 'State': 'running' if on else 'stopped'}
                              for name, on in self.vms_.items()])
        elif argv[1] == 'clone':
            self.vms_[argv[3]] = False
        elif argv[1] == 'stop':
            self.vms_[argv[2]] = False
        elif argv[1] == 'delete':
            del self.vms_[argv[2]]
        elif argv[1] == 'exec':
            step = input.splitlines()[0].removeprefix(': step=')
            self.steps.append(step)
            rc, out = self.answers[step](input)
        return mock.Mock(returncode=rc, stdout=out, stderr='')

    def spawn(self, argv, log):
        self.calls.append([str(a) for a in argv])
        self.vms_[argv[-1]] = True
        return FakeProcess()

    def touched(self, verb):
        """The VMs a tart verb named: for clone, the new VM, never the base it was cloned from."""
        return [argv[3 if verb == 'clone' else 2] for argv in self.calls if argv[1] == verb]


class Run(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.earlier, self.later = make_releases(self.root)
        self.output = self.earlier / 'pq-acceptance.json'
        for name, value in (('verify_feed', None), ('verify_signature', None)):
            patcher = mock.patch.object(package, name, return_value=value)
            self.addCleanup(patcher.stop)
            setattr(self, name, patcher.start())
        patcher = mock.patch.object(guest_acceptance, 'package_cdhash', return_value=PACKAGE_CDHASH)
        self.addCleanup(patcher.stop)
        patcher.start()

    def run_tool(self, tart, *extra, earlier=None):
        argv = ['run', '--base-vm', 'aux-base', '--from', str(earlier or self.earlier), '--to', str(self.later),
                *extra]
        stderr = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(stderr):
            code = guest_acceptance.main(argv, tart)
        return code, stderr.getvalue()

    def refused(self, tart, because, **kwargs):
        code, message = self.run_tool(tart, **kwargs)
        self.assertEqual(code, 1, message)
        self.assertIn(because, message)
        self.assertFalse(self.output.exists())
        return message

    def assert_clone_gone(self, tart):
        clones = tart.touched('clone')
        self.assertEqual(len(clones), 1)
        self.assertEqual(tart.touched('stop'), clones)
        self.assertEqual(tart.touched('delete'), clones)
        self.assertNotIn(clones[0], tart.vms_)
        self.assertIn('aux-base', tart.vms_)

    def test_writes_the_record_package_py_accepts_after_a_real_update(self):
        tart = FakeTart(vms=('aux-base', 'other'), running=('other',))
        code, message = self.run_tool(tart)
        self.assertEqual(code, 0, message)
        accepted = json.loads(self.output.read_text())
        self.assertEqual({k: accepted[k] for k in ('format', 'result', 'fromBuild', 'toBuild', 'updaterReceiptSha256')},
                         {'format': 'aux-pq-guest-acceptance-v1', 'result': 'updated', 'fromBuild': 901,
                          'toBuild': 902, 'updaterReceiptSha256': UPDATER})
        self.assertEqual(accepted['fetched'], ['/downloads/Aux902-901.delta'])
        self.assertEqual(accepted['installedCdhash'], PACKAGE_CDHASH)
        self.assertEqual(accepted['origin'], 'https://withaux.com')
        signature = json.loads((self.earlier / 'sign-receipt.json').read_text())
        self.assertIsNone(package.pq_acceptance_problem(signature, self.output))
        self.assertIn('installed', tart.steps)
        self.assertEqual(tart.steps[-1], 'stop-origin')
        self.assert_clone_gone(tart)
        self.assertTrue(tart.vms_['other'], 'another VM was stopped')
        # The packaged files were checked against the app's key and laid out at the feed's paths.
        self.verify_feed.assert_called_once()
        self.assertEqual(self.verify_signature.call_count, 2)
        run = next(argv for argv in tart.calls if argv[1] == 'run')
        self.assertEqual(run[:3], ['tart', 'run', '--no-graphics'])
        self.assertTrue(run[3].startswith('--dir=release:') and run[3].endswith(':ro'))

    def test_accepts_a_zip_with_its_sign_receipt_beside_it(self):
        code, message = self.run_tool(FakeTart(), earlier=self.earlier / 'Aux-1.0.0-901.zip')
        self.assertEqual(code, 0, message)
        self.assertTrue(self.output.exists())

    def test_waits_for_a_complete_signed_delta_before_quitting(self):
        with tempfile.TemporaryDirectory() as home:
            app = Path(home, 'Library/Caches/dev.aux.browser/org.sparkle-project.Sparkle/Installation/a/b/Aux.app')
            app.mkdir(parents=True)
            result = subprocess.run(['/bin/sh', '-c', """
                HOME=$1
                . "$2"
                codesign() {
                    if [ "$1" = --verify ]; then [ "$complete" = yes ]; else echo CDHash=abc; fi
                }
                complete=no
                staged_update dev.aux.browser abc && exit 1
                complete=yes
                staged_update dev.aux.browser def && exit 2
                staged_update dev.aux.browser abc || exit 3
            """, 'test', home, HERE / 'guest-acceptance/lib.sh'], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_refuses_when_the_delta_was_not_fetched(self):
        tart = FakeTart()

        def full_archive(script):
            tart.log += ['/updates/appcast.xml', '/downloads/Aux-1.0.0-902.zip']
            return 0, 'installer ready after 9s\n'
        tart.answers['installer'] = full_archive
        self.refused(tart, 'delta Aux902-901.delta False, full archive True')
        self.assertNotIn('quit-earlier', tart.steps)
        self.assert_clone_gone(tart)

    def test_refuses_when_the_feed_did_not_come_from_the_guest(self):
        tart = FakeTart()

        def elsewhere(script):
            tart.log.append('/downloads/Aux902-901.delta')
            return 0, 'installer ready after 9s\n'
        tart.answers['installer'] = elsewhere
        self.refused(tart, 'feed False')
        self.assert_clone_gone(tart)

    def test_refuses_when_no_update_was_downloaded(self):
        tart = FakeTart()
        tart.answers['installer'] = lambda s: (1, 'no installer\n')
        self.refused(tart, 'installer: no installer')
        self.assert_clone_gone(tart)

    def test_refuses_an_unreachable_origin(self):
        tart = FakeTart()
        tart.answers['reach-ipv4'] = lambda s: (0, "000 curl: (7) Failed to connect")
        self.refused(tart, 'over IPv4')
        self.assertNotIn('launch-earlier', tart.steps)
        self.assert_clone_gone(tart)

    def test_refuses_an_origin_reached_on_the_internet(self):
        tart = FakeTart()
        tart.answers['reach-ipv6'] = lambda s: (0, '200 2606:4700::6810:84e5')
        self.refused(tart, 'must answer from ::1')
        tart = FakeTart()
        tart.answers['reach-nsurlsession'] = lambda s: (0, '')
        self.refused(tart, 'NSURLSession')
        self.assertNotIn('launch-earlier', tart.steps)
        self.assert_clone_gone(tart)

    def test_refuses_an_untrusted_ca_and_says_how_to_trust_it(self):
        tart = FakeTart()
        tart.answers['origin'] = lambda s: (0, 'ORIGIN: FAIL the acceptance CA is not trusted in this image\n')
        message = self.refused(tart, 'not trusted')
        self.assertIn('make-ca', message)
        self.assertIn('add-trusted-cert', message)
        self.assert_clone_gone(tart)

    def test_refuses_the_wrong_build_before_or_after_the_update(self):
        tart = FakeTart()
        tart.answers['install'] = lambda s: (0, 'INSTALL: PASS 900 ' + 'b' * 40 + '\n')
        self.refused(tart, 'installed build 900, expected 901')
        self.assert_clone_gone(tart)
        tart = FakeTart()
        tart.answers['installed'] = lambda s: (1, 'still build 901\n')
        self.refused(tart, 'still build 901')
        self.assert_clone_gone(tart)
        tart = FakeTart()
        tart.answers['signature'] = lambda s: (0, 'codesign strict deep: ok\nCDHash=' + 'f' * 40 + '\n')
        self.refused(tart, 'the packaged app')
        self.assert_clone_gone(tart)

    def test_refuses_a_build_pointed_at_another_feed(self):
        tart = FakeTart()
        tart.answers['identity'] = lambda s: (0, 'feed=https://example.com/appcast.xml\nbundle=dev.aux.browser\n')
        self.refused(tart, 'feed https://example.com/appcast.xml')
        self.assert_clone_gone(tart)

    def test_refuses_an_unclean_quit_or_a_crash(self):
        tart = FakeTart()
        tart.answers['crashes'] = lambda s: (0, 'Aux-2026-12-18-101010.ips\n')
        self.refused(tart, 'crash reports: Aux-2026-12-18-101010.ips')
        self.assert_clone_gone(tart)

    def test_stops_and_deletes_the_clone_when_the_guest_fails(self):
        tart = FakeTart()

        def lost(script):
            raise GuestError('tart exec timed out after 120 s')
        tart.answers['gate-earlier'] = lost
        tart.answers['stop-origin'] = lost
        self.refused(tart, 'timed out')
        self.assert_clone_gone(tart)

    def test_keep_guest_stops_but_keeps_the_clone(self):
        tart = FakeTart()
        tart.answers['preflight'] = lambda s: (0, 'PREFLIGHT: FAIL no acceptance CA in the image\n')
        code, _ = self.run_tool(tart, '--keep-guest')
        self.assertEqual(code, 1)
        clone = tart.touched('clone')
        self.assertEqual(tart.touched('stop'), clone)
        self.assertEqual(tart.touched('delete'), [])

    def test_refuses_to_start_beside_another_run_or_two_guests(self):
        for running, because in ((('aux-acceptance-900-901-x',), 'another acceptance guest'),
                                 (('a', 'b'), 'at most 2')):
            with self.subTest(running=running):
                tart = FakeTart(vms=('aux-base', *running), running=running)
                self.refused(tart, because)
                self.assertEqual(tart.touched('clone') + tart.touched('stop') + tart.touched('delete'), [])

    def test_refuses_up_front_without_touching_tart(self):
        signature = self.earlier / 'sign-receipt.json'
        receipt = json.loads(signature.read_text())
        receipt['pqRelease'] = None
        signature.write_text(json.dumps(receipt))
        tart = FakeTart()
        self.refused(tart, 'no post-quantum updater')
        self.assertEqual(tart.calls, [])

        self.earlier, self.later = make_releases(self.root / 'again')
        self.output = self.earlier / 'pq-acceptance.json'
        (self.later / 'updates/Aux902-901.delta').write_bytes(b'other bytes')
        self.refused(tart, 'not the file package-receipt.json records')
        later = json.loads((self.later / 'package-receipt.json').read_text())
        later['deltas'] = []
        (self.later / 'package-receipt.json').write_text(json.dumps(later))
        self.refused(tart, 'no delta from build 901')
        self.assertEqual(tart.calls, [])

    def test_a_failed_run_keeps_an_earlier_record(self):
        self.output.write_text('{"earlier": true}\n')
        tart = FakeTart()
        tart.answers['installed'] = lambda s: (1, 'still build 901\n')
        code, _ = self.run_tool(tart)
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(self.output.read_text()), {'earlier': True})


class MakeCa(unittest.TestCase):
    def test_needs_the_base_image_running_and_prints_the_trust_command(self):
        tart = FakeTart()
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            self.assertEqual(guest_acceptance.main(['make-ca', '--base-vm', 'aux-base'], tart), 1)
        self.assertIn('tart run aux-base', stderr.getvalue())
        tart = FakeTart(running=('aux-base',))
        tart.answers['make-ca'] = lambda s: (0, 'made\nsubject=CN=Aux guest acceptance CA\n')
        with contextlib.redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(guest_acceptance.main(['make-ca', '--base-vm', 'aux-base'], tart), 0)
        self.assertIn(guest_acceptance.TRUST, stdout.getvalue())
        self.assertEqual(tart.touched('clone') + tart.touched('stop') + tart.touched('delete'), [])


class Transport(unittest.TestCase):
    def argv(self, access):
        tart = Tart('tart', access)
        seen = []

        def call(argv, input=None, timeout=None):
            seen.append((list(argv), input))
            return mock.Mock(returncode=0, stdout='192.168.64.9\n' if argv[1:2] == ['ip'] else 'out', stderr='')
        tart.call = call
        self.assertEqual(tart.sh('guest', 'echo hi\n'), (0, 'out'))
        return seen[-1]

    def test_scripts_go_to_the_guest_over_tart_exec_or_ssh_on_stdin(self):
        self.assertEqual(self.argv(Access()), (['tart', 'exec', '-i', 'guest', '/bin/sh', '-s'], 'echo hi\n'))
        argv, script = self.argv(Access('ssh', 'builder', Path('/keys/guest')))
        self.assertEqual(argv[0], 'ssh')
        self.assertIn('BatchMode=yes', argv)
        self.assertEqual(argv[-3:], ['/keys/guest', 'builder@192.168.64.9', '/bin/sh -s'])
        self.assertEqual(script, 'echo hi\n')


class OriginDns(unittest.TestCase):
    def query(self, name, qtype):
        labels = b''.join(bytes([len(part)]) + part.encode() for part in name.split('.')) + b'\0'
        return b'\x12\x34\x01\x00' + struct.pack('>HHHH', 1, 0, 0, 0) + labels + struct.pack('>HH', qtype, 1)

    def answers(self, reply):
        return struct.unpack('>H', reply[6:8])[0], reply[3] & 0x0F

    def test_loopback_for_the_origin_and_nothing_else(self):
        a = origin.dns_answer(self.query('withaux.com', origin.A), 'withaux.com')
        self.assertEqual(self.answers(a), (1, 0))
        self.assertTrue(a.endswith(bytes([127, 0, 0, 1])))
        aaaa = origin.dns_answer(self.query('www.withaux.com', origin.AAAA), 'withaux.com')
        self.assertEqual(self.answers(aaaa), (1, 0))
        self.assertTrue(aaaa.endswith(b'\0' * 15 + b'\1'))
        https_record = origin.dns_answer(self.query('withaux.com', 65), 'withaux.com')
        self.assertEqual(self.answers(https_record), (0, 0))
        other = origin.dns_answer(self.query('example.com', origin.A), 'withaux.com')
        self.assertEqual(self.answers(other), (0, 5))
        self.assertIsNone(origin.dns_answer(b'\0' * 5, 'withaux.com'))


if __name__ == '__main__':
    unittest.main()
