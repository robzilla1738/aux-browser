"""Hold the browser's and daemon's development-build constants to the scripts' port table."""
import json
from pathlib import Path
import re
import unittest

HERE = Path(__file__).resolve().parent
PORTS = json.loads((HERE.parent / "scripts/lib/aux-ports.json").read_text())
HEADER = (HERE / "tree/overlay/chrome/browser/aux/aux_development_build.h").read_text()


def constants(branch):
    """{name: port} declared in one branch of the header's OFFICIAL_BUILD switch."""
    official, development = re.search(
        r"#if defined\(OFFICIAL_BUILD\) && !defined\(AUX_DEVELOPMENT_IDENTITY\)\n(.*?)#else\n(.*?)#endif", HEADER, re.S).groups()
    text = official if branch == "release" else development
    return {name: int(value) for name, value in
            re.findall(r"inline constexpr uint16_t (\w+) = (\d+);", text)}


class DevelopmentBuildTests(unittest.TestCase):
    def test_each_build_serves_on_the_ports_the_scripts_expect(self):
        for branch in ("release", "development"):
            with self.subTest(branch):
                self.assertEqual(constants(branch), {"kDaemonPort": PORTS[branch]["daemon"],
                                                     "kBrowserCdpPort": PORTS[branch]["browserCdp"]})

    def test_the_two_builds_share_no_port(self):
        self.assertFalse(set(PORTS["release"].values()) & set(PORTS["development"].values()))

    def test_no_aux_source_names_a_port_of_its_own(self):
        # Every daemon and DevTools port comes from aux_development_build.h.
        tree = HERE / "tree"
        allowed = {"overlay/chrome/browser/aux/aux_development_build.h",
                   "overlay/chrome/browser/aux/aux_development_build_unittest.cc",
                   # Self-contained probes and tests that name their own authority.
                   "overlay/chrome/browser/aux/auth_probe.cc",
                   "overlay/chrome/browser/aux/auth_scheme_probe.cc",
                   "overlay/chrome/browser/aux/aux_native_feed_event_router_unittest.cc",
                   "patches/content/browser/devtools/protocol/target_handler.cc.patch"}
        sources = {".h", ".cc", ".mm", ".swift", ".gn", ".patch"}
        found = {path.relative_to(tree).as_posix() for path in tree.rglob("*")
                 if path.suffix in sources and path.stat().st_size < 1 << 20
                 and re.search(rb"\b(21520|45203|21620|45303)\b", path.read_bytes())}
        self.assertEqual(found - allowed, set())
        identity = {path.name for path in (HERE / "identity").rglob("*.in")
                    if re.search(r"\b(21520|45203)\b", path.read_text())}
        self.assertEqual(identity, set())

    def test_a_benchmark_build_never_takes_the_release_identity(self):
        # It is official in every way but identity, so a switch on OFFICIAL_BUILD alone would give it the account's home.
        # The files named here only turn off development tools.
        tools = {"migrator.cc", "migrator_probe.cc", "aux_frame_metrics.h", "aux_frame_metrics.mm", "aux_update_toast.mm"}
        sources = [path for folder in ("identity", "tree/overlay/chrome", "tree/overlay/components")
                   for path in (HERE / folder).rglob("*") if path.suffix in {".h", ".cc", ".mm", ".in"}]
        found = {path.name for path in sources if path.name not in tools
                 for line in path.read_text(errors="replace").splitlines()
                 if re.match(r"#\s*(el)?if.*OFFICIAL_BUILD", line) and "AUX_DEVELOPMENT_IDENTITY" not in line}
        self.assertEqual(found, set())


if __name__ == "__main__":
    unittest.main()
