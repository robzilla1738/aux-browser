"""Stage the pinned publisher framework for the Chromium link."""
import argparse
import hashlib
import os
from pathlib import Path, PurePosixPath
import sys
import tarfile

VERSION = "2.10.0"
ARCHIVE_SHA256 = "c2bf58aa8387266ac179357b1415d6f2635f044da8be41042af32425dae6da0c"
FRAMEWORK = "Sparkle.framework"


def prepare(archive_path, target):
    with archive_path.open("rb") as data:
        if hashlib.file_digest(data, "sha256").hexdigest() != ARCHIVE_SHA256:
            raise ValueError(f"Expected the Sparkle {VERSION} publisher archive")
        data.seek(0)
        with tarfile.open(fileobj=data, mode="r:xz") as archive:
            selected = [member for member in archive.getmembers()
                        if PurePosixPath(member.name).parts[0:1] in ((FRAMEWORK,), ("LICENSE",))]
            names = {str(PurePosixPath(member.name)) for member in selected}
            for name in ("LICENSE", f"{FRAMEWORK}/Versions/B/Sparkle", f"{FRAMEWORK}/Versions/Current"):
                if name not in names:
                    raise ValueError(f"Missing publisher input {name}")
            target.mkdir(mode=0o755)
            archive.extractall(target, members=selected, filter="data")
    (target / "VERSION").write_text(f"{VERSION}\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("chromium", type=Path, help="Synced, dedicated Chromium src")
    args = parser.parse_args()
    src = args.chromium.resolve(strict=True)
    parent = src / "third_party"
    if not (src / "DEPS").is_file() or not (src / "chrome").is_dir() or parent.resolve() != parent:
        raise ValueError("Expected a dedicated Chromium source checkout")
    target = parent / "aux_sparkle"
    if os.path.lexists(target):
        raise ValueError(f"Choose a checkout with no existing {target.name} directory")
    prepare(args.archive, target)
    print(f"Prepared Sparkle {VERSION} in {target}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, tarfile.TarError) as error:
        sys.exit(str(error))
