"""Exercise every host and product entry without invoking a linker."""

import importlib.util
import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parent / "tree/overlay/build/toolchain/apple"
SPEC = importlib.util.spec_from_file_location("policy", ROOT / "aux_host_link_filter.py")
policy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(policy)
OUT = ROOT.parents[2] / "out"
UNSIGNED = "-Wl,-no_adhoc_codesign"


def read(name):
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


class LinkPolicyTests(unittest.TestCase):
    def test_every_output(self):
        hosts = read("host-output-allowlist.json")
        macros = read("host-proc-macro-allowlist.json")
        products = read("excluded-product-outputs.json")
        self.assertTrue(hosts and macros and products)
        for build in ["AuxBench", "AuxFast", "AuxRelease", "AuxPgoInstr"]:
            cwd = OUT / build
            for entry in hosts + macros:
                output = entry["output"]
                with self.subTest(build=build, host=output):
                    command = ["clang", "input.o", UNSIGNED, "-o", output]
                    actual = policy.filter_arguments(tuple(command), cwd)
                    self.assertEqual(actual, ["clang", "input.o", "-o", output])
            for output in products:
                with self.subTest(build=build, product=output):
                    command = ["clang", UNSIGNED, "input.o", "-o", output]
                    self.assertEqual(policy.filter_arguments(tuple(command), cwd), command)
            for entry in macros:
                flags = policy.filter_rust_link_flags(entry["output"], ["-lm", UNSIGNED], cwd)
                self.assertEqual(flags, ["-lm"])

    def test_invalid_arguments(self):
        name = read("host-output-allowlist.json")[0]["output"]
        valid = [UNSIGNED, "-o", name]
        for command in [
            ["-o", name], [UNSIGNED], [UNSIGNED, "-o"], valid + ["-o", name],
            valid + [UNSIGNED], valid + ["-Wl,-adhoc_codesign"],
            [UNSIGNED, "-o", "unlisted"], [UNSIGNED, "-o", "../" + name],
        ]:
            with self.assertRaises(ValueError):
                policy.filter_arguments(command, OUT / "AuxFast")
        with self.assertRaises(ValueError):
            policy.filter_arguments(valid, OUT / "Unknown")
        with self.assertRaises(ValueError):
            policy.filter_rust_link_flags(
                "clang_arm64_for_rust_host_build_tools/unknown.dylib", [UNSIGNED], OUT / "AuxFast"
            )

    def test_rust_target_flags_are_unchanged(self):
        flags = ["-lm", UNSIGNED]
        self.assertEqual(policy.filter_rust_link_flags("target.rlib", flags, OUT / "AuxFast"), flags)


if __name__ == "__main__":
    unittest.main()
