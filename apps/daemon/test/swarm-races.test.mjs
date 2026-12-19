import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
// Stop and Kill against a wake still on its way: a slow session load and an abort that waits for its run, as the server's are.
const {SwarmHost} = await import(new URL('../src/swarm/host.ts', import.meta.url).href);
const tick = () => new Promise(r => setImmediate(r));
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };

function harness(opts = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-swarm-race-'));
  const chats = new Map([['chat-c', {id: 'chat-c', status: 'idle', cwd: '/w', model: {provider: 'anthropic', modelId: 'claude'}}]]);
  const running = new Set(), idleWaiters = new Map(), sent = [], aborted = [];
  let children = 0, host;
  const finish = async (id, status = 'idle') => { running.delete(id); chats.get(id).status = status; for (const r of idleWaiters.get(id) ?? []) r(); idleWaiters.delete(id); host.chatChanged(1, id, status); await settle(); };
  const run = (id, message, how) => { sent.push({id, message, how}); running.add(id); chats.get(id).status = 'running'; host?.chatChanged(1, id, 'running'); };
  host = new SwarmHost({
    root: () => root,
    chats: {get: (_a, id) => chats.get(id), update: (_a, id, f) => Object.assign(chats.get(id), f), listAllMessageRows: async () => []},
    server: {
      begin: async (_a, id, m) => run(id, m, 'begin'),
      // queue loads the session first (real server.queue awaits session()), then starts the run
      queue: async (_a, id, m) => { if (opts.slowQueue) await opts.slowQueue(id); run(id, m, 'queue'); },
      abort: async (_a, id) => { aborted.push(id); if (opts.onAbort) await opts.onAbort(id); running.delete(id); chats.get(id).status = 'aborted'; host.chatChanged(1, id, 'aborted'); },
      isRunning: (_a, id) => running.has(id),
      waitForIdle: (_a, id) => running.has(id) ? new Promise(r => idleWaiters.set(id, [...idleWaiters.get(id) ?? [], r])) : Promise.resolve(),
      reload: async () => {}, refreshModel: async () => {},
    },
    spawn: async (_a, parentId, toolCallId, input) => { const taskId = 'child-' + ++children; chats.set(taskId, {id: taskId, status: 'idle', parentId, model: {provider: 'anthropic', modelId: 'claude'}}); return {taskId, model: chats.get(taskId).model}; },
    models: async () => [{provider: 'anthropic', id: 'claude'}], emit(event) { opts.onEvent?.(event); }, tickMs: 60_000,
  });
  return {host, chats, running, sent, aborted, finish};
}

test('Stop while preparing the first worker brief also cancels the rest of the batch', async t => {
  let board, stopping;
  const h = harness({onEvent: event => {
    if (event.reason === 'member' && board?.member('a-1') && !stopping) {
      stopping = Promise.resolve().then(() => h.host.stop(1, board.meta.id));
    }
  }});
  t.after(() => h.host.close());
  const {swarmId} = await h.host.start(1, {sessionId: 'chat-c', prompt: 'go'});
  board = h.host.board(1, swarmId);
  await h.host.add(1, board, 'coordinator', 'batch', {name: 'a', brief: 'x', n: 2});
  await stopping;
  assert.equal(board.meta.stopped, true);
  assert.equal(board.member('a-1').state, 'stopped');
  assert.equal(board.member('a-2'), undefined);
  assert.equal(board.member('monitor'), undefined);
  assert.equal(h.sent.some(entry => entry.id !== 'chat-c'), false);
});

test('Stop is undone by a worker that is still running while earlier members are being stopped', async t => {
  let h, board;
  h = harness({onAbort: async id => {
    // while worker a is being aborted (a real abort waits for its run to end), worker b, not yet stopped, reports
    if (id === board.member('a').sessionId) h.host.postAs(1, board, 'b', '@coordinator [done] b finished');
    await settle();
  }});
  t.after(() => h.host.close());
  const {swarmId} = await h.host.start(1, {sessionId: 'chat-c', prompt: 'go'});
  board = h.host.board(1, swarmId);
  await h.host.add(1, board, 'coordinator', 'c1', {name: 'a', brief: 'x'});
  await h.host.add(1, board, 'coordinator', 'c2', {name: 'b', brief: 'y'});
  await h.finish('chat-c'); // coordinator parks; a and b are working
  await h.host.stop(1, swarmId);
  await settle();
  console.log('after Stop: stopped=', board.meta.stopped, 'coordinator=', board.member('coordinator').state, 'coordinator running=', h.running.has('chat-c'));
  assert.equal(h.running.has('chat-c'), false, 'coordinator should not be running after Stop');
});

test('a member killed while its wake is still being delivered runs anyway', async t => {
  let release; const gate = new Promise(r => { release = r; });
  const h = harness({slowQueue: async () => gate});
  t.after(() => h.host.close());
  const {swarmId} = await h.host.start(1, {sessionId: 'chat-c', prompt: 'go'});
  const board = h.host.board(1, swarmId);
  await h.host.add(1, board, 'coordinator', 'c1', {name: 'w', brief: 'x'});
  const w = board.member('w').sessionId;
  await h.finish(w); // w parks
  h.host.postAs(1, board, 'coordinator', '@w one more thing'); // wake: queue is loading the session
  await settle();
  await h.host.kill(1, board, 'you', 'w');
  release(); await settle();
  console.log('killed member running:', h.running.has(w), 'state', board.member('w').state, 'aborted', h.aborted.includes(w));
  assert.equal(h.running.has(w), false, 'a killed member must not run');
});

test('Stop while a wake is being delivered: the member runs after Stop', async t => {
  let release; const gate = new Promise(r => { release = r; });
  const h = harness({slowQueue: async () => gate});
  t.after(() => h.host.close());
  const {swarmId} = await h.host.start(1, {sessionId: 'chat-c', prompt: 'go'});
  const board = h.host.board(1, swarmId);
  await h.host.add(1, board, 'coordinator', 'c1', {name: 'w', brief: 'x'});
  const w = board.member('w').sessionId;
  await h.finish(w);
  h.host.postAs(1, board, 'coordinator', '@w go');
  await settle();
  await h.host.stop(1, swarmId);
  release(); await settle();
  console.log('after Stop: w running', h.running.has(w), 'state', board.member('w').state, 'stopped', board.meta.stopped);
  assert.equal(h.running.has(w), false);
});
