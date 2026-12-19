"""Unlock native extensions installed into the Aux task virtual environment."""
import ctypes
import errno
import os
from pathlib import Path
import sys


def prepare(venv: Path) -> int:
    package_root = venv / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages"
    if package_root.resolve() != package_root:
        raise ValueError(f"Expected a local package directory at {package_root}")

    remove = ctypes.CDLL(None, use_errno=True).removexattr
    remove.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int)
    no_follow = 1
    absent = {getattr(errno, "ENOATTR", errno.ENODATA), errno.ENOENT}
    blocked = 0
    for folder, _, names in os.walk(package_root):
        for name in names:
            if name.endswith((".so", ".dylib")):
                file = Path(folder, name)
                if not file.is_symlink() and remove(os.fsencode(file), b"com.apple.quarantine", no_follow):
                    blocked += ctypes.get_errno() not in absent
    return blocked


if __name__ == "__main__":
    blocked = prepare(Path(sys.argv[1]).resolve())
    if blocked:
        print(f"Aux could not remove the macOS quarantine attribute from {blocked} Python extensions.", file=sys.stderr)
