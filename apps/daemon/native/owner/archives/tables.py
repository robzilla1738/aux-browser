"""Generate the daemon's two reference tables from a verified public Aux archive.

Only JSON descriptors are read. Do not extract, install or run the application.
"""
import argparse
import hashlib
import importlib
import json
from pathlib import Path, PurePosixPath
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(ROOT / "scripts/memory-helper"))
memory = importlib.import_module("build-distribution")
ARCHIVE_SHA256 = "fc60cf2d82a9fc1fb06aca4c757750238be1d3b8e6f9f338d0d2249355028d42"
RESOURCES = "Aux.app/Contents/Resources/aux/"
NATIVE = RESOURCES + "apps/daemon/Aux Daemon.app/Contents/Resources/native/"
RUNTIME_TABLE = "f01b32822d96f32624dfe4635b6969c5931ece5335bd1445f5cf9ac2c28209cc"
MEMORY_TABLE = "9ede6faa4639f3c80a4086d7aa693886868f92e9356cc24b33a874f7fd7b0cb7"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def runtime_table(manifest):
    source = json.loads(manifest)
    version = json.dumps(source["sourceVersion"])
    lines = [f"constexpr char kAuxRuntimeSourceVersion[] = {version};"]
    entries = ["constexpr aux_runtime_cache::Pin kAuxRuntimePins[] = {"]
    kinds = {"file": "f", "directory": "d", "symlink": "l"}
    index = 0
    for row in source["files"]:
        # These entries are created at publication, outside the immutable seed.
        if row["path"] in (".npmrc", "tmp"):
            continue
        pointer = "nullptr"
        anchors = row.get("anchors", [])
        if anchors:
            anchor, = anchors
            pointer = f"kRuntimeAnchor{index}"
            index += 1
            find = json.dumps(anchor["find"])
            lines.append(f'constexpr aux_runtime_cache::Anchor {pointer}[] = '
                         f'{{{{{find}, "", {anchor["count"]}, true}}}};')
        fields = [json.dumps(row["path"], ensure_ascii=False), repr(kinds[row["type"]]),
                  str(row["mode"]), str(row.get("size", 0)), json.dumps(row.get("sourceSha256", "")),
                  json.dumps(row.get("linkTarget", ""), ensure_ascii=False), pointer, str(len(anchors))]
        entries.append("  {" + ", ".join(fields) + "},")
    body = "\n".join([*lines, *entries, "};", ""]).encode()
    seed = digest(body)
    declaration = f'[[gnu::used]] constexpr char kAuxRuntimeSeedId[] = "{seed}";\n'
    return declaration.encode() + body, {"seedId": seed, "pinsSha256": digest(manifest)}


def descriptor(archive, kind, name):
    prefix = RESOURCES + "memory-distribution/" + kind + "/"
    path, = [p for p in archive.namelist() if p.startswith(prefix) and p.endswith("/" + name)]
    content = archive.read(path)
    if path.split("/")[-3] != digest(content):
        raise ValueError(f"Unexpected descriptor digest for {name}")
    return content


def memory_table(archive):
    model = descriptor(archive, "models", "model.json")
    runtime = descriptor(archive, "memory-runtimes", "runtime.json")
    helper = json.loads(runtime)["files"][memory.RUNTIME]
    files = json.loads(model)["files"]
    files["model.json"] = {"bytes": len(model), "sha256": digest(model)}
    entries = {}
    for name, record in files.items():
        path = PurePosixPath(name)
        entries[path] = dict(path=name, type="file", mode=0o600, size=record["bytes"], sha256=record["sha256"])
        for parent in path.parents:
            if parent.parts:
                entries[parent] = dict(path=str(parent), type="directory", mode=0o700)
    group = {"key": digest(model), "files": [entries[p] for p in sorted(entries)]}
    data = memory.native_pins(group, helper).encode()
    return data, {"sha256": helper["sha256"], "modelDescriptorSha256": group["key"]}


class Modules:
    """Source-built, signed modules (scripts/release/modules.py stage), read under the archive's own paths."""

    def __init__(self, root):
        distribution = root / "memory-distribution/memory-distribution"
        self.files = {RESOURCES + "memory-distribution/" + path.relative_to(distribution).as_posix(): path
                      for path in distribution.rglob("*") if path.is_file() and not path.is_symlink()}
        self.files[NATIVE + "runtime-source-pins.json"] = root / "fixed-runtime/runtime-source-pins.json"

    def namelist(self):
        return list(self.files)

    def read(self, name):
        return self.files[name].read_bytes()


def tables(archive):
    runtime, runtime_pins = runtime_table(archive.read(NATIVE + "runtime-source-pins.json"))
    model, model_pins = memory_table(archive)
    return runtime, runtime_pins, model, model_pins


def write(output, runtime, runtime_pins, model, model_pins):
    output.mkdir()
    fixed = output / "fixed-runtime"
    distribution = output / "memory-distribution"
    (fixed / "source").mkdir(parents=True)
    distribution.mkdir()
    (fixed / "source/AuxRuntimeCachePins.inc").write_bytes(runtime)
    (distribution / memory.DAEMON_PINS).write_bytes(model)
    for folder, pins in [(fixed, runtime_pins), (distribution, model_pins)]:
        (folder / "pins.json").write_text(json.dumps(pins, indent=2) + "\n")


def generate(path, output):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ARCHIVE_SHA256:
            raise ValueError("Expected the pinned Aux 833 ZIP archive")
        with zipfile.ZipFile(stream) as archive:
            generated = tables(archive)
    if digest(generated[0]) != RUNTIME_TABLE or digest(generated[2]) != MEMORY_TABLE:
        raise ValueError("Generated tables differ from the reference build")
    write(output, *generated)


def generate_from_modules(root, output):
    """The tables for source-built modules: the daemon then pins those modules instead of the reference build's."""
    write(output, *tables(Modules(root)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", type=Path, nargs="+", metavar="ARCHIVE OUTPUT",
                        help="the Aux 833 archive and a new output folder, or only the output with --modules")
    parser.add_argument("--modules", type=Path, help="a scripts/release/modules.py stage output instead of the archive")
    args = parser.parse_args()
    if len(args.paths) != (1 if args.modules else 2):
        parser.error("give ARCHIVE OUTPUT, or --modules DIR OUTPUT")
    try:
        if args.modules:
            generate_from_modules(args.modules, args.paths[0])
        else:
            generate(*args.paths)
    except (OSError, ValueError) as error:
        sys.exit(str(error))
    print("Verified both native tables")
