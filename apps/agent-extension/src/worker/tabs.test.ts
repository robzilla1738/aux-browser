import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTabs, type Targets, type TabsDeps} from './tabs.ts';

type Target = {id: string; type: string; tabId?: number};

/** The browser's target list, answered by hand: each read waits until `answer` is called. */
function browser() {
  const pending: ((targets: Target[]) => void)[] = [];
  let stored: Targets = {};
  const deps: TabsDeps = {
    readTargets: () => new Promise(resolve => pending.push(resolve)),
    targets: {read: async () => stored, update: async change => (stored = change(stored))},
    accountId: async () => 1,
    query: async () => null,
    mutate: async () => null,
    activeTab: async () => undefined,
    now: () => 0,
    timer: () => () => {},
    warn: () => {},
  };
  return {deps, reads: () => pending.length, answer: (targets: Target[]) => pending.shift()!(targets)};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a caller who asks while a read is under way gets the next read, which started after it asked', async () => {
  const page = browser();
  const tabs = createTabs(page.deps);
  const first = tabs.targetOf(1);
  await tick();
  // Tab 2 opens while the first read is out: its caller must not be handed that read.
  const second = tabs.targetOf(2);
  const third = tabs.targetOf(2);
  await tick();
  assert.equal(page.reads(), 1, 'one read at a time');
  page.answer([{id: 'a', type: 'page', tabId: 1}]);
  assert.equal(await first, 'a');
  await tick();
  assert.equal(page.reads(), 1, 'the callers who waited share one follow-up read');
  page.answer([{id: 'a', type: 'page', tabId: 1}, {id: 'b', type: 'page', tabId: 2}]);
  assert.deepEqual(await Promise.all([second, third]), ['b', 'b']);
});

test('a failed read fails only its own callers; the next read still runs', async () => {
  const page = browser();
  let failing = true;
  const deps = {...page.deps, readTargets: () => (failing ? Promise.reject(new Error('gone')) : page.deps.readTargets())};
  const tabs = createTabs(deps);
  await assert.rejects(tabs.targetOf(1), /gone/);
  failing = false;
  const later = tabs.targetOf(1);
  await tick();
  page.answer([{id: 'a', type: 'page', tabId: 1}]);
  assert.equal(await later, 'a');
});

test('cached tab activations reuse targets without re-reading, coalesce burst deletes, and invalidate on replace', async () => {
  let now = 1_000;
  let targetReads = 0;
  const paneReads: number[] = [];
  let updates = 0;
  let stored: Targets = {};
  const liveTargets: Target[] = Array.from({length: 50}, (_, index) => ({id: `t-${index + 1}`, type: 'page', tabId: index + 1}));
  const timers = new Set<{at: number; fire: () => void}>();
  const queries: Array<{path: string; input: object}> = [];
  const mutations: Array<{path: string; input: object}> = [];
  let contextSetting: unknown = {enabled: false, pausedUntil: null};
  let resolveAnswer: (targetId: string) => unknown = () => null;

  const tabs = createTabs({
    readTargets: async () => (targetReads++, [...liveTargets]),
    targets: {
      read: async () => stored,
      update: async change => {
        const next = change(stored);
        if (next !== stored) { updates++; stored = next; }
        return stored;
      },
    },
    accountId: async () => 1,
    query: async (path, input) => {
      queries.push({path, input});
      if (path === 'settings.get') return contextSetting;
      if (path === 'sessions.tabs.resolveByTarget') return resolveAnswer((input as {targetId: string}).targetId);
      return null;
    },
    mutate: async (path, input) => { mutations.push({path, input}); return {}; },
    activeTab: async () => ({id: 1, url: 'https://a.example/'}),
    isGhostTab: async tabId => { paneReads.push(tabId); return false; },
    now: () => now,
    timer(fire, ms) {
      const entry = {at: now + ms, fire};
      timers.add(entry);
      return () => void timers.delete(entry);
    },
    warn: () => {},
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const entry of [...timers]) if (entry.at <= now && timers.delete(entry)) entry.fire();
    await tick();
  };

  // First activation populates all 50 targets with 1 read and 1 session write; Context Awareness off skips reportTabSignal.
  const cold = tabs.activated(1, 'https://a.example/');
  assert.deepEqual(paneReads, [1], 'the first pane lookup overlaps the settings request');
  await cold;
  await tabs.activated(2, 'https://b.example/');
  await tabs.activated(3, 'https://c.example/');
  await advance(2_500);
  assert.equal(targetReads, 1, 'tabs 2 and 3 hit the in-memory target cache');
  assert.equal(updates, 1, 'no redundant session writes on cached switches');
  assert.equal(mutations.length, 0, 'no reportTabSignal when Context Awareness is off');

  // Closing recently confirmed non-owner tabs skips resolveByTarget and coalesces all 20 deletes into 1 session write.
  const queriesBeforeClose = queries.length;
  for (let id = 1; id <= 20; id++) await tabs.removed(id);
  // Tabs 1, 2, 3 were confirmed non-owners within 5s (skipped); tabs 4..20 had never been checked (17 calls).
  assert.equal(queries.length - queriesBeforeClose, 17, 'confirmed non-owner tabs skip resolveByTarget on close');
  assert.equal(updates, 1, 'deletes are batched until PERSIST_DELAY_MS');
  await advance(250);
  assert.equal(updates, 2, 'all 20 burst closes flush in one session storage write');
  assert.equal(Object.keys(stored).length, 30);

  // Explicit targetOf clears non-owner backoff so an agent/Remix-attached tab is checked on close.
  await tabs.activated(25, 'https://d.example/');
  resolveAnswer = targetId => (targetId === 't-25' ? {sessionId: 's1', sessionTabId: 'st1'} : null);
  await tabs.targetOf(25);
  await tabs.removed(25);
  assert.ok(mutations.some(call => call.path === 'sessions.tabs.remove'), 'agent-touched tab clears backoff and removes its chat record');

  // Replaced tab drops its cached target id and re-reads on next activation.
  liveTargets.push({id: 't-30-new', type: 'page', tabId: 30});
  const readsBeforeReplace = targetReads;
  tabs.replaced(30, 29);
  liveTargets.splice(liveTargets.findIndex(target => target.tabId === 30 && target.id === 't-30'), 1);
  await tabs.activated(30, 'https://e.example/');
  assert.equal(targetReads, readsBeforeReplace + 1, 'replaced tab invalidates cached target id');
  assert.equal(stored[30], 't-30-new');

  // Paused Context Awareness suppresses signals until pausedUntil passes, then resumes automatically.
  contextSetting = {enabled: true, pausedUntil: now + 10_000};
  tabs.invalidateContextAwareness();
  await tabs.activated(31, 'https://f.example/');
  assert.equal(mutations.filter(call => call.path === 'contextAwareness.reportTabSignal').length, 0, 'paused Context Awareness sends no signal');
  await tabs.activated(32, 'https://g.example/');
  assert.deepEqual(paneReads, [1, 31], 'only a cold or invalidated setting needs a speculative lookup');
  await advance(10_000);
  await tabs.activated(31, 'https://f.example/');
  assert.deepEqual(paneReads, [1, 31, 31], 'resuming capture checks the current pane');
  assert.equal(mutations.filter(call => call.path === 'contextAwareness.reportTabSignal').length, 1, 'resumes automatically once pausedUntil passes');
});

