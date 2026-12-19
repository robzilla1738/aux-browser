import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {chromiumTreeSource} from '../lib/chromium-tree-source.mjs';
import {repoRoot} from '../lib/repo-root.mjs';

const source = name => process.env.AUX_CLI_SOURCES
  ? readFileSync(path.join(process.env.AUX_CLI_SOURCES, name))
  : chromiumTreeSource(`chrome/browser/aux/cli/${name}`);

test('aux extensions install resolves local folders and forwards store items unchanged', async () => {
  // Exercise the native client with a recording transport. No browser or extension is launched.
  const frontend = String(source('AuxNativeCliFrontend.mm'));
  const install = frontend.match(/^int InstallExtension\([\s\S]*?^\}/m)?.[0];
  assert.ok(install);
  await mkdir(path.join(repoRoot, 'out'), {recursive: true});
  const work = await mkdtemp(path.join(repoRoot, 'out/test-cli-extensions-'));
  try {
    for (const name of ['AuxCliOpenArguments.h', 'AuxCliOpenArguments.cc']) await writeFile(path.join(work, name), source(name));
    await mkdir(path.join(work, 'custom extension'));
    await symlink('custom extension', path.join(work, 'link'));
    await symlink('custom extension', path.join(work, 'abcdefghijklmnopabcdefghijklmnop'));
    await writeFile(path.join(work, 'test.cc'), String.raw`
#include "AuxCliOpenArguments.h"
#include <cassert>
#include <cerrno>
#include <climits>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <sys/stat.h>
#include <utility>

using Args = std::vector<std::string>;
namespace aux::cli {
Args sent;
int ForwardTerminalReadOnlyQuery(int argc, char* argv[]) {
  sent.assign(argv + 1, argv + argc);
  return 23;
}
}
int Report(const std::string&, int code) { return code; }
std::string Usage(const std::string&) { return ""; }
int Invalid(const std::string&, const std::string& problem) {
  assert(!problem.empty());
  return 64;
}
${install}

int main(int argc, char* argv[]) {
  using namespace aux::cli;
  assert(argc == 2);
  const std::string id = "abcdefghijklmnopabcdefghijklmnop";
  const std::string url = "https://chromewebstore.google.com/detail/demo/" + id + "?hl=en";
  for (const auto& item : {id, url}) {
    assert(InstallExtension({"extension", "install", item, "--profile", "My Group"}) == 23);
    const auto parsed = ParseExtensionInstall(sent);
    assert(parsed && !parsed->unpacked && parsed->source == item && parsed->profile == "My Group");
    assert(!ParseNativeReadOnlyQuery(sent));
    assert(ParseNativeOpenArguments(sent).status == OpenParseStatus::unsupported);
  }
  for (const Args& args : std::vector<Args>{
      {"extensions", "install", "link", "--profile=Work"},
      {"extensions", "install", "--profile", "Work", "--unpacked", id},
      {"extensions", "install", "--profile=Work", "--", "./custom extension"}}) {
    assert(InstallExtension(args) == 23);
    const auto parsed = ParseExtensionInstall(sent);
    assert(parsed && parsed->unpacked && parsed->profile == "Work" && parsed->source == argv[1]);
    assert(!ParseNativeReadOnlyQuery(sent));
  }
  sent.clear();
  assert(InstallExtension({"extensions", "install", "--help"}) == 0);
  for (const Args& args : std::vector<Args>{
      {"extensions"}, {"extensions", "remove", "link"}, {"extensions", "install", ""},
      {"extensions", "install", "missing"}, {"extensions", "install", "test.cc"},
      {"extensions", "install", "link", "extra"}, {"extensions", "install", "--silent", "link"},
      {"extensions", "install", "link", "--unpacked", "--unpacked"},
      {"extensions", "install", "link", "--profile"}, {"extensions", "install", "link", "--profile="},
      {"extensions", "install", "link", "--profile", "--unpacked"},
      {"extensions", "install", "link", "--profile=a/b"},
      {"extensions", "install", "link", "--profile=A", "--profile=B"}})
    assert(InstallExtension(args) == 64);
  assert(sent.empty());
}
`);
    const binary = path.join(work, 'extensions-test');
    execFileSync('xcrun', ['clang++', '-std=c++20',
      path.join(work, 'test.cc'), path.join(work, 'AuxCliOpenArguments.cc'), '-o', binary]);
    execFileSync(binary, [path.join(work, 'custom extension')], {cwd: work});
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});
