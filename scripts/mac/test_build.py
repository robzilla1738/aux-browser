"""Offline checks for the Mac build driver, incremental Chromium sync, node-pty staging and app assembly."""
import importlib
import io
import json
import re
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "chromium"))
build = importlib.import_module("build")
checkout = importlib.import_module("checkout")
assemble = importlib.import_module("assemble")
node_pty = importlib.import_module("node_pty")
import replay  # noqa: E402


class Delta:
    """The parts of replay.Delta that incremental sync reads."""

    def __init__(self, files, deleted=()):
        self.pins = {"base": "a" * 40, "devtools": "b" * 40}
        self.contents = files
        self.files = {name: replay.digest(data) for name, data in files.items()}
        self.deleted = set(deleted)
        self.paths = set(files) | self.deleted

    def apply(self, target):
        for name, data in self.contents.items():
            checkout.write(target / name, data, False)
        for name in self.deleted:
            (target / name).unlink()


class SyncTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.src = Path(temporary.name) / "src"
        self.src.mkdir()
        self.upstream = {"kept.cc": b"upstream kept\n", "patched.cc": b"upstream\n", "removed.cc": b"remove me\n"}
        for name, data in self.upstream.items():
            (self.src / name).write_bytes(data)
        for patcher in (patch.object(checkout, "require_pinned"),
                        patch.object(checkout, "upstream", side_effect=self.pinned)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def pinned(self, _src, _delta, name):
        return (self.upstream[name], False) if name in self.upstream else None

    def sync(self, delta):
        def projection(_src, current, scratch):
            for name, data in current.contents.items():
                checkout.write(scratch / name, data, False)
            return scratch
        with patch.object(checkout, "projection", side_effect=projection):
            return checkout.sync(self.src, delta, log=lambda _: None)

    def test_switching_deltas_writes_only_changed_files(self):
        first = Delta({"patched.cc": b"first\n", "added.cc": b"added\n"}, deleted={"removed.cc"})
        self.assertEqual(self.sync(first), 3)
        state = json.loads((self.src / checkout.STATE).read_text())
        self.assertEqual(state["deleted"], ["removed.cc"])
        before = (self.src / "added.cc").stat().st_mtime_ns
        second = Delta({"patched.cc": b"second\n", "added.cc": b"added\n", "kept.cc": b"changed\n"})
        self.assertEqual(self.sync(second), 3)
        self.assertEqual((self.src / "added.cc").stat().st_mtime_ns, before)
        self.assertEqual((self.src / "patched.cc").read_bytes(), b"second\n")
        self.assertEqual((self.src / "kept.cc").read_bytes(), b"changed\n")
        self.assertEqual((self.src / "removed.cc").read_bytes(), b"remove me\n")
        third = Delta({"kept.cc": b"changed\n"})
        self.assertEqual(self.sync(third), 2)
        self.assertFalse((self.src / "added.cc").exists())
        self.assertEqual((self.src / "patched.cc").read_bytes(), b"upstream\n")
        self.assertEqual(self.sync(third), 0)

    def test_refuses_local_edits(self):
        self.sync(Delta({"patched.cc": b"first\n"}))
        (self.src / "patched.cc").write_bytes(b"edited\n")
        with self.assertRaisesRegex(ValueError, "Local change"):
            self.sync(Delta({"patched.cc": b"first\n"}))

    def test_refuses_changed_base_for_newly_touched_file(self):
        self.sync(Delta({"patched.cc": b"first\n"}))
        (self.src / "kept.cc").write_bytes(b"not upstream\n")
        with self.assertRaisesRegex(ValueError, "wrong base at kept.cc"):
            self.sync(Delta({"patched.cc": b"first\n", "kept.cc": b"changed\n"}))
        self.assertEqual((self.src / "kept.cc").read_bytes(), b"not upstream\n")

    def test_refuses_state_from_another_base(self):
        self.sync(Delta({"patched.cc": b"first\n"}))
        other = Delta({"patched.cc": b"first\n"})
        other.pins = {"base": "c" * 40, "devtools": "b" * 40}
        with self.assertRaisesRegex(ValueError, "another delta base"):
            self.sync(other)


class DriverTests(unittest.TestCase):
    def test_public_inputs_are_pinned_where_they_are_used(self):
        files = build.downloads()
        self.assertEqual(files["Sparkle-2.10.0.tar.xz"][1], checkout.prepare_sparkle.ARCHIVE_SHA256)
        for name, (url, pin) in files.items():
            with self.subTest(name=name):
                self.assertTrue(url.startswith("https://"))
                self.assertRegex(pin, "^[0-9a-f]{64}$")

    def test_updater_sources_match_the_updater_build_pins(self):
        pins = build.sources()
        release = ROOT / "scripts/release"
        self.assertIn(f"const PIN = '{pins['sparkle']['commit']}';", (release / "pq-sparkle-prepare.mjs").read_text())
        for script in ("pq-sparkle-link.mjs", "pq-floor-broker-build.mjs"):
            with self.subTest(script=script):
                self.assertIn(f"Pin = '{pins['boringssl']['commit']}';", (release / script).read_text())
        for pin in pins.values():
            self.assertTrue(pin["url"].startswith("https://"))

    def test_args_follow_the_flags_after_a_pull(self):
        dev = (ROOT / "chromium/flags.dev.gn").read_text()
        # An out directory made before the development flags dropped the update feed.
        stale = dev + 'enable_aux_sparkle = true\naux_sparkle_feed_url = "https://withaux.com/updates/appcast.xml"\n'
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "args.gn"
            build.configure_args(config, dev)
            self.assertEqual(config.read_text(), dev)
            config.write_text(stale)
            said = io.StringIO()
            with patch("sys.stdout", said):
                build.configure_args(config, dev)
            self.assertEqual(config.read_text(), dev)
            self.assertIn("args.gn: - enable_aux_sparkle = true", said.getvalue())
            self.assertNotIn("args.gn: +", said.getvalue())

    def test_bundles_staged_under_other_args_are_staged_again(self):
        dev = (ROOT / "chromium/flags.dev.gn").read_text()
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary)
            # An out directory whose bundles came from a build with the update feed, whatever its args.gn says now.
            (out / "args.gn").write_text(dev)
            sparkle = out / "Aux.app/Contents/Frameworks/Sparkle.framework"
            sparkle.mkdir(parents=True)
            (out / "Aux Framework.framework/Versions/A").mkdir(parents=True)
            (out / "Aux Helper.app").symlink_to(out / "elsewhere")
            kept = [out / "obj/chrome/main.o", out / "obj/chrome/chrome_framework.stamp", out / "Aux", out / "build.ninja"]
            # The framework's links come from its packaging action, which ninja runs again only without its stamp.
            packaged = out / "obj/chrome/run_chrome_framework_package.stamp"
            for path in [*kept, packaged]:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("")
            said = io.StringIO()
            with patch("sys.stdout", said):
                build.restage_bundles(out, dev)
            self.assertEqual(sorted(path.name for path in out.iterdir()), ["Aux", "args.gn", "build.ninja", "obj"])
            self.assertTrue(all(path.exists() for path in kept))
            self.assertFalse(packaged.exists())
            for name in ("Aux.app", "Aux Framework.framework", "Aux Helper.app", "obj/chrome/run_chrome_framework_package.stamp"):
                self.assertIn(f"Removed {name}", said.getvalue())
            # A finished build with these args stamps them; its bundles then stay until the args change.
            sparkle.mkdir(parents=True)
            (out / build.STAGED).write_text(dev)
            build.restage_bundles(out, dev)
            self.assertTrue(sparkle.is_dir())
            with patch("sys.stdout", io.StringIO()):
                build.restage_bundles(out, dev + "enable_aux_sparkle = true\n")
            self.assertFalse((out / "Aux.app").exists())
            self.assertFalse((out / build.STAGED).exists())

    def test_a_framework_without_its_links_fails_the_build(self):
        with tempfile.TemporaryDirectory() as temporary:
            framework = Path(temporary) / "Aux Framework.framework"
            version = framework / "Versions/160.0.8195.89"
            (version / "Resources").mkdir(parents=True)
            (version / "Aux Framework").write_text("")
            # What a restaged framework is when its packaging action doesn't run again: the version alone.
            with self.assertRaisesRegex(ValueError, "lacks Versions/Current, Aux Framework, Resources"):
                build.require_packaged(Path(temporary))
            # What package_framework.py makes.
            (framework / "Versions/Current").symlink_to(version.name)
            for link in ("Aux Framework", "Resources"):
                (framework / link).symlink_to(f"Versions/Current/{link}")
            build.require_packaged(Path(temporary))

    def test_a_hand_made_out_directory_is_left_alone(self):
        dev = (ROOT / "chromium/flags.dev.gn").read_text()
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "args.gn"
            config.write_text(dev + "use_remoteexec = true\n")
            with self.assertRaisesRegex(ValueError, "use_remoteexec, which build.py never writes"):
                build.configure_args(config, dev)
            self.assertIn("use_remoteexec", config.read_text())

    def test_output_must_be_outside_the_checkout(self):
        with patch.object(sys, "argv", ["build.py", "check", "--output", str(ROOT / "out/mac")]), \
                self.assertRaisesRegex(ValueError, "outside the repository"):
            build.main()

    def test_browser_steps_need_a_dedicated_checkout(self):
        with patch.object(sys, "argv", ["build.py", "browser", "--output", "/nonexistent/aux"]), \
                patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit):
            build.main()


