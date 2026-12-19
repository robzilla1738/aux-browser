"""Offline checks for the development and release packaging boundary."""
import contextlib
import importlib.util
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('distribution', Path(__file__).with_name('build-distribution.py'))
bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bundle)
sys.path.insert(0, str(bundle.ROOT / 'apps/daemon/native/owner/archives'))
import tables  # noqa: E402
spec = importlib.util.spec_from_file_location('reference_inputs', bundle.ROOT / 'scripts/mac/reference-inputs.py')
reference = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reference)


class DistributionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.helper = self.root / 'aux-memory'
        self.helper.write_bytes(b'fixture')
        self.model = self.root / 'model'
        self.router = self.model / 'intent-router-64.mlmodelc' / 'model.mil'
        self.router.parent.mkdir(parents=True)
        self.router.write_bytes(b'graph')
        (self.model / 'router-vocab.txt').write_bytes(b'word')
        description = {'formatVersion': 1, 'id': bundle.MODEL_ID, 'dimensions': bundle.DIMENSIONS,
                       'maxTokens': max(bundle.LENGTHS),
                       'files': {p.relative_to(self.model).as_posix(): bundle.payload(p)
                                 for p in sorted(self.model.rglob('*')) if p.is_file()}}
        self.descriptor = self.model / 'model.json'
        self.descriptor.write_bytes(bundle.json_bytes(description))
        self.key = bundle.digest(self.descriptor)
        self.enterContext(patch.object(bundle, 'DEVELOPMENT_MODEL_SHA256', self.key))
        self.enterContext(patch.object(bundle, 'build_model', side_effect=AssertionError('unexpected conversion')))

    def run_cli(self, *args, output='distribution'):
        target = self.root / output
        cli = ['build-distribution.py', '--unsigned-helper', str(self.helper), *args, str(target)]
        with patch.object(sys, 'argv', cli):
            bundle.main()
        return target

    def develop(self, **kwargs):
        return self.run_cli('--development-model', str(self.model), **kwargs)

    def test_repeated_builds_match_and_have_no_release_credentials_or_pins(self):
        first, second = self.develop(), self.develop(output='again')
        def inventory(base):
            return {p.relative_to(base): (p.stat().st_mode, bundle.digest(p) if p.is_file() else None)
                    for p in base.rglob('*')}

        self.assertEqual(inventory(first), inventory(second))
        self.assertEqual({p.name for p in first.iterdir()},
                         {'development.json', 'memory-distribution', 'bundled-seed.json'})
        receipt = json.loads((first / 'development.json').read_bytes())
        self.assertEqual(receipt['modelSha256'], self.key)
        self.assertEqual(receipt['runtimeSha256'], bundle.digest(self.helper))
        self.assertEqual(receipt['bundledSeedSha256'], bundle.digest(first / 'bundled-seed.json'))
        model, runtime = json.loads((first / 'bundled-seed.json').read_bytes())['groups']
        self.assertEqual(model['key'], self.key)
        executable = first / 'memory-distribution' / runtime['sourcePrefix'] / 'aux-memory'
        self.assertEqual(executable.stat().st_mode & 0o777, 0o700)
        self.assertEqual(bundle.digest(executable), bundle.digest(self.helper))

    def app_fixture(self):
        app = self.root / 'Aux.app'
        model = app / 'Contents/Resources/aux/memory-distribution/models' / self.key
        generation = bundle.generation_id('models', self.key)
        shutil.copytree(self.model, model / generation)
        (model / 'CURRENT').write_text(generation)
        return app, model / generation

    def test_app_and_directory_inputs_produce_the_same_seed(self):
        app, _ = self.app_fixture()
        direct = self.develop()
        packaged = self.run_cli('--development-model', str(app), output='app-input')
        self.assertEqual((direct / 'bundled-seed.json').read_bytes(), (packaged / 'bundled-seed.json').read_bytes())

    def test_app_pointer_is_not_a_path_input(self):
        app, group = self.app_fixture()
        (group.parent / 'CURRENT').write_text(str(self.model))
        with self.assertRaisesRegex(ValueError, 'pinned model generation'):
            self.run_cli('--development-model', str(app))
        self.assertFalse((self.root / 'distribution').exists())

    def test_app_directory_link_is_refused(self):
        source, _ = self.app_fixture()
        app = self.root / 'Alternate.app'
        app.mkdir()
        (app / 'Contents').symlink_to(source / 'Contents', target_is_directory=True)
        with self.assertRaisesRegex(ValueError, 'Unexpected symlink'):
            self.run_cli('--development-model', str(app))

    def test_app_pointer_link_is_refused(self):
        app, group = self.app_fixture()
        pointer = group.parent / 'CURRENT'
        copy = self.root / 'pointer'
        copy.write_bytes(pointer.read_bytes())
        pointer.unlink()
        pointer.symlink_to(copy)
        with self.assertRaisesRegex(ValueError, 'pinned model generation'):
            self.run_cli('--development-model', str(app))

    def test_app_graph_bytes_are_checked(self):
        app, group = self.app_fixture()
        (group / self.router.relative_to(self.model)).write_bytes(b'other')
        with self.assertRaisesRegex(ValueError, 'differs from its pin'):
            self.run_cli('--development-model', str(app))
        self.assertFalse((self.root / 'distribution').exists())

    def test_wrong_descriptor_is_refused_before_parsing(self):
        self.descriptor.write_text('invalid')
        with self.assertRaisesRegex(ValueError, 'pinned development model'):
            self.develop()
        self.assertFalse((self.root / 'distribution').exists())

    def test_same_size_change_is_refused(self):
        self.router.write_bytes(b'other')
        with self.assertRaisesRegex(ValueError, 'differs from its pin'):
            self.develop()

    def test_truncation_is_refused(self):
        self.router.write_bytes(b'')
        with self.assertRaisesRegex(ValueError, 'incorrectly sized'):
            self.develop()

    def test_missing_directory_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'model generation'):
            self.run_cli('--development-model', str(self.root / 'absent'))

    def test_extra_file_is_refused(self):
        (self.model / 'local-notes.md').write_text('discard')
        with self.assertRaisesRegex(ValueError, 'Unexpected model entry'):
            self.develop()

    def test_link_is_refused(self):
        (self.model / 'outside').symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, 'Unexpected model entry'):
            self.develop()

    def test_modes_cannot_be_combined_and_release_requires_identity_and_cache(self):
        model = ['--development-model', str(self.model)]
        for args in [[], ['--identity', 'example'], ['--publisher-cache', 'cache'],
                     *[model + [flag, 'other'] for flag in ['--identity', '--publisher-cache',
                                                            '--router-artifact', '--compiled-model', '--inherit-model',
                                                            '--keychain']]]:
            with self.subTest(args=args), self.assertRaises(SystemExit) as exc, contextlib.redirect_stderr(io.StringIO()):
                self.run_cli(*args)
            self.assertEqual(exc.exception.code, 2)

    def test_release_requires_successful_signing_before_packaging(self):
        with patch.object(bundle.subprocess, 'run', side_effect=OSError('signing unavailable')) as command:
            with self.assertRaisesRegex(OSError, 'signing unavailable'):
                self.run_cli('--identity', 'example', '--publisher-cache', str(self.root))
        self.assertEqual(command.call_args.args[0][:3], ['codesign', '--sign', 'example'])
        self.assertIn('--timestamp', command.call_args.args[0])
        self.assertFalse((self.root / 'distribution').exists())

    def release(self):
        source = self.root / 'helper.c'
        source.write_text('int main(void) { return 0; }\n')
        subprocess.run(['clang', '-arch', 'arm64', '-o', self.helper, source], check=True, capture_output=True)
        donor = self.develop(output='donor')
        return self.run_cli('--identity', '-', '--inherit-model', str(donor), output='release'), donor

    def test_release_matches_the_daemon_tables_and_reference_staging(self):
        output, donor = self.release()
        self.assertEqual({p.name for p in output.iterdir()},
                         {'memory-distribution', 'bundled-seed.json', bundle.DAEMON_PINS, 'pins.json', 'provenance.json'})
        seed = json.loads((output / 'bundled-seed.json').read_bytes())
        model, runtime = seed['groups']
        self.assertEqual(model['key'], self.key)
        helper = output / 'memory-distribution' / runtime['sourcePrefix'] / bundle.RUNTIME
        detail = subprocess.run(['codesign', '-dvv', helper], check=True, capture_output=True, text=True).stderr
        self.assertIn(f'Identifier={bundle.IDENTIFIER}\n', detail)
        self.assertIn('(adhoc,runtime)', detail)
        pins = json.loads((output / 'pins.json').read_bytes())
        self.assertEqual(pins['sha256'], bundle.digest(helper))
        self.assertNotEqual(pins['sha256'], pins['unsignedSha256'])
        # The table and pins tables.py derives from the packaged descriptors are the ones the build wrote.
        archive = self.root / 'app.zip'
        with zipfile.ZipFile(archive, 'w') as packed:
            for path in (output / 'memory-distribution').rglob('*'):
                if path.is_file():
                    name = path.relative_to(output).as_posix()
                    packed.write(path, tables.RESOURCES + name)
        with zipfile.ZipFile(archive) as packed:
            table, table_pins = tables.memory_table(packed)
        self.assertEqual((output / bundle.DAEMON_PINS).read_bytes(), table)
        self.assertEqual({key: pins[key] for key in table_pins}, table_pins)
        # Reference staging rebuilds the same daemon seed from the distribution alone.
        staged = self.root / 'staged'
        shutil.copytree(output / 'memory-distribution', staged / 'memory-distribution')
        self.assertEqual(reference.memory_seed(staged), bundle.digest(output / 'bundled-seed.json'))
        self.assertEqual((staged / 'bundled-seed.json').read_bytes(), (output / 'bundled-seed.json').read_bytes())
        self.assertEqual(json.loads((donor / 'bundled-seed.json').read_bytes())['groups'][0], model)

    def test_release_signing_takes_a_keychain(self):
        with patch.object(bundle.subprocess, 'run', side_effect=OSError('stop')) as command:
            with self.assertRaisesRegex(OSError, 'stop'):
                self.run_cli('--identity', 'A' * 40, '--keychain', 'release.keychain-db',
                             '--inherit-model', str(self.root))
        arguments = command.call_args.args[0]
        self.assertEqual(arguments[arguments.index('--keychain') + 1], str(Path('release.keychain-db').resolve()))
        self.assertFalse((self.root / 'distribution').exists())

    def test_existing_output_is_never_replaced(self):
        (self.root / 'distribution').write_text('preserve')
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            self.develop()
        self.assertEqual((self.root / 'distribution').read_text(), 'preserve')


if __name__ == '__main__':
    unittest.main()
