import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {IDLE_TAB_RETRY_MS, scheduleIdleTabs} from '../src/lifecycle/idle-tabs.ts';

// No browser connects here: a command for a profile fails once the bridge's wait for its connection is over, which is
// short for this daemon (8 s in the product).
const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}}), {daemon} = server.running;
const sql = (text, ...args) => daemon.data.stateSqlite(0).prepare(text)[/^\s*select/i.test(text) ? 'all' : 'run'](...args);
after(() => server.close());

test('one deadline follows the earliest tab and failed scans retry without overlapping', async () => {
  let now = 0, timer, scans = 0, next = 300_000, stopping = false, failure = false, held;
  const scheduler = scheduleIdleTabs({
    now: () => now, stopping: () => stopping,
    timer: (work, delayMs) => {
      const entry = {at: now + delayMs, work};
      assert.equal(timer, undefined);
      timer = entry;
      return () => { if (timer === entry) timer = undefined; };
    },
    async scan() {
      scans++;
      if (held) await held.promise;
      if (failure) throw new Error('Fixture unavailable');
      return next;
    },
  });
  async function fire() {
    const fired = timer;
    timer = undefined;
    now = fired.at;
    await fired.work();
  }
  scheduler.changed();
  scheduler.changed();
  await fire();
  assert.deepEqual([scans, timer.at], [1, 300_000]);

  now = 25_000;
  next = 65_000;
  scheduler.changed();
  assert.equal(timer.at, 25_050, 'a change wakes the existing deadline early');
  await fire();
  assert.deepEqual([scans, timer.at], [2, 65_000]);

  held = Promise.withResolvers();
  const due = fire(), concurrent = scheduler.flush();
  assert.equal(scans, 3, 'the requested scan waits for the one in progress');
  next = Infinity;
  held.resolve();
  held = undefined;
  await Promise.all([due, concurrent]);
  assert.deepEqual([scans, timer], [4, undefined]);

  failure = true;
  await assert.rejects(scheduler.flush(), /Fixture unavailable/);
  assert.equal(timer.at, now + IDLE_TAB_RETRY_MS);
  stopping = true;
  await fire();
  assert.deepEqual([scans, timer], [5, undefined]);
});

