"""Assemble an unsigned Aux app from the browser build, the component builds and verified reference inputs.

The command never signs, installs, launches or uploads anything. The result is a pre-signing assembly with a
receipt of every input. With --release the browser must be the official build of chromium/flags.release.gn with
its matched debug symbols; scripts/release/sign.py and package.py turn that assembly into a distribution.
"""
import argparse
import hashlib
import json
import mmap
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
BRAND = ROOT / "assets/brand"
EXTENSION_SOURCE = ROOT / "apps/agent-extension"
WEBKIT_SOURCE = ROOT / "apps/webkit-support"
CHROMIUM_VERSION = json.loads((ROOT / "chromium/base.json").read_bytes())["chromium"]
sys.path.insert(0, str(WEBKIT_SOURCE))
import headers as webkit_headers  # noqa: E402

AUX = "Contents/Resources/aux"
DAEMON_APP = f"{AUX}/apps/daemon/Aux Daemon.app"
NATIVE = f"{DAEMON_APP}/Contents/Resources/native"
NODE_DEVELOPMENT = f"{DAEMON_APP}/Contents/Resources/node-development"
ENTRY = f"{NODE_DEVELOPMENT}/aux-native-entry.mjs"
DAEMON_POLICY = f"{DAEMON_APP}/Contents/Resources/AuxFreshBootstrapPolicy.json"
MEMORY_HELPER = f"{DAEMON_APP}/Contents/Resources/memory-helper/aux-memory"
MEMORY_DISTRIBUTION = f"{AUX}/memory-distribution"
COMPUTER_USE_APP = f"{AUX}/apps/computer-use/Aux Computer Use.app"
CLI_APP = f"{AUX}/apps/cli/Aux CLI.app"
EXTENSION = f"{AUX}/apps/extension/dist"
MARKER = f"{AUX}/bundle.json"
WEBKIT = "Contents/Frameworks/AuxWebKit.dylib"
FRAMEWORK = "Contents/Frameworks/Aux Framework.framework"
VERSIONED = f"{FRAMEWORK}/Versions/{CHROMIUM_VERSION}"
SPARKLE = "Contents/Frameworks/Sparkle.framework"
RUNTIME_PINS = f"{NATIVE}/runtime-source-pins.json"
RUNTIME_TEXT_ROOT = f"{NATIVE}/runtime-text-root.json"

COMPUTER_USE_ID = "dev.aux.browser.daemon.computer-use"
POLICY_FORMAT = "aux.fresh.bootstrap.policy.v11"
MINIMUM_MACOS = (15, 0)
ENTRY_LIMIT = 32 * 1024 * 1024
ADDONS = (("pdfModule", "aux-pdf.node", "dev.aux.browser.pdf", "aux_pdf_builtin"),
          ("macOSUtilitiesModule", "aux-macos-utilities.node", "dev.aux.browser.macos-utilities",
           "aux_macos_utilities_builtin"))
LIVE_USAGE = {
    "NSMicrophoneUsageDescription": "Slipstream by Aux listens when you turn on the microphone. Websites can also request access.",
    "NSSpeechRecognitionUsageDescription": "Slipstream by Aux uses on-device speech recognition to turn your spoken commands into text.",
}
USAGE = {
    **LIVE_USAGE,
    "NSCameraUsageDescription": "Once Aux has access, websites can ask you for permission to use your camera.",
    "NSLocationUsageDescription": "Once Aux has access, websites can ask you for permission to use your location.",
    "NSLocationWhenInUseUsageDescription": "Once Aux has access, websites can ask you for permission to use your location.",
    "NSBluetoothAlwaysUsageDescription": "Once Aux has access, websites can ask you for permission to use Bluetooth devices.",
    "NSCalendarsFullAccessUsageDescription": "Aux shows your next meetings, with Join, when you point at a pinned calendar. Your events stay on this Mac.",
}
MARKER_FIELDS = {
    "version": 1, "implementation": "aux", "daemonRuntime": "provided-sea", "identityProfile": "aux-v1",
    "stateIdentityVersion": 2, "nativeStartupMode": "ordinary-user-v1", "passwordManager": "external-extensions",
    "product": "Aux",
}
COLD_ENTRY = ('/* aux-cold-entry-admission-v1 */\n'
              'throw Object.assign(new Error("Open Aux to start its agent service."), '
              '{code: "AUX_STATE_IDENTITY_QUARANTINED"});\n')

