import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createCliStatus} from './cli-status.mjs';
import {CONTINUE_TEXT, MAX_OVERDUE_ARM_MS, createLimitRecovery, limitRecoveryCommand} from './limit-recovery.mjs';

const NOW = Date.parse('2026-11-08T12:00:00Z'), iso = ms => new Date(ms).toISOString();
const limited = ({resetAt = iso(NOW + 3_600_000), finishedAt = iso(NOW - 60_000), ...chat} = {}) => ({id: 'c', status: 'idle', ...chat,
  latestRun: {turnId: 't1', finishedAt, finalAssistantMessage: [{role: 'assistant', failure: {class: 'usage_limit', retryable: true, resetAt}}]}});

test('limitRecoveryCommand: arm once on request, resume when due, refuse expired, overdue, archived and open requests', () => {
  const key = `c:t1:${NOW + 3_600_000}`;
  const rows = [
    ['not asked', limited(), {}, null],
    ['asked', limited(), {arm: true}, {type: 'arm', key, resetAt: iso(NOW + 3_600_000)}],
    ['armed, not yet due', limited(), {recovery: {key}}, null],
    ['armed and due', limited(), {recovery: {key}, nowMs: NOW + 3_600_000}, {type: 'resume', key}],
    ['a window that had passed when the run ended', limited({resetAt: iso(NOW - 120_000)}), {arm: true}, null],
    ['more than a day overdue', limited({resetAt: iso(NOW - MAX_OVERDUE_ARM_MS - 1000), finishedAt: iso(NOW - MAX_OVERDUE_ARM_MS - 2000)}), {arm: true}, null],
    ['archived', limited({archivedAt: iso(NOW)}), {arm: true}, null],
    ['waiting on the user', limited({suspension: {kind: 'approval'}}), {arm: true}, null],
    ['another failure', {...limited(), latestRun: {turnId: 't1', finalAssistantMessage: [{failure: {class: 'transport'}}]}}, {arm: true}, null],
  ];
  for (const [name, chat, options, expected] of rows) assert.deepEqual(limitRecoveryCommand(chat, {nowMs: NOW, ...options}), expected, name);
});

test('Resume at reset: armed and kept, continued once when due, and cancelled by a new user message', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: NOW});
  const root = mkdtempSync(path.join(tmpdir(), 'aux-limit-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  let chat = limited();
  const runs = [], listeners = [];
  const s = {SessionStore: {get: () => chat, getLatestTurn: () => chat.latestRun}, getAccountRoot: () => root, AccountRegistry: {getAll: () => ({accounts: []})},
    GlobalAgentSessionServer: {startRun: async (accountId, sessionId, run) => { await run({prompt: message => runs.push(message.content[0].text)}); }},
    EventBus: {on: (event, listener) => listeners.push(listener)}, logger: {warn() {}}};
  const recovery = createLimitRecovery(s);
  assert.deepEqual(recovery.limit(0, 'c'), {resetAt: iso(NOW + 3_600_000), armed: false});
  assert.deepEqual(recovery.resumeAtReset(0, 'c'), {resetAt: iso(NOW + 3_600_000), armed: true});
  assert.deepEqual(recovery.resumeAtReset(0, 'c'), {resetAt: iso(NOW + 3_600_000), armed: true}, 'asking again is a no-op');
  assert.equal(JSON.parse(readFileSync(path.join(root, 'usage-limit-recovery.json'), 'utf8')).recoveries.c.key, `c:t1:${NOW + 3_600_000}`);
  t.mock.timers.tick(3_600_000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(runs, [CONTINUE_TEXT]);
  assert.deepEqual(recovery.limit(0, 'c').armed, false, 'it ran once and is gone');

  chat = limited({resetAt: iso(NOW + 7_200_000), finishedAt: iso(NOW + 3_600_000 + 1000)});
  recovery.resumeAtReset(0, 'c');
  listeners[0]({data: {accountId: 0, sessionId: 'c', messageRole: 'user'}});
  assert.deepEqual(recovery.limit(0, 'c').armed, false, 'a new user message cancels it');
  t.mock.timers.tick(7_200_000);
  assert.deepEqual(runs, [CONTINUE_TEXT]);
  assert.throws(() => createLimitRecovery({...s, SessionStore: {get: () => ({id: 'c'}), getLatestTurn: () => null}}).resumeAtReset(0, 'c'), /can’t resume at its reset/);
});

test('a coding CLI\'s status: each change keeps the parts it doesn\'t name, and the oldest chats are let go', () => {
  const status = createCliStatus({limit: 2, now: () => NOW});
  status.take({sessionId: 'a', provider: 'claude-code', limits: [{id: 'five_hour', kind: 'session', label: '5-hour', usedPercent: 80}]});
  assert.deepEqual(status.take({sessionId: 'a', provider: 'claude-code', retry: {attempt: 1, message: 'Overloaded'}}), {provider: 'claude-code',
    retry: {attempt: 1, message: 'Overloaded'}, limits: [{id: 'five_hour', kind: 'session', label: '5-hour', usedPercent: 80}], context: null, title: null, updatedAt: iso(NOW)});
  assert.equal(status.take({sessionId: 'a', provider: 'claude-code', retry: null}).retry, null);
  status.take({sessionId: 'b', provider: 'openai-codex', context: {used: 10, size: 100}});
  status.take({sessionId: 'c', provider: 'openai-codex', title: 'Fix login'});
  assert.equal(status.get('a'), null);
  assert.deepEqual(status.get('c').title, 'Fix login');
  assert.equal(status.take({provider: 'openai-codex'}), null);
});
