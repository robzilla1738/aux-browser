#!/usr/bin/env python3
"""Offline checks for modules.py: staging signed add-ons and pinning them in all four places."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import modules  # noqa: E402

ROOT = modules.ROOT


def addon(folder, name, identifier, adhoc=True):
    """A tiny signed Mach-O standing in for an add-on."""
    source = folder / f"{name}.c"
    source.write_text(f'int aux_{abs(hash(name)) % 997}(void) {{ return {len(name)}; }}\n')
    path = folder / name
    subprocess.run(["clang", "-arch", "arm64", "-dynamiclib", "-o", path, source], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", "--identifier", identifier, path], check=True,
                   capture_output=True)
    return path


class ModulesTests(unittest.TestCase):
    def setUp(self):
        self.work = Path(tempfile.mkdtemp(prefix="aux-modules-test-"))
        self.addCleanup(shutil.rmtree, self.work)
        # A copy of the four pin sites and the identity record, so pinning never touches the checkout.
        sources = self.work / "sources"
        for path in (modules.DAEMON_POLICY, modules.BROWSER_POLICY, modules.IDENTITY,
                     *(native for native, _ in modules.NATIVE.values())):
            target = sources / path.relative_to(ROOT)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
        moved = lambda path: sources / path.relative_to(ROOT)
        for name, value in (("DAEMON_POLICY", moved(modules.DAEMON_POLICY)),
                            ("BROWSER_POLICY", moved(modules.BROWSER_POLICY)), ("IDENTITY", moved(modules.IDENTITY)),
                            ("NATIVE", {key: (moved(native), line) for key, (native, line) in modules.NATIVE.items()})):
            patcher = mock.patch.object(modules, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.runtime = self.work / "runtime"
        (self.runtime / "agent-runtime/bin").mkdir(parents=True)
        (self.runtime / "agent-runtime/bin/tool").write_text("runtime\n")
        for name in ("runtime-source-pins.json", "runtime-text-root.json"):
            (self.runtime / name).write_text("{}\n")
        self.memory = self.work / "memory"
        (self.memory / "memory-distribution").mkdir(parents=True)
        (self.memory / "memory-distribution/memory-catalog.json").write_text("{}\n")

    def stage(self, out="modules", **options):
        built = self.work / "built"
        built.mkdir(exist_ok=True)
        pdf = addon(built, "aux-pdf.node", "dev.aux.browser.pdf")
        utilities = addon(built, "aux-macos-utilities.node", "dev.aux.browser.macos-utilities")
        return modules.stage(pdf, utilities, self.runtime, self.memory, self.work / out, **options)

    def release(self, record_path):
        """Mark a staged output as release-signed, as a Developer ID signature would leave it."""
        record = json.loads(record_path.read_text())
        for value in record["addons"].values():
            value["adhoc"] = False
        record_path.write_text(json.dumps(record))

    def test_refresh_checks_the_public_archive_before_building_or_signing(self):
        archive = self.work / "unverified.zip"
        archive.write_bytes(b"unverified")
        output = self.work / "modules"
        result = subprocess.run([sys.executable, "-IB", modules.__file__, "refresh-memory",
                                 "--archive", archive, "--identity", "-", output], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Expected the pinned Aux 833 ZIP archive", result.stderr)
        self.assertFalse(output.exists())

    def test_stage_lays_out_what_the_build_reads(self):
        record = self.stage(allow_adhoc=True)
        out = self.work / "modules"
        for name in ("release-addons/aux-pdf.node", "release-addons/aux-macos-utilities.node",
                     "fixed-runtime/agent-runtime/bin/tool", "fixed-runtime/runtime-source-pins.json",
                     "fixed-runtime/runtime-text-root.json", "memory-distribution/memory-distribution/memory-catalog.json"):
            self.assertTrue((out / name).is_file(), name)
        pdf = out / "release-addons/aux-pdf.node"
        self.assertEqual(record["addons"]["pdf"]["sha256"], hashlib.sha256(pdf.read_bytes()).hexdigest())
        self.assertEqual(modules.load(out)["addons"]["pdf"]["bytes"], pdf.stat().st_size)

    def test_stage_refuses_ad_hoc_and_wrong_identifiers(self):
        with self.assertRaisesRegex(ValueError, "ad hoc"):
            self.stage()
        built = self.work / "wrong"
        built.mkdir()
        wrong = addon(built, "aux-pdf.node", "dev.aux.browser.other")
        with self.assertRaisesRegex(ValueError, "not dev.aux.browser.pdf"):
            modules.stage(wrong, wrong, self.runtime, self.memory, self.work / "out", allow_adhoc=True)

    def test_pin_adds_each_add_on_to_all_four_sites_once(self):
        self.stage(allow_adhoc=True)
        out = self.work / "modules"
        self.assertEqual(len(modules.problems(modules.load(out))), 6)  # three sites for each add-on
        with self.assertRaisesRegex(ValueError, "release identity"):
            modules.pin(out)
        self.release(out / "modules.json")
        changed = modules.pin(out, note="test build")
        self.assertEqual(len(set(changed)), 5)  # two native tables, two policies and the identity record
        self.assertEqual(modules.problems(modules.load(out)), [])
        identity = json.loads(modules.IDENTITY.read_text())
        self.assertEqual(identity[modules.BROWSER_POLICY_NAME], modules.rendered_digest(modules.TEAM))
        before = {path: path.read_bytes() for path in changed}
        self.assertEqual(modules.pin(out), [])
        self.assertEqual(before, {path: path.read_bytes() for path in changed})
        record = modules.load(out)["addons"]["utilities"]
        cpp, swift = modules.grouped(record["bytes"])
        self.assertIn(f'{{"{record["sha256"]}", {cpp}}},  // test build', modules.NATIVE["utilities"][0].read_text())
        self.assertIn(f'("{record["sha256"]}",{swift}), // test build', modules.DAEMON_POLICY.read_text())

    def test_a_changed_staged_add_on_is_refused(self):
        self.stage(allow_adhoc=True)
        out = self.work / "modules"
        with (out / "release-addons/aux-pdf.node").open("ab") as stream:
            stream.write(b"\0")
        with self.assertRaisesRegex(ValueError, "changed after staging"):
            modules.load(out)

    def test_the_pins_agree_and_the_identity_matches_the_policy(self):
        for key in modules.ADDONS:
            sites = {path: frozenset(pairs) for path, pairs in modules.accepted(key).items()}
            self.assertEqual(len(set(sites.values())), 1, key)
        identity = json.loads(modules.IDENTITY.read_text())
        self.assertEqual(identity[modules.BROWSER_POLICY_NAME], modules.rendered_digest(modules.TEAM))


if __name__ == "__main__":
    unittest.main()
