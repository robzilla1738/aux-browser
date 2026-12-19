import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {CORE_DIRECT_TOOLS} from '../src/engine/model-tools.ts';
import {compacted, prepare} from '../src/engine/compaction.ts';
import {convertToLlm} from '../src/engine/convert.ts';
import {computeContextUsage} from '../src/engine/context-usage.ts';
import {ChatSession} from '../src/engine/session.ts';
import {SwarmHost} from '../src/swarm/host.ts';
import {startTestDaemon} from './helpers.mjs';

function makeModel() {
  return {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    provider: 'openai',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    reasoning: true,
    input: ['text', 'image'],
    cost: {input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 0},
    contextWindow: 400_000,
    maxTokens: 32_768,
  };
}

test('CORE_DIRECT_TOOLS includes all 4 Canvas tools', () => {
  for (const name of ['canvas_create', 'canvas_update', 'canvas_list', 'canvas_read']) {
    assert.equal(CORE_DIRECT_TOOLS.has(name), true, `missing ${name}`);
  }
});

test('Message Pin & Exclude: pinned messages (+ tool pairs) survive compaction; excluded turns drop cleanly without fabricating tool errors', () => {
  const sys = {role: 'system', content: 'System', timestamp: 0};
  const u1 = {role: 'user', content: [{type: 'text', text: 'CRITICAL SPEC: always use port 9090'}], timestamp: 1001};
  const a1 = {
    role: 'assistant',
    content: [{type: 'toolCall', id: 'tc-pin', name: 'read_file', arguments: {path: 'spec.md'}}],
    stopReason: 'toolUse',
    timestamp: 1002,
  };
  const r1 = {role: 'toolResult', toolCallId: 'tc-pin', toolName: 'read_file', content: [{type: 'text', text: 'PORT=9090'}], isError: false, timestamp: 1003};
  const u2 = {role: 'user', content: [{type: 'text', text: 'Unimportant chatty turn ' + 'x'.repeat(2000)}], timestamp: 1004};
  const a2 = {role: 'assistant', content: [{type: 'text', text: 'Chatty answer ' + 'y'.repeat(2000)}], stopReason: 'stop', timestamp: 1005};
  const u3 = {role: 'user', content: [{type: 'text', text: 'Recent question'}], timestamp: 1006};
  const a3 = {role: 'assistant', content: [{type: 'text', text: 'Recent answer'}], stopReason: 'stop', timestamp: 1007};

  const messages = [sys, u1, a1, r1, u2, a2, u3, a3];

  // 1. Pinned user message + pinned assistant tool call (with its toolResult) survive emergency compaction verbatim.
  const prep = prepare(messages, 0, 'emergency', new Set(['ts:1001', 'ts:1002']));
  assert.ok(prep);
  const summaryRow = {role: 'compaction', summary: 'Summary of earlier turns', timestamp: 1008};
  const afterCompact = compacted(messages, summaryRow, prep);
  assert.equal(afterCompact[0], sys);
  assert.equal(afterCompact[1], summaryRow);
  assert.ok(afterCompact.includes(u1), 'pinned user message kept');
  assert.ok(afterCompact.includes(a1), 'pinned assistant tool call kept');
  assert.ok(afterCompact.includes(r1), 'matching toolResult kept alongside pinned assistant tool call');
  assert.equal(afterCompact.includes(u2), false, 'unpinned older message summarized away');

  // 2. Excluded messages (including an assistant message with tool calls) omit cleanly without fabricating "did not complete".
  const model = makeModel();
  const converted = convertToLlm(messages, {
    model,
    excludedKeys: new Set(['ts:1002', 'ts:1004']),
  });
  const textDump = JSON.stringify(converted);
  assert.equal(textDump.includes('Unimportant chatty turn'), false);
  assert.equal(textDump.includes('PORT=9090'), false, 'orphaned toolResult of excluded assistant omitted');
  assert.equal(textDump.includes('did not complete'), false, 'no fabricated failure');
  assert.equal(textDump.includes('CRITICAL SPEC'), true);

  // 3. computeContextUsage omits excluded messages and exposes messageControls.
  const usageFull = computeContextUsage({
    sessionId: 's1',
    provider: 'openai',
    modelId: 'gpt-5.4',
    contextWindow: 400_000,
    messages,
  });
  const usageExcluded = computeContextUsage({
    sessionId: 's1',
    provider: 'openai',
    modelId: 'gpt-5.4',
    contextWindow: 400_000,
    messages,
    messageControls: {pinned: ['ts:1001'], excluded: ['ts:1004', 'ts:1005']},
  });
  assert.ok(usageExcluded.totalUsed < usageFull.totalUsed);
  assert.deepEqual(usageExcluded.messageControls, {pinned: ['ts:1001'], excluded: ['ts:1004', 'ts:1005']});
});

