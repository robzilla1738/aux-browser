// A chat's stream, `GET /agents/chat/:sessionId`: the stream logic on a
// stand-in engine and stand-in sockets (numbering, replay, the command ledger, backpressure, disposal), then the route on a
// test daemon over a real WebSocket, with the engine's events put on its bus. No model is called.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const {createChatStreams, serveChatStreams, ReplayBuffer, CommandLedger, compactSnapshot} = await import(new URL('../src/routes/agent-chat.ts', import.meta.url).href);
const {DurableCommandLedger, COMMAND_KEPT_MS, COMMANDS_KEPT} = await import(new URL('../src/routes/agent-chat-ledger.ts', import.meta.url).href);

/** A socket as `ws` gives one: open, with what it was sent and how it was closed. */
function fakeSocket({buffered = 0} = {}) {
  return {readyState: 1, bufferedAmount: buffered, sent: [], closed: undefined,
    send(text, done) { this.sent.push(JSON.parse(text)); done?.(); },
    close(code, reason) { this.closed = [code, reason]; this.readyState = 3; }};
}
function fakeEngine(chats = {c1: {status: 'idle'}}) {
  const calls = [], running = new Set();
  return {calls, running, chats,
    chat: (_a, id) => chats[id], isRunning: (_a, id) => running.has(id),
    begin: async (_a, id, message) => void calls.push(['begin', id, message.content]),
    steer: async (_a, id, message) => void calls.push(['steer', id, message.content]),
    interruptSteer: async (_a, id, message) => (calls.push(['interruptSteer', id, message.content]), 'interrupted'),
    queue: async (_a, id, message) => void calls.push(['queue', id, message.content]),
    unqueue: async (_a, id, message) => (calls.push(['unqueue', id, message.timestamp]), true),
    continue: async (_a, id) => void calls.push(['continue', id]),
    interrupt: async (_a, id) => void calls.push(['interrupt', id])};
}
const events = socket => socket.sent.filter(frame => frame.op === 'event').map(frame => [frame.seq, frame.event.type]);

test('events are numbered within a run, a new run has a new id, and every socket on the chat gets them', async () => {
  const engine = fakeEngine(), streams = createChatStreams(engine), one = fakeSocket(), two = fakeSocket();
  assert.equal(await streams.attach(one, 0, 'c1'), true);
  await streams.attach(two, 0, 'c1');
  assert.deepEqual(one.sent[0], {op: 'ready', protocolVersion: 1, sessionId: 'c1', running: false});
  for (const type of ['agent_start', 'message_start', 'agent_end', 'agent_start']) streams.publish(0, 'c1', {type});
  const frames = one.sent.filter(frame => frame.op === 'event');
  assert.deepEqual(events(one), [[1, 'agent_start'], [2, 'message_start'], [3, 'agent_end'], [1, 'agent_start']]);
  assert.equal(frames[0].runId, frames[2].runId);
  assert.notEqual(frames[3].runId, frames[0].runId, 'after agent_end the next event starts a run');
  assert.deepEqual(events(two), events(one));
  assert.equal(frames[0].protocolVersion, 1);
});

test('a page opening mid-run gets ready (running), then the run so far; a stopped run says so; an unknown chat is refused', async () => {
  const engine = fakeEngine({c1: {status: 'running'}, c2: {status: 'errored'}}), streams = createChatStreams(engine);
  engine.running.add('c1');
  for (const type of ['agent_start', 'message_start', 'message_update']) streams.publish(0, 'c1', {type});
  const late = fakeSocket();
  await streams.attach(late, 0, 'c1');
  assert.deepEqual([late.sent[0].op, late.sent[0].running], ['ready', true]);
  assert.deepEqual(events(late), [[1, 'agent_start'], [2, 'message_start'], [3, 'message_update']]);
  streams.publish(0, 'c1', {type: 'message_end'});
  assert.deepEqual(events(late).at(-1), [4, 'message_end'], 'and then the live frames, in order');

  const stopped = fakeSocket();
  await streams.attach(stopped, 0, 'c2');
  assert.match(stopped.sent[1].message, /^This task stopped before completing/);
  const missing = fakeSocket();
  assert.equal(await streams.attach(missing, 0, 'gone'), false);
  assert.deepEqual([missing.sent[0], missing.closed], [{op: 'error', protocolVersion: 1, message: 'Session not found: gone'}, [1008, 'Session not found']]);
});

test('a reconnect replays after its cursor and requests history when the run changed or its buffer has a gap', async () => {
  const engine = fakeEngine({c1: {status: 'running'}}), streams = createChatStreams(engine), first = fakeSocket();
  engine.running.add('c1');
  await streams.attach(first, 0, 'c1');
  for (const type of ['agent_start', 'message_start', 'message_update']) streams.publish(0, 'c1', {type});
  const runId = first.sent[1].runId;
  const resumed = fakeSocket();
  await streams.attach(resumed, 0, 'c1', {runId, afterSeq: 2});
  assert.deepEqual(resumed.sent.map(frame => [frame.op, frame.seq]), [['ready', undefined], ['event', 3]]);
  const otherRun = fakeSocket();
  await streams.attach(otherRun, 0, 'c1', {runId: 'previous-run', afterSeq: 2});
  assert.deepEqual(otherRun.sent.slice(0, 2).map(frame => frame.op), ['ready', 'resync']);
  for (let seq = 4; seq <= 2050; seq++) streams.publish(0, 'c1', {type: 'message_update'});
  const gap = fakeSocket();
  await streams.attach(gap, 0, 'c1', {runId, afterSeq: 1});
  assert.deepEqual(gap.sent.slice(0, 2).map(frame => frame.op), ['ready', 'resync']);
  assert.equal(gap.sent[2].seq, 3, 'the earliest retained frame follows the resync signal');
  const fresh = fakeSocket();
  await streams.attach(fresh, 0, 'c1');
  assert.equal(fresh.sent[1].op, 'resync', 'a new client also needs history when early frames are gone');
});

