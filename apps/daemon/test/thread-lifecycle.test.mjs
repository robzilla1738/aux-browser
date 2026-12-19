import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {FileJsonStoreBackend} from '../src/data/json-file.ts';
import {
  classifyNeedsYou,
  createThreadLifecycleService,
  isReadyToReviewPr,
  selectNeedsYouQueue,
  shouldAutoSettleIdle,
  shouldAutoWake,
} from '../src/lifecycle/thread-lifecycle.ts';
import {startTestDaemon} from './helpers.mjs';

function makeTempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-lifecycle-test-'));
  const store = new FileJsonStoreBackend(path.join(dir, 'thread-lifecycle.json'), {version: 1, accounts: {}});
  return {dir, store, cleanup: () => rmSync(dir, {recursive: true, force: true})};
}

function makeBus() {
  const listeners = new Map();
  const emitted = [];
  return {
    emitted,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    emit(event, data) {
      emitted.push({event, data});
      for (const fn of listeners.get(event) ?? []) fn({data});
    },
  };
}

test('classifyNeedsYou & selectNeedsYouQueue prioritize approvals, secret cards, errors, and ready PRs', () => {
  const nowMs = Date.parse('2026-12-08T12:00:00Z');
  const sessions = [
    {
      id: 'pr-ready',
      title: 'Fix navbar',
      status: 'idle',
      updatedAt: '2026-12-08T11:55:00Z',
    },
    {
      id: 'err-chat',
      title: 'Broken migration',
      status: 'errored',
      updatedAt: '2026-12-08T11:50:00Z',
      error: {title: 'SQLite constraint failed'},
    },
    {
      id: 'secret-chat',
      title: 'Deploy staging',
      status: 'suspended',
      updatedAt: '2026-12-08T11:45:00Z',
      suspension: {kind: 'secret-request', request: {label: 'STRIPE_KEY'}},
    },
    {
      id: 'approval-chat',
      title: 'Delete old branch',
      status: 'suspended',
      updatedAt: '2026-12-08T11:58:00Z',
      suspension: {kind: 'approval', request: {message: 'Run git branch -D'}},
    },
    {
      id: 'idle-chat',
      title: 'Normal chat',
      status: 'idle',
      updatedAt: '2026-12-08T11:59:00Z',
    },
  ];
  const prs = new Map([
    ['pr-ready', {number: 42, url: 'https://github.com/o/r/pull/42', state: 'open', checks: 'passing', review: 'approved'}],
    ['idle-chat', {number: 99, url: 'https://github.com/o/r/pull/99', state: 'open', checks: 'failing'}],
  ]);

  assert.equal(isReadyToReviewPr(prs.get('pr-ready')), true);
  assert.equal(isReadyToReviewPr(prs.get('idle-chat')), false);
  assert.equal(classifyNeedsYou(sessions[2], null)?.reason, 'secret');
  assert.equal(classifyNeedsYou(sessions[2], null)?.detail, 'STRIPE_KEY');

  const queue = selectNeedsYouQueue(sessions, {}, {nowMs, prFor: s => prs.get(s.id) ?? null});
  assert.deepEqual(
    queue.map(item => [item.sessionId, item.reason]),
    [
      ['approval-chat', 'approval'],
      ['secret-chat', 'secret'],
      ['err-chat', 'error'],
      ['pr-ready', 'pr-ready'],
    ],
  );

  // Settled, snoozed, dismissed, or excluded threads leave the Needs You queue.
  const filtered = selectNeedsYouQueue(
    sessions,
    {
      'approval-chat': {settledAt: '2026-12-08T11:59:00Z'},
      'secret-chat': {snoozedUntil: '2026-12-08T13:00:00Z', snoozeWakeOn: ['timer']},
      'err-chat': {needsYouDismissedAt: '2026-12-08T11:55:00Z'},
    },
    {nowMs, excludeSessionId: 'pr-ready', prFor: s => prs.get(s.id) ?? null},
  );
  assert.deepEqual(filtered, []);
});

