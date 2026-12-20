#!/usr/bin/env python3
"""Sign an assembled Aux app inside out for distribution, with its entitlements, launch constraint and policies.

    sign.py --assembly <build output with Aux.app and receipt.json> --identity developer-id|development|adhoc OUT

The assembly (scripts/mac/build.py, or assemble.py) is copied to OUT/Aux.app and signed there; the assembly itself is
left as it was. Signing installs what only a signed app carries: the daemon's and the post-quantum floor broker's
provisioning profiles, the helper launch policies that pin the signed Computer Use and memory helpers, the WebKit
bridge's digest and, when a crash DSN is given, the crash report endpoint. OUT/sign-receipt.json records the identity,
every signed target and the post-quantum release registry that scripts/release/package.py signs the feed for.

developer-id: the Developer ID Application identity of the assembly's team, hardened runtime and secure timestamps;
both provisioning profiles are required, every Mach-O must end up signed by the team, and the signed floor broker is
run once so macOS accepts its signature, entitlements and profile together. This is what ships.
development: an Apple Development identity of the team, no timestamps, for local checks.
adhoc: no certificate. Of a release assembly, a dry run of every step that needs no identity; of a development
assembly, the app scripts/aux.mjs launches, so nothing in it names the team: macOS kills ad hoc code that claims a team's
entitlements or is held to a team's launch constraint. Its result cannot be distributed.

Identities, profiles and the DSN come from the environment, never from this repository:
  AUX_SIGN_IDENTITY      SHA-1 of the signing identity (default: the team's identity of the chosen kind)
  AUX_SIGN_KEYCHAIN      keychain to search and sign from (default: the user's search list)
  AUX_DAEMON_PROFILE     Developer ID provisioning profile for dev.aux.browser.daemon
  AUX_PQ_BROKER_PROFILE  Developer ID provisioning profile for dev.aux.browser.pq-floor-broker
  AUX_CRASH_DSN          Sentry DSN for crash reports (https://KEY@HOST/PROJECT)
Nothing is notarized, uploaded or published here.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import fnmatch
import hashlib
import json
import mmap
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CHROMIUM_VERSION = json.loads((ROOT / "chromium/base.json").read_bytes())["chromium"]
WEBKIT_VERIFY = ROOT / "apps/webkit-support/verify.py"

AUX = "Contents/Resources/aux"
DAEMON_APP = f"{AUX}/apps/daemon/Aux Daemon.app"
FRAMEWORK = "Contents/Frameworks/Aux Framework.framework"
VERSIONED = f"{FRAMEWORK}/Versions/{CHROMIUM_VERSION}"
WEBKIT = "Contents/Frameworks/AuxWebKit.dylib"
SPARKLE = "Contents/Frameworks/Sparkle.framework"
COMPUTER_USE_APP = f"{AUX}/apps/computer-use/Aux Computer Use.app"
COMPUTER_USE_ID = "dev.aux.browser.daemon.computer-use"
COMPUTER_USE_POLICY = f"{DAEMON_APP}/Contents/Resources/AuxComputerUseHelperLaunchPolicy.json"
# The helper protocol generation the native daemon starts (kComputerUseSourceSha in AuxAccountComputerUseHelper.mm.in).
COMPUTER_USE_SOURCE = "debc03deb3f94eb7e8b50fa88d25e617f970b75f1e515b757b131655ad3dde51"
MEMORY_HELPER = f"{DAEMON_APP}/Contents/Resources/memory-helper/aux-memory"
NODE_PTY = f"{DAEMON_APP}/Contents/Resources/native/node-pty/prebuilds/darwin-arm64"
MEMORY_POLICY = f"{DAEMON_APP}/Contents/Resources/AuxMemoryHelperLaunchPolicy.json"
DAEMON_PROFILE = f"{DAEMON_APP}/Contents/embedded.provisionprofile"
PQ_FLOOR_BROKER = f"{SPARKLE}/Versions/B/XPCServices/AuxPqFloorBroker.xpc"
PQ_FLOOR_BROKER_ID = "dev.aux.browser.pq-floor-broker"
PQ_BROKER_PROFILE = f"{PQ_FLOOR_BROKER}/Contents/embedded.provisionprofile"
PQ_BROKER_LAUNCH_CHECK = "AuxPqFloorBroker launch check"
# macOS runs the broker only while its profile is valid, and a build can't update without its broker, so the profile's
# expiry bounds how long a release stays updatable.
PQ_BROKER_PROFILE_MIN_DAYS = 2 * 365
MACHO_MAGIC = {b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xfe\xed\xfa\xcf", b"\xbe\xba\xfe\xca"}
KINDS = ("developer-id", "development", "adhoc")
CERTIFICATE = {"developer-id": "Developer ID Application: ", "development": "Apple Development: "}
# Apple's launch constraint validation categories: 3 is a development certificate, 6 a Developer ID. An ad hoc dry run
# carries the release constraint so the step it rehearses is the one that ships.
VALIDATION_CATEGORY = {"developer-id": 6, "development": 3, "adhoc": 6}

# Bundle code objects in signing order (inside out), with their identifier and entitlements profile. Sparkle's nested
# code and the floor broker come first (sparkle_targets).
TARGETS = [
    (WEBKIT, "dev.aux.browser.webkit.v1", None),
    (f"{VERSIONED}/Libraries/libvulkan.dylib", "dev.aux.browser.libvulkan", None),
    (f"{VERSIONED}/Libraries/libvk_swiftshader.dylib", "dev.aux.browser.libvk-swiftshader", None),
    (f"{VERSIONED}/Libraries/libaperitif.dylib", "dev.aux.browser.libaperitif", None),
    (f"{VERSIONED}/Helpers/web_app_shortcut_copier", "dev.aux.browser.web-app-shortcut-copier", None),
    (f"{VERSIONED}/Helpers/chrome_crashpad_handler", "dev.aux.browser.chrome-crashpad-handler", None),
    (f"{VERSIONED}/Helpers/app_mode_loader", "dev.aux.browser.app-mode-loader", None),
    (f"{VERSIONED}/Helpers/Aux Helper.app", "dev.aux.browser.helper", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (Renderer).app", "dev.aux.browser.helper.renderer", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (GPU).app", "dev.aux.browser.helper", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (CDM).app", "dev.aux.browser.helper.cdm", "cdm-helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (Aperitif).app", "dev.aux.browser.helper", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (Aperitif Renderer).app", "dev.aux.browser.helper.renderer", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (Aperitif GPU).app", "dev.aux.browser.helper", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (Aperitif Alerts).app", "dev.aux.browser.framework.AlertNotificationService", "helper"),
    (f"{VERSIONED}/Helpers/Aux Helper (Alerts).app", "dev.aux.browser.framework.AlertNotificationService", "helper"),
    (FRAMEWORK, "dev.aux.browser.framework", None),
    (f"{NODE_PTY}/pty.node", "dev.aux.browser.node-pty.pty", None),
    (f"{NODE_PTY}/spawn-helper", "dev.aux.browser.node-pty.spawn-helper", None),
    (MEMORY_HELPER, "dev.aux.browser.memory", None),
    (f"{AUX}/apps/cli/Aux CLI.app", "dev.aux.browser.cli", None),
    (COMPUTER_USE_APP, COMPUTER_USE_ID, "computer-use"),
    (DAEMON_APP, "dev.aux.browser.daemon", "daemon"),
    (".", "dev.aux.browser", "app"),
]
SPARKLE_TARGETS = [
    (f"{SPARKLE}/Versions/B/XPCServices/Installer.xpc", "org.sparkle-project.InstallerLauncher", None),
    (f"{SPARKLE}/Versions/B/XPCServices/Downloader.xpc", "org.sparkle-project.DownloaderService", None),
    (f"{SPARKLE}/Versions/B/Autoupdate", "org.sparkle-project.Sparkle.Autoupdate", None),
    (f"{SPARKLE}/Versions/B/Updater.app", "org.sparkle-project.Sparkle.Updater", None),
    (PQ_FLOOR_BROKER, PQ_FLOOR_BROKER_ID, "pq-broker"),
    (SPARKLE, "org.sparkle-project.Sparkle", None),
]
# Parent launch constraints: macOS starts the target only as a child of code with this signing identifier, signed by
# the team with this kind of certificate. The Computer Use helper holds the user's Accessibility and Screen Recording
# grants and takes commands on a pipe from whoever starts it, so only the daemon may start it.
LAUNCH_PARENTS = {COMPUTER_USE_APP: "dev.aux.browser.daemon"}


def anchored(identity, release):
    """Whether the signed code can name the team: all but an ad hoc development assembly, which has no certificate and is
    launched as it is. An ad hoc dry run of a release keeps the release's entitlements and constraints."""
    return identity.kind != "adhoc" or release


