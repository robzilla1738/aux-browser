"""Build the bridge and exercise it in temporary hosts with no browser, UI or site traffic."""

import argparse
import hashlib
import plistlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parent
SOURCE = TESTS.parent
sys.path.insert(0, str(SOURCE))
import headers  # noqa: E402
MODULE = "AuxWebKit.dylib"


def run(*command):
    subprocess.run(command, check=True, timeout=60)


def output(*command):
    return subprocess.check_output(command, text=True, timeout=10).strip()


def build_probe(target, team):
    run("xcrun", "--sdk", "macosx", "clang", "-arch", "arm64", "-O2",
        "-mmacosx-version-min=15.0", "-fobjc-arc", "-fblocks",
        "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter",
        # The release browser's loader, which refuses a bridge without the team's Apple-issued signature.
        "-DOFFICIAL_BUILD", *headers.include(target.parent / "include", team), TESTS / "OfflineProbe.m", "-framework", "Foundation",
        "-framework", "CoreFoundation", "-framework", "Security", "-o", target)
    libraries = output("otool", "-L", target)
    if "WebKit.framework" in libraries or "AppKit.framework" in libraries:
        raise ValueError("The test host must load the bridge on demand")


def stage_host(output_dir, mode, module, pin):
    contents = output_dir / (mode + ".app") / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    (contents / "Frameworks").mkdir()
    binary = contents / "MacOS/Probe"
    shutil.copy(output_dir / "Probe", binary)
    shutil.copyfile(module, contents / "Frameworks" / MODULE)
    info = {
        "CFBundleIdentifier": "example.invalid.AuxBridgeFixture",
        "CFBundleExecutable": "Probe",
        "CFBundlePackageType": "APPL",
    }
    if pin is not None:
        info["AuxWebKitSHA256"] = pin
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    return binary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("new_directory", type=Path)
    parser.add_argument("--signed-app", type=Path, help="Isolated distribution copy with its original pin")
    parser.add_argument("--team", required=True, help="Expected Apple team identifier")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Z0-9]{10}", args.team):
        parser.error("Expected a ten-character Apple team identifier")
    dest = args.new_directory.resolve()
    dest.mkdir(mode=0o700)
    # Assembly passes the existing framework directory to the bridge build.
    frameworks = dest / "fixture/Contents/Frameworks"
    frameworks.mkdir(parents=True)
    build = ["bash", SOURCE / "build.sh", frameworks, "--unsigned"]
    run(*build)
    bridge = frameworks / MODULE
    before = bridge.read_bytes()
    second = subprocess.run(build, capture_output=True, timeout=60)
    if second.returncode != 1 or b"preserve" not in second.stderr or bridge.read_bytes() != before:
        raise ValueError("Expected the second build to refuse to overwrite the first")

    if output("lipo", "-archs", bridge) != "arm64" or output("nm", "-gjU", bridge) != "_AuxWebKitV1":
        raise ValueError("Unexpected architecture or exported symbols")
    print("Development SHA-256", hashlib.sha256(bridge.read_bytes()).hexdigest(), flush=True)
    build_probe(dest / "Probe", args.team)
    pin = None
    if args.signed_app:
        run(sys.executable, "-IB", SOURCE / "verify.py", args.signed_app, "--distribution", "--team", args.team)
        contents = args.signed_app / "Contents"
        pin = plistlib.loads((contents / "Info.plist").read_bytes())["AuxWebKitSHA256"]
        signed_module = contents / "Frameworks" / MODULE
        signed_host = stage_host(dest, "signed", signed_module, pin)
        run(signed_host, "signed")
        run("node", TESTS / "media.mjs", signed_module)
    development = stage_host(dest, "development", bridge, pin)
    run(development, "reject")
    run(development, "unsigned-abi")
    run("node", TESTS / "media.mjs", bridge)


if __name__ == "__main__":
    main()
