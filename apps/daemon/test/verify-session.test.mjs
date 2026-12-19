import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {ChatSession, REPLAYABLE_TOOLS, memoryChatStore} from '../src/engine/session.ts';
import {convertToLlm} from '../src/engine/convert.ts';
import {turnDidCodingWork} from '../src/engine/verify-on-stop.ts';
import {registerPostTurnReview, unregisterPostTurnReview} from '../src/engine/hooks.ts';
import {clearRejectedParams, recordRejectedParams} from '../src/models/rate-limits.ts';

const MODEL = {
  id: 'claude-sonnet-5',
  name: 'Claude Sonnet 5',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text', 'image'],
  cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75},
  contextWindow: 200_000,
  maxTokens: 8192,
};

const usage = (input = 100, output = 20) => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
});
const user = text => ({role: 'user', content: [{type: 'text', text}], timestamp: Date.now()});
const textPart = text => ({type: 'text', text});
const reply = (content, stopReason = 'stop', errorMessage, extra = {}) => ({
  role: 'assistant', content, api: MODEL.api, provider: MODEL.provider, model: MODEL.id,
  usage: usage(), stopReason, ...(errorMessage ? {errorMessage} : {}), timestamp: Date.now(), ...extra,
});

function scriptedStream(replies, seen = []) {
  let index = 0;
  return (model, context, options = {}) => {
    seen.push({model, context: structuredClone(context), options: {...options}});
    const next = replies[Math.min(index++, replies.length - 1)];
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const msg = typeof next === 'function' ? next(model, context, options) : structuredClone(next);
      stream.push({type: 'start', partial: {...msg, content: []}});
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        stream.push({type: 'error', reason: msg.stopReason, error: msg});
        stream.end(msg);
      } else {
        msg.content.forEach((part, ci) => {
          if (part.type === 'text') stream.push({type: 'text_delta', contentIndex: ci, delta: part.text, partial: msg});
          if (part.type === 'toolCall') {
            stream.push({type: 'toolcall_start', contentIndex: ci, partial: msg});
            stream.push({type: 'toolcall_end', contentIndex: ci, toolCall: part, partial: msg});
          }
        });
        stream.push({type: 'done', reason: msg.stopReason, message: msg});
        stream.end(msg);
      }
    });
    return stream;
  };
}

test('verify-on-stop recognizes edit_file/write_file and feeds verify-evidence into session.messages + convertToLlm', async () => {
  assert.equal(turnDidCodingWork([
    user('Fix it'),
    {role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'edit_file', arguments: {}}], stopReason: 'toolUse', timestamp: 2},
  ]), true);
  assert.equal(turnDidCodingWork([
    user('Create it'),
    {role: 'toolResult', toolCallId: 'c2', toolName: 'write_file', content: [{type: 'text', text: 'ok'}], isError: false, timestamp: 3},
  ]), true);

  const evidence = {
    role: 'verify-evidence',
    turnId: 't1',
    timestamp: 100,
    passed: false,
    durationMs: 420,
    cwd: '/tmp/work',
    checks: [{command: 'pnpm test', exitCode: 1, durationMs: 420, passed: false, summary: '2 tests failed'}],
  };
  const converted = convertToLlm([user('Run'), evidence], {model: MODEL});
  assert.equal(converted.length, 2);
  assert.match(String(converted[1].content), /Verify-on-Stop result: FAILED/);
  assert.match(String(converted[1].content), /pnpm test/);
  assert.match(String(converted[1].content), /2 tests failed/);

  // Inside ChatSession.#nextRound, record(verify-evidence) appends into session.messages so Goal request() sees it!
  const {store} = memoryChatStore();
  let goalSeenEvidence = false;
  const session = new ChatSession({
    model: MODEL,
    tools: [],
    systemPrompt: () => 'Work.',
    streamFn: scriptedStream([reply([textPart('Done.')])]),
    store,
    disableCacheWarmer: true,
    afterTurn: async turn => {
      await turn.record(evidence);
      const req = await turn.request();
      goalSeenEvidence = req.conversation.some(m => typeof m.content === 'string' && m.content.includes('Verify-on-Stop result: FAILED'));
      return undefined;
    },
  });
  await session.prompt(user('Fix bug'));
  assert.equal(goalSeenEvidence, true, 'Goal check request() sees recorded verify-evidence');
  assert.equal(session.messages.some(m => m.role === 'verify-evidence'), true);
});