# Extension pages and permissions, as the browser expects its component extension.
EXTENSION_ALIASES = {
    "iframe.html": "aux-frame.html",
    "minipopup-options.html": "aux-minipopup-options.html",
    "minipopup.html": "aux-minipopup.html",
    "newtab.html": "aux-newtab.html",
    "notification.html": "aux-notification.html",
    "tabsearch.html": "aux-tab-search.html",
}
EXTENSION_PERMISSIONS = [
    "audioCapture",
    "sidePanel", "contextMenus", "storage", "activeTab", "tabCapture", "offscreen",
    "debugger", "downloads", "favicon", "history", "bookmarks", "topSites", "browsingData",
    "privacy", "management", "nativeMessaging", "cookies", "tabs", "scripting", "userScripts",
    "webNavigation", "sessions", "tabGroups", "alarms", "notifications",
    "dev.aux.blink.expose-wv", "dev.aux.ext.private.account", "dev.aux.ext.private.adblock",
    "dev.aux.ext.private.browserImport", "dev.aux.ext.private.notification",
    "dev.aux.ext.private.omnibox", "dev.aux.ext.private.browserPreferences",
    "dev.aux.ext.private.miniPopup", "dev.aux.ext.private.capture-tab-without-userinteraction",
    "dev.aux.ext.private.launch-extension",
]
WORKER = "aux-worker/background.js"
CONTENT = "aux-content/core.js"
ROUTES = "aux/routes.json"
PORTS = json.loads((ROOT / "scripts/lib/aux-ports.json").read_bytes())
SANDBOX_POLICY = "; ".join([
    "sandbox allow-scripts allow-forms allow-popups allow-modals",
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' https: http:",
    "style-src 'unsafe-inline' https: http:",
    "img-src data: blob: https: http:",
    "media-src data: blob: https: http:",
    "font-src data: https: http:",
    "connect-src https: wss: http: ws:",
    "frame-src about:",
    "form-action 'none'",
    "base-uri 'none'",
])


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(*command, **options):
    return subprocess.run([str(part) for part in command], check=True, **options)


def node(script, *args):
    return run("node", "--input-type=module", "-e", script, *args, cwd=ROOT,
               capture_output=True, text=True).stdout


def write_json(path, data, *, sort_keys=False):
    path.write_text(json.dumps(data, indent=2, sort_keys=sort_keys) + "\n", encoding="utf-8")


def clone(source, target):
    """Copy a tree with APFS clones where the volume allows, keeping links and modes."""
    run("ditto", "--clone", source, target)


def bundle_mode(mode):
    return 0o755 if stat.S_ISDIR(mode) or mode & stat.S_IXUSR else 0o644


def file_pin(path, identifier):
    return {"sha256": sha256(path), "bytes": path.stat().st_size, "identifier": identifier}


def source_state():
    git = lambda *args: run("git", "-C", ROOT, *args, capture_output=True, text=True).stdout
    folders = ("apps", "assets", "chromium", "docs", "fixtures", "packages", "scripts", "services", "vendor")
    return {"commit": git("rev-parse", "HEAD").strip(),
            "changed": len(git("status", "--porcelain", "--untracked-files=no").splitlines()),
            "untracked": len(git("ls-files", "--others", "--exclude-standard", "--", *folders).splitlines())}


def clean_commit():
    state = source_state()
    require(not state["changed"] and not state["untracked"], "Use a clean checkout for assembly")
    return state["commit"]


