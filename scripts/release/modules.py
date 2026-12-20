#!/usr/bin/env python3
"""Stage source-built, signed fixed modules for a release and pin the native add-ons in the source.

    modules.py refresh-memory --archive Aux-1.0.0-833.zip --identity SHA1 OUT
    modules.py stage --pdf aux-pdf.node --utilities aux-macos-utilities.node --runtime RUNTIME --memory MEMORY OUT
    modules.py pin MODULES [--team TEAM] [--note TEXT]
    modules.py check MODULES

Releases reuse four components that are signed once and then pinned: the PDF and macOS utilities add-ons, the agent
runtime and the memory distribution (docs/releasing.md, "Refresh a fixed component"). Build each from this
repository and sign it with the release identity first:

  aux-pdf.node                apps/pdf-module, then codesign --identifier dev.aux.browser.pdf
  aux-macos-utilities.node    apps/macos-utilities-addon/build.sh, then codesign --identifier dev.aux.browser.macos-utilities
  RUNTIME                     scripts/runtime/sign.py output (agent-runtime, runtime-source-pins.json, runtime-text-root.json)
  MEMORY                      scripts/memory-helper/build-distribution.py release output (memory-distribution)

`stage` checks the add-ons' signatures and copies all four into OUT in the layout `build.py --from-source-modules`
reads, with modules.json recording every digest. `pin` adds the add-ons' digest and size to the four places the
daemon and browser pin them, refreshes chromium/identity.json for the rendered bootstrap policy, and verifies the
result; commit it, then build with --from-source-modules OUT. The runtime and memory tables need no source change:
the build generates them from OUT. `check` says whether the source already accepts OUT.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FORMAT = "aux.fixed-modules.v1"
ADDONS = {"pdf": ("aux-pdf.node", "dev.aux.browser.pdf"),
          "utilities": ("aux-macos-utilities.node", "dev.aux.browser.macos-utilities")}
OWNER = ROOT / "apps/daemon/native/owner"
DAEMON_POLICY = OWNER / "swift/daemon-policy.swift.in"
BROWSER_POLICY_NAME = "chrome/browser/aux/native_peer_policy/AuxFreshBootstrapPolicy.swift"
BROWSER_POLICY = ROOT / "chromium/identity" / (BROWSER_POLICY_NAME + ".in")
IDENTITY = ROOT / "chromium/identity.json"
NATIVE = {"pdf": (OWNER / "src/pdf-lifetime.cc", '    {{"{sha}", {size}, AuxPdfHostCapture::current}},  // {note}'),
          "utilities": (OWNER / "src/utility-lifetime.cc", '    {{"{sha}", {size}}},  // {note}')}
MARKERS = {"pdf": ("    // modules.py: new builds above", "        // modules.py: new PDF module builds above"),
           "utilities": ("    // modules.py: new builds above", "        // modules.py: new macOS utilities module builds above")}
ENUMS = {"pdf": "AuxFreshBootstrapPdfIdentity", "utilities": "AuxFreshBootstrapMacUtilitiesIdentity"}
TEAM = "9F2JXY8TCK"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def grouped(size):
    """An integer as the sources write it: 210384 → 210'384 (C++) and 210_384 (Swift)."""
    return f"{size:,}".replace(",", "'"), f"{size:,}".replace(",", "_")


def signed_identifier(path):
    detail = subprocess.run(["codesign", "-dvv", str(path)], capture_output=True, text=True)
    require(detail.returncode == 0, f"{path}: not signed")
    found = re.search(r"^Identifier=(.+)$", detail.stderr, re.M)
    return found.group(1) if found else None, "Signature=adhoc" in detail.stderr


