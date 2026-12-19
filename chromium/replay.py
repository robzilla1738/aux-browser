#!/usr/bin/env python3
"""Verify a Chromium delta or apply it to a fresh, pinned source checkout."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
DEVTOOLS = "third_party/devtools-frontend/src/"
ROOTS = {"base": "", "devtools": DEVTOOLS}
ZERO = "0" * 40
INDEX = re.compile(rb"^index ([a-f0-9]{40})\.\.([a-f0-9]{40})(?: (100644|100755))?$", re.M)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def blob(data):
    header = f"blob {len(data)}\0".encode()
    return hashlib.sha1(header + data).hexdigest()


def unique_keys(items):
    result = {}
    for key, value in items:
        require(key not in result, f"Duplicate manifest key {key}")
        result[key] = value
    return result


def local_path(path):
    require(re.fullmatch(r"[A-Za-z0-9./_+@-]+", path), f"Invalid path {path!r}")
    require(all(part.lower() not in ("", ".", "..", ".git") for part in path.split("/")),
            f"Invalid path {path!r}")
    return path.removeprefix(DEVTOOLS)


def checked_path(root, name):
    target = root / name
    require(target.resolve() == target, f"Link in path {name}")
    return target


def git_command(directory, *args):
    return ["git", "--no-optional-locks", "-C", str(directory), *args]


def git_env():
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    return dict(env, GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0")


def git(directory, *args, data=b""):
    env = git_env()
    env["GIT_CEILING_DIRECTORIES"] = str(Path(directory).resolve().parent)
    return subprocess.check_output(git_command(directory, *args), input=data, env=env)


def installed_pin(source, pins, version):
    """Check product and dependency metadata using the exact upstream commits."""
    upstream = git(source, "show", pins["base"] + ":chrome/VERSION").decode()
    fields = dict(line.split("=", 1) for line in upstream.splitlines() if "=" in line)
    actual = ".".join(fields[key] for key in ("MAJOR", "MINOR", "BUILD", "PATCH"))
    require(actual == version, "Chromium version does not match its commit")
    deps = git(source, "show", pins["base"] + ":DEPS").decode()
    match = re.search(r"'devtools_frontend_revision': '([a-f0-9]{40})'", deps)
    require(match and match[1] == pins["devtools"], "DevTools revision differs from DEPS")
    for key, folder in ROOTS.items():
        name = "devtools" if folder else "chromium"
        license_file = HERE / "licenses" / f"{name}.txt"
        upstream = git(checked_path(source, folder), "show", pins[key] + ":LICENSE")
        require(upstream == license_file.read_bytes(), f"Upstream license differs for {name}")


def patch_info(name, patch, deleted):
    path = local_path(name)
    head = f"diff --git a/{path} b/{path}\n".encode()
    require(patch.startswith(head) and b"\ndiff --git " not in patch,
            f"Expected exactly one diff for {name}")
    index = INDEX.search(patch)
    require(index and index.start() < len(head) + 30, f"Missing full index for {name}")
    old, new, mode = index.groups()
    if deleted:
        match = re.fullmatch(rb"deleted file mode (100644|100755)\n",
                             patch[len(head):index.start()])
        require(match and not mode, f"Invalid deletion for {name}")
        mode = match[1]
    else:
        require(index.start() == len(head) and mode, f"Invalid modification for {name}")
    require(old.decode() != ZERO and (new.decode() == ZERO) == deleted,
            f"Inconsistent patch type for {name}")
    return old.decode(), new.decode(), mode == b"100755"


class Delta:
    def __init__(self, folder):
        self.folder = folder.resolve()
        manifest_file = checked_path(self.folder, "manifest.json")
        spec = json.loads(manifest_file.read_text(), object_pairs_hook=unique_keys)
        pins = json.loads((HERE / "base.json").read_text(), object_pairs_hook=unique_keys)
        self.version = pins["chromium"]
        self.pins = {key: pins[key] for key in ROOTS}
        for key, pin in self.pins.items():
            require(re.fullmatch("[0-9a-f]{40}", pin) and spec[key] == pin,
                    f"Wrong upstream revision for {key}")
        self.files = spec["files"]
        self.deleted = set(spec["deleted"])
        require(not self.deleted.intersection(self.files) and len(self.deleted) == len(spec["deleted"]),
                "Invalid deletion list")
        self.paths = set(self.files) | self.deleted
        normalized = {path.lower() for path in self.paths}
        require(len(normalized) == len(self.paths), "Conflicting paths")
        for name in normalized:
            require(all(str(parent) not in normalized for parent in Path(name).parents),
                    f"File blocks directory at {name}")
        self.patches = {}
        self.info = {}
        expected = {"manifest.json"}
        for path, checksum in spec["patches"].items():
            local_path(path)
            require(path in self.paths, f"Unknown patch target {path}")
            entry = f"patches/{path}.patch"
            expected.add(entry)
            patch = checked_path(self.folder, entry).read_bytes()
            require(digest(patch) == checksum, f"Changed patch {path}")
            self.patches[path] = patch
            self.info[path] = patch_info(path, patch, path in self.deleted)
        require(self.deleted.issubset(self.patches), "Missing deletion patch")
        self.added = self.paths - self.patches.keys()
        for name, checksum in self.files.items():
            local_path(name)
            require(re.fullmatch("[0-9a-f]{64}", checksum), f"Invalid file digest {name}")
            if name in self.added:
                expected.add("overlay/" + name)
                self.overlay(name)
        actual = set()
        for path in self.folder.rglob("*"):
            require(not path.is_symlink(), f"Unexpected link {path}")
            if not path.is_dir():
                actual.add(path.relative_to(self.folder).as_posix())
        require(expected == actual, f"Unexpected or missing inputs {sorted(expected ^ actual)[:5]}")
        for prefix in ROOTS.values():
            names = self.group(prefix)
            if names:
                stats = git(HERE, "apply", "--no-index", "--whitespace=nowarn", "--numstat", "-z", "--binary", "-",
                            data=self.combined(names))
                targets = [line.split(b"\t", 2)[2].decode() for line in stats.split(b"\0") if line]
                require(targets == [local_path(name) for name in names], "Patch path mismatch")

    def overlay(self, name):
        data = checked_path(self.folder, "overlay/" + name).read_bytes()
        require(digest(data) == self.files[name], f"Changed source {name}")
        return data

    def group(self, prefix):
        return sorted(p for p in self.patches if p.startswith(DEVTOOLS) == bool(prefix))

    def combined(self, names):
        return b"".join(self.patches[name] for name in names)

    def materialize(self, source, scratch):
        """Read pinned objects only. Never use the source index or working files."""
        installed_pin(source, self.pins, self.version)
        scratch.mkdir()
        for key, prefix in ROOTS.items():
            root = checked_path(source, prefix)
            (scratch / prefix).mkdir(parents=True, exist_ok=True)
            command = git_command(root, "cat-file", "--batch")
            with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  env=git_env()) as reader:
                for name in sorted(self.added):
                    if name.startswith(DEVTOOLS) != bool(prefix):
                        continue
                    request = f"{self.pins[key]}:{local_path(name)}".encode()
                    reader.stdin.write(request + b"\n")
                    reader.stdin.flush()
                    require(reader.stdout.readline() == request + b" missing\n",
                            f"Overlay conflicts with pinned tree at {name}")
                for name in self.group(prefix):
                    expected, _, executable = self.info[name]
                    reader.stdin.write(f"{self.pins[key]}:{local_path(name)}\n".encode())
                    reader.stdin.flush()
                    header = reader.stdout.readline().split()
                    require(len(header) == 3 and header[:2] == [expected.encode(), b"blob"],
                            f"Missing or incorrect pinned object for {name}")
                    data = reader.stdout.read(int(header[2]))
                    require(reader.stdout.read(1) == b"\n" and blob(data) == expected,
                            f"Invalid object for {name}")
                    path = checked_path(scratch, name)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open("xb") as output:
                        output.write(data)
                    if executable:
                        path.chmod(0o755)
                reader.stdin.close()
                require(reader.wait() == 0, f"Git could not read {key}")

    def apply(self, target, scratch=False):
        if not scratch:
            installed_pin(target, self.pins, self.version)
            for key, prefix in ROOTS.items():
                root = checked_path(target, prefix)
                head = git(root, "show", "-s", "--format=%H", "HEAD").decode().strip()
                require(head == self.pins[key], f"Expected pinned {key} checkout")
        for name in sorted(self.paths):
            path = checked_path(target, name)
            if name in self.added:
                require(not path.exists(), f"Existing overlay path {name}")
                for parent in path.parents:
                    if parent == target:
                        break
                    require(not parent.exists() or parent.is_dir(), f"Blocked overlay path {name}")
            else:
                old, _, executable = self.info[name]
                require(path.is_file() and blob(path.read_bytes()) == old,
                        f"Local changes or wrong base at {name}")
                require(bool(path.stat().st_mode & 0o100) == executable, f"Wrong file mode {name}")
        options = ["apply", "--no-index", "--whitespace=nowarn", "--binary"]
        for prefix in ROOTS.values():
            names = self.group(prefix)
            if names:
                git(target / prefix, *options, "--check", "-", data=self.combined(names))
        for prefix in ROOTS.values():
            names = self.group(prefix)
            if scratch:
                # A projection keeps the upstream inputs of deletion-only checks.
                names = [name for name in names if name not in self.deleted]
            if names:
                git(target / prefix, *options, "-", data=self.combined(names))
        for name in sorted(self.added):
            path = checked_path(target, name)
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as output:
                output.write(self.overlay(name))
        for name, checksum in self.files.items():
            data = checked_path(target, name).read_bytes()
            require(digest(data) == checksum, f"Result digest mismatch at {name}")
            if name in self.info:
                require(blob(data) == self.info[name][1], f"Result object mismatch at {name}")
        if not scratch:
            for name in self.deleted:
                require(not (target / name).exists(), f"Deletion failed at {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tree", type=Path, default=HERE / "tree")
    modes = parser.add_subparsers(dest="mode", required=True)
    verify = modes.add_parser("verify", help="Check inputs, optionally replay pinned blobs offline")
    verify.add_argument("--source", type=Path, help="Chromium src with both Git object stores")
    verify.add_argument("--scratch", type=Path, help="New directory for touched source files")
    apply = modes.add_parser("apply", help="Apply to an independent fresh source checkout")
    apply.add_argument("target", type=Path)
    args = parser.parse_args()
    delta = Delta(args.tree)
    print(f"Verified {len(delta.added)} sources and {len(delta.patches)} patches")
    if args.mode == "apply":
        delta.apply(args.target.resolve())
    elif args.source and args.scratch:
        source = args.source.resolve()
        scratch = args.scratch.resolve()
        require(not scratch.is_relative_to(source), "Scratch must be outside the source")
        delta.materialize(source, scratch)
        delta.apply(scratch, scratch=True)
    elif args.source or args.scratch:
        parser.error("Pass both --source and --scratch")
    else:
        return
    print(f"Matched {len(delta.files)} result digests and checked {len(delta.deleted)} deletions")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        sys.exit(f"Replay failed. {error}")
