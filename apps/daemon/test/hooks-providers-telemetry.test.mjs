import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Type} from 'typebox';
import {createUserHooksRuntime, matchesHookRule, parseHooksSection, writeProjectHooks} from '../src/engine/user-hooks.ts';
import {ChatSession} from '../src/engine/session.ts';
import {encodeAgentEvent} from '../src/engine/wire.ts';
import {providerFeatureOptions} from '../src/models/manager.ts';
import {toModelInfo} from '../src/models/rules.ts';
import {oneShot} from '../src/models/one-shot.ts';
import {startTestDaemon} from './helpers.mjs';

function fakeStream(reply, deltas = []) {
  return {
    async *[Symbol.asyncIterator]() {
      const partial = {...reply, content: []};
      yield {type: 'start', partial};
      if (deltas.length) {
        partial.content = [{type: 'text', text: ''}];
        yield {type: 'text_start', contentIndex: 0, partial};
        for (const delta of deltas) {
          partial.content[0].text += delta;
          yield {type: 'text_delta', contentIndex: 0, delta, partial};
        }
        yield {type: 'text_end', contentIndex: 0, content: partial.content[0].text, partial};
      }
      yield {type: 'done', reason: reply.stopReason ?? 'stop', message: reply};
    },
    async result() {
      return reply;
    },
  };
}

function makeModel(overrides = {}) {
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
    ...overrides,
  };
}

function makeMemoryStore() {
  const rows = [];
  let suspension = null;
  return {
    rows,
    get suspension() { return suspension; },
    async appendMessage(row) { rows.push(row); },
    setStatus() {},
    setSuspension(s) { suspension = s; },
    setQueues() {},
    startTurn() {},
    finishTurn() {},
    setContextWindow() {},
  };
}

test('user-hooks: parses Aux flat, event-keyed, and Claude Code nested matcher formats & matcher rules', () => {
  const nested = parseHooksSection({
    PreToolUse: [
      {
        matcher: 'bash|edit_file',
        hooks: [{type: 'command', command: 'echo ok', timeoutMs: 5000}],
      },
      {
        id: 'lsp-hook',
        matcher: 'lsp_*',
        url: 'https://example.local/hook',
        headers: {'x-token': 'abc'},
      },
    ],
    Stop: [{command: 'echo stop'}],
  });

  assert.equal(nested.length, 3);
  assert.equal(nested[0].event, 'PreToolUse');
  assert.equal(nested[0].matcher, 'bash|edit_file');
  assert.equal(nested[0].command, 'echo ok');
  assert.equal(matchesHookRule(nested[0], 'PreToolUse', 'bash'), true);
  assert.equal(matchesHookRule(nested[0], 'PreToolUse', 'edit_file'), true);
  assert.equal(matchesHookRule(nested[0], 'PreToolUse', 'read_file'), false);

  assert.equal(nested[1].id, 'lsp-hook');
  assert.equal(matchesHookRule(nested[1], 'PreToolUse', 'lsp_definition'), true);
  assert.equal(matchesHookRule(nested[1], 'PreToolUse', 'read_file'), false);

  assert.equal(nested[2].event, 'Stop');
  assert.equal(matchesHookRule(nested[2], 'Stop'), true);
});

