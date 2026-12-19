import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Frame} from '../messages.ts';
import {assistant, user} from '../testing.ts';
import {openStream, type ConnectionState, type ReplayCursor, type Socket} from './stream-client.ts';

/** A stream over sockets the test opens, closes and speaks through, with time and screen frames in its hands. */
function stream(options: {failsToConnect?: () => boolean; now?: () => number} = {}) {
  const sockets: (Socket & {sent: unknown[]; isClosed: boolean})[] = [];
  const batches: Frame[][] = [];
  const cursors: (ReplayCursor | undefined)[] = [];
  const states: ConnectionState[] = [];
  const errors: unknown[][] = [];
  const timers: {run: () => void; ms: number}[] = [];
  const frames: (() => void)[] = [];
  let ids = 0, gone = 0;
  const client = openStream({
    connect: async cursor => {
      cursors.push(cursor);
      if (options.failsToConnect?.()) throw new Error('daemon not running');
      const socket = {sent: [] as unknown[], isClosed: false, send: (text: string) => void socket.sent.push(JSON.parse(text)), close: () => void (socket.isClosed = true), onopen: null, onmessage: null, onclose: null} as Socket & {sent: unknown[]; isClosed: boolean};
      sockets.push(socket);
      return socket;
    },
    onFrames: received => void batches.push(received),
    onConnection: state => void states.push(state),
    onError: (...args) => void errors.push(args),
    onGone: () => void gone++,
    newId: () => `cmd-${++ids}`,
    now: options.now ?? (() => 1_000),
    later: (run, ms) => void timers.push({run, ms}),
    nextFrame: run => void frames.push(run),
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    client, sockets, batches, cursors, states, errors, timers, settle, gone: () => gone,
    say: (frame: object) => sockets.at(-1)!.onmessage!({data: JSON.stringify(frame)}),
    paint: () => frames.splice(0).forEach(run => run()),
  };
}

const event = (seq: number, body: object): Frame => ({op: 'event', runId: 'r', seq, event: body} as Frame);
const delta = (seq: number, text: string) => event(seq, {type: 'message_update', assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: text}});

test("the reply's frames are handed on once a screen frame; anything else at once, after what was waiting", async () => {
  const {sockets, batches, say, paint, settle} = stream();
  await settle();
  sockets[0]!.onopen!();
  say({op: 'ready', protocolVersion: 1, running: true});
  say(event(1, {type: 'agent_start'}));
  assert.deepEqual(batches.map(batch => batch.length), [1, 1]);
  say(event(2, {type: 'message_start', message: assistant(5, [])}));
  say(delta(3, 'He'));
  say(delta(4, 'llo'));
  assert.equal(batches.length, 2);
  paint();
  assert.deepEqual(batches[2]!.map(frame => frame.op === 'event' && frame.seq), [2, 3, 4]);
  say(delta(5, '!'));
  say(event(6, {type: 'message_end', message: assistant(5, [{type: 'text', text: 'Hello!'}])}));
  assert.deepEqual(batches[3]!.map(frame => frame.op === 'event' && frame.seq), [5, 6]);
  paint();
  assert.equal(batches.length, 4);
});

test('reconnect sends the delivered cursor, and a repair checkpoint supersedes it', async () => {
  const {sockets, say, settle, timers, batches, cursors} = stream();
  await settle();
  sockets[0]!.onopen!();
  say(event(1, {type: 'agent_start'}));
  say(delta(2, 'A'));
  sockets[0]!.onclose!();
  timers.shift()!.run();
  await settle();
  assert.deepEqual(cursors.at(-1), {runId: 'r', afterSeq: 2});
  sockets[1]!.onopen!();
  say({op: 'resync'});
  const snapshot = {op: 'snapshot', rows: [], truncated: false, checkpoint: {runId: 'new', seq: 1500, live: null}};
  say(snapshot);
  assert.deepEqual(batches.at(-1), [snapshot]);
  sockets[1]!.onclose!();
  timers.shift()!.run();
  await settle();
  assert.deepEqual(cursors.at(-1), {runId: 'new', afterSeq: 1500});
});