def gn_args(name):
    return dict(line.split(" = ", 1) for line in build.gn_options((ROOT / "chromium" / name).read_text()))


class ReleaseConfigurationTests(unittest.TestCase):
    SHARED = ("is_debug", "is_component_build", "dcheck_always_on", "target_cpu", "proprietary_codecs",
              "ffmpeg_branding", "enable_widevine", "enable_aux_browser", "disable_fieldtrial_testing_config")

    def test_release_is_the_official_build_of_the_development_browser(self):
        development, release = gn_args("flags.dev.gn"), gn_args("flags.release.gn")
        self.assertEqual({k: release[k] for k in self.SHARED}, {k: development[k] for k in self.SHARED})
        self.assertEqual(development["is_official_build"], "false")
        for key, value in (("is_official_build", "true"), ("use_thin_lto", "true"), ("chrome_pgo_phase", "2"),
                           ("enable_dsyms", "true"), ("enable_stripping", "true"), ("symbol_level", "1")):
            self.assertEqual(release[key], value, key)

    def test_release_ships_the_aux_update_channel(self):
        release = gn_args("flags.release.gn")
        self.assertEqual(release["enable_aux_sparkle"], "true")
        self.assertEqual(release["aux_sparkle_feed_url"], '"https://withaux.com/updates/appcast.xml"')
        self.assertEqual(release["aux_sparkle_public_ed_key"], '"UBNrxzKVI36ii/HG/gywivbitrC58MjsAsaa5HLC8Sk="')

    def driver(self, release, output):
        args = type("Args", (), {"output": output, "downloads": None, "chromium": None, "release": release,
                                       "build": build.BUILD, "offline": False, "jobs": 1})()
        return build.Build(args)

    def test_each_configuration_has_its_own_build_folder_and_flags(self):
        with tempfile.TemporaryDirectory() as temporary:
            release = self.driver(True, Path(temporary))
            self.assertEqual((release.build_dir, release.flags), ("out/AuxRelease", "flags.release.gn"))
            self.assertEqual(release.browser_flags(), (ROOT / "chromium/flags.release.gn").read_text())
            development = self.driver(False, Path(temporary))
            self.assertEqual((development.build_dir, development.flags), ("out/AuxFast", "flags.dev.gn"))
            self.assertEqual(development.browser_flags(), (ROOT / "chromium/flags.dev.gn").read_text())

    def commands(self, release, step):
        """The commands a step runs, with the environment each is given."""
        calls = []
        with tempfile.TemporaryDirectory() as temporary, \
                patch.dict(build.os.environ, {"AUX_DEVELOPMENT_BUILD": "1"}), \
                patch.object(build, "run", lambda *command, env=None, **_: calls.append(([str(p) for p in command], env))), \
                patch.object(build.Build, "team", lambda _: TEAM), \
                patch.object(build.Build, "input", lambda _, name: Path(name)):
            getattr(self.driver(release, Path(temporary)), step)()
        return calls

    def test_only_a_development_build_compiles_in_the_development_ports_and_signing(self):
        for release in (True, False):
            with self.subTest(release=release):
                web = next(env for command, env in self.commands(release, "web") if command[-1] == "build")
                link = next(command for command, _ in self.commands(release, "daemon") if command[2].endswith("link.py"))
                self.assertEqual(web.get("AUX_DEVELOPMENT_BUILD"), None if release else "1")
                self.assertEqual("--development" in link, not release)

    def test_only_the_release_compiles_in_the_update_channel(self):
        development = gn_args("flags.dev.gn")
        self.assertNotIn("enable_aux_sparkle", development)
        self.assertFalse(any(key.startswith("aux_sparkle") for key in development))

    def channel(self, root, release, info, sparkle):
        browser = root / "Aux.app"
        (browser / "Contents").mkdir(parents=True, exist_ok=True)
        (browser / "Contents/Info.plist").write_bytes(assemble.plistlib.dumps(info))
        if sparkle:
            (browser / assemble.SPARKLE).mkdir(parents=True, exist_ok=True)
        (root / "reference/updater").mkdir(parents=True, exist_ok=True)
        (root / "reference/updater/settings.json").write_text(json.dumps({"SUFeedURL": "https://withaux.com/f"}))
        inputs = type("Inputs", (), {"release": release, "browser": browser, "reference": root / "reference"})()
        assemble.check_update_channel(inputs)

    def test_assembly_checks_the_update_channel_of_each_configuration(self):
        feed = {"SUFeedURL": "https://withaux.com/f"}
        for name, release, info, sparkle, refused in (
                ("release", True, feed, True, False), ("release without Sparkle", True, feed, False, True),
                ("release without feed", True, {}, True, True), ("development", False, {}, False, False),
                ("development with feed", False, feed, False, True),
                ("development with Sparkle", False, {}, True, True)):
            with self.subTest(name), tempfile.TemporaryDirectory() as temporary:
                if refused:
                    with self.assertRaises(ValueError):
                        self.channel(Path(temporary), release, info, sparkle)
                else:
                    self.channel(Path(temporary), release, info, sparkle)

    def test_release_needs_the_upstream_pgo_profile(self):
        with tempfile.TemporaryDirectory() as temporary:
            src = Path(temporary) / "src"
            (src / "chrome/build/pgo_profiles").mkdir(parents=True)
            (src / "chrome/build/mac-arm.pgo.txt").write_text("chrome-mac-arm-1.profdata\n")
            driver = self.driver(True, Path(temporary) / "out")
            driver.src = src
            with self.assertRaisesRegex(ValueError, "checkout_pgo_profiles"):
                driver.pgo_profile()
            (src / "chrome/build/pgo_profiles/chrome-mac-arm-1.profdata").write_bytes(b"profile")
            self.assertEqual(driver.pgo_profile().name, "chrome-mac-arm-1.profdata")

    def test_release_assembly_refuses_a_development_browser(self):
        with tempfile.TemporaryDirectory() as temporary:
            native = Path(temporary)
            (native / "args.gn").write_text((ROOT / "chromium/flags.dev.gn").read_text())
            with self.assertRaisesRegex(ValueError, "not the official build"):
                assemble.release_symbols(native, native / "Aux.app")
            (native / "args.gn").write_text("# release\n" + (ROOT / "chromium/flags.release.gn").read_text())
            with self.assertRaisesRegex(ValueError, "no Aux Framework.dSYM"):
                assemble.release_symbols(native, native / "Aux.app")

    def test_release_only_excludes_complete_no_dsym_generator_stubs(self):
        with tempfile.TemporaryDirectory() as temporary:
            native = Path(temporary)
            (native / "args.gn").write_text((ROOT / "chromium/flags.release.gn").read_text())
            for name in ("code_cache_generator", "v8_context_snapshot_generator", "Aux Framework"):
                contents = native / f"{name}.dSYM/Contents"
                for file in ("Info.plist", f"Resources/DWARF/{name}", f"Resources/Relocations/aarch64/{name}.yml"):
                    (contents / file).parent.mkdir(parents=True, exist_ok=True)
                    (contents / file).touch()
            with patch.object(assemble, "dsym_uuids", return_value={"uuid"}):
                self.assertEqual(assemble.release_symbols(native, native / "Aux.app"),
                                 [{"name": "Aux Framework.dSYM", "uuids": ["uuid"]}])
            generator = native / "code_cache_generator.dSYM"
            dwarf = generator / "Contents/Resources/DWARF/code_cache_generator"
            dwarf.write_bytes(b"real symbols")
            self.assertFalse(assemble.generator_symbol_stub(generator))
            dwarf.unlink()
            self.assertFalse(assemble.generator_symbol_stub(generator))

    def test_release_rejects_missing_debug_uuid(self):
        with patch.object(assemble, "run", return_value=subprocess.CompletedProcess([], 0, stdout="")):
            with self.assertRaisesRegex(ValueError, "No debug UUID"):
                assemble.dsym_uuids(Path("Aux Framework.dSYM"))



