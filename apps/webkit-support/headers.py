"""The browser's WebKit headers, which the bridge and its test hosts compile against. They have one source each:
AuxWebKit.h in the Chromium overlay, and AuxWebKitLoader.h rendered from its identity template for a team. A host
built with OFFICIAL_BUILD checks the bridge's team, as the release browser does; without it, only its identifier."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
BROWSER = "chrome/browser/aux"
API = ROOT / "chromium/tree/overlay" / BROWSER
LOADER = ROOT / "chromium/identity" / BROWSER / "AuxWebKitLoader.h.in"


def loader(team):
    """AuxWebKitLoader.h exactly as the browser built for `team` compiles it."""
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        raise ValueError("Expected a ten-character Apple team identifier")
    return LOADER.read_bytes().replace(b"@SIGNING_TEAM@", team.encode())


def include(directory, team):
    """Write the rendered loader into `directory`; returns the clang include flags for a host."""
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "AuxWebKitLoader.h").write_bytes(loader(team))
    return ["-I", str(directory), "-I", str(API)]