test('thread lifecycle service: settle, snooze + auto-wake, auto-settle on PR merge & idle days, dismiss, and thread groups', async () => {
  const {store, cleanup} = makeTempStore();
  let clockMs = Date.parse('2026-12-08T12:00:00Z');
  const bus = makeBus();
  const cleanupCalls = [];
  const sessions = new Map([
    ['s1', {id: 's1', title: 'Auth refactor', status: 'idle', updatedAt: new Date(clockMs - 10 * 86_400_000).toISOString()}],
    ['s2', {id: 's2', title: 'PR #12 work', status: 'idle', updatedAt: new Date(clockMs - 3_600_000).toISOString()}],
    ['s3', {id: 's3', title: 'Pinned chat', status: 'idle', pinnedAt: new Date(clockMs).toISOString(), updatedAt: new Date(clockMs - 30 * 86_400_000).toISOString()}],
  ]);
  const settings = {autoSettleOnPrMerge: true, autoSettleIdleDays: 7};
  const service = createThreadLifecycleService({
    store,
    listSessions: () => [...sessions.values()],
    getSession: (_a, id) => sessions.get(id),
    accountIds: () => [0],
    getSettings: () => settings,
    onSettleCleanup: async (accountId, sessionId) => {
      cleanupCalls.push([accountId, sessionId]);
      return {stoppedServers: true, hooksRun: 1, removedWorktree: null};
    },
    bus,
    now: () => clockMs,
    schedule: () => ({unref() {}}),
    cancel: () => {},
  });

  try {
    // Invalid snooze timestamp throws explicit validation error (never RangeError)
    assert.throws(
      () => service.snooze(0, 's2', 'not-a-valid-date', ['timer']),
      error => {
        assert.notEqual(error?.name, 'RangeError');
        assert.match(String(error?.message ?? error), /Invalid snooze timestamp/);
        return true;
      },
    );

    // Snooze with wake triggers
    const until = new Date(clockMs + 3_600_000).toISOString();
    const snoozed = service.snooze(0, 's2', until, ['timer', 'error', 'pr']);
    assert.equal(snoozed.snoozedUntil, until);
    assert.deepEqual(snoozed.snoozeWakeOn, ['timer', 'error', 'pr']);
    assert.equal(shouldAutoWake({snoozedUntil: until, snoozeWakeOn: ['timer', 'error']}, 'approval', clockMs), false);
    assert.equal(shouldAutoWake({snoozedUntil: until, snoozeWakeOn: ['timer', 'error']}, 'error', clockMs), true);

    // Auto-wake on error status change
    bus.emit('session:status-changed', {accountId: 0, sessionId: 's2', from: 'running', to: 'errored'});
    assert.equal(service.snapshot(0, 's2').threads.s2, undefined, 'snooze clears on error wake');

    // Snooze again and auto-wake via timer sweep
    service.snooze(0, 's2', new Date(clockMs + 60_000).toISOString(), ['timer']);
    clockMs += 120_000;
    const swept = await service.sweepAccount(0);
    assert.deepEqual(swept.woken, ['s2']);
    // Idle auto-settle settles s1 (>7 days old) but never pinned s3!
    assert.deepEqual(swept.settled, ['s1']);
    assert.equal(shouldAutoSettleIdle(sessions.get('s3'), undefined, 7, clockMs), false);
    assert.equal(cleanupCalls.length, 1);

    // Auto-settle on PR merge event
    await service.handlePrEvent(0, 's2', {kind: 'merged', state: 'MERGED'});
    assert.ok(service.snapshot(0, 's2').threads.s2?.settledAt, 'PR merge auto-settles s2');

    // Unsettle / reopen
    const reopened = await service.settle(0, 's2', false);
    assert.equal(reopened.settledAt, null);

    // Thread groups via drag-onto-thread (`targetSessionId`) + rename + ungroup
    const grouped = service.setGroup(0, 's1', {groupId: 'new', targetSessionId: 's2', groupName: 'Release prep'});
    assert.ok(grouped.groupId);
    assert.equal(grouped.groupName, 'Release prep');
    assert.deepEqual(grouped.sessionIds.sort(), ['s1', 's2']);

    const renamed = service.setGroup(0, 's1', {groupId: grouped.groupId, groupName: 'Launch week'});
    assert.equal(renamed.groupName, 'Launch week');
    assert.equal(service.snapshot(0).threads.s2.groupName, 'Launch week');

    service.setGroup(0, 's1', {groupId: null});
    service.setGroup(0, 's2', {groupId: null});
    assert.equal(service.snapshot(0).groups.length, 0, 'orphan groups prune automatically');

    // Dismiss Needs You suppresses until updatedAt advances
    sessions.set('s2', {...sessions.get('s2'), status: 'errored', updatedAt: new Date(clockMs).toISOString()});
    assert.equal(service.needsYou(0).count, 1);
    service.dismissNeedsYou(0, 's2');
    assert.equal(service.needsYou(0).count, 0);
    clockMs += 5000;
    sessions.set('s2', {...sessions.get('s2'), updatedAt: new Date(clockMs).toISOString()});
    assert.equal(service.needsYou(0).count, 1, 'newer thread update resurfaces Needs You');
  } finally {
    service.stop();
    cleanup();
  }
});