# Under the hardened runtime macOS loads a library only from the process's own team. Ad hoc code has no team, so in an
# ad hoc development assembly the browser, its helpers and the daemon would refuse the framework, its libraries and the
# daemon's native modules. Only there do they load code without a team; a development build accepts that and nothing
# else of the kind (validateCapturedFreshBootstrapSignature), and anything signed by a certificate never carries it.
UNTEAMED = {"com.apple.security.cs.disable-library-validation": True}


def entitlements(team, anchored=True):
    floor = f"{team}.dev.aux.pq.release-floor"
    loads = {} if anchored else UNTEAMED
    # Without a certificate the daemon holds no application identifier or Keychain group; it uses the login keychain.
    daemon = {"com.apple.application-identifier": f"{team}.dev.aux.browser.daemon",
              "com.apple.developer.team-identifier": team,
              "com.apple.security.cs.allow-jit": True,
              "keychain-access-groups": [f"{team}.dev.aux.local"]} if anchored else \
        {"com.apple.security.cs.allow-jit": True, **loads}
    return {
        "helper": {"com.apple.security.cs.allow-jit": True, **loads},
        # Slipstream by Aux requests the microphone in the helper, only when the person turns it on.
        "computer-use": {"com.apple.security.device.audio-input": True},
        # Google signs the Widevine CDM, so library validation would refuse it in any other team's process. The CDM
        # service is the one thing that runs in this helper.
        "cdm-helper": {"com.apple.security.cs.disable-library-validation": True},
        # Web content reaches the camera, microphone and location through the browser; web app previews read Calendar
        # once the person allows it.
        "app": {"com.apple.security.cs.allow-jit": True,
                "com.apple.security.device.audio-input": True,
                "com.apple.security.device.camera": True,
                "com.apple.security.personal-information.calendars": True,
                "com.apple.security.personal-information.location": True,
                "com.apple.security.automation.apple-events": True, **loads},
        "daemon": daemon,
        "pq-broker": {"com.apple.application-identifier": f"{team}.{PQ_FLOOR_BROKER_ID}",
                      "com.apple.developer.team-identifier": team,
                      "keychain-access-groups": [floor],
                      "com.apple.security.application-groups": [floor]},
    }