test('acks and pings are not frames; an error reaches its handler with the command it answers', async () => {
  const {sockets, batches, errors, say, settle} = stream();
  await settle();
  sockets[0]!.onopen!();
  say({op: 'ack', commandId: 'cmd-1', commandType: 'prompt'});
  say({op: 'ping'});
  say({op: 'error', message: 'Command id reused with different payload', commandId: 'cmd-1'});
  assert.deepEqual([batches, errors], [[], [['Command id reused with different payload', 'cmd-1']]]);
});

test('a lost connection is lost since its first failure, through every attempt, until one opens', async () => {
  let clock = 1_000, fails = false;
  const {sockets, states, timers, settle} = stream({failsToConnect: () => fails, now: () => clock});
  await settle();
  sockets[0]!.onopen!();
  fails = true;
  sockets[0]!.onclose!();
  for (let attempt = 0; attempt < 3; attempt++) {
    clock += 2_000;
    timers.at(-1)!.run();
    await settle();
  }
  assert.deepEqual(states.filter(state => state.status === 'reconnecting').map(state => state.since), [1_000, 1_000, 1_000, 1_000]);
  fails = false;
  timers.at(-1)!.run();
  await settle();
  sockets.at(-1)!.onopen!();
  clock = 20_000;
  sockets.at(-1)!.onclose!();
  assert.deepEqual(states.slice(-2).map(state => [state.status, state.since]), [['open', 7_000], ['reconnecting', 20_000]]);
});

test('a closed stream hands on nothing: not a frame waiting for the screen, nor one that arrives late', async () => {
  const {client, sockets, batches, say, paint, states, settle} = stream();
  await settle();
  sockets[0]!.onopen!();
  say(delta(1, 'Half'));
  client.close();
  say(delta(2, ' more'));
  sockets[0]!.onclose!();
  paint();
  assert.deepEqual([batches, states.map(state => state.status)], [[], ['connecting', 'open']]);
});

test('a command is sent with a fresh id, and not at all while disconnected', async () => {
  const {client, sockets, settle} = stream();
  assert.throws(() => client.send({type: 'continue'}), /not connected/);
  await settle();
  sockets[0]!.onopen!();
  const message = user(1, 'Hello');
  assert.deepEqual([client.send({type: 'prompt', message}), client.send({type: 'steer', message, interrupt: true})], ['cmd-1', 'cmd-2']);
  assert.deepEqual(sockets[0]!.sent, [
    {op: 'command', protocolVersion: 1, commandId: 'cmd-1', command: {type: 'prompt', message}},
    {op: 'command', protocolVersion: 1, commandId: 'cmd-2', command: {type: 'steer', message, interrupt: true}},
  ]);
});

test('a lost connection is tried again after 0.5, 1, 2, 4 and 8 seconds, then every 15 seconds; a success starts the count afresh', async () => {
  let fails = false;
  const {sockets, states, timers, settle} = stream({failsToConnect: () => fails});
  await settle();
  sockets[0]!.onopen!();
  fails = true;
  sockets[0]!.onclose!();
  for (let attempt = 0; attempt < 6; attempt++) {
    timers.at(-1)!.run();
    await settle();
  }
  assert.deepEqual([timers.map(timer => timer.ms), states.map(state => state.status)], [[500, 1000, 2000, 4000, 8000, 15_000, 15_000], ['connecting', 'open', ...Array<string>(7).fill('reconnecting')]]);
  assert.equal(states.at(-1)!.lastError, 'daemon not running');

  const again = stream();
  await again.settle();
  again.sockets[0]!.onopen!();
  again.sockets[0]!.onclose!();
  again.timers[0]!.run();
  await again.settle();
  again.sockets[1]!.onopen!();
  again.sockets[1]!.onclose!();
  assert.deepEqual(again.timers.map(timer => timer.ms), [500, 500]);
});

test("a chat that no longer exists ends its stream: the daemon's 1008 on opening or 1001 on deleting is never tried again", async () => {
  for (const code of [1008, 1001]) {
    const {client, sockets, states, timers, settle, say, errors, gone} = stream();
    await settle();
    sockets[0]!.onopen!();
    const confirmation = assert.rejects(client.sendConfirmed!({type: 'continue'}), /This chat was deleted/);
    say({op: 'error', protocolVersion: 1, message: 'Session not found: chat1'});
    sockets[0]!.onclose!({code});
    await confirmation;
    sockets[0]!.onclose!({code});
    assert.deepEqual([timers.length, states.at(-1)!.status, gone(), errors.length], [0, 'closed', 1, 1]);
    assert.throws(() => client.send({type: 'continue'}), /not connected/);
  }
  // Any other close (the daemon restarting, 1006) is a lost connection, tried again.
  const {sockets, timers, settle, gone} = stream();
  await settle();
  sockets[0]!.onopen!();
  sockets[0]!.onclose!({code: 1006});
  assert.deepEqual([timers.length, gone()], [1, 0]);
});

