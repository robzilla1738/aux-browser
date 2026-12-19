import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Daemon} from '../platform/daemon.ts';
import type {BusEvent} from '../platform/event-bus.ts';
import {createChatPrefetch, FRESH_MS, HOLD_MS} from './chat-prefetch.ts';
import {elapsed, isWorkingChat, rangeOf, statusMark, type ChatItem, type Inbox} from './chat-row.ts';

const chat = (inbox?: Inbox, more: Partial<ChatItem> = {}): ChatItem => ({id: 'c1', updatedAt: '2026-12-09T10:00:00', status: 'idle', ...more, ...inbox ? {inbox} : {}});

test('the pill says the inbox status, with a timer while it asks or works', () => {
  assert.deepEqual(
    [statusMark(chat({status: 'approval', since: 5}, {status: 'suspended', suspension: {kind: 'action-confirmation'}})), statusMark(chat({status: 'approval', since: 5}, {status: 'suspended', suspension: {kind: 'approval'}})),
      statusMark(chat({status: 'question', since: 6})), statusMark(chat({status: 'failed', since: 7}, {status: 'errored'})), statusMark(chat({status: 'failed', since: 7}, {status: 'aborted'})),
      statusMark(chat({status: 'working', since: 8}, {status: 'running'})), statusMark(chat({status: 'working', since: 9, waiting: true})), statusMark(chat({status: 'plan', since: 10})), statusMark(chat({status: 'done', since: 11}))],
    [{kind: 'badge', text: 'Awaiting review', since: 5}, {kind: 'badge', text: 'Awaiting approval', since: 5}, {kind: 'badge', text: 'Awaiting answer', since: 6},
      {kind: 'pill', tone: 'failed', text: 'Failed'}, {kind: 'pill', tone: 'failed', text: 'Aborted'}, {kind: 'pill', tone: 'running', text: 'Working', since: 8},
      {kind: 'pill', tone: 'waiting', text: 'Waiting', since: 9}, {kind: 'pill', tone: 'plan', text: 'Plan ready'}, {kind: 'unread'}],
  );
  // A row without an inbox status (an older list) keeps the record's own mark.
  assert.deepEqual(statusMark(chat(undefined, {status: 'running'})), {kind: 'pill', tone: 'running', text: 'Running'});
  assert.deepEqual([0, 40, 134, 3600 + 5 * 60 + 9, 2 * 86_400 + 4 * 3600].map(seconds => elapsed(1000, 1000 + seconds * 1000)), ['0s', '40s', '2m 14s', '1h 05m', '2d 4h']);
  assert.equal(elapsed(5000, 1000), '0s', 'a clock behind the daemon reads no time, never a negative one');
});

test('the Working shelf holds running chats and those waiting on their work', () => {
  assert.deepEqual([chat({status: 'working', since: 1}), chat({status: 'working', since: 1, waiting: true}), chat({status: 'done', since: 1}, {status: 'running'}), chat(undefined, {status: 'running'})].map(isWorkingChat), [true, true, false, true]);
});

test('a settle drag covers the rows between where it began and where it is, either way', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual([rangeOf(ids, 'b', 'd'), rangeOf(ids, 'c', 'a'), rangeOf(ids, 'b', 'b'), rangeOf(ids, 'b', 'gone'), rangeOf(ids, 'gone', 'b')], [['b', 'c', 'd'], ['a', 'b', 'c'], ['b'], ['b'], []]);
});

test('a row rested on is read ahead once, the opened chat takes that read, and it lets go a second after', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let clock = 0;
  const asked: string[] = [], listeners: ((event: BusEvent) => void)[] = [];
  const daemon = {binding: async () => ({accountId: 4, browserProfile: null}), query: async (path: string) => (asked.push(path), {path, at: clock})} as unknown as Daemon;
  const prefetch = createChatPrefetch(daemon, (_names, listener) => (listeners.push(listener), () => {}), () => clock);
  const opening = (path: string, signal?: AbortSignal) => prefetch.daemon.query(path, {accountId: 4, sessionId: 'c1'}, signal);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  const release = prefetch.hold('c1');
  await settle();
  assert.deepEqual(asked, ['sessions.get', 'sessions.transcriptPage']);
  assert.deepEqual(await opening('sessions.get'), {path: 'sessions.get', at: 0});
  await opening('sessions.get');
  assert.equal(asked.length, 3, 'a read is taken once');
  await opening('sessions.transcriptPage', new AbortController().signal);
  assert.equal(asked.length, 4, 'a read with its own signal goes to the daemon');
  assert.deepEqual(await prefetch.daemon.query('sessions.transcriptPage', {accountId: 4, sessionId: 'c1', withoutToolOutput: true}), {path: 'sessions.transcriptPage', at: 0});
  assert.equal(asked.length, 4, 'the transcript is read ahead as the chat reads it, without finished turns\' tool output');

  // Held on, an old read is read again; a change to the chat drops what was read.
  clock = FRESH_MS + 1;
  prefetch.hold('c1')();
  await settle();
  assert.equal(asked.length, 6);
  listeners.forEach(listener => listener({name: 'session:updated', data: {sessionId: 'c1'}}));
  await opening('sessions.get');
  assert.equal(asked.length, 7);

  prefetch.hold('c2');
  await settle();
  release();
  t.mock.timers.tick(HOLD_MS);
  assert.equal(asked.length, 9);
  await prefetch.daemon.query('sessions.get', {accountId: 4, sessionId: 'c2'});
  assert.equal(asked.length, 9, 'another chat still held keeps its read');
});
