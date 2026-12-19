"""Stage signed compatibility inputs from the verified public Aux 833 download."""
import argparse
import hashlib
import json
import os
import plistlib
import posixpath
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/daemon/native/owner/archives"))
import tables

BASE = "Aux.app/Contents/"
NATIVE = tables.NATIVE
RESOURCES = tables.RESOURCES
PAYLOADS = {
    RESOURCES + "agent-runtime/": "fixed-runtime/agent-runtime",
    RESOURCES + "memory-distribution/": "memory-distribution/memory-distribution",
}
FILES = {
    NATIVE + "runtime-source-pins.json": "fixed-runtime/runtime-source-pins.json",
    NATIVE + "runtime-text-root.json": "fixed-runtime/runtime-text-root.json",
    NATIVE + "aux-pdf.node": "release-addons/aux-pdf.node",
    NATIVE + "aux-macos-utilities.node": "release-addons/aux-macos-utilities.node",
    BASE + "Resources/Sparkle-LICENSE.txt": "updater/LICENSE.txt",
}


def digest(path):
    with path.open("rb") as content:
        return hashlib.file_digest(content, "sha256").hexdigest()


def extract(archive, prefix, target):
    pending_links = []
    entries = set()
    for info in archive.infolist():
        if not info.filename.startswith(prefix):
            continue
        name = info.filename.removeprefix(prefix).removesuffix("/")
        if not name:
            continue
        path = PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or str(path) != name or name.casefold() in entries:
            raise ValueError(f"Unexpected archive path {name}")
        entries.add(name.casefold())
        output = target / path
        mode = info.external_attr >> 16
        if stat.S_ISDIR(mode):
            output.mkdir(parents=True, exist_ok=True)
        elif stat.S_ISREG(mode):
            output.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, output.open("xb") as dest:
                shutil.copyfileobj(source, dest)
        elif stat.S_ISLNK(mode):
            pending_links.append((output, archive.read(info).decode("utf-8")))
            continue
        else:
            raise ValueError(f"Unsupported type for {name}")
        output.chmod(stat.S_IMODE(mode) & 0o755)
    if not entries:
        raise ValueError(f"Missing archive subtree {prefix}")
    for path, link in pending_links:
        relative = posixpath.normpath(posixpath.join(path.parent.relative_to(target).as_posix(), link))
        if os.path.isabs(link) or relative == ".." or relative.startswith("../"):
            raise ValueError(f"Link leaves the archive subtree: {path.name}")
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.parent.resolve() != path.parent:
            raise ValueError(f"Unexpected linked parent: {path.name}")
        path.symlink_to(link)
    for path, _ in pending_links:
        if not path.resolve(strict=True).is_relative_to(target):
            raise ValueError(f"Link leaves the archive subtree: {path.name}")
    return len(entries)


def extension_identity(archive, output):
    """The public key that fixes the component extension's ID. Nothing else is read from the packaged manifest."""
    manifest = json.loads(archive.read(RESOURCES + "apps/extension/dist/manifest.json"))
    key = manifest["key"]
    if not isinstance(key, str) or len(key) < 300:
        raise ValueError("Unexpected extension key")
    output.mkdir()
    (output / "identity.json").write_text(json.dumps({"key": key}, indent=2) + "\n", encoding="utf-8")


UPDATE_SETTINGS = ("SUFeedURL", "SUPublicEDKey", "SUEnableAutomaticChecks", "SUAutomaticallyUpdate",
                   "SURequireSignedFeed", "SUVerifyUpdateBeforeExtraction")


def update_settings(archive, output):
    """The release update channel and its signing key, which a browser build with updates enabled compiles in."""
    info = plistlib.loads(archive.read(BASE + "Info.plist"))
    settings = {key: info[key] for key in UPDATE_SETTINGS}
    output.mkdir(exist_ok=True)
    if not settings["SUFeedURL"].startswith("https://") or not all(
            settings[key] is True for key in UPDATE_SETTINGS[2:]):
        raise ValueError("Unexpected update settings")
    (output / "settings.json").write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")


def runtime_receipt(root):
    manifest = root / "runtime-source-pins.json"
    text_root = root / "runtime-text-root.json"
    runtime = root / "agent-runtime"
    entries = json.loads(manifest.read_bytes())["files"]
    if {p.relative_to(runtime).as_posix() for p in runtime.rglob("*")} != {row["path"] for row in entries}:
        raise ValueError("Runtime archive and file inventory disagree")
    for row in entries:
        path = runtime / row["path"]
        mode = path.lstat().st_mode
        match row["type"]:
            case "symlink":
                valid = path.is_symlink() and str(path.readlink()) == row["linkTarget"]
            case "directory":
                valid = stat.S_ISDIR(mode)
            case "file":
                valid = stat.S_ISREG(mode) and path.stat().st_size == row["size"] and digest(path) == row["sourceSha256"]
            case _:
                valid = False
        if not valid:
            raise ValueError(f"Runtime inventory mismatch at {row['path']}")
        if not path.is_symlink():
            path.chmod(row["mode"])
    return {"entries": len(entries), "inventorySha256": digest(manifest), "textRootSha256": digest(text_root)}


