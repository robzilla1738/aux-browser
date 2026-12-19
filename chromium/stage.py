#!/usr/bin/env python3
"""Write new contents of Chromium files into the delta in `tree`.

A file the pinned revision doesn't have becomes an overlay. A file it has becomes a
`git diff --binary --full-index` patch against its pinned blob, or leaves the delta when
the new contents equal that blob. The manifest's digests follow, and the result is
verified like any other delta. Pinned blobs are read from Git objects only, so any
checkout or clone that has the pinned commits works as `--source`. Overlays that are
already in the delta can be rewritten without one.
"""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from replay import DEVTOOLS, HERE, ROOTS, Delta, checked_path, digest, git, git_env, local_path, require


def pinned(source, pins, name):
    """Mode and bytes of `name` at its pinned commit, or None when the pin lacks it."""
    key = "devtools" if name.startswith(DEVTOOLS) else "base"
    root = checked_path(source, ROOTS[key])
    listing = git(root, "ls-tree", "-z", pins[key], "--", local_path(name)).rstrip(b"\0")
    if not listing:
        return None
    mode, kind, _ = listing.split(b"\t", 1)[0].split()
    require(kind == b"blob" and mode in (b"100644", b"100755"), f"Not a regular file upstream: {name}")
    return mode.decode(), git(root, "show", f"{pins[key]}:{local_path(name)}")


def full_index_diff(name, mode, old, new):
    """The patch chromium/tree stores: one file, its full blob ids and binary data."""
    path = local_path(name)
    with tempfile.TemporaryDirectory(prefix="aux-stage-") as work:
        command = ["git", "-c", "core.autocrlf=false", "-c", "diff.algorithm=myers", "-c", "diff.noprefix=false",
                   "-c", "diff.mnemonicPrefix=false", "-c", "diff.renames=false", "-C", work]
        env = git_env()
        subprocess.run([*command, "init", "-q"], check=True, env=env)
        target = Path(work, path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(old)
        target.chmod(0o755 if mode == "100755" else 0o644)
        subprocess.run([*command, "add", "--", path], check=True, env=env)
        target.write_bytes(new)
        return subprocess.run([*command, "diff", "--no-ext-diff", "--no-color", "--binary", "--full-index", "--", path],
                              check=True, capture_output=True, env=env).stdout


def stage(files, source=None, tree=HERE / "tree"):
    """Write `files` ({Chromium path: bytes}) into the delta and return the paths that changed."""
    tree = Path(tree).resolve()
    delta = Delta(tree)
    manifest_file = tree / "manifest.json"
    manifest = json.loads(manifest_file.read_text())
    changed = []
    for name, data in sorted(files.items()):
        local_path(name)
        require(name not in delta.deleted, f"The delta deletes {name}")
        if name in delta.added:
            upstream = None
        else:
            require(source is not None, f"Pass --source to write {name}")
            upstream = pinned(Path(source).resolve(), delta.pins, name)
        if upstream is None:
            target = checked_path(tree, "overlay/" + name)
            if target.is_file() and target.read_bytes() == data:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            manifest["files"][name] = digest(data)
        else:
            mode, old = upstream
            patch_file = checked_path(tree, f"patches/{name}.patch")
            if data == old:
                if name not in manifest["files"]:
                    continue
                patch_file.unlink()
                del manifest["files"][name], manifest["patches"][name]
            else:
                if manifest["files"].get(name) == digest(data):
                    continue
                patch = full_index_diff(name, mode, old, data)
                patch_file.parent.mkdir(parents=True, exist_ok=True)
                patch_file.write_bytes(patch)
                manifest["files"][name] = digest(data)
                manifest["patches"][name] = digest(patch)
        changed.append(name)
    manifest_file.write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n")
    Delta(tree)
    return changed


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", type=Path, help="Chromium src with the pinned Git objects")
    parser.add_argument("--tree", type=Path, default=HERE / "tree")
    parser.add_argument("folder", type=Path, help="Files laid out by their Chromium path")
    args = parser.parse_args()
    folder = args.folder.resolve()
    files = {path.relative_to(folder).as_posix(): path.read_bytes()
             for path in sorted(folder.rglob("*")) if path.is_file()}
    require(files, f"No files in {folder}")
    changed = stage(files, args.source, args.tree)
    print(f"Staged {len(changed)} of {len(files)} files" + "".join(f"\n  {name}" for name in changed))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"Stage failed. {error}")