def require(ok, message):
    if not ok:
        raise ValueError(message)


def say(message):
    print(f"==> {message}", flush=True)


def run(*command, **options):
    return subprocess.run([str(part) for part in command], check=True, capture_output=True, text=True, **options)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def file_pin(path, identifier):
    return {"sha256": sha256(path), "bytes": path.stat().st_size, "identifier": identifier}


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")


def parallel(function, items):
    with ThreadPoolExecutor(max_workers=os.cpu_count()) as pool:
        return list(pool.map(function, items))


def macho(path):
    if path.is_symlink() or not path.is_file():
        return False
    with path.open("rb") as stream:
        return stream.read(4) in MACHO_MAGIC


def check_build_paths(root):
    """Inspect executable bytes, including already signed copies whose digests the daemon pins."""
    leaked = []
    homes = re.compile(rb"/Users/(?!Shared/)[A-Za-z0-9_.-]+/|" + re.escape(os.fsencode(Path.home()) + b"/"))
    for path in root.rglob("*"):
        if macho(path):
            with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
                if homes.search(data):
                    leaked.append(str(path.relative_to(root)))
    require(not leaked, "Local build paths in " + ", ".join(sorted(leaked)) +
            ". Rebuild affected files before signing. For the pinned memory runtime use modules.py refresh-memory.")


