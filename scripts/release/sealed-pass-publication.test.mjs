import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Exercise the production atomic publication gate in both startup orders and concurrently.
test('seal cache publication waits for strict validation and admitted daemon readiness', t => {
  // The browser source as chromium/configure.py renders it; the gate does not depend on the signing team.
  const source = readFileSync(new URL('../../chromium/identity/chrome/browser/aux/AuxNativeParentColdLaunch.cc.in', import.meta.url), 'utf8');
  const structure = source.match(/struct StrictPass \{[\s\S]*?\n\};/)[0];
  const publish = source.match(/void MaybeWriteSealMarker\(StrictPass\* pass\) \{[\s\S]*?\n\}/)[0];
  const work = mkdtempSync(path.join(tmpdir(), 'aux-seal-publication-'));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const input = path.join(work, 'test.cc'), binary = path.join(work, 'test');
  writeFileSync(input, `
#include <atomic>
#include <cassert>
#include <cstdint>
#include <optional>
#include <string>
#include <thread>
#include <vector>
namespace base { struct FilePath { std::string value; bool empty() const { return value.empty(); } }; }
using dispatch_semaphore_t = void*;
std::atomic_int writes{0};
void WriteSealMarker(const base::FilePath&, const std::string&) { ++writes; }
${structure}
${publish}
int main() {
  StrictPass first{{}, {"cache"}, std::string("verified"), nullptr};
  MaybeWriteSealMarker(&first); assert(writes == 0);
  first.completed = true; MaybeWriteSealMarker(&first); assert(writes == 0);
  first.daemon_ready = true; MaybeWriteSealMarker(&first); assert(writes == 1);
  MaybeWriteSealMarker(&first); assert(writes == 1);
  writes = 0;
  StrictPass second{{}, {"cache"}, std::string("verified"), nullptr};
  second.daemon_ready = true; MaybeWriteSealMarker(&second); assert(writes == 0);
  second.completed = true;
  std::vector<std::thread> threads;
  for (int i = 0; i < 16; ++i) threads.emplace_back([&] { MaybeWriteSealMarker(&second); });
  for (auto& thread : threads) thread.join();
  assert(writes == 1);
}
`);
  execFileSync('c++', ['-std=c++20', '-pthread', input, '-o', binary]);
  assert.equal(execFileSync(binary).length, 0);
});
