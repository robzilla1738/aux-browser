#!/usr/bin/env python3
"""Fast UI loop on top of a finished scripts/mac/build.py output.

    python3 scripts/ui-dev.py build --base OUT --chromium SRC [--web] [--output NEW]
        recompile the browser in SRC and assemble a new unsigned app next to OUT (OUT-ui-1, OUT-ui-2, ...).
        Every other step's output is OUT's; --web also rebuilds the daemon and extension pages.
    python3 scripts/ui-dev.py launch NEW [--tweaks k=v,...] [--log FILE] [--home DIR]
        open NEW through scripts/aux.mjs with UI DevTools on
    python3 scripts/ui-dev.py tweaks
        list the layout values --tweaks can override without a rebuild

Development builds open beside an installed Aux, in a home of their own; see scripts/mac/README.md.
UI DevTools shows the native view tree live: open the printed devtools:// URL in another Chromium-based browser.
Extension pages (Settings, chats) use ordinary DevTools: right-click, Inspect.
"""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "scripts/mac/build.py"
LAUNCH = ROOT / "scripts/aux.mjs"
DEVTOOLS_PORT = 9223
# Step outputs of the base build that a UI build reuses as they are.
REUSED = ("downloads", "reference", "tables", "libraries", "daemon", "helpers", "node-pty", "updater")
# Keys read by aux::frame_metrics::Tweak in a development build, with their standard values.
TWEAKS = {
    "gutter": "6, around the page card and the sidebar edge",
    "row-height": "34, standard sidebar rows",
    "row-radius": "10 (Capsule 100)",
    "row-text-inset": "8 (Capsule 13)",
    "control-radius": "8 (Capsule 100), fields and inner pills",
    "popover-radius": "12 (Capsule 22)",
    "tile-radius": "10 (Capsule 100), pin tiles",
    "card-radius": "window corner less the gutter, the page card",
    "tab-height": "32, a tab across the top (with strip-pad and 1, the strip's 38)",
    "strip-pad": "5, above the tabs across the top",
    "tab-radius": "10, a top tab's upper corners, its hover fill and the pinned tray",
    "tab-foot-radius": "12, where the selected top tab meets the toolbar",
    "pinned-pitch": "30, from one pinned top tab to the next",
    "toolbar-pad": "4, above and below the toolbar's controls",
    "address-top-gap": "4, around the sidebar's address field at the top: up to the navigation buttons and down to the pins",
}


def tweak_switch(text):
    """The --aux-ui-tweaks switch for `k=v,...`, refusing keys the browser does not read."""
    pairs = [part.split("=", 1) for part in text.split(",")]
    for pair in pairs:
        if len(pair) != 2 or pair[0] not in TWEAKS or not re.fullmatch(r"-?\d+", pair[1]):
            raise SystemExit(f"Not a layout tweak: {'='.join(pair)}. See: ui-dev.py tweaks")
    return f"--aux-ui-tweaks={text}"


def next_output(base):
    taken = [int(m[1]) for p in base.parent.iterdir() if (m := re.fullmatch(re.escape(base.name) + r"-ui-(\d+)", p.name))]
    return base.parent / f"{base.name}-ui-{max(taken, default=0) + 1}"


def stage(base, output, web):
    """A fresh output whose reused steps point at the base build's."""
    missing = [name for name in REUSED + (() if web else ("web",)) if not (base / name).is_dir()]
    if not (base / "receipt.json").is_file() or missing:
        raise SystemExit(f"{base} is not a finished scripts/mac/build.py output (missing {', '.join(missing) or 'receipt.json'})")
    output.mkdir(mode=0o700)
    for name in REUSED + (() if web else ("web",)):
        (output / name).symlink_to(base / name, target_is_directory=True)


def build(args):
    base = args.base.resolve(strict=True)
    output = (args.output or next_output(base)).resolve()
    stage(base, output, args.web)
    common = ["--chromium", str(args.chromium), "--downloads", str(base / "downloads"), "--jobs", str(args.jobs)]
    # The browser compiles incrementally in the dedicated checkout; the base's reference supplies its update settings.
    steps = [[str(BUILD), "browser", "--output", str(base), *common]]
    if args.web:
        steps.append([str(BUILD), "web", "--output", str(output), *common])
    steps.append([str(BUILD), "assemble", "--output", str(output), *common])
    for step in steps:
        subprocess.run([sys.executable, "-IB", *step], cwd=ROOT, check=True)
    print(f"UI build: {output}\nOpen it: python3 scripts/ui-dev.py launch {output}")


def launch(args):
    switches = [f"--enable-ui-devtools={DEVTOOLS_PORT}"]
    if args.tweaks:
        switches.append(tweak_switch(args.tweaks))
    if args.log:
        switches += ["--enable-logging", f"--log-file={args.log.resolve()}"]
    print(f"UI DevTools: devtools://devtools/bundled/devtools_app.html?uiDevTools=true&ws=127.0.0.1:{DEVTOOLS_PORT}/0", flush=True)
    home = ["--home", str(args.home.resolve())] if args.home else []
    command = ["node", str(LAUNCH), "--build", str(args.output), *home, "--", *switches]
    # aux.mjs owns the browser's process group and stops it on Control-C.
    os.execvp(command[0], command)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    making = commands.add_parser("build")
    making.add_argument("--base", type=Path, required=True, help="A finished scripts/mac/build.py output")
    making.add_argument("--chromium", type=Path, required=True, help="The dedicated Chromium src the base was built in")
    making.add_argument("--output", type=Path, help="Folder for this UI build (default: next to --base)")
    making.add_argument("--web", action="store_true", help="Also rebuild the daemon and extension pages")
    making.add_argument("--jobs", type=int, default=os.cpu_count())
    opening = commands.add_parser("launch")
    opening.add_argument("output", type=Path)
    opening.add_argument("--tweaks", help="Layout overrides, e.g. gutter=8,row-height=30")
    opening.add_argument("--log", type=Path, help="Write the browser log to this file")
    opening.add_argument("--home", type=Path, help="A private folder kept as the build's home (default: a temporary one)")
    commands.add_parser("tweaks")
    args = parser.parse_args()
    if args.command == "tweaks":
        width = max(map(len, TWEAKS))
        print("\n".join(f"{key:<{width}}  {value}" for key, value in TWEAKS.items()))
    else:
        {"build": build, "launch": launch}[args.command](args)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
