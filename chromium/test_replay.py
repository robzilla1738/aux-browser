"""Offline tests for patch boundaries, source pins and drawing inputs."""

import json
from pathlib import Path
import unittest
from unittest.mock import patch

import replay


class ReplayTest(unittest.TestCase):
    def test_nested_git_paths(self):
        self.assertEqual(replay.local_path("chrome/browser/BUILD.gn"), "chrome/browser/BUILD.gn")
        self.assertEqual(replay.local_path(replay.DEVTOOLS + "front_end/ui.ts"), "front_end/ui.ts")
        for name in ("", "/root", "a//b", "a/../b", "a/.git/config", ".Git/objects", "a\\b"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                replay.local_path(name)

    def test_repeated_manifest_keys(self):
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            json.loads('{"files":{"path":1,"path":2}}', object_pairs_hook=replay.unique_keys)

    def test_patch_index_belongs_to_one_path(self):
        old = replay.blob(b"one\n")
        new = replay.blob(b"two\n")
        diff = (f"diff --git a/main.cc b/main.cc\nindex {old}..{new} 100644\n"
                "--- a/main.cc\n+++ b/main.cc\n@@ -1 +1 @@\n-one\n+two\n").encode()
        self.assertEqual(replay.patch_info("main.cc", diff, False), (old, new, False))
        for wrong in (diff * 2, diff.replace(b"main.cc", b"other.cc"),
                      diff.replace(new.encode(), b"0" * 40)):
            with self.assertRaises(ValueError):
                replay.patch_info("main.cc", wrong, False)

    def test_missing_source_digest_fails_before_writes(self):
        delta = replay.Delta.__new__(replay.Delta)
        delta.folder = replay.HERE
        delta.files = {"example": replay.digest(b"expected")}
        with patch.object(Path, "read_bytes", return_value=b"changed"):
            with self.assertRaisesRegex(ValueError, "Changed source"):
                delta.overlay("example")

    def test_devtools_pin_follows_deps(self):
        pins = {"base": "a" * 40, "devtools": "b" * 40}
        version = b"MAJOR=1\nMINOR=2\nBUILD=3\nPATCH=4\n"
        deps = b"'devtools_frontend_revision': '" + b"c" * 40 + b"'"
        with patch.object(replay, "git", side_effect=[version, deps]):
            with self.assertRaisesRegex(ValueError, "DevTools"):
                replay.installed_pin(replay.HERE, pins, "1.2.3.4")

    def test_source_notices(self):
        manifest = json.loads((replay.HERE / "tree/manifest.json").read_text())
        coverage = json.loads((replay.HERE / "licenses/coverage.json").read_text())
        for license_path, record in coverage.items():
            with self.subTest(license_path=license_path):
                source = replay.HERE / license_path
                self.assertEqual(replay.digest(source.read_bytes()), record["sha256"])
                self.assertTrue(set(record["paths"]).issubset(manifest["files"]))
        self.assertEqual((replay.HERE / "licenses/lucide.txt").read_bytes(),
                         (replay.HERE.parent / "vendor/aux-icons/LUCIDE-LICENSE.txt").read_bytes())


if __name__ == "__main__":
    unittest.main()