def macho(path):
    if path.is_symlink() or not path.is_file():
        return False
    with path.open("rb") as stream:
        return stream.read(4) in {b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xfe\xed\xfa\xcf", b"\xbe\xba\xfe\xca"}


def contains(binary, values):
    with binary.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as image:
        return [value for value in values if image.find(value.encode()) < 0]


def framework_files(framework):
    files = {}
    for path in sorted(framework.rglob("*")):
        key = path.relative_to(framework).as_posix()
        if path.is_symlink():
            files[key] = {"link": os.readlink(path)}
        elif path.is_file():
            files[key] = {"sha256": sha256(path)}
    return files


UPDATER_ORIGIN = "https://withaux.com"


def updater_receipt(updater, team):
    """The post-quantum updater built by scripts/release/pq-updater-build.mjs for this checkout's release roots and team."""
    receipt = json.loads((updater / "receipt.json").read_bytes())
    broker = receipt.get("broker") or {}
    require(receipt.get("format") == "aux-pq-updater-v1" and receipt.get("purpose") == "production" and
            receipt.get("origin") == UPDATER_ORIGIN and broker.get("origin") == UPDATER_ORIGIN and
            (broker.get("floorEnvironment") or {}).get("source") == "pq-floor-broker-keychain.m",
            f"{updater} is not a release updater from pq-updater-build.mjs")
    require(receipt.get("team") == team and broker.get("team") == team, f"{updater} was built for another signing team")
    registry = run("node", ROOT / "scripts/release/pq-release-registry.mjs", "registry", "mac",
                   capture_output=True).stdout
    require((updater / "registry.json").read_bytes() == registry and
            receipt.get("registrySha256") == hashlib.sha256(registry).hexdigest(),
            f"{updater} was built for other release roots than scripts/release/pq-release-roots.json")
    require(framework_files(updater / "Sparkle.framework") == receipt.get("frameworkFiles"),
            f"{updater}/Sparkle.framework differs from its build receipt")
    return receipt


def gn_options(text):
    return [line.strip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]


def dsym_uuids(path):
    output = run("dwarfdump", "--uuid", path, capture_output=True, text=True).stdout
    uuids = set(re.findall(r"UUID: ([0-9A-F-]{36})", output))
    require(uuids, f"No debug UUID in {path}")
    return uuids


def generator_symbol_stub(path):
    """Chromium 160's no_dsym linker config emits three empty files for these two build tools."""
    name = path.stem
    if name not in {"code_cache_generator", "v8_context_snapshot_generator"}:
        return False
    contents = path / "Contents"
    resources = contents / "Resources"
    expected = {contents / "Info.plist", resources / "DWARF" / name,
                resources / "Relocations/aarch64" / f"{name}.yml"}
    files = {entry for entry in path.rglob("*") if entry.is_symlink() or not entry.is_dir()}
    return files == expected and all(not f.is_symlink() and f.is_file() and f.stat().st_size == 0 for f in files)


def release_symbols(native, app):
    """The official build's dSYMs, after checking its args and that the framework's symbols match the shipped one."""
    flags = (ROOT / "chromium/flags.release.gn").read_text()
    require(gn_options((native / "args.gn").read_text()) == gn_options(flags),
            f"{native} is not the official build of chromium/flags.release.gn")
    dsyms = sorted(path for path in native.glob("*.dSYM") if not generator_symbol_stub(path))
    framework = native / "Aux Framework.dSYM"
    require(framework in dsyms, f"{native} has no Aux Framework.dSYM; build with flags.release.gn")
    require(dsym_uuids(app / VERSIONED / "Aux Framework") <= dsym_uuids(framework),
            "Aux Framework.dSYM does not match the framework in the browser build")
    return [{"name": path.name, "uuids": sorted(dsym_uuids(path))} for path in dsyms]


def exported(binary):
    return set(run("nm", "-gU", "-j", "-arch", "arm64", binary, capture_output=True, text=True).stdout.split())


class Inputs:
    """Paths of everything assembly reads, checked before the app is touched."""

    def __init__(self, args):
        self.native = args.native.resolve(strict=True)
        self.browser = self.native / "Aux.app"
        self.cli = self.native / "native_cli_open"
        self.reference = args.reference.resolve(strict=True)
        self.tables = args.tables.resolve(strict=True)
        self.daemon = args.daemon.resolve(strict=True)
        self.web = args.web.resolve(strict=True)
        self.helpers = args.helpers.resolve(strict=True)
        self.node_pty = args.node_pty.resolve(strict=True)
        self.release = args.release
        require(bool(args.sparkle) == self.release, "Pass --sparkle for a release assembly and only for one")
        self.sparkle = args.sparkle.resolve(strict=True) if args.sparkle else None
        self.updater = args.updater.resolve(strict=True)
        self.team, self.version, self.build, self.cloud = args.team, args.version, args.build, args.cloud_profile
        require(re.fullmatch("[A-Z0-9]{10}", self.team), "Expected a ten-character Apple team ID")
        record = json.loads((self.reference / "reference.json").read_bytes())
        for name, pin in record["files"].items():
            require(sha256(self.reference / name) == pin, f"Reference input changed: {name}")
        self.reference_record = record
        self.updater_record = updater_receipt(self.updater, self.team)
        provenance = json.loads((self.daemon / "provenance.json").read_bytes())
        require(provenance.get("format") == "aux.daemon.native-provenance.v1" and
                provenance["executableSha256"] == sha256(self.daemon / "Aux Daemon"),
                "Daemon provenance does not match its executable")
        self.daemon_record = provenance
        pty = json.loads((self.node_pty / "provenance.json").read_bytes())
        require(pty.get("format") == "aux.node-pty.provenance.v1", "Expected a staged node-pty module")
        actual = {p.relative_to(self.node_pty).as_posix(): sha256(p) for p in self.node_pty.rglob("*")
                  if p.is_file() and p.name != "provenance.json"}
        require(actual == pty["files"], "node-pty differs from its inventory")
        for path in (self.browser, self.cli, self.helpers / "Aux Computer Use.app", self.helpers / "aux-memory",
                     self.web / "daemon/bundle.json", self.web / "extension", self.web / "builtin-skills"):
            require(path.exists(), f"Missing build output {path}")


def install_executable_bundle(target, name, role, executable, inputs):
    contents = target / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    binary = contents / "MacOS" / f"aux-{role}"
    shutil.copy2(executable, binary)
    binary.chmod(0o755)
    (contents / "Resources").mkdir()
    shutil.copyfile(BRAND / "Aux.icns", contents / "Resources/Aux.icns")
    info = {
        "CFBundleDevelopmentRegion": "en", "CFBundleDisplayName": name, "CFBundleExecutable": binary.name,
        "CFBundleIconFile": "Aux.icns", "CFBundleIdentifier": f"dev.aux.browser.{role}",
        "CFBundleInfoDictionaryVersion": "6.0", "CFBundleName": name, "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": inputs.version, "CFBundleVersion": str(inputs.build),
        "LSMinimumSystemVersion": "15.0", "LSUIElement" if role == "daemon" else "LSBackgroundOnly": True,
    }
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))


def webkit_header_pins(team):
    """The digests of the WebKit headers the bridge compiles against, beside the browser's pins for them. The bridge
    includes the browser's own AuxWebKit.h, and the loader is rendered from the browser's template for the team."""
    files = json.loads((ROOT / "chromium/tree/manifest.json").read_bytes())["files"]
    identity = json.loads((ROOT / "chromium/identity.json").read_bytes())
    api = hashlib.sha256((webkit_headers.API / "AuxWebKit.h").read_bytes()).hexdigest()
    loader = hashlib.sha256(webkit_headers.loader(team)).hexdigest()
    browser = webkit_headers.BROWSER
    return {"AuxWebKit.h": (api, files.get(f"{browser}/AuxWebKit.h")),
            "AuxWebKitLoader.h": (loader, identity.get(f"{browser}/AuxWebKitLoader.h"))}


