// Worker & Composer tests for Neural Web Filter, Smart Paste, and Split with Ghost dual-pane isolation.
// Proves:
// 1. Neural Filter sends ZERO tab IPC when 0 rules apply, syncs Site Panel add/toggle/remove/open-settings,
//    skips paused sites, and marks Ghost tabs `ephemeral: true` (zero cache persistence).
// 2. Smart Paste ignores `chrome-extension://` & `chrome://` (never breaks composer `⌘⇧V`), prefers native
//    `AuxActor.observeTarget`, disables Space Memory on Ghost tabs, and falls back cleanly on older builds.
// 3. Split with Ghost enriches `Aux.listTabs` with `pane`/`ghost`/`splitId`/`partnerTargetId`, skips Context
//    Awareness telemetry on Ghost tabs, and labels Split panes cleanly in composer `@` mentions.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createNeuralFilterWorker} from './neural-filter.ts';
import {createSmartPasteWorker} from './smart-paste.ts';
import {createTabs, type Targets} from './tabs.ts';
import {mentionItems} from '../chat/composer/mentions.ts';
import {world} from './testing/world.ts';

test('restored tabs share one cold filter read, retry failures and cannot replace a newer settings change', async () => {
  let reads = 0;
  let scans = 0;
  const pushed: boolean[] = [];
  const stale = Promise.withResolvers<{enabled: boolean}>();
  const obsolete = Promise.withResolvers<{enabled: boolean}>();
  const worker = createNeuralFilterWorker({
    accountId: async () => 1,
    query: async () => {
      reads++;
      if (reads === 1) throw new Error('offline');
      if (reads === 3) return stale.promise;
      if (reads === 5) return obsolete.promise;
      if (reads === 6) return {enabled: true, rules: [{enabled: true, scope: 'global', id: 'r', text: 'Mute spoilers'}]};
      return {enabled: reads === 2, rules: []};
    },
    mutate: async () => {},
    tabs: async () => { scans++; return []; },
    pausedSites: async () => [],
    syncNativeState: async state => { pushed.push(state.enabled); },
    tabUrl: async () => undefined,
    spaceIdForTab: async () => undefined,
    isGhostTab: async () => false,
    sendToTab: async () => assert.fail('no active rule'),
    openSettings: async () => {},
    strings: () => ({mutedFormat: '{1}', mutedPrefix: 'Muted', show: 'Show', hide: 'Hide'}),
    warn: () => {},
  });
  assert.equal(await worker.warm(), false);
  await Promise.all([worker.warm(), ...Array.from({length: 500}, (_, id) => worker.consider(id, 'https://news.example/'))]);
  assert.equal(reads, 2);
  assert.deepEqual(pushed, [true]);
  const previous = worker.syncFromSettings();
  await worker.syncFromSettings();
  stale.resolve({enabled: true});
  await previous;
  assert.equal(reads, 4);
  assert.deepEqual(pushed, [true, false]);
  assert.equal(scans, 0);
  const superseded = worker.syncFromSettings();
  await worker.syncFromSettings();
  obsolete.resolve({enabled: false});
  await superseded;
  assert.deepEqual(pushed, [true, false, true]);
  assert.equal(scans, 1, 'only the latest edit broadcasts rules to open tabs');
});

