#!/usr/bin/env python3
"""Build the complete unsigned Aux Mac app from this checkout, pinned public downloads and a dedicated Chromium checkout.

Steps run in this order. `all` runs every step. Each step writes a new folder under --output; the downloads cache
and the Chromium checkout are reused, so a later build is incremental.

  check      tools, the Computer Use package snapshot and the Chromium delta
  fetch      download and verify the public inputs into the cache
  reference  stage the Aux 833 reference inputs and regenerate the daemon tables
  chromium   check the dedicated checkout and bring it to the reviewed delta (--release: and stage Sparkle)
  browser    generate and compile the browser and native CLI (--release: the official optimized build)
  web        install the locked packages, build the daemon and extension and draw the built-in skill icons
  daemon     compile the static libraries and link the native daemon
  helpers    build the Computer Use helper, memory helper, macOS utilities module and node-pty
  updater    build the post-quantum Sparkle updater and its floor broker from pinned sources (a development
             build checks it but ships no updater: only the release compiles in the update feed)
  assemble   compose the unsigned Aux.app and its receipt

Nothing is signed, installed, launched, uploaded or published. A --release build is the official, optimized
browser with debug symbols that scripts/release/sign.py and package.py turn into a distribution.
"""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CHROMIUM = ROOT / "chromium"
OWNER = ROOT / "apps/daemon/native/owner"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(CHROMIUM))
import checkout  # noqa: E402
import prepare_sparkle  # noqa: E402

STEPS = ("check", "fetch", "reference", "chromium", "browser", "web", "daemon", "helpers", "updater", "assemble")
VERSION = "1.0.0"
BUILD = 833
TARGETS = ("chrome", "native_cli_open")
# The development build, the official release build and the benchmark build (the release's optimizations in a
# development build), each with its own args and build folder.
BENCH = "bench"
CONFIGURATIONS = {False: ("out/AuxFast", "flags.dev.gn"), True: ("out/AuxRelease", "flags.release.gn"),
                  BENCH: ("out/AuxBench", "flags.bench.gn")}
PGO_TARGET = "mac-arm"
LOCK = os.environ.get("AUX_BUILD_LOCK", "/tmp/aux-build.lock")
PNPM = "11.27.1"
PROFILE = re.compile(rb"<key>TeamIdentifier</key>\s*<array>\s*<string>([A-Z0-9]{10})</string>")
PROFILE_PATH = "Aux.app/Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/embedded.provisionprofile"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def say(message):
    print(f"==> {message}", flush=True)


def run(*command, cwd=ROOT, env=None, lock=False):
    command = [str(part) for part in command]
    with build_lock() if lock else contextlib.nullcontext():
        subprocess.run(command, cwd=cwd, env=env, check=True)