test('a submission made while connecting or reconnecting is written once the socket opens', async () => {
  const {client, sockets, settle, timers, say} = stream();
  const first = client.sendConfirmed({type: 'prompt', message: user(1, 'Hello')});
  await settle();
  assert.deepEqual(sockets[0]!.sent, []);
  sockets[0]!.onopen!();
  say({op: 'ack', commandId: 'cmd-1'});
  await first;
  sockets[0]!.onclose!();
  const next = client.sendConfirmed({type: 'prompt', message: user(2, 'Again')});
  timers[0]!.run();
  await settle();
  sockets[1]!.onopen!();
  say({op: 'ack', commandId: 'cmd-2'});
  await next;
  assert.deepEqual(sockets.map(socket => socket.sent.map(frame => (frame as {commandId: string}).commandId)), [['cmd-1'], ['cmd-2']]);
});

test('a confirmation that expired before connecting is never transmitted', async context => {
  context.mock.timers.enable({apis: ['setTimeout']});
  const {client, sockets, settle} = stream();
  let failed = false;
  const expired = assert.rejects(client.sendConfirmed({type: 'prompt', message: user(1, 'Hello')}), /not connected/).then(() => { failed = true; });
  context.mock.timers.tick(24_999);
  await settle();
  assert.equal(failed, false);
  context.mock.timers.tick(1);
  await expired;
  sockets[0]!.onopen!();
  assert.deepEqual(sockets[0]!.sent, []);
});

test('a confirmed command whose socket drops is sent again with its id on the next one, and settles on that answer', async () => {
  const {client, sockets, timers, settle, say} = stream();
  await settle();
  sockets[0]!.onopen!();
  let outcome: string | undefined;
  let writes = 0;
  const confirmation = client.sendConfirmed({type: 'queue', message: user(1, 'Later')}, () => writes++).then(() => void (outcome = 'taken'), (error: Error) => void (outcome = error.message));
  sockets[0]!.onclose!();
  await settle();
  assert.equal(outcome, undefined, 'a lost socket is not a refusal');
  timers[0]!.run();
  await settle();
  sockets[1]!.onopen!();
  assert.deepEqual(sockets[1]!.sent.map(frame => (frame as {commandId: string}).commandId), ['cmd-1']);
  say({op: 'ack', protocolVersion: 1, commandId: 'cmd-1', commandType: 'queue', duplicate: true});
  await confirmation;
  assert.deepEqual([outcome, writes], ['taken', 1]);
});

test('closing stops everything: no reconnect, and a socket that arrives late is closed', async () => {
  const {client, sockets, timers, settle} = stream();
  client.close();
  await settle();
  assert.deepEqual([sockets[0]!.isClosed, timers.length], [true, 0]);
});

