#!/usr/bin/env python3
"""Exercise the bookmark inbox scheduler without launching Chromium or a profile.

Run python3 chromium/tests/organization-inbox-smoke.py <patched Chromium src>.
Only the scheduler, routing, group lookups and packet coalescer come from that tree.
The fixture supplies in-memory profiles, a task queue and value containers.
"""
import argparse
import os
from pathlib import Path
import subprocess
from contextlib import nullcontext
import tempfile


def definition(source, signature):
    """Select a namespace-level definition, excluding its forward declaration."""
    start = source.find(signature + " {")
    if start < 0:
        raise SystemExit(f"Definition missing from this source root: {signature}")
    return source[start:source.index("\n}", start) + 2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("src", type=Path)
    parser.add_argument("--scratch", type=Path, help="Keep the fixture in a new directory")
    args = parser.parse_args()
    browser = args.src / "chrome/browser"
    api = (browser / "extensions/api/aux_browser_preferences/aux_organization_sync_api.cc").read_text()
    header = (browser / "aux/organization/organization_sync_inbox.h").read_text()
    functions = [definition(api, signature) for signature in (
        "bool InboxPending(std::string_view group)",
        "bool FreshGroup(std::string_view group)",
        "void NotifyInboxWaiters()",
        "void FinishInboxWork()",
        "void EnqueueInboxWork(base::OnceClosure work)",
        "void ScheduleInboxDrains()",
        "void DrainInboxes()",
    )]
    functions.append(definition(header, "inline void CoalesceOrganizationSyncOperation("
                               "base::ListValue& ops, base::DictValue pending)"))
    test = Path(__file__).resolve().with_suffix(".cc")
    if args.scratch:
        args.scratch.mkdir()
        context = nullcontext(args.scratch.resolve())
    else:
        context = tempfile.TemporaryDirectory(prefix="aux-inbox-test-")
    with context as work:
        binary = Path(work) / "run"
        (Path(work) / "inbox-under-test.h").write_text("\n\n".join(functions))
        start = api.index('if (group.empty() && space && (*type == "upsertBookmark"')
        end = api.index('return Queue(group, *op);', start)
        (Path(work) / "route-under-test.h").write_text(api[start:end])
        subprocess.run([os.environ.get("CXX", "clang++"), "-std=c++20", "-I", work, test, "-o", binary],
                       cwd=work, check=True)
        subprocess.run([binary], cwd=work, check=True, timeout=15)


if __name__ == "__main__":
    main()
