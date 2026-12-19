import assert from 'node:assert/strict';
import {test} from 'node:test';
import {slice} from '../../platform/slice.ts';
import {DaemonError, isUnreachable} from '../../platform/daemon.ts';
import {failureText, whenReachable} from '../session/reach.ts';
import {firstMessages, sendWhenItCan, FIRST_MESSAGE} from './first-message.ts';

function worker(kept?: string) {
  const asked: object[] = [];
  return {
    asked,
    send: async (message: {op: string; text?: string}) => {
      asked.push(message);
      if (message.op === 'save') return (kept = message.text), {ok: true};
      if (message.op === 'put-back') return (kept = message.text), {ok: true};
      const text = kept;
      kept = undefined;
      return {ok: true, ...(text ? {text} : {})};
    },
    kept: () => kept,
  };
}
const fakeChat = (canSendAfter = 0) => {
  const composer = slice(0);
  const models = slice(0);
  const done: unknown[] = [];
  let checks = 0;
  return {done, composer, chat: {typed: (text: string) => void done.push(['typed', text]), canSend: () => ++checks > canSendAfter, send: async () => void done.push(['send']), composer, models} as never};
};

test('saved with the window; an open chat queues it once; a failed queue puts it back', async () => {
  const kept = worker();
  const queued: unknown[] = [];
  const messages = firstMessages({send: kept.send as never, windowId: async () => 3, queue: async (sessionId, prompt) => void queued.push([sessionId, prompt])});
  assert.equal(await messages.save('Book a table'), true);
  assert.deepEqual(kept.asked[0], {type: FIRST_MESSAGE, op: 'save', text: 'Book a table', windowId: 3});
  const {chat} = fakeChat();
  await Promise.all([messages.deliver(chat, 'c1'), messages.deliver(chat, 'c1')]);
  assert.deepEqual(queued, [['c1', 'Book a table']], 'taken once');
  const failing = firstMessages({send: kept.send as never, windowId: async () => 3, queue: async () => Promise.reject(new Error('busy'))});
  await failing.save('Again');
  await failing.deliver(chat, 'c1');
  assert.equal(kept.kept(), 'Again', 'put back for the next chance');
});

test("a new chat's composer sends it as soon as it can", async () => {
  const kept = worker('Plan Lisbon');
  const waiting = fakeChat(1);
  await firstMessages({send: kept.send as never, windowId: async () => 3, queue: async () => {}}).deliver(waiting.chat, undefined);
  assert.deepEqual(waiting.done, [['typed', 'Plan Lisbon']], 'not yet sendable');
  waiting.composer.set(1);
  assert.deepEqual(waiting.done, [['typed', 'Plan Lisbon'], ['send']]);
  waiting.composer.set(2);
  assert.equal(waiting.done.length, 2, 'sent once');
  const ready = fakeChat();
  sendWhenItCan(ready.chat, 'Now');
  assert.deepEqual(ready.done, [['typed', 'Now'], ['send']]);
});

test('the agent is asked again every 2 s until it answers, showing the starting field meanwhile', async () => {
  let tries = 0;
  let waits = 0;
  const waited: number[] = [];
  const agent = await whenReachable(async () => (++tries < 3 ? Promise.reject(new TypeError('Failed to fetch')) : {name: 'Juno'}), (run, ms) => (waited.push(ms), run()), () => void waits++);
  assert.deepEqual([agent, waits, waited], [{name: 'Juno'}, 2, [2000, 2000]]);
});

/** What the daemon answers before it is ready (contracts.md, "Readiness") and once it is closing. */
const starting = () => new DaemonError('Daemon startup is still in progress.', 503, 'SERVICE_UNAVAILABLE');
const closing = () => new DaemonError('The daemon answered 503.', 503);

test('a daemon that listens before it is ready keeps the page waiting, in the starting words, until it answers', async () => {
  let tries = 0;
  let waits = 0;
  const waited: number[] = [];
  const answers = [starting, starting, closing, () => new TypeError('Failed to fetch')];
  const agent = await whenReachable(async () => (tries < answers.length ? Promise.reject(answers[tries++]!()) : {name: 'Juno'}), (run, ms) => (waited.push(ms), run()), () => void waits++);
  assert.deepEqual([agent, waits, waited], [{name: 'Juno'}, 4, [2000, 2000, 2000, 2000]]);
  assert.deepEqual([failureText(starting()), failureText(new TypeError('Failed to fetch'))], ['Getting your agent ready…', 'Background service is not responding. Restart Aux.']);
});

test('only a daemon that is not answering is waited for: a refusal, a changed account or a fault is thrown at once, to be shown', async () => {
  const changed = new Error('The account connected to this profile changed or is unavailable. Sign in again.');
  let tries = 0;
  await assert.rejects(whenReachable(async () => (++tries, Promise.reject(changed)), (_run, _ms) => assert.fail('it waited'), () => assert.fail('it said it was waiting')), changed);
  assert.equal(tries, 1);
  // A procedure's own SERVICE_UNAVAILABLE is an answer: only the readiness gate's is the daemon starting.
  const unconnected = new DaemonError('The browser is not connected.', 503, 'SERVICE_UNAVAILABLE');
  assert.deepEqual(
    [new TypeError('Failed to fetch'), new DOMException('timed out', 'TimeoutError'), starting(), closing(), changed, new TypeError("Cannot read properties of undefined (reading 'send')"), new DaemonError('Unauthorized', 401, 'UNAUTHORIZED'), unconnected].map(isUnreachable),
    [true, true, true, true, false, false, false, false],
  );
});

test('an immediate ready event waits for a delayed save and takes it once', async () => {
  const kept = worker();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => {release = resolve;});
  const messages = firstMessages({send: async message => {
    if (message.op === 'save') await waiting;
    return kept.send(message);
  }, windowId: async () => 3, queue: async () => {}});
  const {chat, done} = fakeChat();
  const saving = messages.save('ready', 7);
  const delivering = messages.deliver(chat, undefined, 7);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(kept.asked, []);
  release();
  assert.equal(await saving, true);
  await delivering;
  assert.deepEqual(done, [['typed', 'ready'], ['send']]);
  assert.equal(kept.kept(), undefined);
});