test('commandOutput frames reach onCommandOutput and subscribeOutput replays on reconnect', async () => {
  const outputs: unknown[] = [];
  const sockets: (Socket & {sent: unknown[]; isClosed: boolean})[] = [];
  const timers: {run: () => void; ms: number}[] = [];
  let ids = 0;
  const client = openStream({
    connect: async () => {
      const socket = {sent: [] as unknown[], isClosed: false, send: (text: string) => void socket.sent.push(JSON.parse(text)), close: () => void (socket.isClosed = true), onopen: null, onmessage: null, onclose: null} as Socket & {sent: unknown[]; isClosed: boolean};
      sockets.push(socket);
      return socket;
    },
    onFrames() {},
    onCommandOutput: frame => void outputs.push(frame),
    onConnection() {},
    onError() {},
    newId: () => `cmd-${++ids}`,
    now: () => 1_000,
    later: (run, ms) => void timers.push({run, ms}),
    nextFrame: run => run(),
  });
  await new Promise(resolve => setImmediate(resolve));
  client.subscribeOutput?.('tc-1');
  sockets[0]!.onopen!();
  assert.deepEqual(sockets[0]!.sent, [{op: 'command', protocolVersion: 1, commandId: 'cmd-1', command: {type: 'subscribe_output', toolCallId: 'tc-1'}}]);
  sockets[0]!.onmessage!({data: JSON.stringify({op: 'commandOutput', protocolVersion: 1, sessionId: 's1', toolCallId: 'tc-1', mode: 'append', data: 'line 1\n', totalBytes: 7, truncated: false})});
  assert.equal(outputs.length, 1);
  // Drop and reconnect: active output subscription is re-sent automatically.
  sockets[0]!.onclose!();
  timers.shift()!.run();
  await new Promise(resolve => setImmediate(resolve));
  sockets[1]!.onopen!();
  assert.deepEqual(sockets[1]!.sent, [{op: 'command', protocolVersion: 1, commandId: 'cmd-2', command: {type: 'subscribe_output', toolCallId: 'tc-1'}}]);
  client.unsubscribeOutput?.('tc-1');
  assert.deepEqual(sockets[1]!.sent.at(-1), {op: 'command', protocolVersion: 1, commandId: 'cmd-3', command: {type: 'unsubscribe_output', toolCallId: 'tc-1'}});
  client.close();
});

test('forward sequence gap triggers immediate resync and reconnect instead of freezing', async () => {
  const {sockets, batches, cursors, say, settle} = stream();
  await settle();
  sockets[0]!.onopen!();
  say(event(1, {type: 'agent_start'}));
  assert.equal(batches.length, 1);
  // Jump from seq 1 to seq 4 (missing 2 and 3).
  say(delta(4, 'missed'));
  await settle();
  assert.equal(sockets[0]!.isClosed, true);
  assert.deepEqual(batches.at(-1), [{op: 'resync'}]);
  assert.equal(sockets.length, 2);
  assert.deepEqual(cursors.at(-1), {runId: 'r', afterSeq: 1});
  // If a second gap occurs at the exact same cursor, drop cursor to force a full checkpoint snapshot.
  sockets[1]!.onopen!();
  say(delta(5, 'still gapped'));
  await settle();
  assert.equal(sockets.length, 3);
  assert.equal(cursors.at(-1), undefined);
});

test('hidden-tab fallback timer and wake callback flush batched deltas without waiting for rAF', async () => {
  const sockets: (Socket & {sent: unknown[]; isClosed: boolean})[] = [];
  const batches: Frame[][] = [];
  const timers = new Map<number, {run: () => void; ms: number}>();
  let nextTimerId = 0;
  let wakeTrigger: (() => void) | undefined;
  const client = openStream({
    connect: async () => {
      const socket = {sent: [] as unknown[], isClosed: false, send: (text: string) => void socket.sent.push(JSON.parse(text)), close: () => void (socket.isClosed = true), onopen: null, onmessage: null, onclose: null} as Socket & {sent: unknown[]; isClosed: boolean};
      sockets.push(socket);
      return socket;
    },
    onFrames: received => void batches.push(received),
    onConnection() {},
    onError() {},
    newId: () => 'id',
    now: () => 1_000,
    later: (run, ms) => {
      const id = ++nextTimerId;
      timers.set(id, {run, ms});
      return id;
    },
    cancel: id => void timers.delete(id as number),
    // Simulate a hidden tab where requestAnimationFrame never fires.
    nextFrame() {},
    flushFallbackMs: 150,
    onWake: trigger => { wakeTrigger = trigger; },
  });
  await new Promise(resolve => setImmediate(resolve));
  sockets[0]!.onopen!();
  sockets[0]!.onmessage!({data: JSON.stringify(delta(1, 'hidden'))});
  assert.equal(batches.length, 0);
  const flushEntry = [...timers.values()].find(entry => entry.ms === 150);
  assert.ok(flushEntry, 'fallback timer armed for hidden tab');
  flushEntry.run();
  assert.equal(batches.length, 1);
  // Returning to foreground (onWake) also flushes immediately even while connected.
  sockets[0]!.onmessage!({data: JSON.stringify(delta(2, 'back'))});
  assert.equal(batches.length, 1);
  wakeTrigger?.();
  assert.equal(batches.length, 2);
  client.close();
});