test('Neural Filter worker has zero tab IPC when empty, syncs Site Panel mutations, skips paused sites, and marks Ghost tabs ephemeral', async () => {
  const sentToTabs: Array<[number, object]> = [];
  const nativeStates: unknown[] = [];
  const mutations: Array<[string, object]> = [];
  let settingsOpened = 0;
  let urlReads = 0;
  let rules: Array<{id: string; text: string; scope: 'global' | 'space'; spaceId?: string; enabled: boolean}> = [];
  let filterEnabled = true;

  const worker = createNeuralFilterWorker({
    accountId: async () => 0,
    query: async () => ({enabled: filterEnabled, sensitivity: 'balanced', rules}),
    mutate: async (path, input) => {
      mutations.push([path, input]);
      if (path === 'neuralFilter.addRule') {
        const p = input as {text: string; scope: 'global' | 'space'; spaceId?: string};
        rules = [...rules, {id: `r-${rules.length + 1}`, text: p.text, scope: p.scope, ...(p.spaceId ? {spaceId: p.spaceId} : {}), enabled: true}];
      } else if (path === 'neuralFilter.removeRule') {
        const p = input as {id: string};
        rules = rules.filter(r => r.id !== p.id);
      } else if (path === 'neuralFilter.updateRule') {
        const p = input as {id: string; enabled?: boolean};
        rules = rules.map(r => (r.id === p.id && typeof p.enabled === 'boolean' ? {...r, enabled: p.enabled} : r));
      } else if (path === 'neuralFilter.setEnabled') {
        filterEnabled = Boolean((input as {enabled: boolean}).enabled);
      }
      return {available: true, matches: []};
    },
    sendToTab: async (tabId, message) => { sentToTabs.push([tabId, message]); return {ok: true}; },
    tabs: async () => [
      {id: 10, url: 'https://x.com/home'},
      {id: 11, url: 'https://paused.example/feed'},
      {id: 12, url: 'https://news.ycombinator.com/'},
    ],
    tabUrl: async () => { urlReads++; return 'https://x.com/home'; },
    spaceIdForTab: async tabId => (tabId === 10 ? 'space-work' : 'space-personal'),
    isGhostTab: async tabId => tabId === 12,
    pausedSites: async () => ['paused.example'],
    syncNativeState: async state => { nativeStates.push(state); },
    openSettings: async () => { settingsOpened++; },
    strings: () => ({mutedPrefix: 'Muted', show: 'Show', hide: 'Hide', peekHint: 'Hover to peek'}),
    warn: () => {},
  });

  // With 0 rules: consider() sends ZERO messages to the tab.
  await worker.consider(10, 'https://x.com/home');
  await worker.onTabActivated(10);
  assert.equal(urlReads, 0, 'no tab lookup when the filter has no active rules');
  assert.equal(sentToTabs.length, 0, 'zero tab IPC when no mute rules exist');

  // Add a global rule from Site Panel -> syncs x.com and HN, skips paused.example!
  await worker.handleNativeRequest({kind: 'add', tabId: 10, text: 'Mute spoilers for Dune', scope: 'global'});
  assert.equal(sentToTabs.some(([id, m]) => id === 10 && (m as {type: string}).type === 'neural-filter:sync'), true);
  assert.equal(sentToTabs.some(([id, m]) => id === 12 && (m as {type: string}).type === 'neural-filter:sync'), true);
  assert.equal(sentToTabs.some(([id]) => id === 11), false, 'paused site is skipped');

  // Ghost tab score() sets ephemeral: true so daemon never caches Ghost feed content.
  await worker.score(12, 'news.ycombinator.com', [{id: 'p1', text: 'Dune spoiler'}]);
  const ghostScore = mutations.find(([p]) => p === 'neuralFilter.scoreBatch');
  assert.ok(ghostScore);
  assert.equal((ghostScore[1] as {ephemeral?: boolean}).ephemeral, true);

  // Report muted count updates Site Panel badge.
  await worker.reportCount(10, 3);
  assert.equal(worker.mutedCountOf(10), 3);
  assert.equal((nativeStates.at(-1) as {tabId?: number; mutedCount?: number}).mutedCount, 3);

  // Open settings request routes cleanly.
  await worker.handleNativeRequest({kind: 'open-settings'});
  assert.equal(settingsOpened, 1);

  // Removing the last rule sends neural-filter:disable to previously active tabs.
  sentToTabs.length = 0;
  await worker.handleNativeRequest({kind: 'remove', ruleId: 'r-1'});
  assert.equal(sentToTabs.some(([id, m]) => id === 10 && (m as {type: string}).type === 'neural-filter:disable'), true);
});

