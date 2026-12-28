import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createSubagents} from '../src/engine/subagents.ts';
import {pruneToolResultsOnColdCache} from '../src/engine/cache-lifecycle.ts';
import {ChatSession, memoryChatStore} from '../src/engine/session.ts';
import {createAgentServer} from '../src/engine/server.ts';
import {
  createFallbackRouter,
  pickFallbackModel,
  createModelFallbackStore,
  getSharedCredentialPool,
  resetSharedCredentialPool,
  streamWithCredentials,
} from '../src/models/rate-limits.ts';

const OPENAI_MODEL = {
  id: 'gpt-5.4',
  name: 'GPT-5.4',
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  reasoning: true,
  input: ['text'],
  cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75},
  contextWindow: 200_000,
  maxTokens: 8192,
};

const BACKUP_MODEL = {
  id: 'claude-sonnet-5',
  name: 'Claude Sonnet 5',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75},
  contextWindow: 200_000,
  maxTokens: 8192,
};

const mkUsage = (input = 100, output = 10, cacheRead = 0, cacheWrite = 0) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
});

test('subagents: concurrent spawns keep atomic parent.toolState, non-grouped noticeOfEnd deduplicates, and childEvent relays live cliAgent progress', async () => {
  const chats = new Map();
  let seq = 0;
  const parent = {
    id: 'parent-1',
    title: 'Parent',
    status: 'running',
    cwd: '/tmp/aux-test-work',
    model: {provider: 'openai', modelId: 'gpt-5.4'},
    permissionMode: 'guard',
    runtimeConfig: {},
    toolState: {todos: [{id: 't1', content: 'keep me'}]},
  };
  chats.set('parent-1', parent);

  const emittedParentEvents = [];
  const notices = [];
  let parentRunning = true;
  let resolveSlowNotice;
  const slowNoticeGate = new Promise(r => { resolveSlowNotice = r; });

  const subagents = createSubagents({
    store: {
      get: (_a, id) => chats.get(id),
      insert: (_a, fields) => {
        const id = fields.id ?? `child-${++seq}`;
        const row = {id, status: 'running', ...fields};
        chats.set(id, row);
        return row;
      },
      update: (_a, id, fields) => {
        const prev = chats.get(id);
        if (prev) chats.set(id, {...prev, ...fields});
      },
      remove: (_a, id) => { chats.delete(id); },
      listAllMessageRows: async () => [{id: '1', msg: {role: 'assistant', content: [{type: 'text', text: 'Done.'}], stopReason: 'stop'}}],
      appendMessage: () => {},
    },
    run: async () => {},
    steerOrQueue: async (_a, _id, msg) => {
      notices.push(msg);
      await slowNoticeGate;
    },
    abort: async () => {},
    worktree: async () => {},
    loaded: async () => undefined,
    resolve: async (_a, sel) => {
      // Simulate async delay so two parallel spawns interleave!
      await new Promise(r => setTimeout(r, sel.modelId === 'slow-m' ? 20 : 5));
      return {thinkingLevels: ['low', 'medium', 'high'], supportsFastMode: false};
    },
    category: () => undefined,
    listModels: async () => [],
    agents: () => [],
    places: {controlHome: '/tmp/aux-test-control', taskHome: '/tmp/aux-test-task', accountRoot: () => '/tmp/aux-test-task/u/1'},
    onChatChange: () => () => {},
    noticeBatchMs: 5,
    isParentRunning: () => parentRunning,
    emitParentEvent: (_a, parentId, ev) => emittedParentEvents.push({parentId, ev}),
  });

  // 1) Parallel spawns must NOT clobber each other in parent.toolState!
  const [c1, c2] = await Promise.all([
    subagents.spawn(1, 'parent-1', 'tc-1', {description: 'Slow worker', prompt: 'Do A', model: {provider: 'openai', modelId: 'slow-m'}, background: true}),
    subagents.spawn(1, 'parent-1', 'tc-2', {description: 'Fast worker', prompt: 'Do B', model: {provider: 'openai', modelId: 'fast-m'}, background: true}),
  ]);
  const tracked = chats.get('parent-1').toolState.subagent.subagents;
  assert.ok(tracked[c1.taskId], 'first parallel child retained');
  assert.ok(tracked[c2.taskId], 'second parallel child retained');
  assert.deepEqual(chats.get('parent-1').toolState.todos, [{id: 't1', content: 'keep me'}]);

  // 2) Live child tool activity relays cliAgent-compatible tool_execution_update while parent is running
  subagents.childEvent(1, c1.taskId, {type: 'tool_execution_start', toolName: 'read_file', args: {path: 'src/app.ts'}});
  assert.equal(emittedParentEvents.length, 1);
  assert.equal(emittedParentEvents[0].ev.type, 'tool_execution_update');
  assert.equal(emittedParentEvents[0].ev.toolName, 'subagent');
  assert.equal(emittedParentEvents[0].ev.toolCallId, 'tc-1');
  assert.equal(emittedParentEvents[0].ev.partialResult.details.cliAgent.steps, 1);
  assert.equal(emittedParentEvents[0].ev.partialResult.details.cliAgent.latestAction, 'read_file: src/app.ts');

  // When parent is idle, do NOT emit orphan tool_execution_update, but DO persist into toolState on end
  parentRunning = false;
  subagents.childEvent(1, c1.taskId, {type: 'tool_execution_start', toolName: 'rg', args: {pattern: 'foo'}});
  assert.equal(emittedParentEvents.length, 1, 'no orphan event when parent is idle');
  subagents.childEvent(1, c1.taskId, {type: 'agent_end'});
  assert.equal(chats.get('parent-1').toolState.subagent.subagents[c1.taskId].steps, 2);
  assert.equal(chats.get('parent-1').toolState.subagent.subagents[c1.taskId].latestAction, 'rg: foo');

  // 3) Non-grouped noticeOfEnd sets reported:true synchronously before await so concurrent end does NOT double-deliver
  chats.get(c1.taskId).status = 'idle';
  const pEnd1 = subagents.childEnded(1, c1.taskId);
  await new Promise(r => setTimeout(r, 15));
  // While first steerOrQueue is still pending, another childEnded arrives — reported is ALREADY true!
  assert.equal(chats.get('parent-1').toolState.subagent.subagents[c1.taskId].reported, true);
  const pEnd2 = subagents.childEnded(1, c1.taskId);
  resolveSlowNotice();
  await Promise.all([pEnd1, pEnd2]);
  assert.equal(notices.length, 1, 'exactly one subagent_done notice delivered');
});