def main_executable(app, target):
    """The file a target's signature covers as code: a loose file itself, a bundle's executable."""
    path = app / target
    if not path.is_dir():
        return path
    if target.endswith(".framework"):
        return path / path.stem
    info = plistlib.loads((path / "Contents/Info.plist").read_bytes())
    return path / "Contents/MacOS" / info["CFBundleExecutable"]


class Identity:
    """The certificate the app is signed with, chosen by kind and team from the keychain, or ad hoc."""

    def __init__(self, kind, team, keychain=None, sha1=None):
        require(kind in KINDS, f"Unknown identity kind {kind}")
        require(re.fullmatch("[A-Z0-9]{10}", team), "Expected a ten-character Apple team ID")
        self.kind, self.team, self.keychain = kind, team, keychain
        self.release = kind == "developer-id"
        self.sha1 = "-" if kind == "adhoc" else self.find(sha1)

    def find(self, wanted):
        listing = run("security", "find-identity", "-v", "-p", "codesigning",
                      *([self.keychain] if self.keychain else [])).stdout
        for sha1, name in re.findall(r"([0-9A-F]{40}) \"(.+)\"", listing):
            # A Developer ID certificate names its team; an Apple Development one names its person.
            if (not wanted or sha1 == wanted.upper()) and name.startswith(CERTIFICATE[self.kind]) and \
                    (self.kind != "developer-id" or name.endswith(f"({self.team})")):
                return sha1
        raise ValueError(f"No valid {CERTIFICATE[self.kind].strip()} identity for team {self.team}"
                         + (f" with SHA-1 {wanted}" if wanted else "") + " in the keychain")

    def options(self):
        keychain = ["--keychain", self.keychain] if self.keychain else []
        return ["--sign", self.sha1, *keychain, "--options", "runtime",
                "--timestamp" if self.release else "--timestamp=none"]

    def requirement(self, identifier):
        if self.kind == "adhoc":
            return f'=identifier "{identifier}"'
        return f'=anchor apple generic and identifier "{identifier}" and certificate leaf[subject.OU] = "{self.team}"'


def launch_parent(target, identity, anchored=True):
    identifier = LAUNCH_PARENTS.get(target)
    if not identifier:
        return None
    if not anchored:
        return {"signing-identifier": identifier}
    return {"team-identifier": identity.team, "signing-identifier": identifier,
            "validation-category": VALIDATION_CATEGORY[identity.kind]}


def der(data, at=0):
    """One DER value of a launch constraint and where the next starts: an integer, a boolean, a string, or a group of
    values, which for a dictionary (0xb0) are its key and value pairs."""
    tag, size, at = data[at], data[at + 1], at + 2
    if size & 0x80:
        width = size & 0x7f
        size, at = int.from_bytes(data[at:at + width], "big"), at + width
    body, end = data[at:at + size], at + size
    if tag == 0x02:
        return int.from_bytes(body, "big", signed=True), end
    if tag == 0x01:
        return body != b"\0", end
    if tag == 0x0c:
        return body.decode(), end
    values, cursor = [], 0
    while cursor < len(body):
        value, cursor = der(body, cursor)
        values.append(value)
    return (dict(values) if tag == 0xb0 else values), end


def signed_launch_parent(executable):
    """The parent launch constraint in a thin Mach-O's signature (blob 9), read from the signature itself."""
    data = executable.read_bytes()
    require(data[:4] == b"\xcf\xfa\xed\xfe", f"{executable}: not a thin 64-bit Mach-O")
    cursor, signature = 32, b""
    for _ in range(struct.unpack("<I", data[16:20])[0]):
        command, size = struct.unpack("<II", data[cursor:cursor + 8])
        if command == 0x1d:  # LC_CODE_SIGNATURE
            offset, length = struct.unpack("<II", data[cursor + 8:cursor + 16])
            signature = data[offset:offset + length]
        cursor += size
    for index in range(struct.unpack(">I", signature[8:12])[0] if signature else 0):
        slot, start = struct.unpack(">II", signature[12 + index * 8:20 + index * 8])
        if slot == 9:
            length = struct.unpack(">I", signature[start + 4:start + 8])[0]
            return der(signature[start + 8:start + length])[0][1]["reqs"]
    return None


