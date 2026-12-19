"""Prepare the Node-API and GN inputs for a dedicated Aux PDF checkout."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tarfile

CHROMIUM = "b8c2be851f62f6a394ec57955d7f31335d7cb6d4"
PDFIUM = "39f0ed4a657e53ed743a16d10d77dec086a08e03"
NODE = "node-v26.5.0"
ARCHIVE = "0e179470097e247a0c0769b77cc1359fc3e1baf0686df89bafe1fb48cb1887f4"
API = ("node_api.h", "node_api_types.h", "js_native_api.h", "js_native_api_types.h")
ARGS = """target_cpu = "arm64"
is_debug = false
is_component_build = false
symbol_level = 0
mac_deployment_target = "15.0"
use_remoteexec = false
use_siso = true
use_custom_libcxx = true
use_allocator_shim = false
use_partition_alloc = false
use_thin_lto = false
clang_use_chrome_plugins = false
pdf_enable_v8 = false
pdf_enable_xfa = false
pdf_use_skia = false
pdf_use_partition_alloc = false
pdf_enable_rust_png = true
pdf_bundle_freetype = true
pdf_is_standalone = false
pdf_is_complete_lib = true
"""


def headers(path, destination):
    selected = {f"{NODE}/src/{name}": name for name in API}
    selected[f"{NODE}/LICENSE"] = "LICENSE"
    files = {}
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ARCHIVE:
            raise ValueError("Expected the Node.js 26.5.0 source archive")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r|xz") as tar:
            for item in tar:
                if item.name not in selected:
                    continue
                name = selected[item.name]
                if not item.isfile() or name in files:
                    raise ValueError(f"Invalid Node archive member {name}")
                files[name] = tar.extractfile(item).read()
    if files.keys() != set(selected.values()):
        raise ValueError("Missing Node-API header or notice")
    destination.mkdir()
    for name, data in files.items():
        with (destination / name).open("xb") as output:
            output.write(data)


def revision(folder, expected):
    current = subprocess.check_output(
        ["git", "--no-optional-locks", "-C", folder, "rev-parse", "HEAD"], text=True
    ).strip()
    if current != expected:
        raise ValueError(f"Expected {expected} at {folder}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chromium", type=Path)
    parser.add_argument("node_source", type=Path)
    options = parser.parse_args()
    root = options.chromium.resolve(strict=True)
    revision(root, CHROMIUM)
    revision(root / "third_party/pdfium", PDFIUM)
    out = root / "out/AuxPdf"
    if out.exists() or out.is_symlink():
        raise FileExistsError("Use an independent checkout with no out/AuxPdf")
    out.mkdir(parents=True)
    include = out / "node-api"
    headers(options.node_source, include)
    directory = json.dumps(str(include), ensure_ascii=False).replace("$", "\\$")
    with (out / "args.gn").open("x") as args:
        args.write(ARGS + f"aux_pdf_node_headers = {directory}\n")
    print(f"Prepared PDF inputs at {out}")


if __name__ == "__main__":
    main()