test('a quiet chat\'s owned tabs are closed when the browser confirms; recent chats and borrowed tabs stay', async () => {
  const old = Math.floor(Date.now() / 1000) - 20 * 60, tab = (chatId, id, ownership, target) =>
    sql('insert into session_tabs (id, session_id, ownership, source, target_id, url, data, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, chatId, ownership, 'agent', target, 'https://x.example', '{}', old, old);
  // Made through the store, so neither is loading in the agent server (a new chat from sessions.create warms at once).
  const quiet = daemon.lifecycle.sessions.insert(0, {title: 'Quiet'}), recent = daemon.lifecycle.sessions.insert(0, {title: 'Recent'});
  for (const chat of [quiet, recent]) sql('update sessions set browser_binding = ? where id = ?', JSON.stringify({profileId: 'Default', browserMode: 'default', windowId: 7}), chat.id);
  sql('update sessions set updated_at = ? where id = ?', old, quiet.id);
  tab(quiet.id, 't-closes', 'owned', 'target-a');
  tab(quiet.id, 't-unconfirmed', 'owned', 'target-b');
  tab(quiet.id, 't-borrowed', 'borrowed', 'target-c');
  tab(recent.id, 't-recent', 'owned', 'target-d');
  const sent = [], run0 = daemon.bridge.runCommand;
  daemon.bridge.runCommand = async (command, route) => {
    sent.push([command.params.targetId, route.profileId, route.windowId]);
    return {closed: command.params.targetId === 'target-a'};
  };
  try {
    await daemon.lifecycle.flushIdleTabs();
  } finally {
    daemon.bridge.runCommand = run0;
  }
  assert.deepEqual(sent.sort(), [['target-a', 'Default', 7], ['target-b', 'Default', 7]]);
  assert.deepEqual(sql('select id from session_tabs order by id').map(row => row.id), ['t-borrowed', 't-recent', 't-unconfirmed']);
});

test('shortening the setting schedules existing tabs before the next maintenance round', {timeout: 10_000}, async () => {
  const fixture = await startTestDaemon(), {daemon: app} = fixture.running;
  const api = await fixture.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  const db = app.data.stateSqlite(0);
  const old = Math.floor(Date.now() / 1000) - 7 * 60;
  const chat = app.lifecycle.sessions.insert(0, {title: 'Quiet for seven minutes'});
  db.prepare('UPDATE sessions SET updated_at = ?, browser_binding = ? WHERE id = ?')
    .run(old, JSON.stringify({profileId: 'Default', browserMode: 'default', windowId: 7}), chat.id);
  db.prepare(`INSERT INTO session_tabs (id, session_id, ownership, source, target_id, url)
    VALUES ('deadline-tab', ?, 'owned', 'agent', 'deadline-target', 'https://x.example')`).run(chat.id);
  const sent = [];
  app.bridge.runCommand = async command => { sent.push(command.params.targetId); return {closed: true}; };
  try {
    await app.bus.emit('session:tabs-updated', {accountId: 0, sessionId: chat.id});
    await app.lifecycle.flushIdleTabs();
    assert.deepEqual(sent, [], 'the previous fifteen-minute setting keeps the tab');
    await caller.settings.set({accountId: 0, key: 'agentTabs', value: {closeAfterIdleMinutes: 5}});
    for (let attempt = 0; !sent.length && attempt < 100; attempt++) await delay(15);
    assert.deepEqual(sent, ['deadline-target']);
    assert.equal(db.prepare('SELECT count(*) AS count FROM session_tabs WHERE session_id = ?').get(chat.id).count, 0);
    assert.equal(app.lifecycle.sessions.get(0, chat.id).title, 'Quiet for seven minutes');
  } finally {
    await fixture.close();
  }
});

test('first connect: the tab group cleared twice keeping recorded tabs, detached tabs removed and their chat told, once per profile', async t => {
  const chat = daemon.lifecycle.sessions.insert(0, {title: 'Research'}), now = Math.floor(Date.now() / 1000);
  sql('update sessions set browser_binding = ?, active_tab_target_id = ? where id = ?', JSON.stringify({profileId: 'Work', browserMode: 'default'}), 'gone-1', chat.id);
  const put = (id, target, title) => sql('insert into session_tabs (id, session_id, ownership, source, target_id, url, data, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, chat.id, 'owned', 'agent', target, `https://${target}.example`, JSON.stringify({title, url: `https://${target}.example`}), now, now);
  put('k-1', 'kept-1', 'Kept');
  put('g-1', 'gone-1', 'Frost dates');
  const sent = [], run0 = daemon.bridge.runCommand;
  daemon.bridge.runCommand = async (command, route) => {
    sent.push([command.method, command.params.keepTargetIds?.slice().sort() ?? command.params, route.profileId]);
    return command.method === 'Aux.listTabs' ? {items: [{id: '1', targetId: 'kept-1', url: 'https://kept-1.example'}]} : {success: true, closedCount: 0};
  };
  try {
    // The 2 s between the two clears pass on a mocked clock, a tenth of a second each turn of the event loop.
    t.mock.timers.enable({apis: ['setTimeout']});
    const first = daemon.lifecycle.reconcileTabs({accountId: 0, profileId: 'Work', browserMode: 'default'});
    while (sent.filter(([method]) => method === 'Aux.clearAiTabsGroup').length < 2) await new Promise(setImmediate).then(() => t.mock.timers.tick(100));
    await first;
    t.mock.timers.reset();
    await daemon.lifecycle.reconcileTabs({accountId: 0, profileId: 'Work', browserMode: 'default'});
  } finally {
    daemon.bridge.runCommand = run0;
  }
  // The idle sweep that ends the run may close the first case's leftover tab: only the reconciliation's own commands here.
  assert.deepEqual(sent.filter(([method]) => method !== 'Aux.controlTab'), [['Aux.clearAiTabsGroup', ['gone-1', 'kept-1'], 'Work'], ['Aux.clearAiTabsGroup', ['gone-1', 'kept-1'], 'Work'], ['Aux.listTabs', {accountId: 0}, 'Work']], 'once per profile');
  assert.deepEqual(sql('select id from session_tabs where session_id = ?', chat.id).map(row => row.id), ['k-1']);
  const after = daemon.lifecycle.sessions.get(0, chat.id);
  assert.equal(after.activeTabTargetId ?? null, null);
  const told = (await daemon.lifecycle.sessions.listAllMessageRows(0, chat.id)).map(row => row.msg).find(row => row.kind === 'recovery');
  assert.deepEqual([told.role, told.metadata, told.content.split('\n')[1]], ['system-message', {}, 'Detached tabs: Frost dates (https://gone-1.example)']);
});