def memory_seed(root):
    memory = tables.memory
    distribution = root / "memory-distribution"
    catalog_path = Path("memory-catalog.json")
    catalog = json.loads((distribution / catalog_path).read_bytes())
    entries = [memory.seal(path, distribution) for path in (catalog_path, Path("DEUNICODE-LICENSE.txt"))]
    groups = []
    for kind, descriptor, catalog_key in [("models", "model.json", "models"),
                                           ("memory-runtimes", "runtime.json", "runtimes")]:
        file, = distribution.glob(f"{kind}/*/*/{descriptor}")
        prefix = file.parent.relative_to(distribution)
        key = digest(file)
        generation = memory.generation_id(kind, key)
        if prefix.parts != (kind, key, generation) or (file.parent.parent / "CURRENT").read_text() != generation:
            raise ValueError(f"Memory directory disagrees with descriptor {descriptor}")
        record = json.loads(file.read_bytes())
        catalog_record, = catalog[catalog_key]
        files = {p.relative_to(file.parent).as_posix() for p in file.parent.rglob("*") if p.is_file()}
        if files != (record["files"].keys() | {descriptor}):
            raise ValueError(f"Unexpected files for {kind}")
        for path, expected in record["files"].items():
            if memory.payload(file.parent / path) != expected or not all(
                    catalog_record["files"][path][name] == value for name, value in expected.items()):
                raise ValueError(f"Memory descriptor mismatch at {path}")
        groups.append({"kind": kind, "key": key, "generation": generation, "sourcePrefix": str(prefix),
                       "descriptor": descriptor, "files": [memory.seal(p.relative_to(file.parent), file.parent)
                                                            for p in sorted(file.parent.rglob("*"))]})
        entries.extend(memory.seal(p, distribution) for p in (Path(kind), prefix.parent, prefix.parent / "CURRENT", prefix))
    seed = {"format": "aux.bundled-memory-seed.v2", "catalogSha256": entries[0]["sha256"],
            "target": memory.TARGET, "groups": groups, "entries": entries}
    payload = memory.json_bytes(seed)
    (root / "bundled-seed.json").write_bytes(payload)
    return tables.digest(payload)


# What source-built modules (scripts/release/modules.py stage) replace, by their place in the reference folder.
MODULE_PAYLOADS = {"fixed-runtime/agent-runtime", "memory-distribution/memory-distribution"}
MODULE_FILES = {"fixed-runtime/runtime-source-pins.json", "fixed-runtime/runtime-text-root.json",
                "release-addons/aux-pdf.node", "release-addons/aux-macos-utilities.node"}


def stage(source, output, modules=None):
    with source.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != tables.ARCHIVE_SHA256:
            raise ValueError("Expected the pinned Aux 833 ZIP archive")
        with zipfile.ZipFile(stream) as archive:
            output.mkdir(mode=0o700)
            paths = {kind: extract(archive, prefix, output / kind) for prefix, kind in PAYLOADS.items()
                     if not (modules and kind in MODULE_PAYLOADS)}
            extension_identity(archive, output / "extension")
            update_settings(archive, output / "updater")
            for name, destination in FILES.items():
                if modules and destination in MODULE_FILES:
                    continue
                target = output / destination
                target.parent.mkdir(exist_ok=True, parents=True)
                with archive.open(name) as entry, target.open("xb") as dest:
                    shutil.copyfileobj(entry, dest)
                target.chmod(stat.S_IMODE(archive.getinfo(name).external_attr >> 16) & 0o755)
    if modules:
        for kind in MODULE_PAYLOADS:
            subprocess.run(["ditto", str(modules / kind), str(output / kind)], check=True)
            paths[kind] = sum(1 for _ in (output / kind).rglob("*"))
        for name in MODULE_FILES:
            (output / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(modules / name, output / name)
    runtime = runtime_receipt(output / "fixed-runtime")
    seed = memory_seed(output / "memory-distribution")
    receipt = {"archiveSha256": tables.ARCHIVE_SHA256, "entries": paths, "runtime": runtime,
               **({"modules": digest(modules / "modules.json")} if modules else {}),
               "memorySeedSha256": seed,
               "files": {path: digest(output / path) for path in (*FILES.values(), "extension/identity.json", "updater/settings.json")}}
    (output / "reference.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path, help="New directory for the selected build inputs")
    parser.add_argument("--modules", type=Path,
                        help="source-built, signed modules (scripts/release/modules.py stage) in place of 833's")
    args = parser.parse_args()
    try:
        target = args.output.absolute()
        if target.resolve() != target:
            raise ValueError("Choose a new destination outside symlinks")
        stage(args.archive, target, args.modules.resolve(strict=True) if args.modules else None)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        sys.exit(str(error))
    print("Verified runtime, memory, add-ons, update settings and extension identity reference inputs")