def build_webkit(app, team):
    """Compile the WebKit bridge into the app against the browser's own headers."""
    for header, (built, pinned) in webkit_header_pins(team).items():
        require(built == pinned, f"WebKit host and bridge disagree about {header}")
    require(not contains(app / VERSIONED / "Aux Framework", ["AuxWebKitSHA256", "AuxWebKitV1"]),
            "The browser lacks the bundled WebKit loader")
    run("bash", WEBKIT_SOURCE / "build.sh", (app / WEBKIT).parent.resolve(), "--unsigned")


def install_components(app, inputs):
    resources = app / DAEMON_APP / "Contents/Resources"
    native = app / NATIVE
    install_executable_bundle(app / DAEMON_APP, "Aux Daemon", "daemon", inputs.daemon / "Aux Daemon", inputs)
    info = resources.parent / "Info.plist"
    info.write_bytes(plistlib.dumps({**plistlib.loads(info.read_bytes()), **LIVE_USAGE}))
    install_executable_bundle(app / CLI_APP, "Aux CLI", "cli", inputs.cli, inputs)
    run("node", ROOT / "apps/remote-cli/build-terminal.mjs",
        app / CLI_APP / "Contents/Resources/terminal/aux-terminal.mjs", cwd=ROOT)
    native.mkdir()
    # The browser and daemon pin both modules by digest. Assembly installs the pinned release modules.
    addon_pins = {}
    for key, filename, identifier, _ in ADDONS:
        target = native / filename
        shutil.copy2(inputs.reference / "release-addons" / filename, target)
        addon_pins[key] = {"path": f"Contents/Resources/native/{filename}", **file_pin(target, identifier)}
    for binary in (app / VERSIONED / "Aux Framework", inputs.daemon / "Aux Daemon"):
        missing = contains(binary, [pin["sha256"] for pin in addon_pins.values()])
        require(not missing, f"{binary.name} was built without the add-on pins {missing}")
    policy = {
        "format": POLICY_FORMAT, "policyGeneration": inputs.build, "role": "daemon",
        "accessGroup": f"{inputs.team}.dev.aux.local",
        "authoritySelection": "aux.fresh.authority.host-availability.v1",
        "nativeHostLayout": "embedded-daemon",
        "storageLocation": {"format": "aux.current-os-user-location.v1"},
        "taskLayout": "aux.native.task-control-split.v1",
        **addon_pins,
    }
    (app / DAEMON_POLICY).write_text(json.dumps(policy, sort_keys=True, separators=(",", ":")) + "\n")
    runtime = inputs.reference / "fixed-runtime"
    clone(runtime / "agent-runtime", app / AUX / "agent-runtime")
    for filename in ("runtime-source-pins.json", "runtime-text-root.json"):
        shutil.copyfile(runtime / filename, native / filename)
    clone(inputs.node_pty, native / "node-pty")
    distribution = app / MEMORY_DISTRIBUTION
    clone(inputs.reference / "memory-distribution/memory-distribution", distribution)
    for path in (distribution, *distribution.rglob("*")):
        mode = path.lstat().st_mode
        if not stat.S_ISLNK(mode):
            path.chmod(bundle_mode(mode))
    helper = app / MEMORY_HELPER
    helper.parent.mkdir()
    shutil.copy2(inputs.helpers / "aux-memory", helper)
    helper.chmod(0o755)
    install_computer_use(app, inputs)
    skills = resources / "static/skills"
    skills.mkdir(parents=True)
    shutil.copytree(ROOT / "vendor/aux-skills/builtin", skills / "builtin")
    shutil.copytree(ROOT / "apps/daemon/resources/help", resources / "static/help")
    return {
        "cli": file_pin(inputs.cli, "dev.aux.browser.cli"),
        "addons": addon_pins,
        "computerUse": file_pin(app / COMPUTER_USE_APP / "Contents/MacOS/aux-computer-use", COMPUTER_USE_ID),
        "memoryHelper": file_pin(helper, "dev.aux.browser.memory"),
    }


def install_computer_use(app, inputs):
    helper = app / COMPUTER_USE_APP
    helper.parent.mkdir()
    clone(inputs.helpers / "Aux Computer Use.app", helper)
    info_path = helper / "Contents/Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    require((info.get("CFBundleIdentifier"), info.get("CFBundleExecutable")) == (COMPUTER_USE_ID, "aux-computer-use"),
            "Build the Computer Use helper with apps/computer-use-helper/build.sh")
    require(b"a rig build does not run as Aux Computer Use" not in
            (helper / "Contents/MacOS/aux-computer-use").read_bytes(), "Use the helper build, not the rig build")
    require(not contains(inputs.daemon / "Aux Daemon", [f'identifier "{COMPUTER_USE_ID}"']),
            f"The daemon was built for a Computer Use helper other than {COMPUTER_USE_ID}")
    info.update(CFBundleShortVersionString=inputs.version, CFBundleVersion=str(inputs.build))
    info_path.write_bytes(plistlib.dumps(info))


