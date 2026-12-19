"""Offline checks that only a development link compiles the daemon as a development build."""
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import link


class DevelopmentLink(unittest.TestCase):
    def commands(self, development):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tables = {}
            for name in ("worker-host", "memory-helper"):
                tables[name] = root / f"{name}.inc"
                tables[name].write_text("")
            output = root / "out"
            output.mkdir()
            objects = link.prepare_host(link.read(link.RECIPE), "/sdk", root / "libraries", tables, "ABCDE12345",
                                        output, development)
            swift = link.swift_command("/sdk", output, output / "Aux Daemon", ["a.swift"], development)
            return [[str(part) for part in command] for command in objects.values()], [str(part) for part in swift]

    def test_release_is_the_default_and_carries_no_development_define(self):
        objects, swift = self.commands(False)
        self.assertFalse(any("AUX_DEVELOPMENT_BUILD" in part for command in [*objects, swift] for part in command))
        self.assertEqual(swift[:6], ["xcrun", "swiftc", "-sdk", "/sdk", "-module-cache-path", swift[5]])
        self.assertEqual(swift[6], "-o")

    def test_development_defines_the_build_in_every_object_and_the_swift_link(self):
        objects, swift = self.commands(True)
        self.assertTrue(objects)
        for command in objects:
            self.assertEqual(command.count("-DAUX_DEVELOPMENT_BUILD=1"), 1)
            self.assertLess(command.index("-DAUX_DEVELOPMENT_BUILD=1"), command.index("-c"))
        self.assertEqual(swift[swift.index("-D") + 1], "AUX_DEVELOPMENT_BUILD")


if __name__ == "__main__":
    unittest.main()