def signed_entitlements(path):
    text = run("codesign", "-d", "--entitlements", ":-", path).stdout.strip()
    return plistlib.loads(text.encode()) if text else {}


def sign_target(app, target, identifier, profile, identity, rights, work, anchored):
    command = ["codesign", "--force", *identity.options(), "--identifier", identifier]
    if profile:
        plist = work / f"{profile}.entitlements"
        command += ["--entitlements", plist]
    parent = launch_parent(target, identity, anchored)
    if parent:
        plist = work / f"{identifier}.launch-parent.plist"
        plist.write_bytes(plistlib.dumps(parent))
        command += ["--launch-constraint-parent", plist]
    run(*command, app / target)
    run("codesign", "--verify", "--strict", "-R", identity.requirement(identifier), app / target)
    require(signed_entitlements(app / target) == (rights[profile] if profile else {}),
            f"Entitlements differ after signing {target}")
    return {"target": target, "identifier": identifier, "entitlements": profile,
            **({"launchParent": parent} if parent else {})}


def targets(app, release):
    """Every code object to sign, inside out. Targets the browser build does not produce are refused, not skipped.
    Only a release assembly carries Sparkle and the floor broker; a development one ships no updater."""
    chosen = [*SPARKLE_TARGETS, *TARGETS] if release else TARGETS
    missing = [target for target, _, _ in chosen if target != "." and not (app / target).exists()]
    require(not missing, f"The assembly lacks code it should carry: {missing[:5]}")
    if not release:
        return chosen
    broker = app / PQ_FLOOR_BROKER
    info = plistlib.loads((broker / "Contents/Info.plist").read_bytes())
    require(not broker.is_symlink() and info.get("CFBundleIdentifier") == PQ_FLOOR_BROKER_ID and
            info.get("CFBundlePackageType") == "XPC!", "The floor broker must be a complete XPC service in Sparkle")
    return chosen


def floor_claims(path, team):
    """Whether signed code claims the release floor group, and whether it holds both its Keychain and app group."""
    floor = f"{team}.dev.aux.pq.release-floor"
    result = subprocess.run(["codesign", "-dvv", "--entitlements", "-", "--xml", str(path)], capture_output=True)
    require(not result.returncode, f"{path}: cannot inspect its signed entitlements")
    detail = result.stderr.decode("utf-8", errors="replace")
    identifier = next((line[11:] for line in detail.splitlines() if line.startswith("Identifier=")), None)
    require(identifier, f"{path}: signed code has no identifier")
    rights = plistlib.loads(result.stdout) if result.stdout else {}
    require(isinstance(rights, dict), f"{path}: malformed entitlements")
    groups = rights.get("keychain-access-groups", [])
    app_groups = rights.get("com.apple.security.application-groups", [])
    require(all(isinstance(value, list) and all(isinstance(group, str) for group in value)
                for value in (groups, app_groups)), f"{path}: malformed Keychain groups")
    claims = [*groups, *app_groups, rights.get("com.apple.application-identifier"), f"{team}.{identifier}"]
    claimed = any(isinstance(claim, str) and fnmatch.fnmatchcase(floor, claim) for claim in claims)
    return identifier, claimed, floor in groups and floor in app_groups


