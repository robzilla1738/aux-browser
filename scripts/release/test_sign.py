#!/usr/bin/env python3
"""Offline checks for sign.py: what the signed app carries and what signing refuses."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sign  # noqa: E402

TEAM = "ABCDE12345"
CERT = b"certificate"


def identity(kind="developer-id"):
    with mock.patch.object(sign.Identity, "find", return_value=hashlib.sha1(CERT).hexdigest().upper()):
        return sign.Identity(kind, TEAM)


class SignTests(unittest.TestCase):
    def test_build_path_check_reports_each_binary_without_printing_the_paths_inside(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            (app / "memory-runtimes").mkdir()
            magic = b"\xcf\xfa\xed\xfe"
            (app / "memory-runtimes/aux-memory").write_bytes(magic + b"\0/Users/fixture/work/obj.o")
            (app / "Sparkle").write_bytes(magic + b"/Users/other.test/src/mem.cc")
            with self.assertRaises(ValueError) as raised:
                sign.check_build_paths(app)
            self.assertIn("memory-runtimes/aux-memory", str(raised.exception))
            self.assertIn("Sparkle", str(raised.exception))
            self.assertNotIn("/Users/", str(raised.exception))

    def test_build_path_check_ignores_documentation_and_system_locations(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            (app / "NOTICE").write_text("/Users/example/README")
            (app / "binary").write_bytes(b"\xcf\xfa\xed\xfe/Users/Shared/\0boringssl/crypto/mem.cc")
            sign.check_build_paths(app)

    def test_identity_is_chosen_by_kind_and_team(self):
        listing = (f'  1) {"A" * 40} "Apple Development: Someone (XYZ9876543)"\n'
                   f'  2) {"B" * 40} "Developer ID Application: Other (ZZZZZ99999)"\n'
                   f'  3) {"C" * 40} "Developer ID Application: Aux ({TEAM})"\n')
        result = subprocess.CompletedProcess([], 0, listing, "")
        with mock.patch.object(sign, "run", return_value=result):
            self.assertEqual(sign.Identity("developer-id", TEAM).sha1, "C" * 40)
            self.assertEqual(sign.Identity("development", TEAM).sha1, "A" * 40)
            with self.assertRaises(ValueError):
                sign.Identity("developer-id", TEAM, sha1="B" * 40)
        self.assertEqual(sign.Identity("adhoc", TEAM).sha1, "-")

    def test_only_developer_id_timestamps_and_ad_hoc_pins_no_team(self):
        self.assertIn("--timestamp", identity().options())
        self.assertIn("--timestamp=none", identity("development").options())
        self.assertIn(f'certificate leaf[subject.OU] = "{TEAM}"', identity().requirement("x"))
        self.assertEqual(identity("adhoc").requirement("x"), '=identifier "x"')

    def test_entitlements_scope_the_team_groups(self):
        rights = sign.entitlements(TEAM)
        self.assertEqual(rights["daemon"]["keychain-access-groups"], [f"{TEAM}.dev.aux.local"])
        floor = [f"{TEAM}.dev.aux.pq.release-floor"]
        self.assertEqual(rights["pq-broker"]["keychain-access-groups"], floor)
        self.assertEqual(rights["pq-broker"]["com.apple.security.application-groups"], floor)
        self.assertNotIn("keychain-access-groups", rights["app"])

    def test_only_an_ad_hoc_development_assembly_names_no_team(self):
        self.assertEqual([sign.anchored(identity(kind), release) for kind, release in (
            ("developer-id", True), ("development", False), ("adhoc", True), ("adhoc", False))], [True, True, True, False])
        self.assertEqual(sign.entitlements(TEAM)["daemon"], {
            "com.apple.application-identifier": f"{TEAM}.dev.aux.browser.daemon",
            "com.apple.developer.team-identifier": TEAM, "com.apple.security.cs.allow-jit": True,
            "keychain-access-groups": [f"{TEAM}.dev.aux.local"]})
        # Ad hoc code has no team, so the processes that load the browser's libraries and the daemon's native modules
        # load code without one; nothing signed with a certificate does.
        unteamed = {"com.apple.security.cs.disable-library-validation": True}
        local, anchored = sign.entitlements(TEAM, anchored=False), sign.entitlements(TEAM)
        self.assertEqual(local["daemon"], {"com.apple.security.cs.allow-jit": True, **unteamed})
        for profile in ("app", "helper"):
            self.assertEqual(local[profile], {**anchored[profile], **unteamed}, profile)
        self.assertEqual({**local, "daemon": None, "app": None, "helper": None},
                         {**anchored, "daemon": None, "app": None, "helper": None})
        for name, rights in anchored.items():
            self.assertNotIn("com.apple.security.cs.disable-library-validation", rights if name != "cdm-helper" else {}, name)
        self.assertEqual(sign.launch_parent(sign.COMPUTER_USE_APP, identity("adhoc"), anchored=False),
                         {"signing-identifier": "dev.aux.browser.daemon"})
        self.assertIsNone(sign.launch_parent(sign.DAEMON_APP, identity("adhoc"), anchored=False))

    def test_chromium_160_helper_inventory_is_exact(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            helpers = app / sign.VERSIONED / "Helpers"
            for target, _, _ in sign.TARGETS:
                if (app / target).parent != helpers or not target.endswith(".app"):
                    (app / target).mkdir(parents=True, exist_ok=True)
            for suffix in ("", " (Renderer)", " (GPU)", " (CDM)", " (Alerts)"):
                (helpers / f"Aux Helper{suffix}.app").mkdir()
            self.assertEqual(sign.targets(app, release=False), sign.TARGETS)
            (helpers / "Aux Helper (Aperitif).app").mkdir()
            with self.assertRaisesRegex(ValueError, "Unexpected Chromium helper"):
                sign.targets(app, release=False)

    def test_targets_sign_inside_out(self):
        order = [target for target, _, _ in [*sign.SPARKLE_TARGETS, *sign.TARGETS]]
        for inner, outer in ((sign.PQ_FLOOR_BROKER, sign.SPARKLE), (sign.MEMORY_HELPER, sign.DAEMON_APP),
                             (sign.COMPUTER_USE_APP, sign.DAEMON_APP), (sign.WEBKIT, "."),
                             (f"{sign.NODE_PTY}/pty.node", sign.DAEMON_APP),
                             (f"{sign.NODE_PTY}/spawn-helper", sign.DAEMON_APP)):
            self.assertLess(order.index(inner), order.index(outer))
        self.assertEqual(order[-1], ".")

    def test_crash_upload_url_is_sentry_minidump_endpoint(self):
        self.assertEqual(sign.crash_upload_url("https://k3y@o1.ingest.sentry.io/42"),
                         "https://o1.ingest.sentry.io/api/42/minidump/?sentry_key=k3y")
        for bad in ("http://k@h/1", "https://h/1", "https://k@h/name"):
            with self.subTest(bad), self.assertRaises(ValueError):
                sign.crash_upload_url(bad)

    def profile(self, **changes):
        plist = {"Entitlements": {"com.apple.application-identifier": f"{TEAM}.dev.aux.browser.daemon",
                                  "com.apple.developer.team-identifier": TEAM,
                                  "keychain-access-groups": [f"{TEAM}.*"]},
                 "TeamIdentifier": [TEAM], "ProvisionsAllDevices": True, "DeveloperCertificates": [CERT],
                 "ExpirationDate": datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=900), "UUID": "u"}
        plist.update(changes)
        with tempfile.NamedTemporaryFile() as file, mock.patch.object(sign, "decode_profile", return_value=plist):
            return sign.check_profile(Path(file.name), identity(), "dev.aux.browser.daemon",
                                      [("keychain-access-groups", f"{TEAM}.dev.aux.local")], 730)

    def test_profile_must_match_app_team_certificate_groups_and_last(self):
        self.assertEqual(self.profile()["uuid"], "u")
        for name, change in (
                ("team", {"TeamIdentifier": ["OTHER00000"]}),
                ("devices", {"ProvisionsAllDevices": False}),
                ("certificate", {"DeveloperCertificates": [b"other"]}),
                ("expiry", {"ExpirationDate": datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=30)}),
                ("groups", {"Entitlements": {"com.apple.application-identifier": f"{TEAM}.dev.aux.browser.daemon",
                                             "com.apple.developer.team-identifier": TEAM}})):
            with self.subTest(name), self.assertRaises(ValueError):
                self.profile(**change)

    def test_signed_launch_parent_reads_back_what_codesign_wrote(self):
        with tempfile.TemporaryDirectory() as temporary:
            work = Path(temporary)
            (work / "main.c").write_text("int main(void) { return 0; }\n")
            subprocess.run(["clang", "-arch", "arm64", "-o", work / "tool", work / "main.c"], check=True)
            parent = sign.launch_parent(sign.COMPUTER_USE_APP, identity("adhoc"))
            self.assertEqual(parent["validation-category"], 6)
            for constraint in (parent, sign.launch_parent(sign.COMPUTER_USE_APP, identity("adhoc"), anchored=False)):
                (work / "parent.plist").write_bytes(plistlib.dumps(constraint))
                subprocess.run(["codesign", "--force", "--sign", "-", "--launch-constraint-parent", work / "parent.plist",
                                work / "tool"], check=True, capture_output=True)
                self.assertEqual(sign.signed_launch_parent(work / "tool"), constraint)
            subprocess.run(["codesign", "--force", "--sign", "-", work / "tool"], check=True, capture_output=True)
            self.assertIsNone(sign.signed_launch_parent(work / "tool"))

    def test_helper_policies_name_the_team_only_for_a_release(self):
        memory = {"sourceSha256": "a" * 64, "modelDescriptorSha256": "b" * 64}
        for release in (True, False):
            with tempfile.TemporaryDirectory() as temporary:
                app = Path(temporary) / "Aux.app"
                helper = app / sign.COMPUTER_USE_APP
                (helper / "Contents/MacOS").mkdir(parents=True)
                (helper / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": "aux-computer-use"}))
                (helper / "Contents/MacOS/aux-computer-use").write_bytes(b"helper")
                (app / sign.MEMORY_HELPER).parent.mkdir(parents=True)
                (app / sign.MEMORY_HELPER).write_bytes(b"memory")
                sign.write_helper_policies(app, identity("adhoc"), memory, release)
                for path in (sign.COMPUTER_USE_POLICY, sign.MEMORY_POLICY):
                    policy = json.loads((app / path).read_text())
                    self.assertEqual(policy.get("team"), TEAM if release else None)
                    self.assertEqual("team" in policy, release)

    def assembly(self, root, stage):
        (root / "Aux.app").mkdir(parents=True)
        (root / "receipt.json").write_text(json.dumps({"team": TEAM, "stage": stage}))
        return root

    def test_refuses_what_must_not_ship(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            development = self.assembly(root / "dev", "unsigned-development")
            with self.assertRaisesRegex(ValueError, "release assembly"):
                sign.sign(development, identity(), root / "out")
            release = self.assembly(root / "release", "unsigned-release")
            with self.assertRaisesRegex(ValueError, "AUX_DAEMON_PROFILE"):
                sign.sign(release, identity(), root / "out")
            with self.assertRaisesRegex(ValueError, "floor broker"):
                sign.sign(development, identity("adhoc"), root / "out", broker_profile=root / "p")
            with self.assertRaisesRegex(ValueError, "built for team"):
                sign.sign(development, sign.Identity("adhoc", "ZZZZZ99999"), root / "out")


if __name__ == "__main__":
    unittest.main()
