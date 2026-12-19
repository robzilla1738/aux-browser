"""Build Microsoft's node-pty for the daemon from its pinned npm source.

The JavaScript, typings and notices come from the published package. The arm64 Node-API module and spawn helper
are compiled from the package's C++ sources against the Node 26.5.0 headers and node-addon-api.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile

PACKAGE = "package/"
PREBUILD = "prebuilds/darwin-arm64"
SHIPPED = ("package.json", "LICENSE", "README.md")
NODE_HEADERS = ("js_native_api.h", "js_native_api_types.h", "node_api.h", "node_api_types.h")
# binding.gyp's pty target with node-addon-api's exception mode, as node-gyp compiles it for macOS.
DEFINES = ["NODE_GYP_MODULE_NAME=pty", "USING_UV_SHARED=1", "USING_V8_SHARED=1", "V8_DEPRECATION_WARNINGS=1",
           "_DARWIN_USE_64_BIT_INODE=1", "_LARGEFILE_SOURCE", "_FILE_OFFSET_BITS=64", "_FORTIFY_SOURCE=2",
           "NAPI_CPP_EXCEPTIONS", "BUILDING_NODE_EXTENSION"]
TARGET = ["-arch", "arm64", "-mmacosx-version-min=11.0"]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def pinned(path, sha256):
    require(digest(path) == sha256, f"Unexpected archive {path.name}")


def extract(archive, prefix, select, target):
    """Extract regular files under `prefix` accepted by `select`, refusing links and unsafe paths."""
    count = 0
    with tarfile.open(archive) as package:
        for member in package.getmembers():
            if not member.name.startswith(prefix) or not member.isfile():
                continue
            name = PurePosixPath(member.name.removeprefix(prefix))
            require(not name.is_absolute() and ".." not in name.parts, f"Unsafe archive path {member.name}")
            if not select(name):
                continue
            output = target / name
            output.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(member) as source, output.open("xb") as dest:
                dest.write(source.read())
            output.chmod(0o644)
            count += 1
    return count


def build(package, addon_api, node, work, output):
    work.mkdir(mode=0o700)
    source, headers, api = work / "node-pty", work / "node-api", work / "node-addon-api"
    extract(package, PACKAGE, lambda name: name.parts[:2] == ("src", "unix"), source)
    extract(node, "node-v26.5.0/src/", lambda name: str(name) in NODE_HEADERS, headers)
    require(all((headers / name).is_file() for name in NODE_HEADERS), "Missing Node-API headers")
    extract(addon_api, PACKAGE, lambda name: name.suffix == ".h" and len(name.parts) == 1, api)
    output.mkdir()
    shipped = lambda name: str(name) in SHIPPED or name.parts[0] in ("lib", "typings")
    extract(package, PACKAGE, shipped, output)
    prebuilds = output / PREBUILD
    prebuilds.mkdir(parents=True)
    sdk = subprocess.check_output(["xcrun", "--sdk", "macosx", "--show-sdk-path"], text=True).strip()
    common = ["xcrun", "clang++", "-isysroot", sdk, *TARGET, "-O2", "-Wall", "-std=gnu++20", "-fexceptions",
              f"-ffile-prefix-map={work}=node-pty"]
    obj = work / "pty.o"
    subprocess.run([*common, *[f"-D{value}" for value in DEFINES], "-I", headers, "-I", api,
                    "-c", source / "src/unix/pty.cc", "-o", obj], check=True)
    subprocess.run(["xcrun", "clang++", "-isysroot", sdk, *TARGET, "-bundle", "-undefined", "dynamic_lookup",
                    "-o", prebuilds / "pty.node", obj], check=True)
    subprocess.run([*common, source / "src/unix/spawn-helper.cc", "-o", prebuilds / "spawn-helper"], check=True)
    for name in ("pty.node", "spawn-helper"):
        (prebuilds / name).chmod(0o755)
    spec = json.loads((Path(__file__).resolve().parents[1] / "runtime/distribution.json").read_bytes())["nodePty"]
    files = {path.relative_to(output).as_posix(): digest(path) for path in sorted(output.rglob("*")) if path.is_file()}
    record = {"format": "aux.node-pty.provenance.v1", "publisher": "Microsoft",
              "package": {key: spec[key] for key in ("name", "version", "url", "sha256")},
              "build": {"nodeAddonApi": digest(addon_api), "nodeSource": digest(node), "minimumMacOS": "11.0"},
              "files": files}
    (output / "provenance.json").write_text(json.dumps(record, indent=2) + "\n")
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True, help="node-pty 1.1.0 npm tarball")
    parser.add_argument("--addon-api", type=Path, required=True, help="node-addon-api npm tarball")
    parser.add_argument("--node", type=Path, required=True, help="Node 26.5.0 source .tar.xz")
    parser.add_argument("--work", type=Path, required=True, help="New directory for intermediate files")
    parser.add_argument("output", type=Path, help="New directory for the staged module")
    args = parser.parse_args()
    spec = json.loads((Path(__file__).resolve().parents[1] / "runtime/distribution.json").read_bytes())["nodePty"]
    pinned(args.package, spec["sha256"])
    build(args.package, args.addon_api, args.node, args.work, args.output)
    print(args.output)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, tarfile.TarError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