def install_updater(app, inputs):
    """Aux's post-quantum updater in place of the stock framework, after checking it exports every symbol the browser links."""
    stock = app / SPARKLE
    require(framework_files(stock) == framework_files(inputs.sparkle / "Sparkle.framework"),
            "The browser must include the pinned Sparkle framework")
    updater = inputs.updater / "Sparkle.framework"
    missing = exported(stock / "Versions/B/Sparkle") - exported(updater / "Versions/B/Sparkle")
    require(not missing, f"The updater lacks Sparkle symbols the browser links: {sorted(missing)[:5]}")
    shutil.rmtree(stock)
    clone(updater, stock)
    return {"framework": hashlib.sha256(json.dumps(framework_files(stock), sort_keys=True).encode()).hexdigest(),
            "receiptSha256": sha256(inputs.updater / "receipt.json"), "sparklePin": inputs.updater_record["sparklePin"]}


def check_update_channel(inputs):
    """A release browser carries the Aux update channel and Sparkle; a development browser carries neither, so it can
    never offer itself a published release."""
    settings = json.loads((inputs.reference / "updater/settings.json").read_bytes())
    info = plistlib.loads((inputs.browser / "Contents/Info.plist").read_bytes())
    sparkle = (inputs.browser / SPARKLE).exists()
    if inputs.release:
        require(sparkle and all(info.get(key) == value for key, value in settings.items()),
                "Rebuild the release browser with the Aux update settings (flags.release.gn)")
    else:
        require(not sparkle and not any(key.startswith("SU") for key in info),
                "A development browser must not carry an update feed or Sparkle; build it from flags.dev.gn")


def reach(files):
    seen, pending = set(), ["aux-daemon.mjs"]
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        require(name in files, f"The daemon build record does not list {name}")
        seen.add(name)
        pending += files[name].get("imports", []) + files[name].get("loadsOnDemand", [])
    return seen


def install_daemon(app, dist, commit):
    record = json.loads((dist / "bundle.json").read_bytes())
    source = record.get("source") or {}
    require(record.get("entry") == "aux-daemon.mjs", "Invalid daemon build entry")
    require(source.get("commit") == commit and source.get("clean") is True,
            "Rebuild the JavaScript agent from this clean revision")
    files = record["files"]
    reached = reach(files)
    for name in sorted(reached):
        origin = dist / name
        require(origin.is_file() and sha256(origin) == files[name]["sha256"], f"{origin} differs from its inventory")
        if name == "aux-daemon.mjs":
            require(origin.stat().st_size <= ENTRY_LIMIT, "The daemon entry exceeds what the native host reads")
            target = app / ENTRY
        else:
            require(name.startswith("chunks/") and ".." not in Path(name).parts, f"Unexpected daemon output {name}")
            target = app / NODE_DEVELOPMENT / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(origin, target)
    shutil.copytree(dist / "help", app / NODE_DEVELOPMENT / "help")
    shutil.copyfile(dist / "THIRD-PARTY-NOTICES.txt", app / NODE_DEVELOPMENT / "aux-daemon-NOTICES.txt")
    (app / NODE_DEVELOPMENT / "index.mjs").write_text(COLD_ENTRY)
    return record, {"version": record["version"], "entrySha256": files["aux-daemon.mjs"]["sha256"],
                    "installedSha256": sha256(app / ENTRY), "files": len(reached),
                    "notPlaced": sorted(set(files) - reached)}


def cloud_origins(profile):
    script = ("import {cloudOrigins} from './scripts/lib/cloud-profile.mjs'; "
              "process.stdout.write(JSON.stringify(cloudOrigins(process.argv[1])));")
    return json.loads(node(script, profile))


def daemon_address(release):
    """A development build's daemon listens on its own port, so its pages never reach an installed Aux."""
    return f"127.0.0.1:{PORTS['release' if release else 'development']['daemon']}"


def extension_policy(api, release):
    previous = {"https://api.withaux.com": "https://api.getaux.co",
                "https://dev-cloud.withaux.com": "https://dev-cloud.getaux.co"}.get(api)
    images = " ".join(filter(None, (api, previous)))
    daemon = daemon_address(release)
    return "; ".join([
        "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "object-src 'self'",
        "style-src 'self' 'unsafe-inline'", f"img-src 'self' data: blob: chrome: chrome-extension: {images}",
        "font-src 'self'", "media-src 'self' data: blob:", "frame-src 'self'",
        f"connect-src 'self' data: http://{daemon} ws://{daemon} {api}",
        "form-action 'self'", "base-uri 'self'",
    ])


def extension_manifest(inputs, key):
    origins = cloud_origins(inputs.cloud)
    worker = Path(WORKER)
    return {
        "manifest_version": 3, "name": "Aux", "description": "__MSG_description__",
        "version": f"1.0.0.{1890 + inputs.build}", "version_name": inputs.version, "key": key,
        "default_locale": "en", "icons": {str(size): f"icons/icon-{size}.png" for size in (16, 48, 128)},
        "action": {"default_title": "Aux"}, "side_panel": {"default_path": "sidepanel.html"},
        "chrome_url_overrides": {"newtab": "newtab.html"}, "permissions": EXTENSION_PERMISSIONS,
        "host_permissions": ["<all_urls>", "https://api.anthropic.com/*"],
        "web_accessible_resources": [{"resources": ["iframe.html"], "matches": ["<all_urls>"], "use_dynamic_url": True}],
        "commands": {"_execute_action": {"suggested_key": {"default": "Alt+Shift+B", "mac": "Alt+Shift+B"},
                                         "description": "__MSG_open_agent__"}},
        "externally_connectable": {"ids": [], "matches": [f"{origins['share']}/c/*"]},
        "sandbox": {"pages": ["aux-visual-frame.html", "aux-mcp-frame.html"]},
        "content_security_policy": {"extension_pages": extension_policy(origins["api"], inputs.release), "sandbox": SANDBOX_POLICY},
        "background": {"service_worker": worker.with_stem(f"{worker.stem}-{inputs.build}").as_posix(), "type": "module"},
        "content_scripts": [
            {"matches": ["http://*/*", "https://*/*"], "js": ["aux-content/context-target.js"], "run_at": "document_start", "all_frames": True},
            {"matches": ["<all_urls>"], "js": [CONTENT], "run_at": "document_idle"},
        ],
    }


