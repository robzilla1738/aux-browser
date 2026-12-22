"""Keep product links unsigned and let macOS run the reviewed build tools."""

import json
from pathlib import Path, PurePosixPath


_DIRECTORY = Path(__file__).resolve().parent
_OUTPUT = _DIRECTORY.parents[2] / "out"
_UNSIGNED = "-Wl,-no_adhoc_codesign"
_MACROS = "host-proc-macro-allowlist.json"


def _relative(filename):
    path = PurePosixPath(filename)
    if path.is_absolute():
        path = path.relative_to(Path.cwd().resolve())
    if ".." in path.parts:
        raise ValueError("output traversal refused")
    return path.as_posix()


def _outputs(name):
    records = json.loads((_DIRECTORY / name).read_text(encoding="utf-8"))
    if name == "excluded-product-outputs.json":
        return {_relative(item) for item in records}
    return {_relative(item["output"]) for item in records}


def filter_arguments(argv, cwd):
    """Apply the tool policy only to a single explicit, recognized output."""
    directory = Path(cwd).resolve()
    if directory.parent != _OUTPUT or directory.name not in {"AuxBench", "AuxFast", "AuxRelease", "AuxPgoInstr"}:
        raise ValueError("unexpected linker working directory")
    if argv.count("-o") != 1:
        raise ValueError("one explicit output required")
    if argv[-1] == "-o":
        raise ValueError("missing output")

    name = _relative(argv[argv.index("-o") + 1])
    hosts = _outputs("host-output-allowlist.json") | _outputs(_MACROS)
    products = _outputs("excluded-product-outputs.json")
    if not hosts.isdisjoint(products):
        raise ValueError("overlapping output classes")
    if name not in hosts and name not in products:
        raise ValueError("unreviewed link output: " + name)
    if argv.count(_UNSIGNED) != 1:
        raise ValueError("one unsigned baseline flag required")
    for option in argv:
        if "adhoc_codesign" in option and option != _UNSIGNED:
            raise ValueError("conflicting signing flag")

    result = list(argv)
    if name in hosts:
        result.remove(_UNSIGNED)
    return result


def filter_rust_link_flags(output, flags, cwd):
    """Only host procedural macros use the linker's build-tool policy."""
    name = _relative(str(output))
    if not name.startswith("clang_arm64_for_rust_host_build_tools/") or not name.endswith(".dylib"):
        return list(flags)
    if name not in _outputs(_MACROS):
        raise ValueError("unreviewed host macro output")
    command = ["rustc", *flags, "-o", str(output)]
    return filter_arguments(command, cwd)[1:-2]
