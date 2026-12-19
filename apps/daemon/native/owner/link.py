"""Link the native daemon from the complete source set, static libraries and generated tables."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
RECIPE = HERE / "link.json"
# A development daemon is ad-hoc signed and binds the development ports; a release link never carries these.
DEVELOPMENT_CLANG = ["-DAUX_DEVELOPMENT_BUILD=1"]
DEVELOPMENT_SWIFT = ["-D", "AUX_DEVELOPMENT_BUILD"]
sys.path.insert(0, str(HERE / "archives"))
from build import INPUTS, NODE, check, member_hashes, sha256


def read(path):
    return json.loads(path.read_bytes())


def verify_libraries(directory):
    archives = directory / "archives"
    receipt = read(archives / "receipt.json")
    check(receipt["format"] == "aux.archive-members.v1", "Unexpected archive receipt")
    check(receipt["recipeSha256"] == sha256(HERE / "archives/inputs.json"),
          "Static libraries were built from a different recipe")
    check(receipt["members"] == member_hashes(directory / "node-members"),
          "Native interface source mismatch")
    for name in INPUTS["sharedHeaders"]:
        check(sha256(HERE / "src" / name) == receipt["members"][name],
              f"Native host and libraries disagree on {name}")
    check(sorted(receipt["archives"]) == INPUTS["archives"], "Unexpected static library inventory")
    for name, record in receipt["archives"].items():
        check(sha256(archives / name) == record["sha256"], f"Library digest mismatch for {name}")
        check(record["replaced"] == INPUTS["replace"].get(name, []),
              f"Unexpected member replacements in {name}")


def materialize(path, team, output):
    source = HERE / path
    template = source.with_suffix(source.suffix + ".in")
    if not template.is_file():
        return source
    data = template.read_text()
    check("@SIGNING_TEAM@" in data, f"Expected a signing team marker in {template}")
    rendered = data.replace("@SIGNING_TEAM@", team)
    check("@EXCLUDED_HOME@" not in rendered, "Update the daemon policy template first")
    target = output / "generated" / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(rendered)
    return target


def prepare_host(recipe, sdk, libraries, tables, team, output, development=False):
    node = libraries / NODE
    prefixes = [f"-ffile-prefix-map={ROOT}=aux", f"-ffile-prefix-map={node}=node",
                f"-ffile-prefix-map={output}=out"]
    objects = output / "objects"
    objects.mkdir()
    for name, source in tables.items():
        location = output / "generated" / name
        location.mkdir(parents=True)
        shutil.copyfile(source, location / source.name)
    shared = output / "generated" / "shared"
    shared.mkdir(parents=True)
    for relative, expected in recipe["sharedHeaders"].items():
        header = ROOT / relative
        check(sha256(header) == expected, f"Shared browser header changed: {relative}")
        shutil.copyfile(header, shared / header.name)
    commands = {}
    for name, entry in recipe["objects"].items():
        source = entry["source"].replace("{memory-host}", "../memory-host")
        path = materialize(source, team, output).resolve(strict=True)
        includes = [HERE / "src", shared]
        if name in tables:
            includes.append(output / "generated" / name)
        if entry["node"]:
            includes.extend(node / h for h in ("src", "deps/v8/include", "deps/uv/include"))
        flags = [v.replace("{node}", str(node)).replace("@SIGNING_TEAM@", team)
                 for v in entry["flags"]]
        commands[name] = ["xcrun", "clang++", "-isysroot", sdk,
                          *[flag for folder in includes for flag in ("-I", folder)],
                          *flags, *(DEVELOPMENT_CLANG if development else []), *prefixes,
                          "-c", path, "-o", objects / f"{name}.o"]
    return commands


def link_inputs(recipe, team, libraries, output):
    for entry in recipe["link"]:
        (kind, name), = entry.items()
        if kind == "flag":
            yield name
        elif kind == "swift":
            yield materialize("swift/" + name, team, output)
        elif kind == "object":
            yield output / "objects" / f"{name}.o"
        elif kind == "archive":
            yield libraries / "archives" / name
        else:
            raise ValueError(f"Unknown linker input kind {kind}")


def swift_command(sdk, output, executable, inputs, development=False):
    return ["xcrun", "swiftc", "-sdk", sdk, "-module-cache-path", output / "swift-cache",
            *(DEVELOPMENT_SWIFT if development else []), "-o", executable, *inputs]


def compile_object(command):
    subprocess.run(command, cwd=ROOT, check=True)


def link(args):
    team = args.signing_team
    check(re.fullmatch("[A-Z0-9]{10}", team), "Expected a ten-character Apple team ID")
    recipe = read(RECIPE)
    missing = []
    for entry in recipe["link"]:
        if "swift" in entry:
            path = HERE / "swift" / entry["swift"]
            if not path.is_file() and not path.with_suffix(".swift.in").is_file():
                missing.append(path.name)
    check(not missing, "Missing native implementations: " + ", ".join(missing))
    libraries = args.libraries.resolve(strict=True)
    verify_libraries(libraries)
    tables = {"worker-host": args.runtime / "source/AuxRuntimeCachePins.inc",
              "memory-helper": args.memory / "AuxMemoryModelPins.inc"}
    runtime = read(args.runtime / "pins.json")
    memory = read(args.memory / "pins.json")
    pins = {"runtimeSeed": runtime["seedId"], "memoryHelperSha256": memory["sha256"],
            "memoryModelDescriptorSha256": memory["modelDescriptorSha256"]}
    for path in tables.values():
        check(path.is_file(), f"Missing generated input {path}")
    sdk = subprocess.check_output(["xcrun", "--sdk", "macosx", "--show-sdk-path"], text=True).strip()
    output = args.output.resolve()
    output.mkdir(mode=0o700)
    commands = prepare_host(recipe, sdk, libraries, tables, team, output, args.development)
    inputs = list(link_inputs(recipe, team, libraries, output))
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(compile_object, commands.values()))
    executable = output / "Aux Daemon"
    subprocess.run(swift_command(sdk, output, executable, inputs, args.development), check=True, cwd=ROOT)
    subprocess.run(["xcrun", "dsymutil", executable, "-o", output / "Aux Daemon.dSYM"], check=True)
    subprocess.run(["xcrun", "strip", "-x", executable], check=True)
    content = executable.read_bytes()
    for key, value in pins.items():
        check(value and value.encode() in content, f"Unmatched generated pin {key}")
    receipt = {
        "format": "aux.daemon.native-provenance.v1",
        "executableSha256": hashlib.sha256(content).hexdigest(),
        "manifestSha256": sha256(RECIPE),
        "archiveReceiptSha256": sha256(libraries / "archives/receipt.json"),
        "generated": {name: sha256(path) for name, path in tables.items()},
        "runtimePinsSha256": runtime["pinsSha256"],
        **pins,
    }
    (output / "provenance.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(executable)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--signing-team", required=True)
    parser.add_argument("--libraries", type=Path, required=True, help="Output of archives/build.py")
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--memory", type=Path, required=True)
    parser.add_argument("--development", action="store_true",
                        help="Compile the development daemon (ad-hoc signed, development ports); default is release")
    parser.add_argument("output", type=Path)
    try:
        link(parser.parse_args())
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