test('a desktop reconnect after eviction resumes an unfinished reply at its checkpoint, including events emitted while history loads', async () => {
  const {applyFrame, startStream} = await import('../../agent-extension/src/chat/stream.ts');
  const engine = fakeEngine({c1: {status: 'running'}}), streams = createChatStreams(engine);
  engine.running.add('c1');
  const stored = Promise.withResolvers();
  engine.snapshot = () => stored.promise;
  const original = fakeSocket();
  await streams.attach(original, 0, 'c1');
  const emit = event => streams.publish(0, 'c1', event);
  const update = assistantMessageEvent => emit({type: 'message_update', assistantMessageEvent});
  emit({type: 'agent_start'});
  const start = {role: 'assistant', content: [], timestamp: 2, stopReason: 'stop'};
  emit({type: 'message_start', message: start});
  update({type: 'text_start', contentIndex: 0});
  update({type: 'text_delta', contentIndex: 0, delta: 'Before '});
  const before = original.sent.reduce(applyFrame, startStream([])), last = original.sent.at(-1);
  streams.detach(original, 0, 'c1');
  for (let n = 0; n < 2050; n++) update({type: 'text_delta', contentIndex: 0, delta: 'a'});
  emit({type: 'tool_execution_update', toolCallId: 'child', toolName: 'subagent', args: {description: 'Read files'},
    partialResult: {details: {cliAgent: {startedAt: 1, latestAction: 'Reading'}}}});
  const resumed = fakeSocket(), attached = streams.attach(resumed, 0, 'c1', {runId: last.runId, afterSeq: last.seq}, true);
  update({type: 'text_delta', contentIndex: 0, delta: ' after'});
  const prompt = {role: 'user', content: 'Please write', timestamp: 1};
  stored.resolve(compactSnapshot([{id: '0', msg: prompt}], 'turn-1', 'running'));
  await attached;
  assert.deepEqual(resumed.sent.map(frame => frame.op), ['ready', 'resync', 'snapshot', 'event']);
  const checkpoint = resumed.sent[2].checkpoint;
  assert.equal(checkpoint.seq + 1, resumed.sent[3].seq);
  assert.equal(checkpoint.cliAgents.child.cliAgent.latestAction, 'Reading');
  const recovered = resumed.sent.filter(frame => frame.op !== 'resync').reduce(applyFrame, before);
  const answer = 'Before ' + 'a'.repeat(2050) + ' after';
  assert.equal(recovered.live.content[0].text, answer);
  emit({type: 'message_end', message: {...start, content: [{type: 'text', text: answer}]}});
  emit({type: 'agent_end'});
  const finished = resumed.sent.slice(-2).reduce(applyFrame, recovered);
  assert.equal(finished.isStreaming, false);
  assert.deepEqual(finished.messages.map(message => message.content), [prompt.content, [{type: 'text', text: answer}]]);
});

test('streamed tool arguments are kept as their JSON while published (parseToolArguments: false) and read for a reconnect checkpoint', async () => {
  const engine = fakeEngine({c1: {status: 'running'}}), streams = createChatStreams(engine);
  engine.running.add('c1');
  engine.snapshot = async () => compactSnapshot([{id: '0', msg: {role: 'user', content: 'Write'}}], 'turn-1', 'running');
  const socket = fakeSocket();
  await streams.attach(socket, 0, 'c1');
  const emit = event => streams.publish(0, 'c1', event), update = assistantMessageEvent => emit({type: 'message_update', assistantMessageEvent});
  emit({type: 'agent_start'});
  emit({type: 'message_start', message: {role: 'assistant', content: [], timestamp: 2, stopReason: 'stop'}});
  update({type: 'toolcall_start', contentIndex: 0, partial: {role: 'assistant', content: [{type: 'toolCall', id: 'call-1', name: 'write_file', arguments: {}}], timestamp: 2, stopReason: 'stop'}});
  // The argument scanner reads a string's characters by their codes: while publishing it reads none of the JSON.
  const deltas = ['{"path":"a.ts",', '"lines":[1,2]}'], json = deltas.join(''), charCodeAt = String.prototype.charCodeAt, read = [];
  String.prototype.charCodeAt = function (index) {
    if (deltas.includes(String(this)) || String(this) === json) read.push(String(this));
    return charCodeAt.call(this, index);
  };
  try {
    for (const delta of deltas) update({type: 'toolcall_delta', contentIndex: 0, delta});
    assert.deepEqual(read, [], 'publishing deltas only accumulates their JSON');
  } finally {
    String.prototype.charCodeAt = charCodeAt;
  }
  const reconnecting = fakeSocket();
  await streams.attach(reconnecting, 0, 'c1', {runId: 'another-run', afterSeq: 0}, true);
  assert.equal(reconnecting.sent[2].op, 'snapshot');
  // The checkpoint carries the JSON so far, which the page reads on from, and the arguments read from it.
  const block = reconnecting.sent[2].checkpoint.live.content[0];
  assert.deepEqual([block.partialJson, block.arguments], ['{"path":"a.ts","lines":[1,2]}', {path: 'a.ts', lines: [1, 2]}]);
});

test('a daemon restart repairs an old cursor from the persisted transcript without reusing its run ID', async () => {
  const engine = fakeEngine({c1: {status: 'running'}}), rows = [{id: '0', msg: {role: 'user', content: 'Saved prompt'}}, {id: '71', msg: {role: 'assistant', content: 'Saved reply'}}];
  engine.running.add('c1');
  engine.snapshot = async () => compactSnapshot(rows, 'turn-1', engine.chats.c1.status);
  const first = fakeSocket(), before = createChatStreams(engine);
  await before.attach(first, 0, 'c1');
  before.publish(0, 'c1', {type: 'agent_start'});
  const oldRunId = first.sent[1].runId;
  engine.running.delete('c1');
  engine.chats.c1.status = 'idle';
  const afterRestart = createChatStreams(engine), reconnected = fakeSocket();
  await afterRestart.attach(reconnected, 0, 'c1', {runId: oldRunId, afterSeq: 1});
  assert.deepEqual(reconnected.sent.map(frame => frame.op), ['ready', 'resync', 'snapshot']);
  assert.deepEqual(reconnected.sent[2].rows, rows);
  assert.equal(reconnected.sent[2].turnId, 'turn-1');
  afterRestart.publish(0, 'c1', {type: 'agent_start'});
  assert.notEqual(reconnected.sent.at(-1).runId, oldRunId);
});

test('live frames arriving during snapshot repair follow the saved baseline', async () => {
  const engine = fakeEngine({c1: {status: 'running'}});
  engine.running.add('c1');
  let release;
  engine.snapshot = () => new Promise(resolve => { release = () => resolve(compactSnapshot([{id: '0', msg: {role: 'user'}}], 'turn-1', 'running')); });
  const streams = createChatStreams(engine), socket = fakeSocket();
  const attaching = streams.attach(socket, 0, 'c1', {runId: 'old-process', afterSeq: 4});
  assert.deepEqual(socket.sent.map(frame => frame.op), ['ready', 'resync']);
  const message = {role: 'assistant', timestamp: 1, content: [{type: 'text', text: ''}]};
  streams.publish(0, 'c1', {type: 'message_start', message});
  message.content[0].text = 'new';
  streams.publish(0, 'c1', {type: 'message_update', assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: 'new', partial: message}});
  release();
  await attaching;
  assert.deepEqual(socket.sent.map(frame => frame.op), ['ready', 'resync', 'snapshot', 'event', 'event']);
  assert.equal(socket.sent[3].event.message.content[0].text, '');
  assert.equal(socket.sent[4].event.assistantMessageEvent.delta, 'new');
});