class ExtensionCheckTests(unittest.TestCase):
    def test_the_worker_check_expects_the_daemon_port_of_the_build_it_checks(self):
        ports = json.loads((ROOT / "scripts/lib/aux-ports.json").read_text())
        script = ("import {scriptProblems} from './apps/agent-extension/build/worker/check.mjs'; "
                  "process.stdout.write(JSON.stringify(scriptProblems('aux-worker/background.js', process.argv[1])));")
        for release, kind in ((False, "development"), (True, "release")):
            with self.subTest(kind=kind), patch.dict("os.environ", {"AUX_DEVELOPMENT_BUILD": "1"} if release else {}):
                env = assemble.build_kind(release)
                problems = lambda port: json.loads(subprocess.run(
                    ["node", "--input-type=module", "-e", script, f'fetch("http://127.0.0.1:{port}/v1")'],
                    cwd=ROOT, env=env, check=True, capture_output=True, text=True).stdout)
                other = "release" if kind == "development" else "development"
                self.assertEqual(problems(ports[kind]["daemon"]), [])
                self.assertEqual(len(problems(ports[other]["daemon"])), 1)


class WebKitHeaderTests(unittest.TestCase):
    """The bridge compiles against the browser's WebKit headers, so they must come out as the browser builds them."""

    def test_the_bridge_headers_are_the_browsers(self):
        sys.path.insert(0, str(ROOT / "scripts/release"))
        reviewed = importlib.import_module("modules").TEAM
        pins = assemble.webkit_header_pins(reviewed)
        self.assertEqual(sorted(pins), ["AuxWebKit.h", "AuxWebKitLoader.h"])
        for header, (built, pinned) in pins.items():
            self.assertIsNotNone(pinned, header)
            self.assertEqual(built, pinned, header)
        self.assertNotEqual(*assemble.webkit_header_pins("ABCDE12345")["AuxWebKitLoader.h"])

    def test_there_is_one_copy_of_each_header(self):
        source = assemble.WEBKIT_SOURCE
        self.assertEqual(sorted(path.name for path in source.rglob("AuxWebKit*.h")), [])
        api = re.search(r'api="\$\(cd ([^ ]+) && pwd\)"', (source / "build.sh").read_text()).group(1)
        self.assertEqual((source / api).resolve(), assemble.webkit_headers.API)
        self.assertIn('-I "$api"', (source / "build.sh").read_text())