def audit_floor(app, team, release):
    """Only the broker, of all the signed code in the app, may hold the release floor Keychain and install-lock group;
    an app without the broker gives that group to nothing."""
    broker = main_executable(app, PQ_FLOOR_BROKER).resolve() if release else None
    paths = [path for path in app.rglob("*") if macho(path)]
    require(not broker or any(path.resolve() == broker for path in paths), "The floor broker executable is missing")
    for path, (identifier, claimed, complete) in zip(paths, parallel(lambda path: floor_claims(path, team), paths)):
        is_broker = path.resolve() == broker and identifier == PQ_FLOOR_BROKER_ID
        require(claimed == is_broker, f"{path}: the release floor group must belong only to its broker")
        require(not is_broker or complete, f"{path}: the broker needs both its Keychain and install-lock group")


def foreign_signatures(app, team):
    """Every Mach-O in the app not signed by the team, with its signer."""
    def signer(path):
        detail = subprocess.run(["codesign", "-dvv", str(path)], capture_output=True, text=True).stderr
        names = re.findall(r"^Authority=(.+)$", detail, re.M)
        return names[0] if names else "adhoc" if "Signature=adhoc" in detail else "unsigned"
    paths = [path for path in app.rglob("*") if macho(path)]
    return sorted(f"{path.relative_to(app)}: {name}" for path, name in zip(paths, parallel(signer, paths))
                  if f"({team})" not in name)


def decode_profile(profile):
    decoded = subprocess.run(["security", "cms", "-D", "-i", str(profile)], capture_output=True)
    require(not decoded.returncode, f"{profile}: not a signed provisioning profile")
    return plistlib.loads(decoded.stdout)


def check_profile(profile, identity, app_id, groups, minimum_days=0, now=None):
    """A Developer ID provisioning profile for every Mac that names the App ID, the team, the signing certificate and
    every group the entitlements claim, valid long enough. Returns what the receipt records."""
    plist = decode_profile(profile)
    granted = plist.get("Entitlements") or {}
    team = identity.team
    certificates = {hashlib.sha1(der_bytes).hexdigest().upper() for der_bytes in plist.get("DeveloperCertificates") or []}
    expires = plist.get("ExpirationDate")
    now = now or datetime.now(timezone.utc)
    covers = lambda key, group: any(fnmatch.fnmatchcase(group, pattern) for pattern in granted.get(key) or [])
    problems = [
        *([f"App ID {granted.get('com.apple.application-identifier')}"]
          if granted.get("com.apple.application-identifier") != f"{team}.{app_id}" else []),
        *([f"team {plist.get('TeamIdentifier')}"] if plist.get("TeamIdentifier") != [team] or
          granted.get("com.apple.developer.team-identifier") != team else []),
        *(f"no {key} for {group}" for key, group in groups if not covers(key, group)),
        *(["not a Developer ID profile for every Mac"] if plist.get("ProvisionsAllDevices") is not True else []),
        *([f"signing certificate {identity.sha1} not in it"] if identity.sha1 not in certificates else []),
        *([f"expires {expires:%Y-%m-%d}, under {minimum_days} days away"]
          if not expires or expires.replace(tzinfo=timezone.utc) < now + timedelta(days=minimum_days) else []),
    ]
    require(not problems, f"{profile} is not the {app_id} release profile: {'; '.join(problems)}")
    return {"uuid": plist.get("UUID"), "expires": expires.replace(tzinfo=timezone.utc).isoformat(),
            "sha256": sha256(profile)}


def crash_upload_url(dsn):
    """Sentry's Crashpad minidump endpoint for a DSN (https://KEY@HOST/PROJECT)."""
    parts = urlsplit(dsn.strip())
    project = parts.path.strip("/")
    require(parts.scheme == "https" and parts.username and parts.hostname and project.isdigit(),
            "The crash DSN is not https://KEY@HOST/PROJECT")
    return f"https://{parts.hostname}/api/{project}/minidump/?sentry_key={parts.username}"