def stage(pdf, utilities, runtime, memory, out, allow_adhoc=False):
    require(not out.exists(), f"Choose a new output folder, found {out}")
    for folder, names in ((runtime, ("agent-runtime", "runtime-source-pins.json", "runtime-text-root.json")),
                          (memory, ("memory-distribution",))):
        missing = [name for name in names if not (folder / name).exists()]
        require(not missing, f"{folder} lacks {missing}")
    record = {"format": FORMAT, "addons": {}}
    for key, path in (("pdf", pdf), ("utilities", utilities)):
        name, identifier = ADDONS[key]
        signed, adhoc = signed_identifier(path)
        require(signed == identifier, f"{path}: signed as {signed}, not {identifier}")
        require(allow_adhoc or not adhoc, f"{path}: ad hoc signature; sign it with the release identity")
        record["addons"][key] = {"name": name, "identifier": identifier, "sha256": sha256(path),
                                 "bytes": path.stat().st_size, "adhoc": adhoc}
    out.mkdir(parents=True)
    (out / "release-addons").mkdir()
    for key, path in (("pdf", pdf), ("utilities", utilities)):
        shutil.copy2(path, out / "release-addons" / ADDONS[key][0])
    fixed = out / "fixed-runtime"
    fixed.mkdir()
    for name in ("runtime-source-pins.json", "runtime-text-root.json"):
        shutil.copy2(runtime / name, fixed / name)
    subprocess.run(["ditto", str(runtime / "agent-runtime"), str(fixed / "agent-runtime")], check=True)
    (out / "memory-distribution").mkdir()
    subprocess.run(["ditto", str(memory / "memory-distribution"), str(out / "memory-distribution/memory-distribution")],
                   check=True)
    record["runtimePinsSha256"] = sha256(fixed / "runtime-source-pins.json")
    (out / "modules.json").write_text(json.dumps(record, indent=2, sort_keys=True) + "\n")
    return record