TEAM = "ABCDE12345"


class UpdaterTests(unittest.TestCase):

    def updater(self, root, **changes):
        updater = root / "updater"
        framework = updater / "Sparkle.framework"
        (framework / "Versions/B").mkdir(parents=True)
        (framework / "Versions/B/Sparkle").write_bytes(b"updater")
        (framework / "Versions/Current").symlink_to("B")
        registry = assemble.run("node", ROOT / "scripts/release/pq-release-registry.mjs", "registry", "mac",
                                capture_output=True).stdout
        (updater / "registry.json").write_bytes(registry)
        broker = {"origin": "https://withaux.com", "team": TEAM,
                  "floorEnvironment": {"source": "pq-floor-broker-keychain.m"}}
        receipt = {"format": "aux-pq-updater-v1", "purpose": "production", "origin": "https://withaux.com",
                   "team": TEAM, "registrySha256": assemble.hashlib.sha256(registry).hexdigest(),
                   "sparklePin": "eef1a539a373c1f1a320624b1130fc5de7b2e100", "broker": broker,
                   "frameworkFiles": assemble.framework_files(framework), **changes}
        (updater / "receipt.json").write_text(json.dumps(receipt))
        return updater

    def test_accepts_the_updater_built_for_this_checkout_and_team(self):
        with tempfile.TemporaryDirectory() as temporary:
            receipt = assemble.updater_receipt(self.updater(Path(temporary)), TEAM)
            self.assertEqual(receipt["team"], TEAM)

    def test_refuses_another_team_purpose_or_changed_framework(self):
        for name, changes, team, message in (
                ("team", {}, "ZYXWV98765", "another signing team"),
                ("purpose", {"purpose": "synthetic-fixture"}, TEAM, "not a release updater"),
                ("roots", {"registrySha256": "0" * 64}, TEAM, "other release roots"),
                ("files", {"frameworkFiles": {}}, TEAM, "differs from its build receipt")):
            with self.subTest(name), tempfile.TemporaryDirectory() as temporary:
                updater = self.updater(Path(temporary), **changes)
                with self.assertRaisesRegex(ValueError, message):
                    assemble.updater_receipt(updater, team)