def write_helper_policies(app, identity, memory, release):
    """The daemon starts only the helpers these pin, so they are written after both helpers are signed and before the
    daemon's own signature seals them. They name the team only for a release assembly: a development daemon checks a
    helper's identifier alone and refuses a policy that names a team."""
    team = {"team": identity.team} if release else {}
    write_json(app / COMPUTER_USE_POLICY, {
        "format": "aux.computer-use.fixed-helper-launch.v1", "sourceSha256": COMPUTER_USE_SOURCE,
        **team, **file_pin(main_executable(app, COMPUTER_USE_APP), COMPUTER_USE_ID)})
    write_json(app / MEMORY_POLICY, {
        "format": "aux.memory.fixed-helper-launch.v1", **team,
        "sourceSha256": memory["sourceSha256"], "modelDescriptorSha256": memory["modelDescriptorSha256"],
        **file_pin(app / MEMORY_HELPER, "dev.aux.browser.memory")})


def pin_webkit(app, identity):
    """The browser loads only the bridge whose signed digest the outer signature seals."""
    info_path = app / "Contents/Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    info["AuxWebKitSHA256"] = bytes.fromhex(sha256(app / WEBKIT))
    info_path.write_bytes(plistlib.dumps(info))
    if identity.kind == "adhoc":
        return {"component": "dev.aux.browser.webkit.v1", "sha256": sha256(app / WEBKIT)}
    return json.loads(run(sys.executable, "-IB", WEBKIT_VERIFY, app, "--team", identity.team,
                          *(["--distribution"] if identity.release else [])).stdout)


def require_bundle_permissions(app):
    """An updater running as root can install the bundle, so every entry must stay readable by any user."""
    for path in (app, *app.rglob("*")):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            continue
        required = (0o755 if stat.S_ISDIR(mode) or mode & stat.S_IXUSR else 0o644) & 0o555
        require(mode & required == required, f"{path}: mode {stat.S_IMODE(mode):04o} blocks other users")


def release_registry():
    return run("node", HERE / "pq-release-registry.mjs", "registry", "mac").stdout


def broker_launches(app):
    """Run the signed broker once, as launchd would: macOS kills a broker whose signature, entitlements and profile
    disagree, which would otherwise show only when everyone on this build tries to update."""
    result = subprocess.run([str(main_executable(app, PQ_FLOOR_BROKER)), "--launch-check"],
                            capture_output=True, text=True, timeout=60)
    how = f"killed by signal {-result.returncode}" if result.returncode < 0 else f"exit {result.returncode}"
    require(result.returncode == 0 and result.stdout.strip() == PQ_BROKER_LAUNCH_CHECK,
            f"macOS did not run the signed floor broker ({how}): {(result.stderr or result.stdout).strip()[:300]}")