def host_page(dist, page, name, script):
    host = dist / f"aux/flip-host-{name}.js"
    require(not host.exists(), f"{host.relative_to(dist)} is taken")
    host.write_text(script)
    host.chmod(0o644)
    (dist / page).write_text('<!doctype html>\n<html><head><meta charset="utf-8"><title>Aux</title>'
                             f'<script src="aux/flip-host-{name}.js"></script></head><body></body></html>\n')


def route_pattern(path):
    parts = [part for part in path.strip("/").split("/") if part]
    body = "".join("/.*" if part == "$" and index == len(parts) - 1 else "/[^/?]+" if part.startswith("$")
                   else "/" + re.escape(part) for index, part in enumerate(parts))
    return f"^{body}/?$" if body else "^/?$"


def host_pages(dist):
    """sidepanel.html opens the chat frame; main.html sends each hash route to the page the build declares for it."""
    require((dist / "aux-chat.html").is_file(), "The extension build lacks aux-chat.html")
    host_page(dist, "sidepanel.html", "sidepanel",
              "// The side panel is Aux's chat frame: this page only opens it, with the address's own query and hash.\n"
              'const address=new URL(location.href);address.pathname=address.pathname.replace(/[^/]*$/,"aux-chat.html");'
              'address.searchParams.set("frame","panel");location.replace(address.href);\n')
    declared = json.loads((dist / ROUTES).read_bytes())
    declared.pop("notOffered", None)
    absent = [page for page in declared if not page.startswith("aux-") or not (dist / page).is_file()]
    require(not absent, f"{ROUTES} names pages missing from the build: {absent}")
    table = [(route_pattern(path), page, path) for page, paths in declared.items() for path in paths]
    table.sort(key=lambda row: (row[2].count("$"), -len(row[2].strip("/").split("/")), row[2]))
    table = [(regex, page) for regex, page, _ in table]
    home = next(page for regex, page in table if re.match(regex, "/"))
    host_page(dist, "main.html", "main",
              "// main.html is a set of Aux pages: each hash route opens the page that serves it, with the same address.\n"
              f"const ROUTES={json.dumps(table)};\n"
              "const path=(location.hash.slice(1)||'/').split('?')[0],hit=ROUTES.find(([route])=>new RegExp(route).test(path));\n"
              f"location.replace((hit?hit[1]:{json.dumps(home)})+location.search+location.hash);\n")


def build_kind(release):
    """The environment that tells the extension's own checks which kind of build they check: a development build's
    pages name the development daemon port (scripts/lib/aux-ports.mjs), whatever this process was started with."""
    env = dict(os.environ)
    env.pop("AUX_DEVELOPMENT_BUILD", None)
    if not release:
        env["AUX_DEVELOPMENT_BUILD"] = "1"
    return env


def install_extension(app, inputs):
    target = app / EXTENSION
    clone(inputs.web / "extension", target)
    key = json.loads((inputs.reference / "extension/identity.json").read_bytes())["key"]
    manifest = extension_manifest(inputs, key)
    shutil.copyfile(target / WORKER, target / manifest["background"]["service_worker"])
    write_json(target / "manifest.json", manifest)
    for address, page in EXTENSION_ALIASES.items():
        shutil.copyfile(target / page, target / address)
    host_pages(target)
    icons = target / "icons"
    icons.mkdir()
    for size in (16, 48, 128):
        run("/usr/bin/sips", "-z", size, size, BRAND / "aux-icon-1024.png", "--out", icons / f"icon-{size}.png",
            stdout=subprocess.DEVNULL)
    for name in ("favicon-dark.png", "favicon-light.png"):
        shutil.copyfile(BRAND / "extension" / name, icons / name)
    shutil.copytree(ROOT / "assets/extension-sounds", target / "sounds")
    shutil.copytree(inputs.web / "builtin-skills", target / "builtin-skills/v1")
    modules = EXTENSION_SOURCE / "node_modules"
    notices = {
        "GEIST-LICENSE.txt": modules / "@fontsource-variable/geist/LICENSE",
        "JETBRAINS-MONO-LICENSE.txt": modules / "@fontsource-variable/jetbrains-mono/LICENSE",
        "OPENMONO-NERD-LICENSE.txt": EXTENSION_SOURCE / "src/chat/code/openmono-nerd/OFL.txt",
        "GHOSTTY-WEB-LICENSE.txt": modules / "ghostty-web/LICENSE",
        "LUCIDE-LICENSE.txt": modules / "lucide-react/LICENSE",
        **{name: ROOT / "scripts/release/extension-notices" / name
           for name in ("OPENCODE-LICENSE.txt", "T3CODE-LICENSE.txt", "GHOSTTY-LICENSE.txt")},
    }
    for name, origin in notices.items():
        shutil.copyfile(origin, target / name)
    openmono = EXTENSION_SOURCE / "src/chat/code/openmono-nerd"
    shutil.copytree(openmono / "licenses", target / "OPENMONO-NERD-ICONS/licenses")
    shutil.copyfile(openmono / "NERD-FONTS.md", target / "OPENMONO-NERD-ICONS/NERD-FONTS.md")
    script = ("import {localesFolder} from './apps/agent-extension/build/locales.mjs'; "
              "process.stdout.write(JSON.stringify(localesFolder()));")
    for folder, messages in json.loads(node(script)).items():
        path = target / "_locales" / folder / "messages.json"
        path.parent.mkdir(parents=True)
        write_json(path, messages)
    for command in (["manifest-check.mjs", target], ["check.mjs", target, target / "manifest.json"]):
        run("node", EXTENSION_SOURCE / "build/worker" / command[0], *command[1:], cwd=ROOT, env=build_kind(inputs.release))
    return sha256(target / "aux/pages.json")