test('cache-lifecycle: warmer updates #lastReplyAt on warm hit, trims pending tool_wait calls, keeps tools+reasoning, exempts idle sweep, and archives parallel batches', async () => {
  // 1) Pass B cold-cache archival archives large non-tail parallel tool batches
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aux-cold-parallel-'));
  try {
    const big = 'line of output\n'.repeat(4000); // ~15k tokens each
    const messages = [
      {role: 'user', content: 'Inspect two files', timestamp: 1},
      {role: 'assistant', content: [{type: 'toolCall', id: 'p1', name: 'read_file', arguments: {path: 'a'}}, {type: 'toolCall', id: 'p2', name: 'read_file', arguments: {path: 'b'}}], stopReason: 'toolUse', timestamp: 2},
      {role: 'toolResult', toolCallId: 'p1', toolName: 'read_file', content: [{type: 'text', text: `FILE A\n${big}`}], isError: false, timestamp: 3},
      {role: 'toolResult', toolCallId: 'p2', toolName: 'read_file', content: [{type: 'text', text: `FILE B\n${big}`}], isError: false, timestamp: 4},
      {role: 'assistant', content: [{type: 'text', text: 'Read both.'}], stopReason: 'stop', timestamp: 5},
      {role: 'user', content: 'Current tail turn', timestamp: 6},
    ];
    const pruned = await pruneToolResultsOnColdCache(messages, {archiveDir: tmp, minReclaimTokens: 16_000, keepTailTurns: 1});
    assert.equal(pruned.changed, true);
    assert.equal(pruned.archivedCount, 2, 'both older parallel tool results archived cleanly');
    assert.equal(pruned.archivedPaths.length, 2);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }

  // 2) Warm ping during tool_wait strips incomplete assistant tool-call turn (no synthetic "did not complete"),
  // includes tools + reasoning on OpenAI, updates #lastReplyAt on warm hit, and marks hasActiveCacheLifecycle = true!
  const origSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms >= 1000 && ms <= 600_000) {
      const h = {fn, unref() { return h; }};
      timers.push(h);
      return h;
    }
    return origSetTimeout(fn, ms, ...rest);
  };
  try {
    let releaseTool;
    const toolGate = new Promise(r => { releaseTool = r; });
    const toolStarted = Promise.withResolvers();
    const slowTool = {
      name: 'bash',
      label: 'Bash',
      description: 'Run shell',
      parameters: {type: 'object', properties: {command: {type: 'string'}}},
      async execute() {
        toolStarted.resolve();
        await toolGate;
        return {content: [{type: 'text', text: 'done'}], details: {}};
      },
    };
    const warmPayloads = [];
    let callNum = 0;
    const session = new ChatSession({
      model: OPENAI_MODEL,
      reasoning: 'medium',
      tools: [slowTool],
      systemPrompt: () => 'Work.',
      store: memoryChatStore().store,
      streamFn: async (_model, ctx, opts) => {
        const s = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (opts.maxTokens === 1) {
            warmPayloads.push({messages: structuredClone(ctx.messages), opts: {...opts}});
            const ok = {role: 'assistant', content: [{type: 'text', text: '.'}], api: OPENAI_MODEL.api, provider: OPENAI_MODEL.provider, model: OPENAI_MODEL.id, stopReason: 'stop', usage: mkUsage(10, 1, 50_000, 0), timestamp: Date.now()};
            s.push({type: 'done', reason: 'stop', message: ok});
            s.end(ok);
            return;
          }
          callNum++;
          if (callNum === 1) {
            const msg = {role: 'assistant', content: [{type: 'toolCall', id: 'tc-long', name: 'bash', arguments: {command: 'sleep 400'}}], api: OPENAI_MODEL.api, provider: OPENAI_MODEL.provider, model: OPENAI_MODEL.id, stopReason: 'toolUse', usage: mkUsage(100, 10, 0, 50_000), timestamp: Date.now()};
            s.push({type: 'done', reason: 'toolUse', message: msg});
            s.end(msg);
          } else {
            const msg = {role: 'assistant', content: [{type: 'text', text: 'All finished.'}], api: OPENAI_MODEL.api, provider: OPENAI_MODEL.provider, model: OPENAI_MODEL.id, stopReason: 'stop', usage: mkUsage(100, 10, 50_000, 0), timestamp: Date.now()};
            s.push({type: 'done', reason: 'stop', message: msg});
            s.end(msg);
          }
        });
        return s;
      },
    });
    const run = session.prompt({role: 'user', content: [{type: 'text', text: 'Run long build'}], timestamp: Date.now()});
    await toolStarted.promise;
    assert.equal(session.hasActiveCacheLifecycle, true, 'armed tool_wait warmer marks active cache lifecycle');
    const beforeExpires = session.cacheTelemetry().expiresAt;
    await new Promise(r => origSetTimeout(r, 15));
    // Trigger the armed tool_wait warm ping!
    assert.ok(timers.length >= 1);
    timers.shift().fn();
    await new Promise(r => origSetTimeout(r, 25));

    assert.equal(warmPayloads.length, 1);
    assert.equal(warmPayloads[0].opts.reasoning, 'medium', 'non-Anthropic warm ping preserves reasoning');
    assert.ok(Array.isArray(warmPayloads[0].messages[0]?.toolsAdded) && warmPayloads[0].messages[0].toolsAdded.length >= 1, 'warm ping includes tool declarations');
    const serialized = JSON.stringify(warmPayloads[0].messages);
    assert.equal(serialized.includes('did not complete'), false, 'tool_wait warm ping must never synthesize did-not-complete toolResult');
    assert.ok(session.cacheTelemetry().expiresAt > beforeExpires, 'warm hit advances #lastReplyAt / expiresAt');

    releaseTool();
    await run;
    assert.equal(session.hasActiveCacheLifecycle, true, 'human_pause warmer keeps active cache lifecycle');
    await session.dispose();
    assert.equal(session.hasActiveCacheLifecycle, false);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('rate-limits: live streamWithCredentials immediately fails over to healthy key on pre-content 429/401', async () => {
  resetSharedCredentialPool();
  const seenKeys = [];
  const raw = 'sk-key-1, sk-key-2';
  const stream = await streamWithCredentials(42, {provider: 'openai', api: 'openai-responses'}, raw, undefined, async apiKey => {
    seenKeys.push(apiKey);
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (apiKey === 'sk-key-1') {
        const err = {role: 'assistant', content: [], api: 'openai-responses', provider: 'openai', model: 'gpt-5.4', stopReason: 'error', errorMessage: '429 rate limit exceeded', usage: mkUsage(0, 0), timestamp: Date.now()};
        s.push({type: 'start', partial: err});
        s.push({type: 'error', reason: 'error', error: err});
        s.end(err);
      } else {
        const ok = {role: 'assistant', content: [{type: 'text', text: 'Served by key 2'}], api: 'openai-responses', provider: 'openai', model: 'gpt-5.4', stopReason: 'stop', usage: mkUsage(10, 5), timestamp: Date.now()};
        s.push({type: 'start', partial: {...ok, content: []}});
        s.push({type: 'text_delta', contentIndex: 0, delta: 'Served by key 2', partial: ok});
        s.push({type: 'done', reason: 'stop', message: ok});
        s.end(ok);
      }
    });
    return s;
  });

  const events = [];
  for await (const ev of stream) events.push(ev);
  assert.deepEqual(seenKeys, ['sk-key-1', 'sk-key-2'], 'immediately failed over from key 1 to key 2 in the same stream');
  assert.equal(events.some(e => e.type === 'error'), false, 'caller never sees swallowed key-1 error');
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).message.content[0].text, 'Served by key 2');
  const poolStatus = getSharedCredentialPool().status('42:openai');
  assert.equal(poolStatus[0].failures, 1, 'key 1 recorded failure');
  assert.equal(poolStatus[1].active, true, 'key 2 is active sticky key');
  resetSharedCredentialPool();
});

