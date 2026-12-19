import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

// The owner's template; link.py fills in only the signing team, which nothing here reads.
const owner = readFileSync(new URL('../../apps/daemon/native/owner/src/AuxAccountComputerUseHelper.mm.in', import.meta.url), 'utf8');

test('the fixed native owner admits scoped Computer Use and validates every new field', t => {
  const work = mkdtempSync(join(tmpdir(), 'aux-actuation-wire-'));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  // The owner checks each line with its actuation header.
  const header = fileURLToPath(new URL('../../apps/daemon/native/owner/src/AuxComputerUseActuation.h', import.meta.url));
  assert.match(owner, /#include "AuxComputerUseActuation\.h"/);
  const source = join(work, 'wire.mm'), binary = join(work, 'wire');
  writeFileSync(source, `
#import <Foundation/Foundation.h>
#include <cmath>
#include <iostream>
#include <stdexcept>
#include <string>
#include "${header}"
using aux_computer_use::ValidateActuation;
int main() {
  @autoreleasepool {
    for (std::string line; std::getline(std::cin, line);) {
      NSData* data = [NSData dataWithBytes:line.data() length:line.size()];
      NSDictionary* packet = [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr];
      try { ValidateActuation(packet, packet[@"command"]); std::cout << "accepted\\n"; }
      catch (const std::runtime_error&) { std::cout << "rejected\\n"; }
    }
  }
}
`);
  execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-framework', 'Foundation', source, '-o', binary]);
  const id = 'act-1', sessionScope = '[7,"chat-with-a-canvas"]';
  const window = {id, windowId: 21, pid: 336, bundleId: 'dev.aux.fixture.bench', sessionScope};
  const input = {id, snapshot: 's4', bundleId: window.bundleId, sessionScope, showWorkingStatus: false};
  const capture = {command: 'act.capture', ...window, maxEdge: 960, knownFrame: 'none'};
  const snapshot = {command: 'act.snapshot', ...window, showWorkingStatus: false};
  const keyInput = {command: 'act.keys', ...input, credential: true};
  const fieldInput = {command: 'act.perform', ...input, ref: 'e1', action: 'setValue', credential: true};
  const pointer = {command: 'act.pointer', ...input, kind: 'drag'};
  const helper = (name) => readFileSync(new URL(`../../apps/computer-use-helper/Sources/AuxComputerUse/${name}.swift`, import.meta.url), 'utf8');
  const limits = helper('PointerInput').match(/static let maxPoints = ([\d_]+), maxText = ([\d_]+), maxKeys = ([\d_]+)/);
  const [maxPoints, maxText, maxKeys] = limits.slice(1).map(value => Number(value.replaceAll('_', '')));
  const text = '🧰'.repeat(maxText / 2), value = '🧰'.repeat(1024 * 1024), points = Array(maxPoints).fill([1, 2]), keys = Array(maxKeys).fill('cmd+a');
  assert.match(helper('Actuator'), /static let maxValueBytes = 4 \* 1024 \* 1024/);
  const textPage = {command: 'act.readText', id, sessionScope, snapshot: 's1', ref: 'e3', bundleId: window.bundleId, offset: 0, length: 100};
  const scopedWait = {command: 'act.wait', ...window, until: 'present', name: 'Alice | Sent', within: 'Invoices'};
  const continuation = {...keyInput, elementId: 'u1', text: 'next', preserveFocus: true};
  const allowed = [
    scopedWait, continuation,
    textPage, {...textPage, offset: 1_000_001}, {...snapshot, resumeSnapshot: 's12'}, {command: 'act.windows', id, bundleId: window.bundleId},
    snapshot, capture, {...capture, knownFrame: '0e4a858f-7402-4a0f-8a47-fbfe5b93d1ee'},
    {...pointer, points},
    {command: 'act.keys', ...input, keys: ['cmd+a']},
    {...keyInput, keys}, {...keyInput, text}, {...fieldInput, value},
    {command: 'act.perform', ...input, ref: 'e1', action: 'press'},
    {command: 'act.release', id, sessionScope}, {command: 'act.release', id},
  ];
  const denied = [
    {...scopedWait, within: 42}, {...continuation, preserveFocus: 1}, {...continuation, preserveFocus: 'true'},
    {...textPage, offset: -1}, {...textPage, offset: 0.5}, {...textPage, length: 0}, {...textPage, length: 1_000_001},
    {...textPage, sessionScope: null}, {...snapshot, resumeSnapshot: false},
    {...snapshot, sessionScope: 'not a scope'}, {...snapshot, sessionScope: '[true,"chat"]'},
    {...snapshot, sessionScope: '[1,""]'}, {...snapshot, sessionScope: '[1.5,"chat"]'},
    {...snapshot, showWorkingStatus: 1}, {...snapshot, extra: true},
    {...capture, knownFrame: 'wrong'}, {...capture, knownFrame: null}, {...capture, fresh: true},
    {...pointer, points: [...points, [1, 2]]}, {...pointer, points: [[1, 2]], credential: true},
    {...keyInput, keys: [...keys, 'cmd+a']}, {...keyInput, text: text + 'a'}, {...keyInput, text: 'a', credential: 1},
    {...fieldInput, value: value + 'a'}, {...fieldInput, value: '', credential: 'true'},
    {command: 'act.windows', id, sessionScope}, {command: 'act.shell', id},
  ];
  const commands = [...allowed, ...denied].map(packet => JSON.stringify(packet)).join('\n');
  const results = execFileSync(binary, {input: commands, encoding: 'utf8'}).trim().split('\n');
  assert.deepEqual(results, [...allowed.map(() => 'accepted'), ...denied.map(() => 'rejected')]);
});

test('the helper resolves its Darwin cache through /var while other file access stays scoped', {skip: process.platform !== 'darwin'}, t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'aux-actuation-cache-')));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const app = join(work, 'app'), task = join(work, 'task'), account = join(task, 'computer-use'), temp = join(account, 'tmp');
  for (const path of [app, task, account, temp]) mkdirSync(path);
  const probe = join(app, 'probe'), source = join(work, 'probe.c'), sibling = join(work, 'private-sibling');
  writeFileSync(sibling, 'fixture');
  writeFileSync(source, `
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
  struct stat st;
  if (lstat("/var", &st) != 0) { perror("lstat /var"); return 1; }
  char cache[MAXPATHLEN];
  size_t n = confstr(_CS_DARWIN_USER_CACHE_DIR, cache, sizeof(cache));
  if (!n || n > sizeof(cache)) { perror("Darwin cache directory"); return 1; }
  puts(cache);
  DIR *dir = opendir("/var");
  if (dir) {
    errno = 0;
    if (readdir(dir)) { fputs("could enumerate /var", stderr); return 1; }
  }
  if (errno != EPERM && errno != EACCES) { perror("enumerate /var"); return 1; }
  if (argc != 2 || lstat(argv[1], &st) == 0) { fputs("could inspect private sibling", stderr); return 1; }
  if (errno != EPERM && errno != EACCES) { perror("inspect private sibling"); return 1; }
  return 0;
}
`);
  execFileSync('xcrun', ['clang', source, '-o', probe]);
  const policy = owner.match(/kSeatbelt\[\]=R"SB\(([\s\S]*?)\)SB"/)[1] + owner.match(/kActuatorRules\[\]="(.*?)";/)[1].replaceAll('\\n', '\n');
  const userCache = realpathSync(execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], {encoding: 'utf8', timeout: 10000}).trim());
  const parameters = {AUX_COMPUTER_USE_IMAGE: probe, AUX_APP: app, AUX_TASK: task, AUX_COMPUTER_USE: account,
    AUX_CONTROL: join(work, 'control'), AUX_BROWSER_DATA: join(work, 'data'), AUX_BROWSER_CACHE: join(work, 'cache'),
    AUX_USER_CACHE: userCache, AUX_HELPER_CACHE: join(userCache, 'dev.aux.test.computer-use-probe'),
    AUX_HOME_CACHES: realpathSync(join(homedir(), 'Library/Caches')), AUX_HELPER_HOME_CACHE: join(homedir(), 'Library/Caches/dev.aux.test.computer-use-probe')};
  const args = Object.entries(parameters).flatMap(([key, value]) => ['-D', `${key}=${value}`]);
  const expected = execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], {encoding: 'utf8', timeout: 10000});
  const observed = execFileSync('/usr/bin/sandbox-exec', [...args, '-p', policy, probe, sibling],
    {encoding: 'utf8', timeout: 10000, cwd: account, env: {PATH: '/usr/bin:/bin', HOME: account, TMPDIR: temp}});
  assert.equal(observed, expected);
});