@contextlib.contextmanager
def build_lock():
    """Serialize CPU-heavy native work with other builds on this Mac."""
    with open(LOCK, "a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def downloads():
    """Every public input with its pinned SHA-256, taken from the file that consumes it."""
    sys.path.insert(0, str(OWNER / "archives"))
    import tables
    sources = json.loads((OWNER / "archives/inputs.json").read_bytes())["sources"]
    pty = json.loads((ROOT / "scripts/runtime/distribution.json").read_bytes())["nodePty"]
    extra = json.loads((HERE / "inputs.json").read_bytes())
    return {
        "Aux-1.0.0-833.zip": ("https://withaux.com/downloads/Aux-1.0.0-833.zip", tables.ARCHIVE_SHA256),
        "Sparkle-2.10.0.tar.xz": ("https://github.com/sparkle-project/Sparkle/releases/download/2.10.0/Sparkle-2.10.0.tar.xz",
                                  prepare_sparkle.ARCHIVE_SHA256),
        "node-v26.5.0.tar.xz": (sources["node"]["url"], sources["node"]["sha256"]),
        "brotli-1.2.1.tar.gz": (sources["brotli"]["url"], sources["brotli"]["sha256"]),
        "node-pty-1.1.0.tgz": (pty["url"], pty["sha256"]),
        **{name: (entry["url"], entry["sha256"]) for name, entry in extra.items()},
    }


def sources():
    """The Git sources the updater builds from, each pinned to one commit."""
    return json.loads((HERE / "sources.json").read_bytes())


def gn_options(text):
    """The assignments of an args.gn file, without comments or blank lines."""
    return [line.strip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]


def gn_names(options):
    return {line.split("=", 1)[0].strip() for line in options}


STAGED = "aux-staged-args.gn"


def restage_bundles(out, flags):
    """Remove the app and framework bundles at the top of an out directory unless its last finished build (STAGED) used
    `flags`. Ninja never deletes what a target that left the build put there (Sparkle once the update feed is off), so
    the bundles are staged again from the targets the build has now. Their objects stay: this costs copies and one link,
    not a rebuild. A framework's version links come from its packaging action (package_framework.py), whose only
    output is a stamp, so that stamp goes too or ninja would never make the links again."""
    stamp = out / STAGED
    if stamp.exists() and gn_options(stamp.read_text()) == gn_options(flags):
        return
    for bundle in sorted([*out.glob("*.app"), *out.glob("*.framework")]):
        bundle.unlink() if bundle.is_symlink() else shutil.rmtree(bundle)
        say(f"Removed {bundle.name}; the build stages it again")
    for packaged in sorted(out.glob("obj/**/run_*_package.stamp")):
        packaged.unlink()
        say(f"Removed {packaged.relative_to(out)}; the build packages its framework again")
    stamp.unlink(missing_ok=True)


def require_packaged(out):
    """Every framework the build staged is a complete bundle: macOS refuses to sign or load one without its links."""
    for framework in sorted(out.glob("*.framework")):
        name = framework.stem
        links = ["Versions/Current", name, "Resources"]
        missing = [link for link in links if not (framework / link).is_symlink() or not (framework / link).exists()]
        require(not missing, f"{framework.name} lacks {', '.join(missing)}: its packaging step did not run")


def configure_args(config, flags):
    """Write `flags` to the args.gn of an out directory build.py owns, and say what changed. A directory whose args
    name an option neither flags file sets was made by hand, so it is left alone."""
    if not config.exists():
        config.write_text(flags)
        return
    current, wanted = gn_options(config.read_text()), gn_options(flags)
    if current == wanted:
        return
    written = set().union(*(gn_names(gn_options((CHROMIUM / flags_file).read_text()))
                            for _, flags_file in CONFIGURATIONS.values()))
    foreign = sorted(gn_names(current) - written)
    require(not foreign, f"{config} sets {', '.join(foreign)}, which build.py never writes. This out directory was "
                         f"made by hand: pass --chromium with a checkout build.py can own, or remove those options")
    for line in current:
        if line not in wanted:
            say(f"args.gn: - {line}")
    for line in wanted:
        if line not in current:
            say(f"args.gn: + {line}")
    config.write_text(flags)


def interface(binary):
    """Exported and imported symbols and linked libraries of a Mach-O file."""
    tool = lambda *args: subprocess.run(["xcrun", *args, binary], check=True, capture_output=True, text=True).stdout
    libraries = [line.split(" (")[0].strip() for line in tool("otool", "-L").splitlines()[1:]]
    return sorted(tool("nm", "-gU", "-j").split()), sorted(tool("nm", "-u", "-j").split()), libraries


class Build:
    def __init__(self, args):
        self.args = args
        self.out = args.output.resolve()
        self.cache = (args.downloads or self.out / "downloads").resolve()
        self.src = args.chromium.resolve(strict=True) if args.chromium else None
        self.files = downloads()
        self.sources = sources()
        self.release = args.release
        self.build = args.build
        modules = getattr(args, "from_source_modules", None)
        self.modules = modules.resolve(strict=True) if modules else None
        require(not self.modules or self.release, "--from-source-modules is for a --release build")
        require(self.build > 0, "Expected a positive build number")
        self.bench = getattr(args, "bench", False)
        require(not (self.bench and self.release), "--bench is a development build; leave out --release")
        self.build_dir, self.flags = CONFIGURATIONS[BENCH if self.bench else self.release]

    def input(self, name):
        path = self.cache / name
        require(path.is_file() and digest(path) == self.files[name][1], f"Run the fetch step first: {name}")
        return path

    def source(self, name):
        """A clean checkout of a pinned Git source in the download cache."""
        commit = self.sources[name]["commit"]
        path = self.cache / f"{name}-{commit}"
        git = lambda *args: subprocess.run(["git", "-C", path, *args], check=True, capture_output=True,
                                           text=True).stdout.strip()
        require(path.is_dir() and git("rev-parse", "HEAD") == commit and
                not git("status", "--porcelain", "--untracked-files=all"), f"Run the fetch step first: {name}")
        return path

    def fresh(self, name):
        path = self.out / name
        require(not os.path.lexists(path), f"Choose a fresh --output. Found {path}")
        return path

    def team(self):
        with zipfile.ZipFile(self.input("Aux-1.0.0-833.zip")) as archive:
            found = PROFILE.findall(archive.read(PROFILE_PATH))
        require(len(set(found)) == 1, "Could not read the team identifier of the verified Aux release")
        return found[0].decode()

    def chromium_src(self):
        require(self.src, "Pass --chromium with the dedicated Chromium src directory")
        return self.src

    def pgo_profile(self):
        """The upstream profile an official build optimizes with, fetched by gclient when the checkout asks for it."""
        src = self.chromium_src()
        state = src / f"chrome/build/{PGO_TARGET}.pgo.txt"
        profile = src / "chrome/build/pgo_profiles" / state.read_text().strip()
        require(profile.is_file(), f"Missing {profile.name}. Add \"custom_vars\": {{\"checkout_pgo_profiles\": True}} "
                                   "to the src solution in .gclient, then run gclient runhooks")
        return profile

    # Steps

    def check(self):
        require(sys.version_info >= (3, 14), "Use Python 3.14 or later")
        for tool in ("git", "node", "pnpm", "xcrun", "xcodebuild", "cmake", "curl", "ditto", "sips", "vtool", "plutil"):
            require(shutil.which(tool), f"Install {tool}")
        major = subprocess.check_output(["node", "-p", "process.versions.node.split('.')[0]"], text=True).strip()
        require(major == "26", "Use Node.js 26")
        pnpm = subprocess.check_output(["pnpm", "--version"], text=True, cwd=ROOT).strip()
        require(pnpm == PNPM, f"Use pnpm {PNPM}")
        subprocess.run(["xcrun", "--sdk", "macosx", "--show-sdk-path"], check=True, capture_output=True)
        subprocess.run(["xcrun", "swift", "--version"], check=True, capture_output=True)
        shell = subprocess.run(["node", "--input-type=module", "-e",
                                "import {findHeadlessShell} from './scripts/lib/screenshot.mjs';"
                                "process.stdout.write(findHeadlessShell() ?? '')"],
                               cwd=ROOT, check=True, capture_output=True, text=True).stdout
        require(shell, "The web step draws the skill icons with Chromium's headless shell: set AUX_HEADLESS_SHELL "
                       "or run `npx playwright install chromium-headless-shell`")
        if self.src:
            for tool in ("gn", "autoninja", "gclient"):
                require(shutil.which(tool), f"Put depot_tools on PATH for {tool}")
            if self.release:
                say(f"PGO profile {self.pgo_profile().name}")
        run(sys.executable, "-IB", CHROMIUM / "replay.py", "verify")
        run(sys.executable, "-IB", ROOT / "scripts/check-sdk.py")
        if self.modules:
            # The daemon and browser accept only add-ons their source pins; pin and commit before building.
            run(sys.executable, "-IB", ROOT / "scripts/release/modules.py", "check", self.modules)

    def fetch(self):
        self.cache.mkdir(parents=True, exist_ok=True)
        for name, (url, pin) in self.files.items():
            path = self.cache / name
            if path.is_file() and digest(path) == pin:
                continue
            partial = path.with_name(path.name + ".partial")
            say(f"Downloading {name}")
            run("curl", "--proto", "=https", "--tlsv1.2", "--fail", "--location", "--silent", "--show-error",
                "--output", partial, url)
            require(digest(partial) == pin, f"{name} does not match its pinned SHA-256")
            os.replace(partial, path)
        for name, pin in self.sources.items():
            path = self.cache / f"{name}-{pin['commit']}"
            if not path.exists():
                partial = path.with_name(path.name + ".partial")
                if partial.exists():
                    shutil.rmtree(partial)
                say(f"Cloning {name}")
                run("git", "clone", "--quiet", "--no-checkout", pin["url"], partial)
                run("git", "-C", partial, "checkout", "--quiet", "--detach", pin["commit"])
                os.replace(partial, path)
            self.source(name)
        say(f"Verified {len(self.files)} public inputs and {len(self.sources)} pinned sources in {self.cache}")

    def reference(self):
        archive = self.input("Aux-1.0.0-833.zip")
        self.out.mkdir(parents=True, exist_ok=True)
        if self.modules:
            say(f"Source-built modules from {self.modules}")
            run(sys.executable, "-IB", HERE / "reference-inputs.py", archive, self.fresh("reference"),
                "--modules", self.modules)
            run(sys.executable, "-IB", OWNER / "archives/tables.py", "--modules", self.modules, self.fresh("tables"))
        else:
            run(sys.executable, "-IB", HERE / "reference-inputs.py", archive, self.fresh("reference"))
            run(sys.executable, "-IB", OWNER / "archives/tables.py", archive, self.fresh("tables"))

    def chromium(self):
        src = self.chromium_src()
        if self.args.sync:
            base = json.loads((CHROMIUM / "base.json").read_bytes())["base"]
            run("git", "-C", src, "checkout", "--detach", base, cwd=src)
            run("gclient", "sync", "-D", "--nohooks", "--revision", f"src@{base}", cwd=src.parent)
            run("gclient", "runhooks", cwd=src.parent)
        checked, absent = checkout.gitlinks(src)
        say(f"{checked} pinned dependencies verified, {len(absent)} optional dependencies not present")
        with tempfile.TemporaryDirectory(prefix="aux-configured-") as temporary:
            delta = checkout.configured_delta(self.team(), Path(temporary) / "delta")
            checkout.sync(src, delta, log=say)
        if self.release:
            say(f"Sparkle framework {checkout.sparkle(src, self.input('Sparkle-2.10.0.tar.xz'))}")

    def browser_flags(self):
        """args.gn for this build. Only the release flags compile in the update channel: a development build has no
        feed, so it can never update itself into a published release."""
        return (CHROMIUM / self.flags).read_text().rstrip() + "\n"

    def browser(self):
        src = self.chromium_src()
        if self.release or self.bench:
            self.pgo_profile()
        flags = self.browser_flags()
        config = src / self.build_dir / "args.gn"
        config.parent.mkdir(parents=True, exist_ok=True)
        configure_args(config, flags)
        restage_bundles(config.parent, flags)
        env = dict(os.environ, DEPOT_TOOLS_UPDATE="0")
        run("gn", "gen", self.build_dir, cwd=src, env=env, lock=True)
        run("autoninja", "-C", self.build_dir, "-j", self.args.jobs, *TARGETS, cwd=src, env=env, lock=True)
        require_packaged(config.parent)
        (config.parent / STAGED).write_text(flags)

    def web(self):
        run("pnpm", "run", "setup", *(["--offline"] if self.args.offline else []))
        web = self.fresh("web")
        web.mkdir(parents=True)
        env = dict(os.environ, AUX_MEMORY_SEED=str(self.out / "reference/memory-distribution/bundled-seed.json"),
                   AUX_CLOUD_PROFILE="production", AUX_PRODUCT_VERSION=VERSION, AUX_SIGNING_TEAM=self.team(),
                   AUX_EXTENSION_BUILD_DIR=str(web / "extension"), AUX_DAEMON_BUILD_DIR=str(web / "daemon"))
        # The daemon and extension compile in their ports and signing from this; only this step may set it.
        env.pop("AUX_DEVELOPMENT_BUILD", None)
        if not self.release:
            env["AUX_DEVELOPMENT_BUILD"] = "1"
        run("pnpm", "run", "build", env=env)
        run("node", ROOT / "scripts/make-skill-icons.mjs", web / "builtin-skills")

    def daemon(self):
        libraries = self.fresh("libraries")
        run(sys.executable, "-IB", OWNER / "archives/test_inputs.py", cwd=OWNER / "archives")
        run(sys.executable, "-IB", OWNER / "archives/build.py", "--node", self.input("node-v26.5.0.tar.xz"),
            "--brotli", self.input("brotli-1.2.1.tar.gz"), "--jobs", self.args.jobs, libraries,
            cwd=OWNER / "archives", lock=True)
        tables = self.out / "tables"
        run(sys.executable, "-IB", OWNER / "link.py", "--signing-team", self.team(), "--libraries", libraries,
            "--runtime", tables / "fixed-runtime", "--memory", tables / "memory-distribution",
            *([] if self.release else ["--development"]), self.fresh("daemon"), lock=True)

    def helpers(self):
        helpers = self.fresh("helpers")
        helpers.mkdir(parents=True)
        run(sys.executable, "-IB", ROOT / "scripts/check-sdk.py")
        run("bash", ROOT / "apps/computer-use-helper/build.sh", helpers,
            env=dict(os.environ, VERSION=VERSION, BUILD=str(self.build)), lock=True)
        run("bash", ROOT / "apps/memory-helper/build.sh", helpers / "aux-memory", lock=True)
        run("bash", ROOT / "apps/macos-utilities-addon/build.sh", lock=True)
        built = helpers / "aux-macos-utilities.node"
        shutil.copy2(ROOT / "apps/macos-utilities-addon/.build/aux-macos-utilities.node", built)
        # Assembly ships the signed module the browser and daemon pin; the source build must expose the same interface.
        reference = self.out / "reference/release-addons/aux-macos-utilities.node"
        require(interface(built) == interface(reference),
                "The macOS utilities module built from source differs from the pinned release module")
        with tempfile.TemporaryDirectory(prefix="aux-node-pty-") as work:
            run(sys.executable, "-IB", HERE / "node_pty.py", "--package", self.input("node-pty-1.1.0.tgz"),
                "--addon-api", self.input("node-addon-api-7.1.1.tgz"), "--node", self.input("node-v26.5.0.tar.xz"),
                "--work", Path(work) / "work", self.fresh("node-pty"), lock=True)

    def updater(self):
        work = self.fresh("updater-work")
        run("node", ROOT / "scripts/release/pq-updater-build.mjs", self.source("sparkle"), self.source("boringssl"),
            work, self.fresh("updater"), env=dict(os.environ, AUX_SIGNING_TEAM=self.team()), lock=True)
        shutil.rmtree(work)

    def assemble(self):
        src = self.chromium_src()
        run(sys.executable, "-IB", CHROMIUM / "replay.py", "verify")
        run(sys.executable, "-IB", HERE / "assemble.py", "--native", src / self.build_dir,
            *(["--release"] if self.release else []),
            "--reference", self.out / "reference", "--tables", self.out / "tables", "--daemon", self.out / "daemon",
            "--web", self.out / "web", "--helpers", self.out / "helpers", "--node-pty", self.out / "node-pty",
            *(["--sparkle", src / checkout.SPARKLE] if self.release else []), "--updater", self.out / "updater", "--team", self.team(), "--version", VERSION, "--build", self.build,
            self.out)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("steps", nargs="+", choices=(*STEPS, "all"))
    parser.add_argument("--output", type=Path, required=True, help="Folder for this build's outputs")
    parser.add_argument("--chromium", type=Path, help="Dedicated Chromium src for this build only")
    parser.add_argument("--downloads", type=Path, help="Download cache (default: <output>/downloads)")
    parser.add_argument("--jobs", type=int, default=os.cpu_count())
    parser.add_argument("--offline", action="store_true", help="Install JavaScript packages from the local pnpm store")
    parser.add_argument("--sync", action="store_true", help="Run gclient sync at the pinned revision first")
    parser.add_argument("--build", type=int, default=BUILD,
                        help=f"Build number of this app (default {BUILD}, the reference release); a new release takes the next")
    parser.add_argument("--from-source-modules", type=Path, metavar="DIR",
                        help="release only: use source-built, signed modules (scripts/release/modules.py stage) "
                             "instead of the Aux 833 copies")
    parser.add_argument("--release", action="store_true",
                        help="Build the official optimized browser with symbols in out/AuxRelease (flags.release.gn)")
    parser.add_argument("--bench", action="store_true",
                        help="Compile the browser with the release's optimizations and a development build's identity "
                             "in out/AuxBench (flags.bench.gn), to measure speed; never for release")
    args = parser.parse_args()
    os.umask(0o022)
    selected = STEPS if "all" in args.steps else [step for step in STEPS if step in args.steps]
    if any(step in ("chromium", "browser", "assemble") for step in selected) and not args.chromium:
        parser.error("Pass --chromium for the chromium, browser and assemble steps")
    require(not args.output.resolve().is_relative_to(ROOT), "Choose an --output outside the repository")
    build = Build(args)
    for step in selected:
        say(step)
        getattr(build, step)()
    say("done")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, zipfile.BadZipFile) as error:
        sys.exit(str(error))
