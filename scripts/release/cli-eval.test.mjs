import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {chromiumTreeSource} from '../lib/chromium-tree-source.mjs';
import {repoRoot} from '../lib/repo-root.mjs';

test('eval is explicit JavaScript, with profile selection and no model or advance-approval flags', async () => {
  await mkdir(path.join(repoRoot, 'out'), {recursive: true});
  const work = await mkdtemp(path.join(repoRoot, 'out/test-cli-eval-'));
  try {
    for (const name of ['AuxCliOpenArguments.h', 'AuxCliOpenArguments.cc']) await writeFile(path.join(work, name), chromiumTreeSource(`chrome/browser/aux/cli/${name}`));
    await writeFile(path.join(work, 'test.cc'), `
#include "AuxCliOpenArguments.h"
#include <cassert>
using aux::cli::ParseNativeAgentCommand;
int main() {
  auto parse=[](std::initializer_list<std::string> args) {
    return ParseNativeAgentCommand(std::vector<std::string>(args));
  };
  const auto code=parse({"eval","--profile","Main","--","console.log('one\\ntwo')"});
  assert(code && code->evaluate && !code->exec && code->profile=="Main");
  assert(code->prompt=="console.log('one\\ntwo')");
  assert(!parse({"eval"}));
  assert(!parse({"eval","--allow","file:write","console.log(1)"}));
  assert(!parse({"eval","--model","provider/model","console.log(1)"}));
  const auto ask=parse({"ask","hello"}), exec=parse({"exec","--model","provider/model","hello"});
  assert(ask && !ask->evaluate && !ask->exec);
  assert(exec && !exec->evaluate && exec->exec && exec->model=="model");
}
`);
    const binary = path.join(work, 'parser-test');
    execFileSync('xcrun', ['clang++', '-std=c++20',
      path.join(work, 'test.cc'), path.join(work, 'AuxCliOpenArguments.cc'), '-o', binary]);
    execFileSync(binary);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});
