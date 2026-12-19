import assert from 'node:assert/strict';
import test from 'node:test';
import {CHAT_STATES, chatState, createFeed, feedReply} from './stores/chatState.mjs';

const at = minute => new Date(Date.UTC(2026, 10, 8, 12, minute)).toISOString();
const finished = {startedAt: at(1), finishedAt: at(5)};
const chat = extra => ({status: 'idle', readAt: at(0), updatedAt: at(5), latestRun: finished, ...extra});

test('the states, in precedence order', () => {
  assert.deepEqual(CHAT_STATES, ['approval', 'answer', 'limited', 'failed', 'working', 'waiting', 'done', 'idle']);
  const rows = [
    // An open request wins over everything; an answered one is the run going on.
    [{status: 'suspended', suspension: {kind: 'approval'}}, 'approval'],
    [{status: 'suspended', suspension: {kind: 'action-confirmation'}}, 'approval'],
    [{status: 'suspended', suspension: {kind: 'ask-user-question'}}, 'answer'],
    [{status: 'suspended', suspension: {kind: 'approval', response: {verdict: 'allow'}}}, 'working'],
    [{status: 'running'}, 'working'],
    // Stopped by the user: idle, seen or not.
    [{status: 'interrupted', latestRun: {...finished, abortReason: {kind: 'aborted-by-user'}}}, 'idle'],
    [{status: 'aborted', latestRun: {...finished, abortReason: {kind: 'aborted-by-user'}}}, 'idle'],
    [{status: 'aborted', latestRun: finished}, 'idle'],
    // A restart, a shutdown or an error: failed until seen.
    [{status: 'aborted', latestRun: {...finished, abortReason: {kind: 'daemon-restart'}}}, 'failed'],
    [{status: 'aborted', latestRun: {...finished, abortReason: {kind: 'shutdown'}}}, 'failed'],
    [{status: 'errored', latestRun: {...finished, abortReason: {kind: 'error', error: 'boom'}}}, 'failed'],
    [{status: 'errored', latestRun: {startedAt: at(1)}}, 'failed'],
    [{status: 'errored', readAt: at(5)}, 'idle'],
    [{status: 'errored', readAt: at(9), latestRun: {startedAt: at(1)}}, 'idle'],
    // An armed automation outranks done.
    [{waitingForEvents: true}, 'waiting'],
    // Done until seen; a run the user stopped, or no run yet, is idle.
    [{}, 'done'],
    [{readAt: at(5)}, 'idle'],
    [{readAt: new Date(0).toISOString()}, 'done'],
    [{latestRun: {...finished, abortReason: {kind: 'aborted-by-user'}}}, 'idle'],
    [{latestRun: {startedAt: at(0)}}, 'idle'],
    // An ephemeral CLI chat's visit (seenAt) clears done and failed as readAt does.
    [{seenAt: at(6)}, 'idle'],
    [{status: 'errored', seenAt: at(6)}, 'idle'],
    [{seenAt: at(4)}, 'done'],
  ];
  for (const [extra, state] of rows) assert.equal(chatState(chat(extra)), state, JSON.stringify(extra));
});

test('a feed rebuilds on a change or its TTL, and its revision moves only with its content', async () => {
  let clock = 1_000_000, content = {rows: ['a']}, builds = 0;
  const feed = createFeed(async () => (builds++, structuredClone(content)), {ttlMs: 5000, now: () => clock});
  const first = await feedReply(feed);
  assert.deepEqual(first, {rows: ['a'], revision: clock});
  assert.deepEqual(await feedReply(feed, String(first.revision)), {unchanged: true, revision: first.revision});
  assert.equal(builds, 1, 'a poll within the TTL reads the built feed');
  clock += 6000;
  assert.deepEqual(await feedReply(feed, first.revision), {unchanged: true, revision: first.revision}, 'the same content keeps its revision');
  assert.equal(builds, 2);
  content = {rows: ['a', 'b']};
  feed.invalidate();
  const [second, together] = await Promise.all([feedReply(feed, first.revision), feedReply(feed, first.revision)]);
  assert.equal(builds, 3, 'polls during a build share it');
  assert.deepEqual(second, together);
  assert.deepEqual(second.rows, ['a', 'b']);
  assert.ok(second.revision > first.revision);
  assert.deepEqual((await feedReply(feed, second.revision + 1)).rows, ['a', 'b'], 'a revision ahead of this daemon gets the whole feed');
  assert.deepEqual((await feedReply(feed, '')).rows, ['a', 'b'], 'no revision gets the whole feed');
});

test('limited: a run that failed on a usage limit, until a new run starts; its row carries the reset time', async () => {
  const {chatFields} = await import('./stores/chatState.mjs');
  const limited = {...finished, finalAssistantMessage: [{role: 'assistant', stopReason: 'error', failure: {class: 'usage_limit', retryable: true, resetAt: at(30)}}]};
  assert.equal(chatState(chat({status: 'errored', latestRun: limited})), 'limited');
  assert.equal(chatState(chat({status: 'errored', readAt: at(9), latestRun: limited})), 'limited', 'seeing it changes nothing');
  assert.equal(chatState(chat({status: 'running', latestRun: limited})), 'working');
  assert.equal(chatState(chat({status: 'suspended', suspension: {kind: 'approval'}, latestRun: limited})), 'approval');
  assert.deepEqual(chatFields(chat({status: 'errored', latestRun: limited})), {state: 'limited', resetAt: at(30)});
  const noReset = {...limited, finalAssistantMessage: [{role: 'assistant', failure: {class: 'usage_limit', retryable: true}}]};
  assert.deepEqual(chatFields(chat({status: 'errored', latestRun: noReset})), {state: 'limited'});
  const signedOut = {...limited, finalAssistantMessage: [{role: 'assistant', failure: {class: 'signed_out', retryable: false}}]};
  assert.deepEqual(chatFields(chat({status: 'errored', latestRun: signedOut})), {state: 'failed'});
});

test('T3-05: the notification gate notifies a new request and a new completion once, never on first sight or archived', async () => {
  const {createNotificationGate} = await import('./notification-gate.mjs');
  const gate = createNotificationGate(), running = {attention: null, settled: false, completedAt: null};
  const done = at => ({attention: null, settled: true, completedAt: at}), asking = key => ({attention: key, settled: false, completedAt: null});
  assert.equal(gate.observe('a', undefined, done(1)), null, 'first sight');
  assert.equal(gate.observe('a', running, done(1)), null, 'the first sight\'s completion stays handled');
  assert.equal(gate.observe('a', running, done(2)), 'completion');
  assert.equal(gate.observe('a', done(2), done(2)), null, 'deduplicated by completedAt');
  assert.equal(gate.observe('a', running, asking('approval:t1')), 'input');
  assert.equal(gate.observe('a', asking('approval:t1'), asking('approval:t1')), null, 'the same request once');
  assert.equal(gate.observe('a', asking('approval:t1'), asking('approval:t2')), 'input');
  assert.equal(gate.observe('a', running, done(3), {archived: true}), null);
  assert.equal(gate.observe('a', running, done(3)), null, 'an archived completion stays handled');
  assert.equal(gate.observe('a', running, done(4), {quiet: true}), null, 'a stopped run');
  assert.equal(gate.observe('a', running, done(5)), 'completion');
});
