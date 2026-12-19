"""Offline checks for the daemon static library boundary."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import build
import tables


class ArchiveInputs(unittest.TestCase):
    def test_link_inputs(self):
        recipe = json.loads((HERE.parent / "link.json").read_bytes())
        links = recipe["link"]
        requested = {item["archive"] for item in links if "archive" in item}
        self.assertEqual(sorted(requested), build.INPUTS["archives"])
        self.assertEqual({item["object"] for item in links if "object" in item},
                         recipe["objects"].keys())
        replacements = [name for group in build.INPUTS["replace"].values() for name in group]
        self.assertCountEqual(replacements, build.INPUTS["objects"].keys())

    def test_browser_headers(self):
        recipe = json.loads((HERE.parent / "link.json").read_bytes())
        headers = recipe["sharedHeaders"]
        self.assertEqual(len({Path(p).name for p in headers}), len(headers))
        for relative, digest in headers.items():
            self.assertEqual(build.sha256(HERE.parents[4] / relative), digest)

    def test_shared_headers(self):
        expected = build.INPUTS["archiveMembers"]
        for name in build.INPUTS["sharedHeaders"]:
            self.assertEqual(build.sha256(HERE.parent / "src" / name), expected[name])
        for path in (HERE / "headers").iterdir():
            self.assertEqual(build.sha256(path), expected[path.name])

    def test_reference_tables_require_verified_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "input.zip"
            source.write_bytes(b"wrong version")
            output = Path(tmp) / "tables"
            with self.assertRaisesRegex(ValueError, "pinned Aux"):
                tables.generate(source, output)
            self.assertFalse(output.exists())

    def test_seed_and_mutable_entries(self):
        rows = [{"path": name, "type": "directory", "mode": 0o700} for name in ("tmp", "bin")]
        source = {"sourceVersion": "test", "files": rows}
        data, pins = tables.runtime_table(json.dumps(source).encode())
        self.assertIn(b'"bin"', data)
        self.assertNotIn(b'"tmp"', data)
        self.assertEqual(tables.digest(data.split(b"\n", 1)[1]), pins["seedId"])
        rows[1]["mode"] = 0o755
        changed, updated = tables.runtime_table(json.dumps(source).encode())
        self.assertNotEqual(changed, data)
        self.assertNotEqual(updated["seedId"], pins["seedId"])

    def test_archive_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "wrong.tar.xz"
            source.write_bytes(b"wrong bytes")
            with self.assertRaisesRegex(ValueError, "Unexpected node archive"):
                build.extract(source, "node", Path(tmp))
            self.assertEqual(list(Path(tmp).iterdir()), [source])

    def test_members_must_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            members = Path(tmp)
            for path in (HERE / "headers").iterdir():
                (members / path.name).write_bytes(path.read_bytes())
            with self.assertRaisesRegex(ValueError, "Unexpected Node source"):
                build.member_hashes(members)


if __name__ == "__main__":
    unittest.main()