test('fallback resolves in order past missing, failing, CLI, duplicate and cooling models', async () => {
  const router = createFallbackRouter();
  const primary = 'main/a';
  router.recordCooldown('backup/cooling', 60_000);
  const visits = [];
  const pick = (ids, retryAfterMs = 60_000) => pickFallbackModel(
    router, primary, ids.map(modelId => ({modelId, provider: 'backup'})), {minSwitchResetMs: 10_000, retryAfterMs},
    async ({modelId}) => {
      visits.push(modelId);
      if (modelId === 'missing') return undefined;
      if (modelId === 'error') throw new Error('Model unavailable');
      if (modelId === 'cli') return {model: {api: 'aux-provider-cli'}};
      return {model: BACKUP_MODEL};
    },
  );
  for (const chain of [['cli'], ['missing'], ['error'], ['cooling', 'cli', 'cli', 'missing', 'error'], []]) {
    visits.length = 0;
    assert.equal((await pick([...chain, 'ready', 'last'])).selection.modelId, 'ready');
    assert.deepEqual(visits, [...new Set(chain.filter(id => id !== 'cooling')), 'ready']);
  }
  visits.length = 0;
  assert.equal(await pick(['ready'], 300), undefined);
  assert.deepEqual(visits, []);
  assert.equal(await pick(['missing', 'error', 'cli']), undefined);
});