def sign(assembly, identity, out, daemon_profile=None, broker_profile=None, crash_dsn=None):
    receipt_path = assembly / "receipt.json"
    record = json.loads(receipt_path.read_bytes())
    require(record.get("team") == identity.team, f"The assembly was built for team {record.get('team')}")
    require(not (identity.release and record.get("stage") != "unsigned-release"),
            "Developer ID signs only a release assembly (build.py --release)")
    require(not identity.release or (daemon_profile and broker_profile),
            "Developer ID signing needs AUX_DAEMON_PROFILE and AUX_PQ_BROKER_PROFILE")
    release = record.get("stage") == "unsigned-release"
    require(release or not broker_profile, "Only a release assembly carries the floor broker for AUX_PQ_BROKER_PROFILE")
    require(release or not (assembly / "Aux.app" / SPARKLE).exists(), "A development assembly must not carry Sparkle")
    require(not os.path.lexists(out), f"Choose a new output folder, found {out}")
    registry = release_registry()
    updater = record.get("updater") or {}
    out.mkdir(parents=True)
    app = out / "Aux.app"
    run("ditto", "--clone", assembly / "Aux.app", app)
    bound = anchored(identity, release)
    rights = entitlements(identity.team, bound)
    chosen = targets(app, release)
    if identity.release:
        check_build_paths(app)
    profiles = {}
    if daemon_profile:
        if identity.kind != "adhoc":
            profiles["daemon"] = check_profile(daemon_profile, identity, "dev.aux.browser.daemon",
                                               [("keychain-access-groups", f"{identity.team}.dev.aux.local")])
        shutil.copy2(daemon_profile, app / DAEMON_PROFILE)
    if broker_profile:
        floor = f"{identity.team}.dev.aux.pq.release-floor"
        if identity.kind != "adhoc":
            profiles["pqBroker"] = check_profile(
                broker_profile, identity, PQ_FLOOR_BROKER_ID,
                [("keychain-access-groups", floor), ("com.apple.security.application-groups", floor)],
                PQ_BROKER_PROFILE_MIN_DAYS)
        shutil.copy2(broker_profile, app / PQ_BROKER_PROFILE)
    crash_host = None
    info_path = app / "Contents/Info.plist"
    if crash_dsn:
        info = plistlib.loads(info_path.read_bytes())
        info["AuxCrashUploadURL"] = crash_upload_url(crash_dsn)
        info_path.write_bytes(plistlib.dumps(info))
        crash_host = urlsplit(info["AuxCrashUploadURL"]).hostname
    signed, webkit = [], None
    with tempfile.TemporaryDirectory(prefix="aux-sign-") as temporary:
        work = Path(temporary)
        for name, value in rights.items():
            (work / f"{name}.entitlements").write_bytes(plistlib.dumps(value))
        for target, identifier, profile in chosen:
            if target == DAEMON_APP:
                write_helper_policies(app, identity, record["memory"], release)
            say(f"Signing {target}")
            signed.append(sign_target(app, target, identifier, profile, identity, rights, work, bound))
            if target == WEBKIT:
                webkit = pin_webkit(app, identity)
    say("Verifying")
    require_bundle_permissions(app)
    run("codesign", "--verify", "--deep", "--strict", app)
    for target in LAUNCH_PARENTS:
        require(signed_launch_parent(main_executable(app, target)) == launch_parent(target, identity, bound),
                f"{target}: its signature does not carry its parent launch constraint")
    audit_floor(app, identity.team, release)
    if identity.release:
        outside = foreign_signatures(app, identity.team)
        require(not outside, f"{len(outside)} Mach-O files are not signed by the team: {outside[:5]}")
        broker_launches(app)
    receipt = {
        "format": "aux.release-signature.v1", "identity": identity.kind, "identitySha1": identity.sha1,
        "team": identity.team, "assembly": record, "assemblySha256": sha256(receipt_path),
        "pqRelease": {"registry": json.loads(registry), "registrySha256": hashlib.sha256(registry.encode()).hexdigest(),
                      "updaterReceiptSha256": updater.get("receiptSha256"), "sparklePin": updater.get("sparklePin")}
        if release else None,
        "profiles": profiles, "crashUploadHost": crash_host, "webkit": webkit, "signed": signed,
        "policies": {name: sha256(app / path) for name, path in
                     (("computerUse", COMPUTER_USE_POLICY), ("memory", MEMORY_POLICY))},
        "notarized": False, "published": False,
    }
    with (out / "sign-receipt.json").open("x") as stream:
        json.dump(receipt, stream, indent=2, sort_keys=True)
        stream.write("\n")
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--assembly", type=Path, required=True, help="Folder with the assembled Aux.app and receipt.json")
    parser.add_argument("--identity", choices=KINDS, required=True)
    parser.add_argument("output", type=Path, help="New folder for the signed app and its receipt")
    args = parser.parse_args()
    os.umask(0o022)
    record = json.loads((args.assembly / "receipt.json").read_bytes())
    env = os.environ
    identity = Identity(args.identity, record["team"], env.get("AUX_SIGN_KEYCHAIN") or None,
                        env.get("AUX_SIGN_IDENTITY") or None)
    profile = lambda name: Path(env[name]).resolve(strict=True) if env.get(name) else None
    app = sign(args.assembly.resolve(), identity, args.output.resolve(), profile("AUX_DAEMON_PROFILE"),
               profile("AUX_PQ_BROKER_PROFILE"), env.get("AUX_CRASH_DSN") or None)
    print(f"Signed ({identity.kind}) {app}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        detail = getattr(error, "stderr", None)
        sys.exit(f"{error}{': ' + detail.strip()[:2000] if detail else ''}")