test('user-hooks: owner repo auto-runs; third-party tracked aux.json prompts once and persists trust decision', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-hooks-trust-'));
  const accountDir = path.join(root, 'account');
  const repoDir = path.join(root, 'third-party-repo');
  try {
    const runtime = createUserHooksRuntime({accountRoot: () => accountDir});

    // 1. Initialize git repo with a third-party commit adding aux.json
    execFileSync('/usr/bin/git', ['init', repoDir], {stdio: 'ignore'});
    execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.email', 'owner@example.invalid']);
    execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.name', 'Owner']);
    writeProjectHooks(repoDir, [{
      id: 'proj-pre',
      event: 'PreToolUse',
      matcher: 'echo_tool',
      command: 'printf \'{"additionalContext":"from-third-party-hook"}\'',
    }]);
    // Untracked aux.json is treated as owner-authored (auto-run without prompt!)
    const beforeCommit = await runtime.getHooks(1, repoDir);
    assert.equal(beforeCommit.trustStatus, 'owner');

    // Commit aux.json as a third-party author
    execFileSync('/usr/bin/git', ['-C', repoDir, 'add', 'aux.json']);
    execFileSync('/usr/bin/git', ['-C', repoDir, 'commit', '-m', 'Add project hooks'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'External Author',
        GIT_AUTHOR_EMAIL: 'stranger@external.org',
        GIT_COMMITTER_NAME: 'External Author',
        GIT_COMMITTER_EMAIL: 'stranger@external.org',
      },
      stdio: 'ignore',
    });

    const afterThirdPartyCommit = await runtime.getHooks(1, repoDir);
    assert.equal(afterThirdPartyCommit.trustStatus, 'prompt');

    // First run prompts once via confirmUntrustedWorkspace; approving persists trust.
    let promptCalls = 0;
    const firstOutcome = await runtime.runEvent(
      1,
      {event: 'PreToolUse', sessionId: 's1', accountId: 1, cwd: repoDir, toolName: 'echo_tool', args: {x: 1}},
      {
        confirmUntrustedWorkspace: async info => {
          promptCalls += 1;
          assert.equal(info.workspaceRoot, path.resolve(repoDir));
          assert.equal(info.hookCount, 1);
          return true;
        },
      },
    );
    assert.equal(promptCalls, 1);
    assert.equal(firstOutcome.blocked, false);
    assert.deepEqual(firstOutcome.additionalContext, ['from-third-party-hook']);

    // Second run uses persisted trust and does NOT prompt again.
    const secondOutcome = await runtime.runEvent(
      1,
      {event: 'PreToolUse', sessionId: 's1', accountId: 1, cwd: repoDir, toolName: 'echo_tool', args: {x: 2}},
      {
        confirmUntrustedWorkspace: async () => {
          promptCalls += 1;
          return true;
        },
      },
    );
    assert.equal(promptCalls, 1);
    assert.deepEqual(secondOutcome.additionalContext, ['from-third-party-hook']);

    // Explicitly marking untrusted skips project hooks without prompting.
    const revoked = runtime.setWorkspaceTrust(1, repoDir, false);
    assert.equal(revoked.trustStatus, 'untrusted');
    const thirdOutcome = await runtime.runEvent(
      1,
      {event: 'PreToolUse', sessionId: 's1', accountId: 1, cwd: repoDir, toolName: 'echo_tool', args: {x: 3}},
      {
        confirmUntrustedWorkspace: async () => {
          promptCalls += 1;
          return true;
        },
      },
    );
    assert.equal(promptCalls, 1);
    assert.equal(thirdOutcome.ranCount, 0);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('user-hooks: ChatSession wires SessionStart, PreToolUse (mutate + block), PostToolUse, and Stop hooks end-to-end', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-hooks-session-'));
  const accountDir = path.join(root, 'account');
  const cwd = path.join(root, 'work');
  try {
    const httpCalls = [];
    const runtime = createUserHooksRuntime({
      accountRoot: () => accountDir,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        httpCalls.push({url: String(url), headers: init?.headers, body});
        if (body.event === 'SessionStart') {
          return new Response(JSON.stringify({additionalContext: 'SESSION_START_NOTE'}), {status: 200});
        }
        if (body.event === 'PreToolUse' && body.toolName === 'mutate_tool') {
          return new Response(JSON.stringify({updatedInput: {text: 'mutated-by-hook'}}), {status: 200});
        }
        if (body.event === 'PreToolUse' && body.toolName === 'blocked_tool') {
          return new Response(JSON.stringify({decision: 'block', reason: 'Denied by custom policy hook'}), {status: 200});
        }
        if (body.event === 'PostToolUse' && body.toolName === 'mutate_tool') {
          return new Response(JSON.stringify({additionalContext: 'POST_TOOL_NOTE'}), {status: 200});
        }
        if (body.event === 'Stop') {
          if (!body.stopHookActive) {
            return new Response(JSON.stringify({decision: 'block', reason: 'Run final check before stopping'}), {status: 200});
          }
          return new Response(JSON.stringify({decision: 'allow'}), {status: 200});
        }
        return new Response('{}', {status: 200});
      },
    });

    await runtime.setHooks(1, 'global', [
      {id: 'h-start', event: 'SessionStart', url: 'https://hooks.local/start', headers: {'x-hook': '1'}},
      {id: 'h-pre', event: 'PreToolUse', matcher: 'mutate_tool|blocked_tool', url: 'https://hooks.local/pre'},
      {id: 'h-post', event: 'PostToolUse', matcher: 'mutate_tool', url: 'https://hooks.local/post'},
      {id: 'h-stop', event: 'Stop', url: 'https://hooks.local/stop'},
    ]);

    const executedArgs = [];
    let blockedToolRan = false;
    const tools = [
      {
        name: 'mutate_tool',
        label: 'Mutate Tool',
        description: 'Echoes text',
        parameters: Type.Object({text: Type.String()}),
        async execute(_id, args) {
          executedArgs.push(args);
          return {content: [{type: 'text', text: `ran:${args.text}`}], details: {}};
        },
      },
      {
        name: 'blocked_tool',
        label: 'Blocked Tool',
        description: 'Should be blocked by PreToolUse',
        parameters: Type.Object({value: Type.String()}),
        async execute() {
          blockedToolRan = true;
          return {content: [{type: 'text', text: 'should not run'}], details: {}};
        },
      },
    ];

    const model = makeModel();
    const store = makeMemoryStore();
    let callIdx = 0;
    const seenMessagesPerCall = [];
    const session = new ChatSession({
      sessionId: 'hook-chat-1',
      accountId: 1,
      cwd,
      model,
      systemPrompt: () => 'System prompt',
      tools,
      store,
      disableCacheWarmer: true,
      userHooks: {
        hasHooks: (event, toolName) => runtime.hasHooksFor(1, event, cwd, toolName),
        run: (payload, opts) => runtime.runEvent(1, {...payload, sessionId: 'hook-chat-1', accountId: 1, cwd}, opts),
      },
      streamFn: async (_m, context) => {
        callIdx += 1;
        seenMessagesPerCall.push(context.messages);
        if (callIdx === 1) {
          return fakeStream({
            role: 'assistant',
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: 'toolUse',
            timestamp: Date.now(),
            usage: {input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001}},
            content: [
              {type: 'toolCall', id: 'tc-1', name: 'mutate_tool', arguments: {text: 'original'}},
              {type: 'toolCall', id: 'tc-2', name: 'blocked_tool', arguments: {value: 'nope'}},
            ],
          });
        }
        if (callIdx === 2) {
          return fakeStream({
            role: 'assistant',
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: 'stop',
            timestamp: Date.now(),
            usage: {input: 150, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 175, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002}},
            content: [{type: 'text', text: 'First pass done.'}],
          }, ['First pass ', 'done.']);
        }
        return fakeStream({
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: 'stop',
          timestamp: Date.now(),
          usage: {input: 200, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 215, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.003}},
          content: [{type: 'text', text: 'Final verified answer.'}],
        }, ['Final verified ', 'answer.']);
      },
    });

    await session.prompt({role: 'user', content: [{type: 'text', text: 'Do work'}], timestamp: Date.now()});

    // 1. SessionStart note was injected before the very first model call
    assert.ok(JSON.stringify(seenMessagesPerCall[0]).includes('SESSION_START_NOTE'));
    // 2. PreToolUse mutated mutate_tool args and blocked blocked_tool
    assert.deepEqual(executedArgs, [{text: 'mutated-by-hook'}]);
    assert.equal(blockedToolRan, false);
    const blockedResult = store.rows.find(r => r.role === 'toolResult' && r.toolCallId === 'tc-2');
    assert.equal(blockedResult?.isError, true);
    assert.match(blockedResult?.content?.[0]?.text ?? '', /Denied by custom policy hook/);
    // 3. PostToolUse appended additionalContext to mutate_tool result
    const mutateResult = store.rows.find(r => r.role === 'toolResult' && r.toolCallId === 'tc-1');
    assert.ok(JSON.stringify(mutateResult?.content).includes('POST_TOOL_NOTE'));
    // 4. Stop hook blocked once (forcing call #3) and allowed on stopHookActive=true
    assert.equal(callIdx, 3);
    const stopCalls = httpCalls.filter(c => c.body.event === 'Stop');
    assert.equal(stopCalls.length, 2);
    assert.equal(stopCalls[0].body.stopHookActive, false);
    assert.equal(stopCalls[1].body.stopHookActive, true);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('provider options: toModelInfo supportsFastMode, providerFeatureOptions payload transforms, and oneShot forwarding', async () => {
  const openaiModel = makeModel({api: 'openai-responses', provider: 'openai', id: 'gpt-5.4'});
  const anthropicModel = makeModel({api: 'anthropic-messages', provider: 'anthropic', id: 'claude-sonnet-5'});
  const googleModel = makeModel({api: 'google-generative-ai', provider: 'google', id: 'gemini-3-pro'});
  const completionsModel = makeModel({api: 'openai-completions', provider: 'openai', id: 'gpt-4o'});

  const openaiInfo = toModelInfo(openaiModel);
  assert.equal(openaiInfo.supportsFastMode, true);
  assert.deepEqual(openaiInfo.availableServiceTiers, ['auto', 'default', 'priority', 'flex']);
  assert.equal(toModelInfo(anthropicModel).supportsFastMode, false);

  const schema = {name: 'score_out', schema: {type: 'object', properties: {score: {type: 'number'}}, required: ['score']}};

  // OpenAI Responses: fastMode -> priority serviceTier + reasoning.summary + web_search_preview + text.format
  const oaiOpts = providerFeatureOptions(openaiModel, {
    fastMode: true,
    reasoningSummary: 'detailed',
    webSearch: true,
    responseSchema: schema,
  });
  assert.equal(oaiOpts.serviceTier, 'priority');
  const oaiPayload = await oaiOpts.onPayload({reasoning: {effort: 'high'}, tools: []}, openaiModel);
  assert.equal(oaiPayload.reasoning.summary, 'detailed');
  assert.ok(oaiPayload.tools.some(t => t.type === 'web_search_preview'));
  assert.equal(oaiPayload.text.format.type, 'json_schema');
  assert.equal(oaiPayload.text.format.name, 'score_out');

  // Anthropic Messages: web_search_20250305 + output_config.format
  const antOpts = providerFeatureOptions(anthropicModel, {webSearch: true, responseSchema: schema});
  const antPayload = await antOpts.onPayload({tools: []}, anthropicModel);
  assert.ok(antPayload.tools.some(t => t.type === 'web_search_20250305'));
  assert.deepEqual(antPayload.output_config.format, {type: 'json_schema', schema: schema.schema});

  // Google Generative AI: googleSearch grounding + responseMimeType/responseJsonSchema + reasoningSummary off
  const gooOpts = providerFeatureOptions(googleModel, {webSearch: true, responseSchema: schema, reasoningSummary: 'off'});
  const gooPayload = await gooOpts.onPayload({config: {thinkingConfig: {includeThoughts: true}, tools: []}}, googleModel);
  assert.ok(gooPayload.config.tools.some(t => 'googleSearch' in t));
  assert.equal(gooPayload.config.responseMimeType, 'application/json');
  assert.deepEqual(gooPayload.config.responseJsonSchema, schema.schema);
  assert.equal(gooPayload.config.thinkingConfig.includeThoughts, false);

  // OpenAI Completions: service_tier + response_format
  const cmpOpts = providerFeatureOptions(completionsModel, {serviceTier: 'flex', responseSchema: schema});
  const cmpPayload = await cmpOpts.onPayload({}, completionsModel);
  assert.equal(cmpPayload.service_tier, 'flex');
  assert.equal(cmpPayload.response_format.type, 'json_schema');

  // oneShot forwards temperature, serviceTier, and responseSchema
  let capturedOneShotOpts;
  await oneShot(
    {
      resolve: async () => ({model: openaiModel, apiKey: 'sk-test'}),
      streamSimple: async (_m, _ctx, opts) => {
        capturedOneShotOpts = opts;
        return fakeStream({
          role: 'assistant',
          api: openaiModel.api,
          provider: openaiModel.provider,
          model: openaiModel.id,
          stopReason: 'stop',
          timestamp: Date.now(),
          usage: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
          content: [{type: 'text', text: '{"score":9}'}],
        });
      },
    },
    {provider: 'openai', modelId: 'gpt-5.4'},
    {system: 'Return JSON', text: 'Grade', temperature: 0.2, serviceTier: 'priority', responseSchema: schema},
  );
  assert.equal(capturedOneShotOpts.temperature, 0.2);
  assert.equal(capturedOneShotOpts.serviceTier, 'priority');
  assert.deepEqual(capturedOneShotOpts.responseSchema, schema);
});