def set_versions(app, inputs):
    info = app / "Contents/Info.plist"
    values = plistlib.loads(info.read_bytes())
    values.update(CFBundleShortVersionString=inputs.version, CFBundleVersion=str(inputs.build))
    for locale in ("en", "en_GB"):
        strings = app / f"Contents/Resources/{locale}.lproj/InfoPlist.strings"
        if strings.exists():
            run("plutil", "-convert", "binary1", strings)
            for key, text in LIVE_USAGE.items():
                run("plutil", "-replace", key, "-string", text, strings)
    values.update(LIVE_USAGE)
    for key, text in USAGE.items():
        values.setdefault(key, text)
    info.write_bytes(plistlib.dumps(values))


def verify_memory(app, inputs, daemon):
    seed = json.loads((inputs.reference / "memory-distribution/bundled-seed.json").read_bytes())
    entry = (app / ENTRY).read_text(encoding="utf-8", errors="surrogateescape")
    lines = re.findall(r"const AUX_MEMORY_V2_SEED=(\{.*?\});\n", entry)
    require(len(lines) == 1 and json.loads(lines[0]) == seed, "The daemon seed differs from the assembled memory files")
    root = app / MEMORY_DISTRIBUTION
    rows = list(seed["entries"])
    for group in seed["groups"]:
        rows.extend({**row, "path": f"{group['sourcePrefix']}/{row['path']}"} for row in group["files"])
    actual = {path.relative_to(root).as_posix() for path in root.rglob("*")}
    require(actual == {row["path"] for row in rows}, "Memory distribution inventory differs from the seed")
    for row in rows:
        path = root / row["path"]
        require(not path.is_symlink() and (row["type"] != "directory" or path.is_dir()), f"Unexpected type {path}")
        if row["type"] == "file":
            require((path.stat().st_size, sha256(path)) == (row["size"], row["sha256"]), f"Memory bytes differ at {path}")
    pins = json.loads((inputs.tables / "memory-distribution/pins.json").read_bytes())
    require(not contains(daemon, [pins["sha256"], pins["modelDescriptorSha256"]]),
            "The daemon was built against other memory helper or model pins")


def verify_runtime(app, inputs, daemon):
    pins = json.loads((inputs.tables / "fixed-runtime/pins.json").read_bytes())
    runtime_record = inputs.reference_record["runtime"]
    require(sha256(app / RUNTIME_PINS) == pins["pinsSha256"] == runtime_record["inventorySha256"],
            "Runtime inventory differs from the daemon table")
    require(sha256(app / RUNTIME_TEXT_ROOT) == runtime_record["textRootSha256"], "Runtime text root changed")
    inventory = json.loads((app / RUNTIME_PINS).read_bytes())
    runtime = app / AUX / "agent-runtime"
    files = [row for row in inventory["files"] if row["type"] == "file"]
    for row in files:
        path = runtime / row["path"]
        require((path.stat().st_size, sha256(path)) == (row["size"], row["sourceSha256"]), f"Runtime differs at {row['path']}")
    node_pin = next(row["sourceSha256"] for row in files if row["path"] == "node/bin/node")
    require(not contains(daemon, [node_pin, pins["seedId"]]), "The daemon was not compiled for this runtime")


def above_minimum(app):
    runtime = app / AUX / "agent-runtime"
    newer = []
    for path in sorted(p for p in runtime.rglob("*") if macho(p)):
        build = run("vtool", "-show-build", path, capture_output=True, text=True).stdout
        if any((int(a), int(b)) > MINIMUM_MACOS for a, b in re.findall(r"minos (\d+)\.(\d+)", build)):
            newer.append(str(path.relative_to(runtime)))
    return newer