test('a connection closed during transcript repair releases the idle stream', async () => {
  const engine = fakeEngine(), snapshot = Promise.withResolvers();
  engine.snapshot = () => snapshot.promise;
  const streams = createChatStreams(engine), socket = fakeSocket();
  const attaching = streams.attach(socket, 0, 'c1', {runId: 'old-process', afterSeq: 4});
  assert.deepEqual(socket.sent.map(frame => frame.op), ['ready', 'resync']);
  socket.close(1000, 'client left');
  snapshot.resolve(compactSnapshot([], null, 'idle'));
  assert.equal(await attaching, false);
  assert.equal(streams.size(), 0);
});

test('command identity stays in the transcript but not the chat stream or repair snapshot', async () => {
  const saved = {role: 'user', content: 'Hello', metadata: {auxCommand: {id: 'secret-command', fingerprint: 'digest'}, source: 'composer'}};
  const snapshot = compactSnapshot([{id: '0', msg: saved}], 'turn-1', 'running');
  assert.deepEqual(snapshot.rows[0].msg.metadata, {source: 'composer'});
  const streams = createChatStreams(fakeEngine()), socket = fakeSocket();
  await streams.attach(socket, 0, 'c1');
  streams.publish(0, 'c1', {type: 'message_end', message: saved});
  assert.deepEqual(socket.sent.at(-1).event.message.metadata, {source: 'composer'});
  assert.equal(saved.metadata.auxCommand.id, 'secret-command', 'the persisted identity remains available for recovery');
});