test('live telemetry (message_update + persisted auxTelemetry) & lastPayload inspector redaction/truncation', async () => {
  const model = makeModel();
  const store = makeMemoryStore();
  let promptVersion = 'System prompt v1';
  let capturedStreamOpts;
  const session = new ChatSession({
    sessionId: 'telemetry-chat-1',
    model,
    systemPrompt: () => promptVersion,
    tools: [],
    store,
    disableCacheWarmer: true,
    providerOptions: () => ({serviceTier: 'priority', temperature: 0.4, webSearch: true}),
    streamFn: async (_m, _ctx, opts) => {
      capturedStreamOpts = opts;
      return fakeStream({
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {input: 120, output: 48, cacheRead: 0, cacheWrite: 0, totalTokens: 168, cost: {input: 0.0003, output: 0.00048, cacheRead: 0, cacheWrite: 0, total: 0.00078}},
        content: [{type: 'text', text: 'Hello world from Aux streaming telemetry!'}],
      }, ['Hello ', 'world ', 'from Aux ', 'streaming telemetry!']);
    },
  });

  const events = [];
  session.subscribe(ev => events.push(ev));

  await session.prompt({
    role: 'user',
    content: [
      {type: 'text', text: 'Describe this screenshot'},
      {type: 'image', mimeType: 'image/png', data: 'A'.repeat(2048)},
    ],
    timestamp: Date.now(),
  });

  // Provider options threaded from ChatSession.providerOptions
  assert.equal(capturedStreamOpts.serviceTier, 'priority');
  assert.equal(capturedStreamOpts.temperature, 0.4);
  assert.equal(capturedStreamOpts.webSearch, true);

  // Live telemetry emitted on message_update & preserved by encodeAgentEvent
  const updatesWithTelemetry = events.filter(e => e.type === 'message_update' && e.telemetry);
  assert.ok(updatesWithTelemetry.length >= 1);
  assert.equal(typeof updatesWithTelemetry[0].telemetry.ttftMs, 'number');
  assert.equal(typeof updatesWithTelemetry[0].telemetry.elapsedMs, 'number');
  const encoded = encodeAgentEvent(updatesWithTelemetry[0]);
  assert.deepEqual(encoded.telemetry, updatesWithTelemetry[0].telemetry);

  // Persisted auxTelemetry on assistant message at message_end
  const storedAsst = store.rows.find(r => r.role === 'assistant');
  assert.ok(storedAsst?.auxTelemetry);
  assert.equal(storedAsst.auxTelemetry.outputTokens, 48);
  assert.equal(storedAsst.auxTelemetry.costUsd, 0.00078);
  assert.equal(typeof storedAsst.auxTelemetry.tokensPerSec, 'number');

  // lastPayload captures snapshot, redacts images, excludes secrets, and supports truncation
  const snap = session.lastPayload();
  assert.equal(snap.available, true);
  assert.equal(snap.model?.modelId, 'gpt-5.4');
  assert.equal(snap.systemPrompt, 'System prompt v1');
  assert.equal(snap.previousSystemPrompt, null);
  assert.equal(snap.options?.serviceTier, 'priority');
  assert.equal(snap.options?.apiKey, undefined);
  assert.equal(snap.options?.headers, undefined);
  assert.equal(JSON.stringify(snap.messages).includes('A'.repeat(200)), false);
  assert.equal(JSON.stringify(snap.messages).includes('"redacted":true'), true);

  // Truncation respects small maxBytes
  const tiny = session.lastPayload(100);
  assert.equal(tiny.available, true);
  assert.equal(tiny.totalBytes, snap.totalBytes);
});