test('isRetrying clears to false immediately after retry backoff sleep ends', async () => {
  const {store} = memoryChatStore();
  let duringSecondCall = null;
  let call = 0;
  let session;
  const streamFn = (_m, _ctx, _opts) => {
    call++;
    if (call === 2) duringSecondCall = session.isRetrying;
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (call === 1) {
        const err = reply([], 'error', '429 Too Many Requests');
        s.push({type: 'error', reason: 'error', error: err});
        s.end(err);
      } else {
        const ok = reply([textPart('Recovered!')]);
        s.push({type: 'done', reason: 'stop', message: ok});
        s.end(ok);
      }
    });
    return s;
  };
  session = new ChatSession({
    model: MODEL,
    tools: [],
    systemPrompt: () => 'Work.',
    streamFn,
    store,
    disableCacheWarmer: true,
    sleep: async () => {},
  });
  await session.prompt(user('Hello'));
  assert.equal(duringSecondCall, false, 'isRetrying must be false once retryWait sleep finishes');
  assert.equal(session.isRetrying, false);
  assert.equal(session.status, 'idle');
});

test('queued followUp runs AFTER length continuation, afterTurn (Verify-on-Stop/Goal), compaction, and post-turn hooks', async () => {
  const {store} = memoryChatStore();
  const order = [];
  const hookId = `test-followup-${Date.now()}`;
  registerPostTurnReview(hookId, {
    onTurnEnd() { order.push('postTurnHook'); },
  });

  let call = 0;
  let session;
  const streamFn = (_m, ctx) => {
    call++;
    if (call === 1) {
      // Queue a followUp while Turn 1 is streaming!
      session.followUp(user('Second question'));
    }
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (call === 1) {
        order.push('turn1_part1_length');
        const msg = reply([textPart('Part 1 ')], 'length');
        s.push({type: 'done', reason: 'length', message: msg});
        s.end(msg);
      } else if (call === 2) {
        order.push('turn1_part2_done');
        const msg = reply([textPart('Part 2.')], 'stop');
        s.push({type: 'done', reason: 'stop', message: msg});
        s.end(msg);
      } else {
        order.push(`turn2:${ctx.messages.at(-1)?.content?.[0]?.text ?? ctx.messages.at(-1)?.content}`);
        const msg = reply([textPart('Second answer.')], 'stop');
        s.push({type: 'done', reason: 'stop', message: msg});
        s.end(msg);
      }
    });
    return s;
  };

  try {
    session = new ChatSession({
      model: MODEL,
      tools: [],
      systemPrompt: () => 'Work.',
      streamFn,
      store,
      disableCacheWarmer: true,
      afterTurn: async () => {
        order.push('afterTurn');
        return undefined;
      },
    });
    await session.prompt(user('First question'));
    assert.deepEqual(order, [
      'turn1_part1_length',
      'turn1_part2_done',
      'afterTurn',
      'postTurnHook',
      'turn2:Second question',
      'afterTurn',
      'postTurnHook',
    ]);
  } finally {
    unregisterPostTurnReview(hookId);
  }
});

test('speculative tools: write_todos excluded from REPLAYABLE_TOOLS, single permit()/prepareArguments(), and aborted on length stop', async () => {
  assert.equal(REPLAYABLE_TOOLS.has('write_todos'), false);

  const {store} = memoryChatStore();
  let permitCalls = 0;
  let prepareCalls = 0;
  let specAborted = false;

  const readTool = {
    name: 'read_file',
    label: 'Read file',
    description: 'Read a file',
    parameters: {type: 'object', properties: {path: {type: 'string'}}, required: ['path']},
    prepareArguments(raw) {
      prepareCalls++;
      return raw;
    },
    async execute(_id, args) {
      return {content: [{type: 'text', text: `contents of ${args.path}`}], details: {}};
    },
  };
  const slowRead = {
    name: 'memory_read',
    label: 'Memory read',
    description: 'Read memory',
    parameters: {type: 'object', properties: {key: {type: 'string'}}},
    async execute(_id, _args, signal) {
      return await new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => { specAborted = true; reject(new Error('aborted')); }, {once: true});
        setTimeout(() => resolve({content: [{type: 'text', text: 'late'}], details: {}}), 5000);
      });
    },
  };

  // Case 1: Normal tool call with speculative start calls permit() and prepareArguments() ONCE
  const seen = [];
  const s1 = new ChatSession({
    model: MODEL,
    tools: [readTool],
    systemPrompt: () => 'Work.',
    store,
    disableCacheWarmer: true,
    permit: async () => { permitCalls++; return 'allow'; },
    streamFn: scriptedStream([
      reply([{type: 'toolCall', id: 'tc1', name: 'read_file', arguments: {path: 'a.ts'}}], 'toolUse'),
      reply([textPart('Read it.')]),
    ], seen),
  });
  await s1.prompt(user('Read a.ts'));
  assert.equal(permitCalls, 1, 'permit() called exactly once despite speculative execution');
  assert.equal(prepareCalls, 1, 'prepareArguments() called exactly once despite speculative execution');

  // Case 2: length stop aborts in-flight speculative tool
  const s2 = new ChatSession({
    model: MODEL,
    tools: [slowRead],
    systemPrompt: () => 'Work.',
    store: memoryChatStore().store,
    disableCacheWarmer: true,
    streamFn: scriptedStream([
      reply([{type: 'toolCall', id: 'tc2', name: 'memory_read', arguments: {key: 'k'}}], 'length'),
      reply([textPart('Finished cleanly.')]),
    ]),
  });
  await s2.prompt(user('Slow read truncated'));
  assert.equal(specAborted, true, 'in-flight speculative tool aborted on length stop');
});