test('daemon tRPC sessions.* lifecycle RPCs and settings persistence work end to end', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api();
    const accountId = 0;

    // Create two chats
    const first = await api.call('sessions.create', {accountId, title: 'First chat'});
    const second = await api.call('sessions.create', {accountId, title: 'Second chat'});

    // Unset lifecycle fields are omitted on preview items & get (zero clutter / schema compatibility)
    const cleanGet = await api.call('sessions.get', {accountId, sessionId: first.id});
    assert.equal('settledAt' in cleanGet, false);
    assert.equal('groupId' in cleanGet, false);

    // Group via drag-onto-thread
    const grouped = await api.call('sessions.setGroup', {
      accountId,
      sessionId: first.id,
      groupId: 'new',
      groupName: 'Backend',
      targetSessionId: second.id,
    });
    assert.equal(grouped.groupName, 'Backend');
    assert.deepEqual(grouped.sessionIds.sort(), [first.id, second.id].sort());

    const enriched = await api.call('sessions.get', {accountId, sessionId: first.id});
    assert.equal(enriched.groupId, grouped.groupId);
    assert.equal(enriched.groupName, 'Backend');

    // Snooze & wake
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const snoozed = await api.call('sessions.snooze', {
      accountId,
      sessionId: first.id,
      until: futureIso,
      wakeOn: ['timer', 'approval'],
    });
    assert.equal(snoozed.snoozedUntil, futureIso);

    // Settle clears snooze
    const settled = await api.call('sessions.settle', {accountId, sessionId: first.id, settled: true});
    assert.ok(settled.settledAt);
    const snap = await api.call('sessions.lifecycle', {accountId});
    assert.ok(snap.threads[first.id]?.settledAt);
    assert.equal(snap.threads[first.id]?.snoozedUntil ?? null, null);
    assert.equal(snap.groups.length, 1);

    // Settings persistence for stripAiCoAuthoredBy & threadLifecycle
    await api.call('settings.set', {accountId, key: 'stripAiCoAuthoredBy', value: false});
    assert.equal(await api.call('settings.get', {accountId, key: 'stripAiCoAuthoredBy'}), false);
    await api.call('settings.set', {
      accountId,
      key: 'threadLifecycle',
      value: {autoSettleOnPrMerge: true, autoSettleIdleDays: 14},
    });
    assert.deepEqual(await api.call('settings.get', {accountId, key: 'threadLifecycle'}), {
      autoSettleOnPrMerge: true,
      autoSettleIdleDays: 14,
    });
  } finally {
    await server.close();
  }
});