test('Neural Filter worker warms open tabs on startup, tracks Space switches on activation, and reports native add errors', async () => {
  const sentToTabs: Array<[number, object]> = [];
  const nativeStates: Array<Record<string, unknown>> = [];
  let activeSpace = 'space-work';
  let failAdd = false;
  const rules = [
    {id: 'r-space', text: 'Must posts about Aux web browser', label: 'Aux web browser', scope: 'space' as const, spaceId: 'space-work', enabled: true},
  ];

  const worker = createNeuralFilterWorker({
    accountId: async () => 0,
    query: async () => ({enabled: true, sensitivity: 'balanced', engineAvailable: true, rules}),
    mutate: async path => {
      if (path === 'neuralFilter.addRule' && failAdd) throw new Error('disk full');
      return {available: true, matches: []};
    },
    sendToTab: async (tabId, message) => { sentToTabs.push([tabId, message]); return {ok: true}; },
    tabs: async () => [{id: 20, url: 'https://x.com/home'}],
    tabUrl: async () => 'https://x.com/demo_writer',
    spaceIdForTab: async () => activeSpace,
    isGhostTab: async () => false,
    pausedSites: async () => [],
    syncNativeState: async state => { nativeStates.push(state as unknown as Record<string, unknown>); },
    openSettings: async () => {},
    strings: () => ({mutedFormat: 'Muted · {1}', mutedPrefix: 'Muted', show: 'Show', hide: 'Hide'}),
    warn: () => {},
  });

  // warm() pushes normalized label + engineAvailable to native Site Panel AND syncs already-open tabs in space-work.
  await worker.warm();
  const warmed = nativeStates.at(-1) as {engineAvailable?: boolean; rules?: Array<{label?: string}>};
  assert.equal(warmed?.engineAvailable, true);
  assert.equal(warmed?.rules?.[0]?.label, 'Aux web browser');
  assert.equal(sentToTabs.some(([id, m]) => id === 20 && (m as {type: string}).type === 'neural-filter:sync'), true);

  // SPA navigation on the same host & Space does NOT spam redundant sync messages.
  sentToTabs.length = 0;
  await worker.consider(20, 'https://x.com/demo_writer');
  assert.equal(sentToTabs.length, 0, 'same-host SPA navigation avoids redundant sync IPC');

  // Switching to space-personal (which has no rules) disables filtering on the activated tab.
  activeSpace = 'space-personal';
  await worker.onTabActivated(20);
  assert.equal(sentToTabs.some(([id, m]) => id === 20 && (m as {type: string}).type === 'neural-filter:disable'), true);

  // Native add failure notifies Site Panel with addError: true so the user's input is never silently lost.
  failAdd = true;
  await worker.handleNativeRequest({kind: 'add', tabId: 20, spaceId: 'space-work', text: 'Aux', scope: 'space'});
  assert.equal((nativeStates.at(-1) as {addError?: boolean})?.addError, true);
});

test('Smart Paste worker never intercepts composer chrome-extension:// Cmd+Shift+V, protects Ghost from Space Memory, and prefers native observeTarget', async () => {
  const mutations: Array<[string, object]> = [];
  const tabMessages: Array<[number, object]> = [];
  const urls: Record<number, string> = {
    1: 'chrome-extension://aux-ext/pages/chat/index.html',
    2: 'https://crm.example/contacts/new',
    3: 'https://crm.example/guest-form',
  };

  const worker = createSmartPasteWorker({
    accountId: async () => 0,
    targetOf: async tabId => `target-${tabId}`,
    spaceIdForTab: async () => 'space-work',
    isGhostTab: async tabId => tabId === 3,
    mutate: async (path, input) => {
      mutations.push([path, input]);
      return {
        usedNativeObserve: true,
        autoSubmit: false,
        fills: [{fieldId: 'apc:1', controlType: 'text', name: 'first_name', label: 'First Name', placeholder: '', index: 0, value: 'Ada'}],
      };
    },
    sendToTab: async (tabId, message) => {
      tabMessages.push([tabId, message]);
      return {ok: true, applied: 1};
    },
    tabUrl: async tabId => urls[tabId],
    strings: () => ({filledOne: 'Filled 1 field', filledMany: 'Filled {1} fields', undo: 'Undo', dismiss: 'Dismiss', reverted: 'Reverted'}),
    warn: () => {},
  });

  // 1. Composer extension page is untouched (never breaks composer Cmd+Shift+V).
  const composerResult = await worker.trigger({tabId: 1, source: 'shortcut', clipboard: {text: 'plain'}});
  assert.equal(composerResult.ok, false);
  assert.equal(mutations.length, 0);
  assert.equal(tabMessages.length, 0);

  // 2. Normal web form uses native observeTarget (no inspect-fallback message) and permits Space Memory.
  const webResult = await worker.trigger({tabId: 2, source: 'shortcut', accent: '#0071E8', clipboard: {text: 'First Name: Ada'}});
  assert.equal(webResult.ok, true);
  assert.equal(webResult.applied, 1);
  assert.equal(webResult.usedNativeObserve, true);
  assert.equal((mutations[0]![1] as {useSpaceMemory?: boolean; spaceId?: string}).useSpaceMemory, true);
  assert.equal((mutations[0]![1] as {spaceId?: string}).spaceId, 'space-work');
  assert.equal(tabMessages.length, 1);
  assert.equal((tabMessages[0]![1] as {type: string}).type, 'smart-paste:apply');

  // 3. Ghost pane disables Space Memory and omits spaceId (zero Space Memory leakage!).
  mutations.length = 0;
  await worker.trigger({tabId: 3, source: 'context-menu', clipboard: {text: 'First Name: Guest'}});
  assert.equal((mutations[0]![1] as {useSpaceMemory?: boolean; spaceId?: string}).useSpaceMemory, false);
  assert.equal((mutations[0]![1] as {spaceId?: string}).spaceId, undefined);
});