test('thinking-only length stop on attempt 0 retries instead of immediately failing with OUTPUT_LIMIT', async () => {
  const {store} = memoryChatStore();
  const seen = [];
  const session = new ChatSession({
    model: MODEL,
    tools: [],
    systemPrompt: () => 'Work.',
    store,
    disableCacheWarmer: true,
    streamFn: scriptedStream([
      reply([{type: 'thinking', thinking: 'Very long reasoning that exhausted maxTokens...'}], 'length'),
      reply([textPart('Concise final answer.')]),
    ], seen),
  });
  await session.prompt(user('Solve it'));
  assert.equal(session.status, 'idle');
  assert.equal(seen.length, 2, 'retried after thinking-only length stop');
  assert.equal(session.messages.findLast(m => m.role === 'assistant')?.content[0]?.text, 'Concise final answer.');
});

test('#summaryRequest applies param recovery + clamps compaction reasoning + #precompute does not clobber #lastConvertedRows', async () => {
  const routeKey = `${MODEL.provider}:${MODEL.baseUrl}:${MODEL.id}`;
  clearRejectedParams(routeKey);
  recordRejectedParams(routeKey, ['prompt_cache_retention']);

  const summaryOpts = [];
  let inSummary = false;
  const {store} = memoryChatStore();
  const session = new ChatSession({
    model: {...MODEL, contextWindow: 100_000},
    reasoning: 'xhigh',
    cacheRetention: 'long',
    tools: [],
    context: [
      {role: 'user', content: [{type: 'text', text: 'Earlier message '.repeat(200)}], timestamp: 1},
      reply([textPart('Earlier reply '.repeat(200))], 'stop', undefined, {timestamp: 2, usage: usage(3000, 1000)}),
      {role: 'user', content: [{type: 'text', text: 'Second turn '.repeat(50)}], timestamp: 3},
      reply([textPart('Second reply '.repeat(50))], 'stop', undefined, {timestamp: 4, usage: usage(4000, 1000)}),
    ],
    systemPrompt: () => 'Work.',
    store,
    disableCacheWarmer: true,
    compaction: {enabled: true, background: false, threshold: 1000, reserveTokens: 200, keepRecentTokens: 1},
    summarize: async (_prep, {request, maxTokens, signal}) => {
      inSummary = true;
      try {
        const replyMsg = await request.send(request.conversation, maxTokens, signal);
        return replyMsg.content[0].text;
      } finally {
        inSummary = false;
      }
    },
    streamFn: (model, context, options = {}) => {
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (inSummary) {
          summaryOpts.push({...options});
          const msg = reply([textPart('Summary text.')]);
          s.push({type: 'done', reason: 'stop', message: msg});
          s.end(msg);
          return;
        }
        const msg = reply([textPart('A'.repeat(600))], 'stop', undefined, {usage: usage(5000, 200)});
        s.push({type: 'done', reason: 'stop', message: msg});
        s.end(msg);
      });
      return s;
    },
  });
  try {
    await session.compact();
    assert.equal(summaryOpts.length, 1);
    assert.equal(summaryOpts[0].reasoning, 'low', 'compaction clamps xhigh reasoning down to low');
    assert.equal(summaryOpts[0].cacheRetention, undefined, 'compaction honors route param recovery');
  } finally {
    clearRejectedParams(routeKey);
  }
});

test('Full-Access CLI turn awaits awaitTurnCheckpoint BEFORE launching runAgentLoop', async () => {
  const events = [];
  let releaseCheckpoint;
  const checkpointGate = new Promise(resolve => { releaseCheckpoint = resolve; });
  const cliModel = {...MODEL, api: 'aux-provider-cli', provider: 'claude-code'};
  const {store} = memoryChatStore();

  const session = new ChatSession({
    model: cliModel,
    tools: [],
    systemPrompt: () => 'Work.',
    store,
    disableCacheWarmer: true,
    cli: {sessionId: 'cli-cp-1', folders: () => [], cwd: () => '/tmp'},
    awaitTurnCheckpoint: async () => {
      events.push('checkpoint_wait_start');
      await checkpointGate;
      events.push('checkpoint_done');
    },
    streamFn: () => {
      events.push('cli_stream_started');
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = reply([textPart('Edited files.')]);
        s.push({type: 'done', reason: 'stop', message: msg});
        s.end(msg);
      });
      return s;
    },
  });

  const run = session.prompt(user('Edit a file'));
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(events, ['checkpoint_wait_start'], 'CLI must not start before checkpoint settles');
  releaseCheckpoint();
  await run;
  assert.deepEqual(events, ['checkpoint_wait_start', 'checkpoint_done', 'cli_stream_started']);
});
