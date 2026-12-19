"""Build Aux's Apple silicon daemon archives from pinned public sources."""
import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
INPUTS = json.loads((HERE / "inputs.json").read_bytes())
NODE = "node-v26.5.0"
BROTLI = "brotli-1.2.1"


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check(condition, message):
    if not condition:
        raise ValueError(message)


def extract(archive, project, output):
    check(sha256(archive) == INPUTS["sources"][project]["sha256"],
          f"Unexpected {project} archive. See inputs.json for the source URL and SHA-256.")
    subprocess.run(["/usr/bin/tar", "-xf", archive, "-C", output], check=True)


def member_hashes(directory):
    hashes = {path.name: sha256(path) for path in directory.iterdir()}
    check(hashes == INPUTS["archiveMembers"], "Unexpected Node source or shared header")
    return hashes


def prepare_members(node, output):
    # The stock tree is the publisher's unmodified input to GYP. Apply the
    # changes separately so the daemon can verify both sides of its C ABI.
    for name, notice in [("LICENSE", "NODE"), ("deps/uv/LICENSE", "LIBUV"),
                         ("deps/openssl/openssl/LICENSE.txt", "OPENSSL")]:
        check((node / name).read_bytes() == (HERE / f"{notice}-LICENSE.txt").read_bytes(),
              f"License mismatch in {name}")
    upstream = json.loads((HERE / "upstream.json").read_bytes())
    stage = output / "patch"
    for name, record in upstream.items():
        check(sha256(node / name) == record["upstream"], f"Unexpected upstream source {name}")
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(node / name, path)
    subprocess.run(["/usr/bin/patch", "-p1", "-F", "0", "-i", HERE / "node.patch"],
                   stdin=subprocess.DEVNULL, check=True, cwd=stage)
    members = output / "node-members"
    shutil.copytree(HERE / "headers", members)
    for name in INPUTS["sharedHeaders"]:
        shutil.copyfile(HERE.parent / "src" / name, members / name)
    for name, record in upstream.items():
        path = stage / name
        check(sha256(path) == record["result"], f"Unexpected patch result for {name}")
        shutil.copyfile(path, members / path.name)
    member_hashes(members)


def build_node(node, jobs):
    prefix = f"-ffile-prefix-map={node}=/node -fdebug-prefix-map={node}=/node"
    env = dict(os.environ, CFLAGS=prefix, CXXFLAGS=prefix, ZERO_AR_DATE="1")
    subprocess.run(["python3.14", "configure.py", *INPUTS["sources"]["node"]["configure"]],
                   cwd=node, env=env, check=True)
    config = ast.literal_eval((node / "config.gypi").read_text())
    check(config["variables"]["v8_enable_temporal_support"] == 0
          and config["variables"]["target_arch"] == "arm64"
          and config["variables"]["node_target_type"] == "static_library",
          "Unexpected Node.js build configuration")
    subprocess.run(["make", "-C", "out", f"-j{jobs}", "BUILDTYPE=Release", "node"],
                   cwd=node, env=env, check=True)


def compile_brotli(node, source, sdk, output):
    check((source / "LICENSE").read_bytes() == (HERE / "BROTLI-LICENSE.txt").read_bytes(),
          "Unexpected Brotli license")
    targets = ast.literal_eval((node / "deps/brotli/brotli.gyp").read_text())
    flags = [
        "-isysroot", sdk, "-D_GLIBCXX_USE_CXX11_ABI=1", "-D_FILE_OFFSET_BITS=64",
        "-DNODE_OPENSSL_CONF_NAME=nodejs_conf", "-DICU_NO_USER_DATA_OVERRIDE",
        "-D_DARWIN_USE_64_BIT_INODE=1", "-DOPENSSL_NO_PINSHARED", "-DOPENSSL_THREADS",
        "-DOS_MACOSX", "-O3", "-gdwarf-2", "-fno-strict-aliasing", "-mmacosx-version-min=13.5",
        "-arch", "arm64", "-Wall", "-Wendif-labels", "-W", "-Wno-unused-parameter",
        "-Ic/include", f"-ffile-prefix-map={source}=brotli",
    ]
    objects = []
    for name in targets["variables"]["brotli_sources"]:
        path = Path(name)
        target = output / "objects" / f"{path.parent.name}_{path.stem}.o"
        subprocess.run(["xcrun", "clang", *flags, "-c", name, "-o", target], cwd=source, check=True)
        objects.append(target)
    subprocess.run(["xcrun", "libtool", "-static", "-o", output / "archives/libbrotli.a",
                    *objects], check=True)


def compile_members(node, sdk, output):
    objects = output / "objects"
    members = output / "node-members"
    env = dict(os.environ, SDKROOT=str(sdk))
    paths = {"@node": node, "@objects": objects, "@sdk": sdk, "@members": members}
    for name, record in INPUTS["objects"].items():
        flags = []
        for flag in record["flags"]:
            for marker, path in paths.items():
                flag = flag.replace(marker, str(path))
            flags.append(flag)
        subprocess.run(["xcrun", record["compiler"], *flags], cwd=node / "out", env=env, check=True)
        check((objects / name).is_file(), f"Missing object {name}")


def assemble_archives(output):
    node = output / NODE
    sdk = Path(subprocess.check_output(["xcrun", "--sdk", "macosx", "--show-sdk-path"],
                                       text=True).strip())
    default_sdk = sdk.with_name("MacOSX.sdk")
    check(default_sdk.samefile(sdk), "The selected SDK differs from the macOS SDK alias")
    objects = output / "objects"
    objects.mkdir()
    archives = output / "archives"
    archives.mkdir()
    compile_brotli(node, output / BROTLI, sdk, output)
    compile_members(node, default_sdk, output)
    records = {}
    for name in INPUTS["archives"]:
        library = archives / name
        stock = node / "out/Release" / name
        if name != "libbrotli.a":
            shutil.copyfile(stock, library)
        replacements = INPUTS["replace"].get(name, [])
        if replacements:
            subprocess.run(["/usr/bin/ar", "r", library, *replacements], cwd=objects, check=True)
            subprocess.run(["xcrun", "ranlib", "-no_warning_for_no_symbols", library], check=True)
            for member in replacements:
                data = subprocess.check_output(["/usr/bin/ar", "p", library, member])
                check(data == (objects / member).read_bytes(), f"Incorrect member {member} in {name}")
        records[name] = {"sha256": sha256(library), "replaced": replacements}
    receipt = {
        "format": "aux.archive-members.v1",
        "sources": INPUTS["sources"],
        "recipeSha256": sha256(HERE / "inputs.json"),
        "members": member_hashes(output / "node-members"),
        "archives": records,
    }
    (archives / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(f"Built {len(records)} archives in {archives}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True, help="Node 26.5.0 source .tar.xz")
    parser.add_argument("--brotli", type=Path, required=True, help="Brotli 1.2.1 source .tar.gz")
    parser.add_argument("--jobs", type=int, default=8)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    check(0 < args.jobs, "Choose a positive job count")
    check(not any(c.isspace() for c in str(output)), "Node.js Make requires a path without spaces")
    check(os.uname().sysname == "Darwin" and os.uname().machine == "arm64",
          "Build on an Apple silicon Mac")
    os.umask(0o022)
    os.environ["ZERO_AR_DATE"] = "1"
    output.mkdir(mode=0o700)
    extract(args.node, "node", output)
    extract(args.brotli, "brotli", output)
    prepare_members(output / NODE, output)
    build_node(output / NODE, args.jobs)
    assemble_archives(output)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