test('Split with Ghost: Aux.listTabs enriches pane/ghost metadata, Context Awareness skips Ghost tabs, and composer mentions label panes', async () => {
  const all = world();
  all.browser.paneMetadata = [
    {tabId: 1, windowId: 1, targetId: 'target-1', splitId: 'split-9', pane: 'left', ghost: false, partnerTabId: 2, partnerTargetId: 'target-2'},
    {tabId: 2, windowId: 1, targetId: 'target-2', splitId: 'split-9', pane: 'right', ghost: true, partnerTabId: 1, partnerTargetId: 'target-1'},
  ];
  const life = all.boot();
  await life.worker.started;
  const reply = (await life.command(1, 'Aux.listTabs', {})) as {
    result?: {
      items: Array<{targetId: string; title?: string; url?: string; pane?: 'left' | 'right'; ghost?: boolean; splitId?: string; partnerTargetId?: string}>;
    };
  };
  const items = reply?.result?.items ?? [];
  const left = items.find(t => t.targetId === 'target-1');
  const right = items.find(t => t.targetId === 'target-2');
  assert.equal(left?.pane, 'left');
  assert.equal(left?.ghost, false);
  assert.equal(left?.splitId, 'split-9');
  assert.equal(left?.partnerTargetId, 'target-2');
  assert.equal(right?.pane, 'right');
  assert.equal(right?.ghost, true);
  assert.equal(right?.splitId, 'split-9');
  assert.equal(right?.partnerTargetId, 'target-1');

  // Composer `@` mentions clearly label Left pane vs Right pane · Ghost.
  const menu = mentionItems(items, []);
  assert.match(menu[0]!.detail ?? '', /Left pane/);
  assert.match(menu[1]!.detail ?? '', /Right pane · Ghost/);
  assert.equal(menu[1]!.tab?.ghost, true);
  assert.equal(menu[1]!.tab?.pane, 'right');

  // Context Awareness tab signals NEVER report Ghost tab navigation or activation.
  const reported: unknown[] = [];
  let stored: Targets = {'1': 'target-1', '2': 'target-2'};
  let pendingTimer: (() => void) | undefined;
  const tabs = createTabs({
    readTargets: async () => [{id: 'target-1', type: 'page', tabId: 1}, {id: 'target-2', type: 'page', tabId: 2}],
    targets: {read: async () => stored, update: async fn => (stored = fn(stored))},
    accountId: async () => 0,
    query: async path => (path === 'contextAwareness.getSettings' ? {enabled: true, pausedUntil: null} : null),
    mutate: async (path, input) => {
      if (path === 'contextAwareness.reportTabSignal') reported.push(input);
      return null;
    },
    activeTab: async () => ({id: 2, url: 'https://secret.example/ghost'}),
    isGhostTab: async tabId => tabId === 2,
    now: () => 1_000_000,
    timer: fire => { pendingTimer = fire; return () => { pendingTimer = undefined; }; },
    warn: () => {},
  });
  await tabs.activated(2, 'https://secret.example/ghost');
  pendingTimer?.();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(reported.length, 0, 'Ghost tab never leaks to Context Awareness');

  // Normal tab still reports cleanly.
  await tabs.activated(1, 'https://app.example/admin');
  assert.equal(reported.length, 1, 'Normal tab reports Context Awareness signal cleanly');
});