def addon_record(app):
    policy = json.loads((app / DAEMON_POLICY).read_bytes())
    rows = []
    for key, _, identifier, binding in ADDONS:
        pin = policy[key]
        path = app / DAEMON_APP / pin["path"]
        require(path.stat().st_size == pin["bytes"] and sha256(path) == pin["sha256"], f"{pin['path']} differs from its pin")
        rows.append({"module": key, "binding": binding, "path": f"{DAEMON_APP}/{pin['path']}",
                     "bytes": pin["bytes"], "sha256": pin["sha256"], "identifier": identifier, "inPolicy": True})
    for relative in ("Contents/Resources/native/node-pty/prebuilds/darwin-arm64/pty.node",
                     "Contents/Resources/native/node-pty/prebuilds/darwin-arm64/spawn-helper"):
        path = app / DAEMON_APP / relative
        require(path.is_file(), f"{relative} is missing")
        rows.append({"path": f"{DAEMON_APP}/{relative}", "bytes": path.stat().st_size, "sha256": sha256(path),
                     "inPolicy": False})
    return rows


def set_payload_modes(app):
    root = app / AUX / "apps"
    for path in root.rglob("*"):
        mode = path.lstat().st_mode
        if stat.S_ISREG(mode) or stat.S_ISDIR(mode):
            required = bundle_mode(mode) & 0o555
            if mode & required != required:
                path.chmod(bundle_mode(mode))
    for path in (app, *app.rglob("*")):
        mode = path.lstat().st_mode
        if not stat.S_ISLNK(mode):
            required = bundle_mode(mode) & 0o555
            require(mode & required == required, f"{path}: mode {stat.S_IMODE(mode):04o} blocks other users")


def assemble(inputs, output):
    commit = clean_commit()
    check_update_channel(inputs)
    app = output / "Aux.app"
    require(not os.path.lexists(app) and not os.path.lexists(output / "receipt.json"), f"Choose a fresh output, found {app}")
    symbols = release_symbols(inputs.native, inputs.browser) if inputs.release else []
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    clone(inputs.browser, app)
    build_webkit(app, inputs.team)
    components = install_components(app, inputs)
    updater_record = install_updater(app, inputs) if inputs.release else {
        "installed": False, "receiptSha256": sha256(inputs.updater / "receipt.json"),
        "sparklePin": inputs.updater_record["sparklePin"]}
    record, daemon_record = install_daemon(app, inputs.web / "daemon", commit)
    pages = install_extension(app, inputs)
    marker = {**MARKER_FIELDS, "productVersion": inputs.version, "build": inputs.build,
              "ownDaemon": {"version": record.get("version"), "entrySha256": record["files"]["aux-daemon.mjs"]["sha256"],
                            "commit": commit}}
    write_json(app / MARKER, marker)
    daemon_record["nativeAddons"] = addon_record(app)
    set_versions(app, inputs)
    newer = above_minimum(app)
    require(not newer, f"Runtime files require a newer macOS than 15.0: {newer[:5]}")
    daemon = app / DAEMON_APP / "Contents/MacOS/aux-daemon"
    verify_memory(app, inputs, daemon)
    memory_pins = json.loads((inputs.tables / "memory-distribution/pins.json").read_bytes())
    verify_runtime(app, inputs, daemon)
    set_payload_modes(app)
    require(clean_commit() == commit, "Sources changed during assembly")
    receipt = {
        "commit": commit, "stage": "unsigned-release" if inputs.release else "unsigned-development",
        "version": inputs.version, "build": inputs.build, "cloudProfile": inputs.cloud,
        "symbols": symbols,
        "team": inputs.team, "components": components, "updater": updater_record, "daemon": daemon_record,
        "pages": pages, "bootstrap": sha256(app / DAEMON_POLICY),
        # The signed memory helper and model the daemon was compiled for; signing writes them into its launch policy.
        "memory": {"sourceSha256": memory_pins["sha256"], "modelDescriptorSha256": memory_pins["modelDescriptorSha256"]},
        "native": sha256(app / VERSIONED / "Aux Framework"),
        "inputs": {"reference": inputs.reference_record, "daemonExecutable": inputs.daemon_record,
                   "nodePty": sha256(inputs.node_pty / "provenance.json")},
    }
    with (output / "receipt.json").open("x") as stream:
        json.dump(receipt, stream, sort_keys=True, indent=2)
        stream.write("\n")
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--native", type=Path, required=True, help="Chromium build directory with Aux.app")
    parser.add_argument("--reference", type=Path, required=True, help="Output of reference-inputs.py")
    parser.add_argument("--tables", type=Path, required=True, help="Output of the daemon table generator")
    parser.add_argument("--daemon", type=Path, required=True, help="Output of the daemon link step")
    parser.add_argument("--web", type=Path, required=True, help="Directory with the daemon and extension builds and the skill icons")
    parser.add_argument("--helpers", type=Path, required=True, help="Computer Use helper and memory helper")
    parser.add_argument("--node-pty", type=Path, required=True)
    parser.add_argument("--sparkle", type=Path, help="Release only: the pinned framework staged for the browser link")
    parser.add_argument("--updater", type=Path, required=True, help="Output of scripts/release/pq-updater-build.mjs")
    parser.add_argument("--team", required=True)
    parser.add_argument("--version", default="1.0.0")
    parser.add_argument("--build", type=int, default=833)
    parser.add_argument("--cloud-profile", default="production")
    parser.add_argument("--release", action="store_true",
                        help="Require the official browser build of chromium/flags.release.gn and its dSYMs")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o022)
    print("Unsigned release app" if args.release else "Unsigned development app",
          assemble(Inputs(args), args.output.resolve()))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