class NodePtyTests(unittest.TestCase):
    def archive(self, root, members):
        path = root / "package.tgz"
        with tarfile.open(path, "w:gz") as package:
            for name, data in members.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                package.addfile(info, io.BytesIO(data))
        return path

    def test_extract_refuses_unsafe_paths(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = self.archive(root, {"package/../escape": b"x"})
            with self.assertRaisesRegex(ValueError, "Unsafe"):
                node_pty.extract(archive, "package/", lambda _: True, root / "out")

    def test_extract_selects_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = self.archive(root, {"package/lib/index.js": b"js", "package/src/win/x.cc": b"c"})
            self.assertEqual(node_pty.extract(archive, "package/", lambda n: n.parts[0] == "lib", root / "out"), 1)
            self.assertEqual((root / "out/lib/index.js").read_bytes(), b"js")


class AssemblyTests(unittest.TestCase):
    def manifest(self, release):
        inputs = type("Inputs", (), {"build": 833, "version": "1.0.0", "cloud": "production", "release": release})()
        return assemble.extension_manifest(inputs, "KEY")

    def test_extension_manifest_matches_the_component_contract(self):
        manifest = self.manifest(True)
        self.assertEqual(manifest["version"], "1.0.0.2723")
        self.assertEqual(manifest["background"]["service_worker"], "aux-worker/background-833.js")
        self.assertEqual(manifest["externally_connectable"]["matches"], ["https://share.withaux.com/c/*"])
        self.assertIn("connect-src 'self' data: http://127.0.0.1:21520 ws://127.0.0.1:21520 https://api.withaux.com",
                      manifest["content_security_policy"]["extension_pages"])

    def test_development_extension_reaches_only_the_development_daemon(self):
        policy = self.manifest(False)["content_security_policy"]["extension_pages"]
        self.assertIn("connect-src 'self' data: http://127.0.0.1:21620 ws://127.0.0.1:21620 https://api.withaux.com", policy)
        self.assertNotIn("21520", policy)

    def test_route_patterns(self):
        cases = {"/": ("/", "/x"), "/chat/$id": ("/chat/1", "/chat/1/2"), "/files/$": ("/files/a/b", "/other")}
        for route, (hit, miss) in cases.items():
            with self.subTest(route=route):
                pattern = assemble.route_pattern(route)
                self.assertRegex(hit, pattern)
                self.assertNotRegex(miss, pattern)

    def test_host_pages_route_every_declared_page(self):
        with tempfile.TemporaryDirectory() as temporary:
            dist = Path(temporary)
            (dist / "aux").mkdir()
            for page in ("aux-chat.html", "aux-home.html", "aux-settings.html"):
                (dist / page).write_text("")
            (dist / assemble.ROUTES).write_text(json.dumps(
                {"aux-home.html": ["/"], "aux-settings.html": ["/settings", "/settings/$section"], "notOffered": []}))
            assemble.host_pages(dist)
            self.assertIn("aux-chat.html", (dist / "aux/flip-host-sidepanel.js").read_text())
            script = (dist / "aux/flip-host-main.js").read_text()
            self.assertIn("aux-settings.html", script)
            self.assertIn('"aux-home.html"', script)
            self.assertIn("flip-host-main.js", (dist / "main.html").read_text())

    def test_bundle_modes_keep_files_readable(self):
        self.assertEqual(assemble.bundle_mode(0o100700), 0o755)
        self.assertEqual(assemble.bundle_mode(0o100600), 0o644)
        self.assertEqual(assemble.bundle_mode(0o040700), 0o755)

    def test_daemon_entry_reaches_every_chunk_it_loads(self):
        files = {"aux-daemon.mjs": {"imports": ["chunks/a.mjs"], "loadsOnDemand": ["chunks/b.mjs"]},
                 "chunks/a.mjs": {}, "chunks/b.mjs": {"imports": ["chunks/c.mjs"]}, "chunks/c.mjs": {},
                 "chunks/unused.mjs": {}}
        self.assertEqual(assemble.reach(files), {"aux-daemon.mjs", "chunks/a.mjs", "chunks/b.mjs", "chunks/c.mjs"})
        with self.assertRaisesRegex(ValueError, "does not list"):
            assemble.reach({"aux-daemon.mjs": {"imports": ["chunks/missing.mjs"]}})


if __name__ == "__main__":
    unittest.main()