test('removed with knownTargets bypasses non-owner backoff and tabFor fast-fails for closed targets without 5 retries', async () => {
  let now = 1_000;
  let reads = 0;
  let stored: Targets = {};
  const liveTargets: Target[] = [{id: 't-agent', type: 'page', tabId: 42}];
  const mutations: Array<{path: string; input: object}> = [];
  let resolveAnswer: (targetId: string) => unknown = () => null;
  const tabs = createTabs({
    readTargets: async () => (reads++, [...liveTargets]),
    targets: {read: async () => stored, update: async change => (stored = change(stored))},
    accountId: async () => 1,
    query: async (path, input) => {
      if (path === 'settings.get') return {enabled: false, pausedUntil: null};
      if (path === 'sessions.tabs.resolveByTarget') return resolveAnswer((input as {targetId: string}).targetId);
      return null;
    },
    mutate: async (path, input) => { mutations.push({path, input}); return {}; },
    activeTab: async () => ({id: 42, url: 'https://dash.cloudflare.com/'}),
    now: () => now,
    timer: () => () => {},
    warn: () => {},
  });

  // Activate tab 42 when not yet owned (arms the 5s non-owner backoff), then claim ownership later.
  await tabs.activated(42, 'https://dash.cloudflare.com/');
  resolveAnswer = targetId => (targetId === 't-agent' ? {sessionId: 'chat-cf', sessionTabId: 'st-cf'} : null);

  // User closes tab 42 while backoff is still warm, and worker passes knownTargets from tasks/relay.
  liveTargets.length = 0;
  await tabs.removed(42, ['t-agent']);
  assert.ok(
    mutations.some(call => call.path === 'sessions.tabs.remove' && (call.input as {sessionTabId?: string}).sessionTabId === 'st-cf'),
    'knownTargets forces session_tabs cleanup even when non-owner backoff was warm',
  );

  // Subsequent tabFor(closedTargetId) fails fast after a single live check instead of retrying 5 times.
  const readsBefore = reads;
  await assert.rejects(tabs.tabFor('t-agent'), {message: 'The tab is closed.'});
  assert.equal(reads - readsBefore, 1, 'already-closed target fails fast in 1 read rather than 5 attempts');
});

test('knownTarget and knownTabFor serve cached bidirectional lookups and invalidate on debuggerDetached / removed', async () => {
  let reads = 0;
  let stored: Targets = {};
  const tabs = createTabs({
    readTargets: async () => (reads++, [{id: 't-77', type: 'page', tabId: 77}]),
    targets: {read: async () => stored, update: async change => (stored = change(stored))},
    accountId: async () => 1,
    query: async () => null,
    mutate: async () => null,
    activeTab: async () => undefined,
    now: () => 1_000,
    timer: () => () => {},
    warn: () => {},
  });
  assert.equal(await tabs.knownTabFor('t-77'), undefined);
  assert.equal(await tabs.targetOf(77), 't-77');
  assert.equal(reads, 1);
  assert.equal(await tabs.knownTarget(77), 't-77');
  assert.equal(await tabs.knownTabFor('t-77'), 77);
  assert.equal(reads, 1, 'cached knownTarget and knownTabFor perform zero extra readTargets calls');
  tabs.debuggerDetached(77);
  assert.equal(await tabs.knownTabFor('t-77'), undefined, 'debuggerDetached invalidates targetId -> tabId');
  assert.equal(await tabs.knownTarget(77), 't-77', 'knownTarget falls back to a live read after detach invalidation');
  assert.equal(reads, 2);
});
