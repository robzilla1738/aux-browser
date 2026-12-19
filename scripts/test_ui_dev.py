"""UI builds reuse a finished build's steps, and tweaks name only what the browser reads."""
import importlib.util
from pathlib import Path
import re
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ui_dev", Path(__file__).with_name("ui-dev.py"))
ui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ui)


class UiBuild(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name).resolve() / "out"
        for name in (*ui.REUSED, "web"):
            (self.base / name).mkdir(parents=True)
        (self.base / "receipt.json").write_text("{}")

    def build(self, web=False):
        args = SimpleNamespace(base=self.base, chromium=Path("/src"), output=None, web=web, jobs=2)
        with patch.object(ui.subprocess, "run") as run, patch("builtins.print"):
            ui.build(args)
        return [call.args[0] for call in run.call_args_list]

    def test_reuses_the_base_and_assembles_next_to_it(self):
        commands = self.build()
        output = self.base.parent / "out-ui-1"
        self.assertEqual([command[3] for command in commands], ["browser", "assemble"])
        self.assertEqual(commands[0][commands[0].index("--output") + 1], str(self.base))
        self.assertEqual(commands[1][commands[1].index("--output") + 1], str(output))
        for command in commands:
            self.assertEqual(command[command.index("--downloads") + 1], str(self.base / "downloads"))
        for name in (*ui.REUSED, "web"):
            self.assertEqual((output / name).resolve(), self.base / name)
        self.assertFalse((output / "Aux.app").exists())
        self.assertEqual(ui.next_output(self.base).name, "out-ui-2")

    def test_web_rebuilds_pages_into_the_new_output(self):
        commands = self.build(web=True)
        self.assertEqual([command[3] for command in commands], ["browser", "web", "assemble"])
        self.assertEqual(commands[1][commands[1].index("--output") + 1], str(self.base.parent / "out-ui-1"))
        self.assertFalse((self.base.parent / "out-ui-1/web").exists())

    def test_refuses_an_unfinished_base(self):
        (self.base / "receipt.json").unlink()
        with self.assertRaisesRegex(SystemExit, "not a finished"):
            self.build()


class Tweaks(unittest.TestCase):
    def test_keys_are_the_ones_the_browser_reads(self):
        tree = Path(__file__).resolve().parents[1] / "chromium/tree"
        read = set()
        for path in tree.rglob("*"):
            if path.is_file() and path.suffix in (".cc", ".mm", ".h", ".patch"):
                read |= set(re.findall(r'\bTweak\("([a-z-]+)"', path.read_text(errors="ignore")))
        self.assertEqual(set(ui.TWEAKS), read)

    def test_switch_accepts_only_known_integer_values(self):
        self.assertEqual(ui.tweak_switch("gutter=8,row-height=30"), "--aux-ui-tweaks=gutter=8,row-height=30")
        for bad in ("gutter", "gutter=x", "unknown=1", "gutter=8,,row-height=1", "gutter=8;row-height=1"):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                ui.tweak_switch(bad)


if __name__ == "__main__":
    unittest.main()