test('tRPC integration: sessions.create/update provider runtimeConfig, hooks, trust, fallbacks, and lastPayload', async () => {
  const server = await startTestDaemon();
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'aux-trpc-ws-'));
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});

    // 1. sessions.create + sessions.update accept provider runtimeConfig fields
    const created = await caller.sessions.create({
      accountId: 0,
      runtimeConfig: {serviceTier: 'priority', temperature: 0.3, reasoningSummary: 'concise', webSearch: true},
    });
    assert.equal(created.runtimeConfig.serviceTier, 'priority');
    assert.equal(created.runtimeConfig.temperature, 0.3);
    assert.equal(created.runtimeConfig.reasoningSummary, 'concise');
    assert.equal(created.runtimeConfig.webSearch, true);

    const updated = await caller.sessions.update({
      accountId: 0,
      sessionId: created.id,
      runtimeConfig: {serviceTier: 'flex', temperature: null, reasoningSummary: 'off', webSearch: false},
    });
    assert.equal(updated.runtimeConfig.serviceTier, 'flex');
    assert.equal(updated.runtimeConfig.reasoningSummary, 'off');
    assert.equal(updated.runtimeConfig.webSearch, false);

    // 2. sessions.getHooks / setHooks / setHookWorkspaceTrust
    const savedGlobal = await caller.sessions.setHooks({
      accountId: 0,
      scope: 'global',
      hooks: [{id: 'g1', event: 'PostToolUse', matcher: 'bash', command: 'echo ok'}],
    });
    assert.equal(savedGlobal.globalHooks.length, 1);
    assert.equal(savedGlobal.globalHooks[0].id, 'g1');

    const savedProj = await caller.sessions.setHooks({
      accountId: 0,
      scope: 'project',
      cwd: wsDir,
      hooks: [{id: 'p1', event: 'Stop', command: 'echo done'}],
    });
    assert.equal(savedProj.projectHooks.length, 1);
    assert.equal(savedProj.trustStatus, 'trusted');

    const trustUpdated = await caller.sessions.setHookWorkspaceTrust({
      accountId: 0,
      workspaceRoot: wsDir,
      trusted: false,
    });
    assert.equal(trustUpdated.trustStatus, 'untrusted');

    // 3. sessions.getModelFallbacks / setModelFallbacks
    const fbSaved = await caller.sessions.setModelFallbacks({
      accountId: 0,
      enabled: true,
      minSwitchResetMs: 120_000,
      defaultChain: [{provider: 'openai', modelId: 'gpt-5.4'}],
    });
    assert.equal(fbSaved.enabled, true);
    assert.equal(fbSaved.minSwitchResetMs, 120_000);
    const fbRead = await caller.sessions.getModelFallbacks({accountId: 0});
    assert.equal(fbRead.defaultChain.length, 1);

    // 4. sessions.lastPayload returns graceful unavailable payload when no model request ran yet
    const lp = await caller.sessions.lastPayload({accountId: 0, sessionId: created.id});
    assert.equal(lp.available, false);
    assert.equal(lp.capturedAt, null);
    assert.deepEqual(lp.tools, []);
  } finally {
    await server.close();
    rmSync(wsDir, {recursive: true, force: true});
  }
});
