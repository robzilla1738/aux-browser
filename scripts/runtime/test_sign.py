"""Release signing and pinning of a small runtime, checked against the daemon table and reference staging."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import sign

spec = importlib.util.spec_from_file_location('reference_inputs', sign.ROOT / 'scripts/mac/reference-inputs.py')
reference = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reference)


def compile_c(target: Path, *flags):
    source = target.with_suffix('.c')
    source.write_text('int aux_fixture(void) { return 0; }\nint main(void) { return aux_fixture(); }\n')
    subprocess.run(['clang', '-arch', 'arm64', '-o', target, *flags, source], check=True, capture_output=True)
    source.unlink()


def signed(path: Path) -> str:
    return subprocess.run(['codesign', '-dvv', path], check=True, capture_output=True, text=True).stderr


class SignRuntime(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.out = self.root / 'out'
        self.stage = self.out / 'agent-runtime'
        (self.stage / 'node/bin').mkdir(parents=True)
        (self.stage / 'lib').mkdir()
        (self.stage / 'tmp').mkdir()
        (self.stage / 'python/venv/bin').mkdir(parents=True)
        compile_c(self.stage / 'node/bin/node')
        compile_c(self.stage / 'lib/libfixture.dylib', '-dynamiclib')
        (self.stage / 'lib/current.dylib').symlink_to('libfixture.dylib')
        (self.stage / '.npmrc').write_text('fund=false\n')
        (self.stage / 'python/venv/bin/activate').write_text(f'{sign.TEXT_ROOT}/bin:{sign.TEXT_ROOT}/lib\n')
        self.native = {'node/bin/node': {'identifier': 'node', 'entitlements': ['com.apple.security.cs.allow-jit']},
                       'lib/libfixture.dylib': {'identifier': 'libfixture'}}

    def sign(self, native=None):
        return sign.sign_runtime(self.stage, native or self.native, '-', None, self.root)

    def test_signs_each_binary_as_its_manifest_names_it(self):
        self.assertEqual(self.sign(), 2)
        node = signed(self.stage / 'node/bin/node')
        self.assertIn('Identifier=node\n', node)
        self.assertIn('(adhoc,runtime)', node)
        self.assertIn('Identifier=libfixture\n', signed(self.stage / 'lib/libfixture.dylib'))
        rights = subprocess.run(['codesign', '-d', '--entitlements', '-', '--xml', self.stage / 'node/bin/node'],
                                check=True, capture_output=True).stdout
        self.assertIn(b'com.apple.security.cs.allow-jit', rights)

    def test_binaries_outside_the_manifests_are_refused(self):
        with self.assertRaisesRegex(SystemExit, 'outside the native build manifests'):
            self.sign({'node/bin/node': self.native['node/bin/node']})

    def test_pins_match_the_daemon_table_and_reference_staging(self):
        self.sign()
        record = sign.pin(self.out, signed=2)
        manifest = (self.out / 'runtime-source-pins.json').read_bytes()
        table, pins = sign.tables.runtime_table(manifest)
        self.assertEqual((self.out / 'source/AuxRuntimeCachePins.inc').read_bytes(), table)
        self.assertEqual({key: record[key] for key in pins}, pins)
        self.assertNotIn(b'"tmp"', table)
        self.assertNotIn(b'".npmrc"', table)
        self.assertEqual(json.loads((self.out / 'runtime-text-root.json').read_bytes())['runtimeRoot'], sign.TEXT_ROOT)
        rows = {row['path']: row for row in json.loads(manifest)['files']}
        self.assertEqual(rows['python/venv/bin/activate']['anchors'][0]['count'], 2)
        self.assertEqual(rows['lib/current.dylib']['linkTarget'], 'libfixture.dylib')
        self.assertNotIn(b' ', manifest)
        receipt = reference.runtime_receipt(self.out)
        self.assertEqual(receipt['inventorySha256'], record['pinsSha256'])
        self.assertEqual(receipt['textRootSha256'], record['textRootSha256'])

    def test_unsafe_entries_are_refused(self):
        for change, reason in [(lambda: (self.stage / 'outside').symlink_to(self.root), 'resolve inside'),
                               (lambda: (self.stage / '.npmrc').chmod(0o666), 'writable by another'),
                               (lambda: (self.stage / 'hard').hardlink_to(self.stage / '.npmrc'), 'ordinary file')]:
            with self.subTest(reason=reason):
                self.setUp()
                change()
                with self.assertRaisesRegex(SystemExit, reason):
                    sign.inventory(self.stage)


if __name__ == '__main__':
    unittest.main()