test('fallback store + createAgentServer automatic fallback chain switches on long 429/5xx outage and respects modelResolveEpoch', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aux-fallback-store-'));
  try {
    const fbStore = createModelFallbackStore(() => tmp);
    assert.equal(fbStore.get(1).enabled, false);
    const saved = fbStore.set(1, {
      enabled: true,
      minSwitchResetMs: 10_000,
      chains: {'openai/gpt-5.4': [{provider: 'anthropic', modelId: 'claude-sonnet-5'}]},
    });
    assert.equal(saved.enabled, true);
    assert.deepEqual(fbStore.get(1).chains['openai/gpt-5.4'], [{provider: 'anthropic', modelId: 'claude-sonnet-5'}]);

    const router = createFallbackRouter({minSwitchResetMs: 10_000});
    const chatRow = {
      id: 'c-fb',
      status: 'idle',
      harnessId: 'v1',
      systemPrompt: 'Work.',
      incognito: false,
      projectId: null,
      parentId: null,
      trigger: null,
      cwd: tmp,
      model: {provider: 'openai', modelId: 'gpt-5.4'},
      runtimeConfig: {},
      queuedMessages: [],
      steeringMessages: [],
    };
    const rows = [];
    const seenStreams = [];
    let epoch = 1;
    let currentKey = 'sk-old', visibleBeforeError = false;

    const server = createAgentServer({
      retry: () => ({enabled: false}),
      store: {
        get: (_a, id) => id === 'c-fb' ? chatRow : undefined,
        update: (_a, _id, fields) => Object.assign(chatRow, fields),
        appendMessage: (_a, _id, msg) => void rows.push(msg),
        listAllMessageRows: async () => rows.map((msg, i) => ({id: String(i), msg})),
      },
      resolveModel: async (_a, sel) => {
        if (sel.provider === 'openai') return {model: OPENAI_MODEL, apiKey: currentKey};
        if (sel.provider === 'anthropic') return {model: BACKUP_MODEL, apiKey: 'sk-anth'};
        return undefined;
      },
      modelResolveEpoch: () => epoch,
      whyUnavailable: () => 'unavailable',
      defaultSelection: () => ({provider: 'openai', modelId: 'gpt-5.4'}),
      buildPrompt: async () => 'Work.',
      fallback: {
        pick: async (_a, primary, {retryAfterMs, exclude}) => {
          const primaryRoute = `${primary.provider}/${primary.modelId}`;
          const cands = ['anthropic/claude-sonnet-5'].filter(r => !exclude?.has(r));
          const dec = router.decide(primaryRoute, cands, {retryAfterMs, minSwitchResetMs: 10_000});
          if (dec.action !== 'switch') return undefined;
          return {model: BACKUP_MODEL, apiKey: 'sk-anth', selection: {provider: 'anthropic', modelId: 'claude-sonnet-5'}};
        },
        recordFailure: (_a, route, {retryAfterMs}) => router.recordCooldown(route, retryAfterMs),
        clearCooldown: (_a, route) => router.clearCooldown(route),
      },
      stream: () => (model, _ctx, opts) => {
        seenStreams.push({provider: model.provider, id: model.id, apiKey: opts?.apiKey});
        const s = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.provider === 'openai') {
            const err = {role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, stopReason: 'error', errorMessage: '429 rate limit exceeded (429 Retry-After-ms: 60000)', usage: mkUsage(0, 0), timestamp: Date.now()};
            if (visibleBeforeError) s.push({type: 'text_delta', contentIndex: 0, delta: 'First', partial: {...err, content: [{type: 'text', text: 'First'}]}});
            s.push({type: 'error', reason: 'error', error: err});
            s.end(err);
          } else {
            const ok = {role: 'assistant', content: [{type: 'text', text: 'Handled by Anthropic fallback!'}], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', usage: mkUsage(10, 5), timestamp: Date.now()};
            s.push({type: 'text_delta', contentIndex: 0, delta: 'Handled by Anthropic fallback!', partial: ok});
            s.push({type: 'done', reason: 'stop', message: ok});
            s.end(ok);
          }
        });
        return s;
      },
    });

    await server.begin(1, 'c-fb', {role: 'user', content: [{type: 'text', text: 'Hello'}], timestamp: Date.now()});
    await server.waitForIdle(1, 'c-fb');
    assert.deepEqual(seenStreams, [
      {provider: 'openai', id: 'gpt-5.4', apiKey: 'sk-old'},
      {provider: 'anthropic', id: 'claude-sonnet-5', apiKey: 'sk-anth'},
    ]);
    assert.equal(rows.findLast(r => r.role === 'assistant')?.content?.[0]?.text, 'Handled by Anthropic fallback!');

    const reply = () => rows.findLast(row => row.role === 'assistant');
    assert.equal(reply().model, BACKUP_MODEL.id);
    assert.deepEqual(reply().auxFallback, {from: 'openai/gpt-5.4', reason: 'rate_limit'});
    await server.begin(1, 'c-fb', {role: 'user', content: [{type: 'text', text: 'Again'}], timestamp: Date.now()});
    await server.waitForIdle(1, 'c-fb');
    assert.equal(seenStreams[2].provider, 'anthropic');
    assert.deepEqual(reply().auxFallback, {from: 'openai/gpt-5.4', reason: 'cooldown'});

    // Clear cooldown and bump modelResolveEpoch -> next turn picks up updated API key immediately!
    router.clearCooldown('openai/gpt-5.4');
    currentKey = 'sk-new';
    epoch = 2;
    await server.begin(1, 'c-fb', {role: 'user', content: [{type: 'text', text: 'Second'}], timestamp: Date.now()});
    await server.waitForIdle(1, 'c-fb');
    assert.equal(seenStreams[3].apiKey, 'sk-new', 'modelResolveEpoch picks up Settings key update immediately');

    router.clearCooldown('openai/gpt-5.4');
    visibleBeforeError = true;
    seenStreams.length = 0;
    await server.begin(1, 'c-fb', {role: 'user', content: [{type: 'text', text: 'Final'}], timestamp: Date.now()});
    await server.waitForIdle(1, 'c-fb');
    assert.deepEqual(seenStreams.map(stream => stream.provider), ['openai'], 'no switch after visible output');
    await server.close();
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});
