"""Bring a dedicated Chromium checkout to the reviewed delta, writing only files whose content changes.

The first run applies the configured delta with chromium/replay.py's checks. Later runs read the state file
left in the checkout, restore files the delta no longer changes from the pinned Git objects and rewrite only
changed results, so an existing build directory stays incremental.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "chromium"))
from replay import DEVTOOLS, ROOTS, Delta, blob, checked_path, git, local_path, require  # noqa: E402
import configure  # noqa: E402
import prepare_sparkle  # noqa: E402

STATE = ".aux-delta.json"
STATE_FORMAT = "aux.chromium-delta-state.v1"
SPARKLE = "third_party/aux_sparkle"


def configured_delta(team, directory):
    """The reviewed delta with the identity-bound sources rendered for `team`, in a new directory."""
    configure.configure(directory, team)
    return Delta(directory)


def root_of(name):
    return "devtools" if name.startswith(DEVTOOLS) else "base"


def head(src, key):
    return git(checked_path(src, ROOTS[key]), "rev-parse", "HEAD").decode().strip()


def require_pinned(src, delta):
    for key, pin in delta.pins.items():
        require(head(src, key) == pin, f"Expected the {key} checkout at {pin}")


def gitlinks(src):
    """Each populated gitlinked dependency must be at the commit Chromium records for it."""
    listing = git(src, "ls-files", "-s", "-z")
    checked, absent = 0, []
    for line in listing.split(b"\0"):
        if not line.startswith(b"160000 "):
            continue
        meta, name = line.split(b"\t", 1)
        path = src / name.decode()
        if not (path / ".git").exists():
            absent.append(name.decode())
            continue
        commit = meta.split()[1].decode()
        require(git(path, "rev-parse", "HEAD").decode().strip() == commit,
                f"Dependency {name.decode()} is not at {commit}. Run gclient sync.")
        checked += 1
    return checked, absent


def upstream(src, delta, name):
    """The pinned blob and executable bit for `name`, or None when the pinned tree has no such file."""
    key = root_of(name)
    root = checked_path(src, ROOTS[key])
    listing = git(root, "ls-tree", "-z", delta.pins[key], "--", local_path(name))
    if not listing:
        return None
    mode, kind, _ = listing.split(b"\t", 1)[0].split()
    require(kind == b"blob", f"Unexpected pinned entry at {name}")
    return git(root, "cat-file", "blob", f"{delta.pins[key]}:{local_path(name)}"), mode == b"100755"


def pristine(src, delta, name):
    """Whether the checkout holds the pinned file at `name`, or no file where the pinned tree has none."""
    path = checked_path(src, name)
    pinned = upstream(src, delta, name)
    if pinned is None:
        return not os.path.lexists(path)
    data, executable = pinned
    return (path.is_file() and not path.is_symlink() and bool(path.stat().st_mode & 0o100) == executable
            and blob(path.read_bytes()) == blob(data))


def write(target, data, executable):
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f".{target.name}.aux-new")
    with temporary.open("xb") as output:
        output.write(data)
    temporary.chmod(0o755 if executable else 0o644)
    os.replace(temporary, target)


def remove(src, target):
    target.unlink()
    for parent in target.parents:
        if parent == src or any(parent.iterdir()):
            break
        parent.rmdir()


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def projection(src, delta, scratch):
    """Every result the delta produces, materialized from the pinned objects outside the checkout."""
    scratch = scratch.resolve()
    delta.materialize(src, scratch)
    delta.apply(scratch, scratch=True)
    return scratch


def read_state(src, delta):
    path = src / STATE
    if not path.exists():
        return None
    state = json.loads(path.read_bytes())
    require(state.get("format") == STATE_FORMAT and state.get("pins") == delta.pins,
            f"{path} records another delta base. Use a fresh checkout.")
    return state


def sync(src, delta, log=print):
    """Apply `delta` to the dedicated checkout `src` and return the number of files written."""
    src = src.resolve(strict=True)
    require_pinned(src, delta)
    state = read_state(src, delta)
    if state is None:
        delta.apply(src)
        changed = len(delta.paths)
    else:
        for name, pin in state["files"].items():
            path = checked_path(src, name)
            require(path.is_file() and file_digest(path) == pin,
                    f"Local change at {name}. Restore the checkout before syncing.")
        for name in state["deleted"]:
            require(not os.path.lexists(src / name), f"Unexpected file {name}")
        with tempfile.TemporaryDirectory(prefix="aux-delta-") as temporary:
            results = projection(src, delta, Path(temporary) / "projection")
            changed = 0
            previous = set(state["files"]) | set(state["deleted"])
            for name in sorted(previous - set(delta.files) - delta.deleted):
                path = checked_path(src, name)
                pinned = upstream(src, delta, name)
                if pinned is None:
                    remove(src, path)
                else:
                    write(path, *pinned)
                changed += 1
            for name, pin in sorted(delta.files.items()):
                path = checked_path(src, name)
                if path.is_file() and file_digest(path) == pin:
                    continue
                if name not in previous:
                    require(pristine(src, delta, name), f"Local changes or wrong base at {name}")
                result = results / name
                write(path, result.read_bytes(), bool(result.stat().st_mode & 0o100))
                changed += 1
            for name in sorted(delta.deleted):
                path = checked_path(src, name)
                if os.path.lexists(path):
                    require(name in previous or pristine(src, delta, name), f"Local changes or wrong base at {name}")
                    remove(src, path)
                    changed += 1
    verify(src, delta)
    record = {"format": STATE_FORMAT, "pins": delta.pins, "files": delta.files, "deleted": sorted(delta.deleted)}
    (src / STATE).write_text(json.dumps(record, indent=2, sort_keys=True) + "\n")
    log(f"Chromium delta in place: {len(delta.files)} sources, {len(delta.deleted)} removals, {changed} written")
    return changed


def verify(src, delta):
    for name, pin in delta.files.items():
        path = checked_path(src, name)
        require(path.is_file() and file_digest(path) == pin, f"Wrong source in Chromium checkout at {name}")
    for name in delta.deleted:
        require(not os.path.lexists(src / name), f"Unexpected upstream file {name}")


def tree(root):
    """Files by digest and executable bit, links by target, directories by name."""
    result = {}
    for path in sorted(root.rglob("*")):
        key = path.relative_to(root).as_posix()
        if path.is_symlink():
            require(not os.path.isabs(path.readlink()), f"Absolute link {key}")
            result[key] = ("link", str(path.readlink()))
        elif path.is_file():
            result[key] = (file_digest(path), bool(path.stat().st_mode & 0o100))
        else:
            result[key] = "directory"
    return result


def sparkle(src, archive):
    """Stage the publisher framework for the link, or check an existing copy against the archive."""
    target = src / SPARKLE
    if not os.path.lexists(target):
        prepare_sparkle.prepare(archive, target)
        return "prepared"
    with tempfile.TemporaryDirectory(prefix="aux-sparkle-") as temporary:
        fresh = Path(temporary) / "sparkle"
        prepare_sparkle.prepare(archive, fresh)
        require(target.resolve() == target and tree(target) == tree(fresh),
                f"{target} differs from the pinned Sparkle archive")
    return "verified"
