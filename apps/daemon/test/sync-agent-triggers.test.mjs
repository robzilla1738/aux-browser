import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {startAgentTriggers, isWatchedAgentFile} = await import(new URL('../src/sync/agent-triggers.ts', import.meta.url).href);

/** The managed producers' two calls, run for real: a subscription's register and work, and a repeating timer. */
function producers() {
  const stops = [], timers = [];
  return {
    subscribe: (register, work) => (stops.push(register(work)), () => {}),
    timer: (work, ms, repeat) => (timers.push({work, ms, repeat}), () => {}),
    stopAll: () => stops.forEach(stop => stop()), timers,
  };
}
const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) if (check()) return true;
  return check();
};

test('the files agent sync carries, and the ones it never does', () => {
  for (const file of ['AGENTS.md', 'SOUL.md', 'memory/USER.md', 'memory/episodic/2026-11-14.md', 'memory/routines/r1/MEMORY.md', 'skills/user/pdf/SKILL.md', 'agents/reviewer.md', 'commands/git/pr.md', 'projects/site/AGENTS.md', 'projects/site/MEMORY.md'])
    assert.equal(isWatchedAgentFile(file), true, file);
  for (const file of ['memory/.local-memory/x.md', 'memory/memory-index-local.json', 'memory/episodic/context-awareness-2026-11-14.md', '.DS_Store', 'memory/USER.md.tmp', 'memory/USER.md~',
    'skills/builtin/pdf/SKILL.md', 'projects/site/notes.md', 'sessions/abc/messages.jsonl', 'skills/user', 'agents/notes.txt'])
    assert.equal(isWatchedAgentFile(file), false, file);
});

test('a memory page written with no notification is passed by itself; the poll passes every account with sync on', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-agent-triggers-'));
  mkdirSync(path.join(root, 'memory/routines/r1'), {recursive: true});
  mkdirSync(path.join(root, 'memory/.local-memory'), {recursive: true});
  const made = producers(), asked = [], records = [];
  try {
    startAgentTriggers({producers: made, accounts: () => [0, 1], enabled: accountId => accountId === 0, taskRoot: () => root,
      schedule: (accountId, ms) => void asked.push([accountId, ms]), records: async accountId => void records.push(accountId)});
    // The watcher (FSEvents) starts listening a moment after it is made, and a write before then is not seen (the minute poll
    // catches that one). So the page is written again until the watcher reports it: the condition, not a guessed delay. A
    // hidden cache file written each time beside it never asks for a pass.
    let seen = false;
    for (const end = Date.now() + 20_000; !seen && Date.now() < end;) {
      writeFileSync(path.join(root, 'memory/.local-memory/cache.md'), String(Date.now()));
      writeFileSync(path.join(root, 'memory/routines/r1/MEMORY.md'), `# A routine\n\nAux 579 sync check ${Date.now()}\n`);
      seen = await until(() => asked.some(([accountId, ms]) => accountId === 0 && ms === undefined), 300);
    }
    assert.ok(seen, 'the memory page asks for a pass');
    assert.ok(asked.every(([accountId]) => accountId === 0), 'only the account with sync on');
    // The minute poll: one repeating timer that passes every account with sync on at once.
    assert.deepEqual(made.timers.map(({ms, repeat}) => [ms, repeat]), [[60_000, true]]);
    asked.length = 0;
    made.timers[0].work();
    assert.deepEqual(asked, [[0, 0]]);
    assert.deepEqual(records, [0]);
  } finally {
    made.stopAll();
    rmSync(root, {recursive: true, force: true});
  }
});

test('the quit\'s stop never closes the recursive watcher: it settles at once, later events are ignored, and the watcher is unreffed', async () => {
  const {managedProducers} = await import(new URL('../src/lifecycle/producers.ts', import.meta.url).href);
  const stops = [], daemon = {onStop: (_label, stop) => stops.push(stop), boundary: {registerProducerStop() {}, noteUntracked() {}, awaited: work => Promise.resolve().then(work)}, logger: {warn() {}}};
  const made = managedProducers(daemon), asked = [];
  let fire, closes = 0, unreffed = 0;
  const watch = (_root, _options, listener) => (fire = listener, {on() {}, unref: () => void unreffed++,
    close: () => { closes++; const until = Date.now() + 6000; while (Date.now() < until); }});
  startAgentTriggers({producers: made, accounts: () => [0], enabled: () => true, taskRoot: () => '/nowhere', schedule: accountId => asked.push(accountId), watch, pollMs: 3_600_000});
  fire('change', 'AGENTS.md');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(asked, [0]);
  const started = Date.now();
  await Promise.all(stops.map(stop => stop()));
  assert.ok(Date.now() - started < 1000, `the stop settled in ${Date.now() - started} ms`);
  assert.equal(closes, 0, 'never closed on the quit path');
  assert.equal(unreffed, 1);
  fire('change', 'AGENTS.md');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(asked, [0], 'an event after the stop is ignored');
});


test('only direct instruction writes in the currently configured Project root schedule sync', () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-project-triggers-')));
  const one = path.join(root, 'one'), two = path.join(root, 'two');
  mkdirSync(one);
  mkdirSync(two);
  const made = producers(), listeners = new Map(), closed = new Set(), asked = [];
  const projects = [{id: 'site', created_at: 100, workspace_path: one}];
  const watch = (folder, options, listener) => {
    if (!options.recursive) listeners.set(folder, listener);
    return {on() {}, unref() {}, close() { closed.add(folder); }};
  };
  try {
    const {refreshProjects} = startAgentTriggers({producers: made, accounts: () => [0], enabled: () => true, taskRoot: () => path.join(root, 'account'),
      projectWorkspaces: () => projects, watch, schedule: id => asked.push(id)});
    listeners.get(one)('change', 'notes.md');
    listeners.get(one)('change', 'AGENTS.md');
    projects[0].workspace_path = two;
    refreshProjects(0);
    listeners.get(one)('change', 'MEMORY.md');
    listeners.get(two)('rename', 'MEMORY.md');
    assert.deepEqual(asked, [0, 0]);
    assert.ok(closed.has(one));
    made.stopAll();
    assert.ok(closed.has(two));
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
