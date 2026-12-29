#!/usr/bin/env python3
"""Compile the native tab commands and visibility decisions with an in-memory tab model.

Run python3 chromium/tests/tab-navigation-smoke.py <patched Chromium src> after
replay.py verify --source ... --scratch ... using the scratch directory as src.
"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile


def section(source, start, stop):
    at = source.index(start)
    return source[at:source.index(stop, at)]


def function(source, signature):
    return section(source, signature, "\n}") + "\n}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("src", type=Path)
    src = parser.parse_args().src.resolve()
    ui = src / "chrome/browser/ui"
    frame = ui / "views/frame"
    tabs = ui / "views/tabs"
    drop = (frame / "aux_strip_split_drop.h").read_text()
    controller = (frame / "aux_organization_window_controller.cc").read_text()
    drag = (tabs / "dragging/tab_drag_controller.cc").read_text()
    model = (ui / "tabs/tab_strip_model.cc").read_text()
    split = (frame / "aux_split_commands.cc").read_text()
    cases = {
        "commands": "\n".join([
            function(model, "std::vector<tabs::TabHandle> TabStripModel::GetTabsClosedByCommand("),
            function(controller, "std::optional<int64_t> AuxOrganizationWindowController::OpenBookmarkNodeId("),
            function(drag, "bool TabDragController::HasAuxSplitTarget()"),
            function(split, "bool CycleNativeSplitPane("),
        ]),
        "target": section(drop, "bool HasTarget()", "\n"),
        "release": section((tabs / "tab_strip.cc").read_text(),
                           "released_ = reason ==", "drag_controller_->EndDrag(reason)"),
        "visibility": section((frame / "aux_strip_organization.cc").read_text(),
                              "hidden[i] = !window->ShowsInStrip", "\n    }"),
        "switcher": section((frame / "aux_tab_switcher.cc").read_text(),
                            "if (scoped && tab != strip->GetActiveTab()", "target = &result.targets.emplace_back();"),
    }
    with tempfile.TemporaryDirectory(prefix="aux-tab-navigation-") as work:
        for name, body in cases.items():
            (Path(work) / f"{name}.inc").write_text(body + "\n")
        binary = Path(work) / "run"
        subprocess.run([os.environ.get("CXX", "clang++"), "-std=c++20", "-I", work, "-I", src,
                        Path(__file__).resolve().with_suffix(".cc"),
                        src / "components/split_tabs/split_pane_tree.cc", "-o", binary],
                       cwd=work, check=True)
        subprocess.run([binary], check=True, timeout=15)


if __name__ == "__main__":
    main()