def refresh_memory(archive, identity, out):
    """Replace the pinned runtime before generating the daemon tables. Retain the verified model and other modules."""
    sys.path.insert(0, str(HERE))
    sys.path.insert(0, str(ROOT / "scripts/mac"))
    import build
    import sign

    require(not os.path.lexists(out), f"Choose a new output folder, found {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as work:
        work = Path(work).resolve()
        reference = work / "reference"
        build.run(sys.executable, "-IB", ROOT / "scripts/mac/reference-inputs.py", archive, reference)
        binaries = work / "helpers"
        binaries.mkdir()
        helper = binaries / "aux-memory"
        build.run("sh", ROOT / "apps/memory-helper/build.sh", helper, lock=True)
        sign.check_build_paths(binaries)
        distribution = work / "memory"
        keychain = os.environ.get("AUX_SIGN_KEYCHAIN")
        if identity != "-":
            identity = sign.Identity("developer-id", TEAM, keychain, identity).sha1
        build.run(sys.executable, "-EsB", ROOT / "scripts/memory-helper/build-distribution.py",
                  "--inherit-model", reference / "memory-distribution", "--unsigned-helper", helper,
                  "--identity", identity, *(["--keychain", keychain] if keychain else []), distribution)
        sign.check_build_paths(distribution)
        addons = reference / "release-addons"
        staged = work / "modules"
        record = stage(addons / ADDONS["pdf"][0], addons / ADDONS["utilities"][0],
                       reference / "fixed-runtime", distribution, staged)
        left = problems(record)
        require(not left, "\n".join(left))
        staged.rename(out)


def load(modules):
    record = json.loads((modules / "modules.json").read_bytes())
    require(record.get("format") == FORMAT, f"{modules}: not a modules.py stage output")
    for key, addon in record["addons"].items():
        path = modules / "release-addons" / addon["name"]
        require(sha256(path) == addon["sha256"] and path.stat().st_size == addon["bytes"], f"{path} changed after staging")
    return record


def native_pins(key, text):
    pattern = (r'\{"([0-9a-f]{64})", ([\d\']+), AuxPdfHostCapture::current\}' if key == "pdf"
               else r'\{"([0-9a-f]{64})", ([\d\']+)\}')
    return {(sha, int(size.replace("'", ""))) for sha, size in re.findall(pattern, text)}


def swift_pins(name, text):
    """The (digest, size) pairs an identity's builds table accepts, named constants resolved."""
    start = text.index(f"enum {name}")
    body = text[start:text.index("\n}\n", start)]
    shas = dict(re.findall(r'static let (\w+)="([0-9a-f]{64})"', body))
    sizes = {key: int(value.replace("_", "")) for key, value in re.findall(r"static let (\w+)=([\d_]+)\n", body)}
    start = body.index("=[", body.index("static let builds"))
    table = body[start + 2:body.index("\n    ]\n", start)]
    pairs = set()
    for sha, size in re.findall(r"\(([^(),]+),([^(),]+)\)", table):
        sha, size = sha.strip(), size.strip()
        pairs.add((sha.strip('"') if sha.startswith('"') else shas[sha],
                   int(size.replace("_", "")) if size[0].isdigit() else sizes[size]))
    return pairs


def accepted(key):
    """What each of the four pin sites accepts for one add-on."""
    native, _ = NATIVE[key]
    return {"native": native_pins(key, native.read_text()),
            "daemon": swift_pins(ENUMS[key], DAEMON_POLICY.read_text()),
            "browser": swift_pins(ENUMS[key], BROWSER_POLICY.read_text())}


def problems(record):
    found = []
    for key, addon in record["addons"].items():
        pair = (addon["sha256"], addon["bytes"])
        sites = accepted(key)
        found += [f"{addon['name']}: {site} does not accept {pair[0][:12]}… ({pair[1]} bytes)"
                  for site, pairs in sites.items() if pair not in pairs]
        if len({frozenset(pairs) for pairs in sites.values()}) != 1:
            found.append(f"{addon['name']}: the native, daemon and browser pins disagree")
    return found


def rendered_digest(team):
    template = BROWSER_POLICY.read_bytes()
    return hashlib.sha256(template.replace(b"@SIGNING_TEAM@", team.encode())).hexdigest()


def insert(path, marker, line):
    text = path.read_text()
    require(text.count(marker + "\n") == 1, f"{path}: expected one pin marker")
    path.write_text(text.replace(marker + "\n", line + "\n" + marker + "\n"))


def pin(modules, team=TEAM, note=None):
    record = load(modules)
    require(not any(addon["adhoc"] for addon in record["addons"].values()),
            "Pin only add-ons signed with the release identity")
    changed = []
    for key, addon in record["addons"].items():
        sha, size = addon["sha256"], addon["bytes"]
        label = (note or f"source-built release {sha[:12]}").replace("\n", " ")
        sites = accepted(key)
        cpp, swift = grouped(size)
        native, line = NATIVE[key]
        native_marker, swift_marker = MARKERS[key]
        if (sha, size) not in sites["native"]:
            insert(native, native_marker, line.format(sha=sha, size=cpp, note=label))
            changed.append(native)
        for site, path in (("daemon", DAEMON_POLICY), ("browser", BROWSER_POLICY)):
            if (sha, size) not in sites[site]:
                insert(path, swift_marker, f'        ("{sha}",{swift}), // {label}')
                changed.append(path)
    if BROWSER_POLICY in changed:
        identity = json.loads(IDENTITY.read_text())
        identity[BROWSER_POLICY_NAME] = rendered_digest(team)
        IDENTITY.write_text(json.dumps(identity, indent=2) + "\n")
        changed.append(IDENTITY)
    left = problems(record)
    require(not left, "; ".join(left))
    return list(dict.fromkeys(changed))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    refresh = commands.add_parser("refresh-memory", help="rebuild only the signed memory runtime over the public model")
    refresh.add_argument("--archive", type=Path, required=True)
    refresh.add_argument("--identity", required=True, help="Developer ID SHA-1, or - for an ad hoc local check")
    refresh.add_argument("output", type=Path)
    staging = commands.add_parser("stage")
    for name in ("pdf", "utilities", "runtime", "memory"):
        staging.add_argument(f"--{name}", type=Path, required=True)
    staging.add_argument("--allow-adhoc", action="store_true", help="a dry run of ad hoc signed add-ons")
    staging.add_argument("output", type=Path)
    pinning = commands.add_parser("pin")
    pinning.add_argument("modules", type=Path)
    pinning.add_argument("--team", default=TEAM, help="the team chromium/identity.json is rendered for")
    pinning.add_argument("--note", help="the comment beside each new pin")
    checking = commands.add_parser("check")
    checking.add_argument("modules", type=Path)
    args = parser.parse_args()
    if args.command == "refresh-memory":
        refresh_memory(args.archive.resolve(), args.identity, args.output.absolute())
    elif args.command == "stage":
        record = stage(args.pdf.resolve(), args.utilities.resolve(), args.runtime.resolve(), args.memory.resolve(),
                       args.output.absolute(), args.allow_adhoc)
        print(json.dumps(record["addons"], indent=2))
    elif args.command == "pin":
        changed = pin(args.modules.resolve(), args.team, args.note)
        print("\n".join(str(path.relative_to(ROOT)) for path in changed) or "Already pinned")
    else:
        left = problems(load(args.modules.resolve()))
        print("\n".join(left) or "The source accepts these modules")
        return 1 if left else 0
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
