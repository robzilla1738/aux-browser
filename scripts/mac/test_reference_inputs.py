"""Check that reference input staging rejects an unverified publisher download."""
import importlib
import json
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
reference = importlib.import_module("reference-inputs")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "chromium"))
import prepare_sparkle


class ArchiveTests(unittest.TestCase):
    def test_rejects_unpinned_aux_archive(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "archive.zip"
            archive.write_bytes(b"another release")
            output = root / "output"
            with self.assertRaisesRegex(ValueError, "pinned Aux 833"):
                reference.stage(archive, output)
            self.assertFalse(output.exists())

    def test_rejects_unpinned_sparkle_archive(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "archive.tar.xz"
            archive.write_bytes(b"another release")
            output = root / "output"
            with self.assertRaisesRegex(ValueError, "publisher archive"):
                prepare_sparkle.prepare(archive, output)
            self.assertFalse(output.exists())


class UpdateSettingsTests(unittest.TestCase):
    def settings(self, info):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "archive.zip"
            with zipfile.ZipFile(archive, "w") as package:
                package.writestr(reference.BASE + "Info.plist", plistlib.dumps(info))
            with zipfile.ZipFile(archive) as package:
                reference.update_settings(package, root)
            return json.loads((root / "settings.json").read_text())

    def test_keeps_only_update_settings(self):
        info = {"SUFeedURL": "https://example.com/appcast.xml", "SUPublicEDKey": "key", "CFBundleVersion": "1",
                **dict.fromkeys(reference.UPDATE_SETTINGS[2:], True)}
        self.assertEqual(set(self.settings(info)), set(reference.UPDATE_SETTINGS))

    def test_rejects_insecure_channel(self):
        info = {"SUFeedURL": "http://example.com/appcast.xml", "SUPublicEDKey": "key",
                **dict.fromkeys(reference.UPDATE_SETTINGS[2:], True)}
        with self.assertRaisesRegex(ValueError, "update settings"):
            self.settings(info)
        info.update(SUFeedURL="https://example.com/appcast.xml", SURequireSignedFeed=False)
        with self.assertRaisesRegex(ValueError, "update settings"):
            self.settings(info)


if __name__ == "__main__":
    unittest.main()
