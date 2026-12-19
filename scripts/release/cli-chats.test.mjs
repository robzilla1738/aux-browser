import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {chromiumTreeSource} from '../lib/chromium-tree-source.mjs';
import {repoRoot} from '../lib/repo-root.mjs';

// AUX_CLI_SOURCES names a folder holding the files (a Chromium checkout's chrome/browser/aux/cli); else chromium/tree's overlay.
const source = name => process.env.AUX_CLI_SOURCES
  ? execFileSync('cat', [path.join(process.env.AUX_CLI_SOURCES, name)])
  : chromiumTreeSource(`chrome/browser/aux/cli/${name}`);

test('aux chats takes a profile, a limit and an offset; 50 rows from the top unless told', async () => {
  await mkdir(path.join(repoRoot, 'out'), {recursive: true});
  const work = await mkdtemp(path.join(repoRoot, 'out/test-cli-chats-'));
  try {
    for (const name of ['AuxCliOpenArguments.h', 'AuxCliOpenArguments.cc']) await writeFile(path.join(work, name), source(name));
    await writeFile(path.join(work, 'test.cc'), `
#include "AuxCliOpenArguments.h"
#include <cassert>
using namespace aux::cli;
int main() {
  auto query=[](std::initializer_list<std::string> args) { return ParseNativeReadOnlyQuery(std::vector<std::string>(args)); };
  const auto plain=query({"chats"});
  assert(plain && plain->kind==ReadOnlyQueryKind::chats && plain->limit==50 && plain->offset==0 && plain->destination.profile.empty());
  const auto paged=query({"chats","--limit","200","--offset=50","--profile","Work"});
  assert(paged && paged->limit==200 && paged->offset==50 && paged->destination.profile=="Work");
  assert(query({"chats","--profile=Work"})->destination.profile=="Work");
  assert(query({"chats","--limit=1"})->limit==1);
  // Out of range, not a number, said twice, without a value, or a flag it does not have.
  for (const auto& bad : {query({"chats","--limit","0"}),query({"chats","--limit","201"}),query({"chats","--limit","ten"}),query({"chats","--limit","-5"}),
                          query({"chats","--limit","5","--limit","6"}),query({"chats","--limit"}),query({"chats","--offset","-1"}),query({"chats","--offset","1.5"}),
                          query({"chats","--profile",""}),query({"chats","--all"}),query({"chats","extra"}),query({"chats","--profile","a/b"})}) assert(!bad);
  // The other queries take what they took.
  assert(query({"tabs","--profile","Work"}) && !query({"tabs","--limit","5"}) && query({"status"}) && !query({"status","--limit","5"}));
}
`);
    const binary = path.join(work, 'chats-test');
    execFileSync('xcrun', ['clang++', '-std=c++20',
      path.join(work, 'test.cc'), path.join(work, 'AuxCliOpenArguments.cc'), '-o', binary]);
    execFileSync(binary);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});

test('aux chats reads the Library\'s list from the daemon, not the sidebar feed', () => {
  const command = String(source('AuxCliOpenCommand.mm'));
  const reads = command.slice(command.indexOf('void ReadChats(){'), command.indexOf('void Chats(){'));
  // The Chats page's request (apps/agent-extension/src/app/chat-row.ts listRequest, readChats): newest first, routine chats included,
  // one row more than wanted, a cursor after the first page, at most the daemon's largest answer a call.
  for (const part of ['"sessions.list",false', '.Set("projection","preview")', '.Set("order","desc")', '.Set("routines","include")', 'limit_+1-', 'kChatsLargestAnswer', 'input.Set("cursor",cursor)'])
    assert.ok(reads.includes(part), part);
  const answered = command.slice(command.indexOf('if(kind_==ReadOnlyQueryKind::chats){'), command.indexOf('size_t working=0'));
  assert.ok(answered.includes('ReadChats();') && !answered.includes('snapshot.tasks'), 'the sidebar feed\'s tasks are not the list');
});
