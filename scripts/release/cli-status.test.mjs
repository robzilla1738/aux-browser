import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {chromiumTreeSource} from '../lib/chromium-tree-source.mjs';
import {repoRoot} from '../lib/repo-root.mjs';

// AUX_CLI_SOURCES names a folder holding the two files (a Chromium checkout's chrome/browser/aux/cli); else chromium/tree's overlay.
const source = name => process.env.AUX_CLI_SOURCES
  ? execFileSync('cat', [path.join(process.env.AUX_CLI_SOURCES, name)])
  : chromiumTreeSource(`chrome/browser/aux/cli/${name}`);

test('status answers with no visible normal window, naming setup; every other query and refusal still refuses', async () => {
  await mkdir(path.join(repoRoot, 'out'), {recursive: true});
  const work = await mkdtemp(path.join(repoRoot, 'out/test-cli-status-'));
  try {
    for (const name of ['AuxCliOpenArguments.h', 'AuxCliOpenArguments.cc']) await writeFile(path.join(work, name), source(name));
    await writeFile(path.join(work, 'test.cc'), `
#include "AuxCliOpenArguments.h"
#include <cassert>
using namespace aux::cli;
int main() {
  auto query=[](std::initializer_list<std::string> args) {
    const auto parsed=ParseNativeReadOnlyQuery(std::vector<std::string>(args));
    assert(parsed);
    return *parsed;
  };
  const auto status=query({"status"});
  // Onboarding: setup's window is open and no browser window exists yet.
  assert(WindowlessStatusBrowserState(status,kNoVisibleNormalWindow,true)==std::string_view("setup"));
  // Aux running with every window closed.
  assert(WindowlessStatusBrowserState(status,"no-visible-normal-window",false)==std::string_view("no-window"));
  // A status refused for any other reason stays refused, in setup or not.
  for (const auto* refusal : {"service-closing","cli-admission-closed","native-not-ready","state-home-unavailable","invocation-stale",
                              "window-profile-changed","profile-binding-changed","cookie-restore-pending","generation-changed",""}) {
    assert(!WindowlessStatusBrowserState(status,refusal,true));
    assert(!WindowlessStatusBrowserState(status,refusal,false));
  }
  // Queries that read a Profile's routing, chats or tabs need the window they are admitted against.
  for (const auto& other : {query({"chats"}),query({"tabs"}),query({"spaces"}),query({"list"}),query({"mcp","list"}),
                            query({"resolve","https://example.com/"})}) {
    assert(!WindowlessStatusBrowserState(other,kNoVisibleNormalWindow,true));
    assert(!WindowlessStatusBrowserState(other,kNoVisibleNormalWindow,false));
  }
}
`);
    const binary = path.join(work, 'status-test');
    execFileSync('xcrun', ['clang++', '-std=c++20',
      path.join(work, 'test.cc'), path.join(work, 'AuxCliOpenArguments.cc'), '-o', binary]);
    execFileSync(binary);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});
