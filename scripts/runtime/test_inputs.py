"""Pin checks for staging local runtime components without a native build."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import distribution


class RuntimeInputs(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.file = self.root / 'recorder/tree/tool'
        self.file.parent.mkdir(parents=True)
        self.file.write_bytes(b'release')
        self.receipt = self.root / 'recorder/build-receipt.json'
        self.pin = hashlib.sha256(b'release').hexdigest()
        self.manifest = {
            'format': 1, 'sources': ['source'], 'deploymentTarget': '15.0',
            'built': 'recorder/tree', 'files': {'tool': {'sha256': self.pin}},
        }
        (self.root / 'recording-macos15.json').write_text(json.dumps(self.manifest))
        settings = patch.multiple(distribution, HERE=self.root, MANIFESTS=('recording',))
        settings.start()
        self.addCleanup(settings.stop)

    def test_local_receipt_never_overrides_default(self):
        self.assertEqual(distribution.native_inputs(self.root, []), ([self.manifest], {}))
        self.file.write_bytes(b'local')
        digest = hashlib.sha256(b'local').hexdigest()
        self.receipt.write_text(json.dumps({**self.manifest, 'files': {'tool': digest}}))
        _, receipts = distribution.native_inputs(self.root, ['recording'])
        self.assertEqual(receipts['recording']['changes']['tool'], {'manifest': self.pin, 'local': digest})
        with self.assertRaisesRegex(SystemExit, 'hash mismatch'):
            distribution.native_inputs(self.root, [])

    def test_local_build_must_match_its_receipt_and_source_pins(self):
        with self.assertRaisesRegex(SystemExit, 'missing'):
            distribution.native_inputs(self.root, ['recording'])
        for change, reason in [({'sources': []}, 'inputs differ'), ({'deploymentTarget': '14'}, 'inputs differ'),
                               ({'files': {}}, 'inventory differs'), ({'files': {'tool': '0' * 64}}, 'hash mismatch')]:
            with self.subTest(change=change):
                self.receipt.write_text(json.dumps({**self.manifest, 'files': {'tool': self.pin}, **change}))
                with self.assertRaisesRegex(SystemExit, reason):
                    distribution.native_inputs(self.root, ['recording'])


if __name__ == '__main__':
    unittest.main()