test('persisted prompt and stop IDs survive restart and a repeated stop cannot hit a later turn', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-command-'));
  try {
    const journal = new DurableCommandLedger(accountId => path.join(root, 'u', String(accountId)));
    const engine = fakeEngine(), rows = [];
    let turnId = 'turn-1', stopped = 0;
    engine.latestTurn = () => ({turnId, finishedAt: null});
    engine.promptCommitted = async (_account, _chat, id, fingerprint) => rows.some(row => row.metadata?.auxCommand?.id === id && row.metadata.auxCommand.fingerprint === fingerprint);
    engine.begin = async (_account, _chat, message) => { engine.running.add('c1'); engine.calls.push(['begin', message.content]); setTimeout(() => rows.push(message), 40); };
    engine.interrupt = async () => { stopped++; engine.calls.push(['interrupt', turnId]); };
    const command = (streams, socket, commandId, body) => streams.command(socket, 0, 'c1', {op: 'command', commandId, command: body});
    const attachments = [{type: 'file', id: 'picture', path: './attachments/portrait.png'}];
    const prompt = {type: 'prompt', message: [{role: 'user-message-metadata', attachments}, {role: 'user', content: 'Once'}]};
    const first = createChatStreams(engine, journal), a = fakeSocket();
    await first.attach(a, 0, 'c1');
    const admitting = command(first, a, 'prompt-1', prompt);
    assert.equal(a.sent.some(frame => frame.op === 'ack'), false, 'the prompt is not acknowledged before its row exists');
    await admitting;
    assert.equal(a.sent.at(-1).op, 'ack', JSON.stringify(a.sent.at(-1)));
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].attachments, attachments);
    const second = createChatStreams(engine, journal), b = fakeSocket();
    await second.attach(b, 0, 'c1');
    await command(second, b, 'prompt-1', prompt);
    assert.equal(b.sent.at(-1).duplicate, true);
    assert.equal(rows.length, 1);
    await command(second, b, 'prompt-1', {type: 'prompt', message: {role: 'user', content: 'Changed'}});
    assert.match(b.sent.at(-1).message, /reused with different payload/);
    await command(second, b, 'stop-1', {type: 'interrupt', turnId});
    assert.equal(stopped, 1);
    turnId = 'turn-2';
    const third = createChatStreams(engine, journal), c = fakeSocket();
    await third.attach(c, 0, 'c1');
    await command(third, c, 'stop-1', {type: 'interrupt', turnId: 'turn-1'});
    assert.equal(c.sent.at(-1).duplicate, true);
    assert.equal(stopped, 1);
    await command(third, c, 'stale-stop', {type: 'interrupt', turnId: 'turn-1'});
    assert.match(c.sent.at(-1).message, /different turn/);
    assert.equal(stopped, 1);
    await command(third, c, 'legacy-stop', {type: 'interrupt'});
    assert.equal(stopped, 2);
    turnId = 'turn-3';
    await command(createChatStreams(engine, journal), c, 'legacy-stop', {type: 'interrupt'});
    assert.equal(stopped, 2);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('an explicitly picked provider command uses its exact live generation and an admitted retry stays idempotent', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-provider-command-'));
  try {
    const model = {provider: 'opencode-cli', modelId: 'local/ember'};
    const engine = fakeEngine({c1: {status: 'idle', model}}), rows = [];
    const journal = new DurableCommandLedger(accountId => path.join(root, 'u', String(accountId)));
    const streams = createChatStreams(engine, journal), socket = fakeSocket();
    const selection = {...model, generation: 'first', prefix: '/', name: 'review'};
    let runtime = {...model, generation: 'first', commands: [{prefix: '/', name: 'review'}]};
    engine.cliStatus = () => ({runtime});
    engine.promptCommitted = async (_a, _id, key, fingerprint) => rows.some(row => row.metadata?.auxCommand?.id === key && row.metadata.auxCommand.fingerprint === fingerprint);
    engine.begin = async (_a, _id, message, checkScope) => {
      if (message.content === '/review race') runtime = {...runtime, generation: 'replacement'};
      checkScope?.();
      rows.push(message);
    };
    const send = (id, content, options = {}) => streams.command(socket, 0, 'c1', {op: 'command', commandId: id,
      command: {type: 'prompt', message: {role: 'user', content}, providerInvocations: [selection], ...options}});
    await streams.attach(socket, 0, 'c1');
    await send('queue', '/review', {type: 'queue'});
    assert.match(socket.sent.at(-1).message, /idle/);
    await send('invalid', '/review', {providerInvocations: [{...selection, name: 'foreign'}]});
    assert.match(socket.sent.at(-1).message, /provider session changed/);
    await send('admitted', '/review');
    assert.equal(socket.sent.at(-1).op, 'ack');
    runtime = {...runtime, generation: 'different'};
    await send('admitted', '/review');
    assert.equal(socket.sent.at(-1).duplicate, true);
    await send('stale', '/review');
    assert.match(socket.sent.at(-1).message, /provider session changed/);
    runtime = {...runtime, generation: 'first'};
    await send('race', '/review race');
    assert.match(socket.sent.at(-1).message, /provider session changed/);
    assert.deepEqual(rows.map(row => row.content), ['/review']);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('pending command records reconcile with the saved prompt and the original stop target', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-pending-'));
  try {
    const journal = new DurableCommandLedger(accountId => path.join(root, 'u', String(accountId)));
    const prompt = {type: 'prompt', message: {role: 'user', content: 'Saved before journal commit'}};
    const fingerprint = body => createHash('sha256').update(JSON.stringify(body)).digest('hex');
    await journal.reserve(0, 'c1', 'saved-prompt', {type: 'prompt', fingerprint: fingerprint(prompt), state: 'pending', turnId: null});
    const engine = fakeEngine(), rows = [{role: 'user', metadata: {auxCommand: {id: 'saved-prompt', fingerprint: fingerprint(prompt)}}}];
    engine.promptCommitted = async (_account, _chat, id, digest) => rows.some(row => row.metadata?.auxCommand?.id === id && row.metadata.auxCommand.fingerprint === digest);
    engine.latestTurn = () => ({turnId: 'later-turn', finishedAt: null});
    const stop = {type: 'interrupt', turnId: 'original-turn'};
    await journal.reserve(0, 'c1', 'saved-stop', {type: 'interrupt', fingerprint: fingerprint(stop), state: 'pending', turnId: 'original-turn'});
    const idleStop = {type: 'interrupt'};
    await journal.reserve(0, 'c1', 'idle-stop', {type: 'interrupt', fingerprint: fingerprint(idleStop), state: 'pending', turnId: null});
    const streams = createChatStreams(engine, journal), socket = fakeSocket();
    await streams.attach(socket, 0, 'c1');
    await streams.command(socket, 0, 'c1', {op: 'command', commandId: 'saved-prompt', command: prompt});
    await streams.command(socket, 0, 'c1', {op: 'command', commandId: 'saved-stop', command: stop});
    await streams.command(socket, 0, 'c1', {op: 'command', commandId: 'idle-stop', command: idleStop});
    assert.deepEqual(socket.sent.slice(-3).map(frame => [frame.op, frame.duplicate]), [['ack', true], ['ack', true], ['ack', true]]);
    assert.deepEqual(engine.calls, [], 'the prompt is not repeated and the later turn is not stopped');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('a damaged command ledger fails closed on repeated reads', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-ledger-damaged-'));
  try {
    const journal = new DurableCommandLedger(accountId => path.join(root, 'u', String(accountId)));
    await journal.reserve(0, 'c1', 'stop', {type: 'interrupt', fingerprint: 'a'.repeat(64), state: 'pending', turnId: 't1'});
    const name = createHash('sha256').update('c1').digest('hex');
    writeFileSync(path.join(root, 'u', '0', 'agent-chat-commands', `${name}.json`), '{bad json');
    await assert.rejects(journal.get(0, 'c1', 'stop'), /requires recovery/);
    await assert.rejects(journal.get(0, 'c1', 'stop'), /requires recovery/, 'the corrupt file cannot become an empty ledger on retry');

    // External .corrupt-* file dropped after cached writes must still fail closed immediately.
    const c2Name = createHash('sha256').update('c2').digest('hex');
    const c2Entry = {type: 'prompt', fingerprint: 'b'.repeat(64), state: 'pending', turnId: null, messageAt: 10};
    await journal.admit(0, 'c2', 'cmd-1', {type: 'prompt', fingerprint: c2Entry.fingerprint, prepare: () => c2Entry, messageAt: () => 10});
    writeFileSync(path.join(root, 'u', '0', 'agent-chat-commands', `${c2Name}.json.corrupt-12345`), '{bad');
    await assert.rejects(journal.commit(0, 'c2', 'cmd-1'), /requires recovery/, 'external .corrupt- file invalidates cached dir stamp');

    // Zero-byte ledger file fails closed immediately.
    const c3Name = createHash('sha256').update('c3').digest('hex');
    await journal.reserve(0, 'c3', 'cmd-z', {type: 'interrupt', fingerprint: 'c'.repeat(64), state: 'pending', turnId: null});
    writeFileSync(path.join(root, 'u', '0', 'agent-chat-commands', `${c3Name}.json`), '');
    await assert.rejects(journal.commit(0, 'c3', 'cmd-z'), /requires recovery/, '0-byte file fails closed');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('commands: run then acknowledged; a resend is acknowledged again, not run; a reused id with another payload is an error', async () => {
  const engine = fakeEngine(), streams = createChatStreams(engine), page = fakeSocket();
  await streams.attach(page, 0, 'c1');
  const send = (commandId, command) => streams.command(page, 0, 'c1', {op: 'command', protocolVersion: 1, commandId, command});
  await send('a', {type: 'prompt', message: {role: 'user', content: 'Hi'}});
  await send('a', {type: 'prompt', message: {role: 'user', content: 'Hi'}});
  await send('a', {type: 'prompt', message: {role: 'user', content: 'Other'}});
  await send('b', {type: 'queue', message: {role: 'user', content: 'Later'}});
  await send('c', {type: 'steer', message: {role: 'user', content: 'Now', timestamp: 5}});
  await send('d', {type: 'continue'});
  await send('e', {type: 'interrupt'});
  assert.deepEqual(engine.calls, [['begin', 'c1', 'Hi'], ['queue', 'c1', 'Later'], ['unqueue', 'c1', 5], ['steer', 'c1', 'Now'], ['continue', 'c1'], ['interrupt', 'c1']]);
  const replies = page.sent.slice(1);
  assert.deepEqual(replies.slice(0, 3), [
    {op: 'ack', protocolVersion: 1, commandId: 'a', commandType: 'prompt'},
    {op: 'ack', protocolVersion: 1, commandId: 'a', commandType: 'prompt', duplicate: true},
    {op: 'error', protocolVersion: 1, commandId: 'a', message: 'Command id reused with different payload'}]);
  // A failing command: its error carries its id. A frame that is not a command is refused without one.
  engine.begin = async () => { throw new Error('The chat is already running.'); };
  engine.queue = async () => { throw new Error('Durable prompt admission is unavailable.'); };
  const sentBefore = page.sent.length;
  await send('f', {type: 'prompt', message: {role: 'user', content: 'Again'}});
  await send('f2', {type: 'queue', message: {role: 'user', content: 'Later again'}});
  // A refusal is the command's only answer: no ack before it says it was taken.
  assert.deepEqual(page.sent.slice(sentBefore), [{op: 'error', protocolVersion: 1, commandId: 'f', message: 'The chat is already running.'},
    {op: 'error', protocolVersion: 1, commandId: 'f2', message: 'Durable prompt admission is unavailable.'}]);
  await streams.command(page, 0, 'c1', {op: 'hello'});
  assert.match(page.sent.at(-1).message, /^Expected a command frame/);
  // An interrupting steer goes to the engine's interruptSteer, a queued one leaving the queue first.
  const before = engine.calls.length;
  await send('g', {type: 'steer', message: {role: 'user', content: 'Stop that'}, interrupt: true});
  await send('h', {type: 'steer', message: {role: 'user', content: 'This one now', timestamp: 9}, interrupt: true});
  assert.deepEqual(engine.calls.slice(before), [['interruptSteer', 'c1', 'Stop that'], ['unqueue', 'c1', 9], ['interruptSteer', 'c1', 'This one now']]);
  assert.deepEqual(page.sent.slice(-2).map(frame => [frame.op, frame.commandId, frame.commandType]), [['ack', 'g', 'steer'], ['ack', 'h', 'steer']], 'acknowledged, no error');
});

test('a command sent again with its id: one taken or being taken gets that answer and never runs twice; one refused runs again', async () => {
  const engine = fakeEngine(), streams = createChatStreams(engine), first = fakeSocket(), second = fakeSocket();
  await streams.attach(first, 0, 'c1');
  const send = (socket, commandId, command) => streams.command(socket, 0, 'c1', {op: 'command', protocolVersion: 1, commandId, command});
  const queued = {type: 'queue', message: {role: 'user', content: 'Later'}};
  const queues = () => engine.calls.filter(([name]) => name === 'queue').length;
  // Refused, it took nothing: sent again, it runs again.
  const take = engine.queue;
  engine.queue = async () => { engine.calls.push(['queue']); throw new Error('The chat is already running.'); };
  await send(first, 'q1', queued);
  assert.deepEqual(first.sent.at(-1), {op: 'error', protocolVersion: 1, commandId: 'q1', message: 'The chat is already running.'});
  engine.queue = take;
  // Taken, then sent again on a new socket: the same ack, not a second run.
  await send(first, 'q1', queued);
  streams.detach(first, 0, 'c1');
  await streams.attach(second, 0, 'c1');
  await send(second, 'q1', queued);
  assert.deepEqual(second.sent.at(-1), {op: 'ack', protocolVersion: 1, commandId: 'q1', commandType: 'queue', duplicate: true});
  assert.equal(queues(), 2, 'the refused send and the one that took it');
  // Still being taken: the resend waits for it and is answered as it is.
  let taken;
  engine.queue = (_a, id, message) => (engine.calls.push(['queue', id, message.content]), new Promise(resolve => (taken = resolve)));
  const original = send(second, 'q2', queued), resent = send(second, 'q2', queued);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(second.sent.some(frame => frame.commandId === 'q2'), false, 'no ack before it was taken');
  taken();
  await Promise.all([original, resent]);
  assert.deepEqual(second.sent.filter(frame => frame.commandId === 'q2').map(frame => [frame.op, frame.duplicate]), [['ack', undefined], ['ack', true]]);
  assert.equal(queues(), 3);
});

test('the phone\'s outbox: a prompt refused while the chat runs is admitted when the same id comes again once it is idle', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-outbox-')), rows = [];
  try {
    let busy = true;
    const engine = {...fakeEngine(), chat: () => ({status: busy ? 'running' : 'idle'}), isRunning: () => busy, latestTurn: () => undefined,
      promptCommitted: async (_a, _c, id) => rows.some(row => row.metadata?.auxCommand?.id === id),
      begin: async (_a, _c, message) => { if (busy) throw new Error('The chat is already running.'); rows.push(message); }};
    const streams = createChatStreams(engine, new DurableCommandLedger(id => path.join(root, String(id)))), phone = fakeSocket();
    await streams.attach(phone, 0, 'c1');
    const frame = {op: 'command', protocolVersion: 1, commandId: 'outbox-1', command: {type: 'prompt', message: {role: 'user', content: 'From the phone'}}};
    await streams.command(phone, 0, 'c1', frame);
    assert.equal(phone.sent.at(-1).message, 'The chat is already running.');
    busy = false;
    await streams.command(phone, 0, 'c1', frame);
    assert.deepEqual([phone.sent.at(-1).op, rows.length], ['ack', 1]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('a queue, steer or continue sent again after a restart is answered from the durable ledger, never run twice', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-ledger-'));
  try {
    const journal = () => new DurableCommandLedger(id => path.join(root, String(id)));
    const send = (streams, socket, commandId, command) => streams.command(socket, 0, 'c1', {op: 'command', protocolVersion: 1, commandId, command});
    const steer = {type: 'steer', message: {role: 'user', content: 'Also this'}};
    const before = fakeEngine(), page = fakeSocket(), first = createChatStreams(before, journal());
    await first.attach(page, 0, 'c1');
    await send(first, page, 's1', steer);
    // The daemon restarts: a new ledger in memory, the same one on disk.
    const after = fakeEngine(), again = fakeSocket(), second = createChatStreams(after, journal());
    await second.attach(again, 0, 'c1');
    await send(second, again, 's1', steer);
    assert.deepEqual([again.sent.at(-1).op, again.sent.at(-1).duplicate, after.calls], ['ack', true, []]);
    // One an earlier daemon took up but never settled may or may not be in the chat: it is not run again.
    await journal().reserve(0, 'c1', 's2', {type: 'steer', fingerprint: 'a'.repeat(64), state: 'pending', turnId: null});
    await send(second, again, 's2', steer);
    assert.equal(again.sent.at(-1).op, 'error');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('the durable ledger keeps a command an hour and at most 256 per chat, a prompt let go is found in the transcript, and a deleted chat\'s ledger goes', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-ledger-prune-'));
  try {
    // The cap is checked at 4: each admission is a durable (synced) write, and 258 of them took seconds. The product's
    // values are the constants the ledger defaults to.
    assert.deepEqual([COMMAND_KEPT_MS, COMMANDS_KEPT], [60 * 60 * 1000, 256]);
    let now = 1_000_000;
    const kept = 4, journal = () => new DurableCommandLedger(id => path.join(root, String(id)), undefined, undefined, {now: () => now, commandsKept: kept});
    const pending = type => ({type, fingerprint: 'a'.repeat(64), state: 'pending', turnId: null});
    const ledger = journal();
    await ledger.reserve(0, 'c1', 'old', pending('queue'));
    now += 60 * 60 * 1000 + 1;
    for (let index = 0; index < kept + 2; index++) await ledger.reserve(0, 'c1', `q${index}`, pending('steer'));
    assert.equal(await ledger.get(0, 'c1', 'old'), undefined, 'an hour old: gone');
    assert.equal(await ledger.get(0, 'c1', 'q1'), undefined, 'past the newest kept: gone');
    assert.notEqual(await ledger.get(0, 'c1', 'q2'), undefined);
    assert.equal(await ledger.mayHaveForgotten(0, 'c1', 5), false, 'no prompt was let go');

    // The phone's outbox sends a prompt again days later, after its entry went: the transcript says it was taken.
    const rows = [];
    const engine = {...fakeEngine({c2: {status: 'idle'}}), latestTurn: () => undefined,
      promptCommitted: async (_a, _c, id) => rows.some(row => row.metadata?.auxCommand?.id === id),
      begin: async (_a, _c, message) => void rows.push(message)};
    const frame = {op: 'command', protocolVersion: 1, commandId: 'outbox-1', command: {type: 'prompt', message: {role: 'user', content: 'From the phone', timestamp: now}}};
    const phone = fakeSocket(), first = createChatStreams(engine, journal());
    await first.attach(phone, 0, 'c2');
    await first.command(phone, 0, 'c2', frame);
    now += 2 * 60 * 60 * 1000;
    await journal().reserve(0, 'c2', 'later', pending('queue'));
    assert.equal(await journal().get(0, 'c2', 'outbox-1'), undefined, 'its entry was let go');
    const again = fakeSocket(), restarted = createChatStreams(engine, journal());
    await restarted.attach(again, 0, 'c2');
    await restarted.command(again, 0, 'c2', frame);
    assert.deepEqual([again.sent.at(-1).op, again.sent.at(-1).duplicate, rows.length], ['ack', true, 1]);

    await journal().remove(0, 'c2');
    assert.deepEqual([await journal().get(0, 'c2', 'later'), await journal().mayHaveForgotten(0, 'c2', 0)], [undefined, false]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('a transcript changed outside a run sends resync to the chat\'s open pages, and to no other chat; none is made for a chat not open', async () => {
  const streams = createChatStreams(fakeEngine({c1: {status: 'idle'}, c2: {status: 'idle'}})), open = fakeSocket(), other = fakeSocket();
  await streams.attach(open, 0, 'c1');
  await streams.attach(other, 0, 'c2');
  streams.resync(0, 'c1');
  streams.resync(0, 'c3');
  assert.deepEqual(open.sent.at(-1), {op: 'resync', protocolVersion: 1, reason: 'transcript-changed'});
  assert.equal(other.sent.some(frame => frame.op === 'resync'), false);
  assert.equal(streams.size(), 2);
});

test('backpressure: a reader too slow is closed with 1013 and dropped; a deleted chat closes its sockets with 1001', async () => {
  const streams = createChatStreams(fakeEngine()), slow = fakeSocket(), fine = fakeSocket();
  await streams.attach(fine, 0, 'c1');
  await streams.attach(slow, 0, 'c1');
  slow.bufferedAmount = 2 * 1024 * 1024;
  streams.publish(0, 'c1', {type: 'agent_start'});
  assert.deepEqual(slow.closed, [1013, 'subscriber too slow']);
  streams.publish(0, 'c1', {type: 'agent_end'});
  assert.equal(events(slow).length, 0);
  assert.equal(events(fine).length, 2);
  streams.dispose(0, 'c1');
  assert.deepEqual(fine.closed, [1001, 'session disposed']);
  assert.equal(streams.size(), 0);
});

test('the replay buffer keeps the latest run within its frame and byte limits; the ledger forgets the oldest ids', () => {
  const buffer = new ReplayBuffer(3, 1000);
  for (let seq = 1; seq <= 5; seq++) buffer.append('r1', seq, `{"seq":${seq}}`);
  assert.deepEqual(buffer.of('r1'), ['{"seq":3}', '{"seq":4}', '{"seq":5}']);
  buffer.append('r1', 6, 'x'.repeat(600));
  assert.equal(buffer.of('r1').length, 0, 'a frame larger than the limit empties it');
  const ledger = new CommandLedger(), answered = async () => ({op: 'ack'});
  for (let index = 0; index <= 128; index++) ledger.register(`id-${index}`, 'f', answered);
  assert.equal(ledger.register('id-0', 'f', answered).kind, 'new', 'the oldest of 129 ids is forgotten');
  assert.equal(ledger.register('id-128', 'f', answered).kind, 'duplicate');
});

test('the route on a test daemon: the shell\'s checks, ready on open, the engine\'s events in order, commands acknowledged', async () => {
  const server = await startTestDaemon();
  after(() => server.close());
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {daemon} = server.running, token = await server.token(), chat = await caller.sessions.create({accountId: 0, title: 'Streamed'});
  const open = (id, protocols = `aux.daemon.auth.${token}`) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/agents/chat/${id}?accountId=0`, protocols), got = [];
    let closed;
    const done = new Promise(resolve => (closed = resolve));
    socket.onmessage = event => got.push(JSON.parse(String(event.data)));
    socket.onclose = event => closed(event.code);
    socket.onerror = () => {};
    const next = async count => {
      for (let tries = 0; got.length < count && tries < 200; tries++) await new Promise(resolve => setTimeout(resolve, 10));
      return got.slice(0, count);
    };
    return {socket, got, next, done};
  };
  const live = open(chat.id);
  assert.deepEqual(await live.next(1), [{op: 'ready', protocolVersion: 1, sessionId: chat.id, running: false}]);
  for (const type of ['agent_start', 'message_start', 'agent_end']) await daemon.bus.emit('session:event', {accountId: 0, sessionId: chat.id, event: {type}});
  const frames = (await live.next(4)).slice(1);
  assert.deepEqual(frames.map(frame => [frame.op, frame.seq, frame.event.type]), [['event', 1, 'agent_start'], ['event', 2, 'message_start'], ['event', 3, 'agent_end']]);
  await daemon.bus.emit('session:event', {accountId: 0, sessionId: 'another-chat', event: {type: 'agent_start'}});
  live.socket.send(JSON.stringify({op: 'command', protocolVersion: 1, commandId: 'stop-1', command: {type: 'interrupt'}}));
  live.socket.send(JSON.stringify({op: 'command', protocolVersion: 1, commandId: 'stop-1', command: {type: 'interrupt'}}));
  assert.deepEqual((await live.next(6)).slice(4), [{op: 'ack', protocolVersion: 1, commandId: 'stop-1', commandType: 'interrupt'},
    {op: 'ack', protocolVersion: 1, commandId: 'stop-1', commandType: 'interrupt', duplicate: true}], 'another chat\'s event did not reach this one');
  live.socket.close();

  const missing = open('no-such-chat');
  assert.deepEqual(await missing.next(1), [{op: 'error', protocolVersion: 1, message: 'Session not found: no-such-chat'}]);
  assert.equal(await missing.done, 1008);
  const anonymous = open(chat.id, []);
  assert.notEqual(await anonymous.done, 1000, 'no token: the shell refuses the upgrade');
  assert.deepEqual(anonymous.got, []);
});

test('the real socket acknowledges a prompt after its transcript row and deduplicates its command ID',
  () => checkPromptReceipt(false));
test('the real socket checks the Git branch on first admission, then replays the receipt even if the checkout changes',
  () => checkPromptReceipt(true));

async function checkPromptReceipt(withWorktree) {
  const cases = await import('./sample-model.mjs');
  const server = await startTestDaemon(), originalFetch = globalThis.fetch;
  try {
    writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
    globalThis.fetch = async () => {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
      return new Response([chunk({role: 'assistant', content: 'Done.'}), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
    };
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const model = {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false};
    const commandId = '00000000-0000-4000-8000-000000000001';
    const worktreeCommandId = `worktree-setup:${commandId}`;
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {cwd});
    let chat, checkout;
    if (withWorktree) {
      const root = realpathSync(mkdtempSync(path.join(server.home, 'repo-')));
      git(root, 'init', '-q', '-b', 'main');
      git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'first', '--allow-empty');
      chat = await caller.sessions.create({accountId: 0, model, harnessId: 'coder', runtimeConfig: {workingDirs: [root]}});
      checkout = await caller.code.branch({accountId: 0, sessionId: chat.id, name: 'mobile', base: 'main',
        commandId: worktreeCommandId, setup: false});
    } else {
      chat = await caller.sessions.create({accountId: 0, model});
    }
    const messages = async () => (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id)).map(row => row.msg);
    const token = await server.token(), socket = new WebSocket(`ws://127.0.0.1:${server.port}/agents/chat/${chat.id}?accountId=0`, `aux.daemon.auth.${token}`), frames = [];
    socket.onmessage = event => frames.push(JSON.parse(String(event.data)));
    const until = async predicate => {
      for (let attempt = 0; attempt < 200 && !predicate(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(predicate(), 'the socket response arrived');
    };
    try {
      await until(() => frames.some(frame => frame.op === 'ready'));
      const command = {op: 'command', commandId, command: {type: 'prompt', message: {role: 'user', content: [{type: 'text', text: 'Persist once.'}], timestamp: Date.now()}}};
      if (checkout) {
        command.worktreeCommandId = worktreeCommandId;
        git(checkout.cwd, 'switch', '-qc', 'other');
        socket.send(JSON.stringify(command));
        const response = () => frames.find(frame => frame.commandId === commandId);
        await until(response);
        assert.equal(response().op, 'error');
        assert.match(response().message, /worktree changed/);
        assert.equal((await messages()).filter(row => row.role === 'user').length, 0);
        git(checkout.cwd, 'switch', '-q', 'mobile');
      }
      socket.send(JSON.stringify(command));
      await until(() => frames.some(frame => frame.op === 'ack' && frame.commandId === command.commandId));
      const rows = await messages();
      assert.equal(rows.filter(row => row.role === 'user').length, 1);
      assert.equal(rows.find(row => row.role === 'user').metadata.auxCommand.id, command.commandId);
      if (checkout) {
        await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
        // The chat can be idle while Git is still writing the turn's checkpoint.
        const checkpoint = await globalThis.__auxCode.awaitTurnCheckpoint(0, chat.id);
        assert.equal(checkpoint.ready, true, 'the checkpoint finished before changing branches');
        git(checkout.cwd, 'switch', '-q', 'other');
      }
      socket.send(JSON.stringify(command));
      await until(() => frames.some(frame => frame.op === 'ack' && frame.commandId === command.commandId && frame.duplicate));
      await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
      assert.equal((await messages()).filter(row => row.role === 'user').length, 1);
      assert.equal(frames.some(frame => frame.op === 'event' && JSON.stringify(frame).includes('auxCommand')), false, 'private identity stays out of stream frames');
    } finally {
      socket.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
    await server.close();
  }
}

test('a first chat sends its photo, replays opening deltas and streams the next chunk before the provider finishes', {timeout: 10000}, async () => {
  const cases = await import('./sample-model.mjs');
  const server = await startTestDaemon(), originalFetch = globalThis.fetch;
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let controller, socket, providerPrompt;
  const photo = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF7sAAAAASUVORK5CYII=';
  const bytes = new TextEncoder();
  const chunk = (delta, finish = null) => bytes.encode(`data: ${JSON.stringify({id: 'stream', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`);
  try {
    const models = structuredClone(cases.SESSION_MODELS_JSON);
    models.providers.fixture.models[0].input.push('image');
    writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(models));
    globalThis.fetch = async (url, options = {}) => {
      if (String(url) !== 'http://fixture.invalid/v1/chat/completions') throw Error('Unexpected fixture URL');
      const headers = {'content-type': 'text/event-stream'};
      if (controller || !String(options.body).includes('Stream two chunks.')) {
        return new Response(Buffer.concat([chunk({role: 'assistant', content: 'Done.'}), chunk({}, 'stop'), bytes.encode('data: [DONE]\n\n')]), {headers});
      }
      providerPrompt = JSON.parse(options.body).messages.findLast(message => message.role === 'user');
      return new Response(new ReadableStream({start(stream) {
        controller = stream;
        stream.enqueue(chunk({role: 'assistant', content: 'First'}));
      }}), {headers});
    };
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const heard = server.running.daemon.bus.on('session:event', ({data}) => {
      if (data.event.assistantMessageEvent?.delta === 'First') first.resolve();
    });
    const timestamp = Date.now();
    const {id} = await caller.sessions.createAndPrompt({accountId: 0, title: 'Live chunk fixture', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      message: [{role: 'user-message-metadata', attachments: [{id: 'picture', type: 'file', name: 'portrait.png', mimeType: 'image/png', data: photo}], timestamp: timestamp - 1},
        {role: 'user', content: 'Stream two chunks.', timestamp}]});
    const wait = (promise, label) => Promise.race([promise, new Promise((_, reject) => {setTimeout(() => reject(Error(label)), 3000).unref();})]);
    await wait(first.promise, 'first provider chunk never emitted');
    heard();
    assert.equal(providerPrompt.content.find(part => part.type === 'image_url')?.image_url.url, `data:image/png;base64,${photo}`);
    const frames = [], replayed = Promise.withResolvers();
    socket = new WebSocket(`ws://127.0.0.1:${server.port}/agents/chat/${id}?accountId=0`, `aux.daemon.auth.${await server.token()}`);
    socket.onmessage = ({data}) => {
      const {event} = JSON.parse(String(data));
      if (!event) return;
      frames.push(event);
      if (event.assistantMessageEvent?.delta === 'First') replayed.resolve();
      if (event.assistantMessageEvent?.delta === ' second') second.resolve();
    };
    await wait(replayed.promise, 'opening deltas missing on the first socket');
    assert.ok(frames.some(event => event.type === 'message_start' && event.message.role === 'assistant'));
    controller.enqueue(chunk({content: ' second'}));
    await wait(second.promise, 'live delta held until completion');
    assert.equal(frames.some(event => event.type === 'agent_end'), false);
    assert.ok(frames.filter(event => event.type === 'message_update').every(event => !event.message && !event.assistantMessageEvent.partial));
    controller.enqueue(chunk({}, 'stop'));
    controller.enqueue(bytes.encode('data: [DONE]\n\n'));
    controller.close();
    controller = undefined;
    await server.running.daemon.lifecycle.waitForIdle(0, id);
    const saved = await caller.sessions.messages({accountId: 0, sessionId: id});
    const attachment = saved.find(row => row.role === 'user-message-metadata')?.attachments[0];
    assert.equal(attachment?.path, './attachments/portrait.png');
    assert.equal(attachment.data, undefined);
  } finally {
    controller?.close();
    socket?.close();
    globalThis.fetch = originalFetch;
    await server.close();
  }
});

test('the first worktree prompt checks the live checkout after retry but a committed receipt always wins', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-setup-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const rows = [], engine = fakeEngine();
  let checkout = 'other', checks = 0;
  engine.hasWorktreeSetup = async (account, chat, setup) => {
    checks++;
    return account === 0 && chat === 'c1' && setup === checkout;
  };
  engine.promptCommitted = async (_a, _s, id, fingerprint) =>
    rows.some(row => row.metadata.auxCommand.id === id && row.metadata.auxCommand.fingerprint === fingerprint);
  engine.beginCommitted = async (_a, _s, message) => { rows.push(message); };
  async function send(commandId, setup) {
    const streams = createChatStreams(engine, new DurableCommandLedger(id => path.join(root, String(id))));
    const socket = fakeSocket();
    await streams.attach(socket, 0, 'c1');
    await streams.command(socket, 0, 'c1', {op: 'command', commandId, worktreeCommandId: setup,
      command: {type: 'prompt', message: {role: 'user', content: 'Continue'}}});
    return socket.sent.at(-1);
  }

  assert.match((await send('first', 'worktree-setup:first')).message, /worktree changed/);
  assert.equal(rows.length, 0);
  checkout = 'worktree-setup:first';
  assert.equal((await send('first', checkout)).op, 'ack');
  checkout = 'other';
  assert.equal((await send('first', 'worktree-setup:first')).duplicate, true);
  assert.equal((await send('legacy')).op, 'ack');
  assert.equal((await send('legacy', 'worktree-setup:legacy')).duplicate, true);
  assert.equal(checks, 2);
  assert.equal(rows.length, 2);
});

test('the first SSH worktree prompt distinguishes a lost connection from a changed checkout and can retry', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-ssh-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const worktreeCommandId = 'worktree-setup:first', rows = [];
  let result = {host: {state: 'disconnected'}};
  const status = async input => {
    assert.deepEqual(input, {accountId: 0, sessionId: 'c1', worktreeCommandId, setupOnly: true});
    return result;
  };
  const streams = serveChatStreams({
    data: {paths: {accountRoot: id => path.join(root, String(id))}}, boundary: {sync: work => work(), awaited: work => work()},
    api: async () => ({core: {createCallerFactory: () => () => ({code: {status}})}}),
    bus: {on() {}}, onStop: (_name, stop) => t.after(stop),
  }, {isRunning: () => false, begin: async (_a, _s, msg) => rows.push({msg})}, {
    get: () => ({status: 'idle'}), getLatestTurn: () => undefined, listAllMessageRows: async () => rows,
  });
  const socket = fakeSocket();
  const send = async () => {
    await streams.command(socket, 0, 'c1', {op: 'command', commandId: 'first', worktreeCommandId,
      command: {type: 'prompt', message: {role: 'user', content: 'Continue'}}});
    return socket.sent.at(-1);
  };
  assert.match((await send()).message, /SSH workspace.*Reconnect.*retry/);
  result = {};
  assert.match((await send()).message, /worktree changed/);
  assert.equal(rows.length, 0);
  result = {worktreeCommandId};
  assert.equal((await send()).op, 'ack');
  assert.equal(rows.length, 1);
});

test('Send now on a stale socket can only request the queued row, never replay its old content', async () => {
  const engine = fakeEngine(), streams = createChatStreams(engine), page = fakeSocket(), other = fakeSocket();
  engine.steerQueued = async (_account, id, timestamp) => engine.calls.push(['steerQueued', id, timestamp]);
  await streams.attach(page, 0, 'c1');
  await streams.attach(other, 0, 'c1');
  const send = socket => streams.command(socket, 0, 'c1', {op: 'command', protocolVersion: 1, commandId: 'same',
    command: {type: 'steer', fromQueue: true, message: {role: 'user', content: 'Before edit', timestamp: 10}}});
  await send(page);
  await send(other);
  assert.deepEqual(engine.calls, [['steerQueued', 'c1', 10]]);
  assert.equal(page.sent.at(-1).op, 'ack');
  assert.equal(other.sent.at(-1).duplicate, true);
});