test('ChatSession live setMessageControls updates outgoing converted context without reload', async () => {
  const model = makeModel();
  const store = {
    async appendMessage() {},
    setStatus() {},
    setSuspension() {},
    setQueues() {},
    startTurn() {},
    finishTurn() {},
    setContextWindow() {},
  };
  const seenContexts = [];
  const session = new ChatSession({
    sessionId: 'pin-live-1',
    model,
    systemPrompt: () => 'Sys',
    tools: [],
    store,
    disableCacheWarmer: true,
    context: [
      {role: 'user', content: [{type: 'text', text: 'DROP_ME_SECRET'}], timestamp: 2001},
      {role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{type: 'text', text: 'Ack'}], stopReason: 'stop', usage: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, timestamp: 2002},
    ],
    streamFn: async (_m, context) => {
      seenContexts.push(JSON.stringify(context.messages));
      const reply = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [{type: 'text', text: 'OK'}], stopReason: 'stop', timestamp: Date.now(),
        usage: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield {type: 'start', partial: {...reply, content: []}};
          yield {type: 'done', reason: 'stop', message: reply};
        },
        async result() { return reply; },
      };
    },
  });

  await session.prompt({role: 'user', content: [{type: 'text', text: 'Turn 1'}], timestamp: 2003});
  assert.equal(seenContexts[0].includes('DROP_ME_SECRET'), true);

  session.setMessageControls({pinned: [], excluded: ['ts:2001']});
  await session.prompt({role: 'user', content: [{type: 'text', text: 'Turn 2'}], timestamp: 2004});
  assert.equal(seenContexts[1].includes('DROP_ME_SECRET'), false);
});

test('SwarmHost postAsUser & addAsUser wake mentioned members and spawn workers directly', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-swarm-w3-'));
  let host;
  t.after(async () => {
    host?.close();
    await new Promise(resolve => setTimeout(resolve, 25));
    rmSync(dir, {recursive: true, force: true});
  });
  const chats = new Map();
  chats.set('coord-1', {id: 'coord-1', cwd: dir, model: {provider: 'openai', modelId: 'gpt-5.4'}, status: 'idle'});
  const started = [];
  const running = new Set();
  const waiters = new Map();
  const finishRun = id => {
    running.delete(id);
    for (const resolve of waiters.get(id) ?? []) resolve();
    waiters.delete(id);
  };
  host = new SwarmHost({
    root: () => dir,
    write: work => work(),
    tickMs: 60_000,
    chats: {
      get: (_acc, id) => chats.get(id),
      update: () => {},
      listAllMessageRows: async () => [],
    },
    server: {
      begin: async (_acc, id, msg) => {
        started.push({id, msg});
        running.add(id);
      },
      queue: async (_acc, id, msg) => {
        started.push({id, msg});
        running.add(id);
      },
      abort: async (_acc, id) => finishRun(id),
      dispose: async () => {},
      reload: async () => {},
      isRunning: (_acc, id) => running.has(id),
      waitForIdle: (_acc, id) => running.has(id) ? new Promise(resolve => waiters.set(id, [...(waiters.get(id) ?? []), resolve])) : Promise.resolve(),
    },
    spawn: async (_acc, _parent, _tc, input) => {
      const id = `worker-${started.length + chats.size}`;
      chats.set(id, {id, cwd: input.cwd ?? dir, model: {provider: 'openai', modelId: 'gpt-5.4'}, status: 'idle'});
      return {taskId: id, model: {provider: 'openai', modelId: 'gpt-5.4'}};
    },
    models: async () => [{provider: 'openai', id: 'gpt-5.4', name: 'GPT-5.4', availableThinkingLevels: ['low', 'high']}],
    emit: () => {},
  });

  const {swarmId} = await host.start(1, {sessionId: 'coord-1', prompt: 'Build the launch', title: 'Swarm'});
  const board = host.board(1, swarmId);

  // 1. addAsUser spawns a worker directly from Desktop/iOS UI
  const added = await host.addAsUser(1, board, {name: 'worker-a', brief: 'Own feature A'});
  assert.ok(added.added.includes('worker-a'));
  const memberA = board.member('worker-a');
  assert.ok(memberA);
  assert.equal(memberA.addedBy, 'you');

  // Finish worker-a's initial run and park it so we can test user board post waking it via @worker-a
  finishRun(memberA.sessionId);
  await new Promise(resolve => setTimeout(resolve, 10));
  board.updateMember('worker-a', {state: 'waiting', waitFrom: board.head, lastReadSeq: board.head, waitSince: new Date().toISOString()});
  const beforeWakes = started.length;

  // 2. postAsUser posts as 'you' and wakes @worker-a
  const posted = host.postAsUser(1, board, '@worker-a Please check edge case #2');
  assert.equal(posted.message.agent, 'you');
  assert.deepEqual(posted.message.mentions, ['worker-a']);
  assert.equal(posted.head, posted.message.seq);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(started.length > beforeWakes, 'expected @worker-a to wake on user board post');
  for (const id of [...running]) finishRun(id);
});

test('tRPC integration: sessions.setMessageControl persists pin/exclude and surfaces in sessions.contextUsage', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const chat = await caller.sessions.create({accountId: 0});

    const pinned = await caller.sessions.setMessageControl({accountId: 0, sessionId: chat.id, timestamp: 123456, pinned: true});
    assert.equal(pinned.messageKey, 'ts:123456');
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.excluded, false);
    assert.deepEqual(pinned.controls, {pinned: ['ts:123456'], excluded: []});

    // Toggling excluded clears pinned automatically
    const excluded = await caller.sessions.setMessageControl({accountId: 0, sessionId: chat.id, messageKey: 'ts:123456', excluded: true});
    assert.equal(excluded.pinned, false);
    assert.equal(excluded.excluded, true);
    assert.deepEqual(excluded.controls, {pinned: [], excluded: ['ts:123456']});

    const usage = await caller.sessions.contextUsage({accountId: 0, sessionId: chat.id});
    assert.deepEqual(usage.messageControls, {pinned: [], excluded: ['ts:123456']});
  } finally {
    await server.close();
  }
});
