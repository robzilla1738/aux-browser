import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createAgentServer, providerSessionId} = await import('../src/engine/server.ts');
const {createRuns} = await import('../src/runs.ts');
const {MODEL, call, reply, scripted, text} = await import('./engine-fixtures.mjs');
const {createAssistantMessageEventStream} = await import('@earendil-works/pi-ai');

test('a restarted daemon starts a persisted remote prompt that had no turn row yet', async () => {
  const prompt = {role: 'user', content: [{type: 'text', text: 'Continue after restart.'}], timestamp: Date.now()};
  const chat = {id: 'remote1', model: {provider: MODEL.provider, modelId: MODEL.id}, status: 'running', queuedMessages: [prompt], steeringMessages: [],
    triggerIdempotencyKey: 'saved-request-digest', trigger: {type: 'user'}, systemPrompt: '', harnessId: 'v1', projectId: null, parentId: null, incognito: false, runtimeConfig: {}};
  const rows = [], sessionIds = [], answer = scripted({advance() {}}, [reply([text('Resumed.')])]);
  const server = createAgentServer({
    store: {get: () => chat, update: (_account, _id, fields) => Object.assign(chat, fields), appendMessage: (_account, _id, row) => void rows.push(row),
      listAllMessageRows: async () => rows.map((msg, index) => ({id: String(index), msg})), getLatestTurn: () => undefined, recordTurnResumeAttempt: () => null,
      abortRunningSession: () => { throw new Error('The persisted prompt was abandoned.'); }},
    buildPrompt: async () => 'You are Aux.', resolveModel: async () => ({model: MODEL}), whyUnavailable: () => 'unavailable',
    defaultSelection: () => ({provider: MODEL.provider, modelId: MODEL.id}),
    stream: () => (model, context, options) => { sessionIds.push(options.sessionId); return answer(model, context, options); },
  });
  assert.equal(await server.resumeRun(0, chat.id), 'resumed');
  await server.waitForIdle(0, chat.id);
  assert.deepEqual(sessionIds, ['remote1'], 'the provider keys its prompt cache on the chat');
  assert.deepEqual(rows.filter(row => row.role === 'user').map(row => row.content[0].text), ['Continue after restart.']);
  assert.equal(rows.filter(row => row.role === 'assistant').length, 1);
});

test('a restarted research run does not continue as an ordinary chat', async () => {
  const chat = {id: 'research1', status: 'running', trigger: {auxRemoteResearch: true}};
  let stopped;
  const server = createAgentServer({
    store: {get: () => chat, update() {}, appendMessage() {}, listAllMessageRows: async () => [],
      abortRunningSession: (_account, _id, reason, status) => { stopped = {reason, status}; return true; }},
    buildPrompt: async () => { throw new Error('Research should not load a plain chat.'); }, resolveModel: async () => undefined,
    whyUnavailable: () => 'unavailable', defaultSelection: () => ({}), stream: () => undefined,
  });
  assert.equal(await server.resumeRun(0, chat.id), 'exhausted');
  assert.equal(stopped.status, 'errored');
  assert.match(stopped.reason.error, /Start a new research task/);
});

function harness(stream = () => undefined, modelOptions = {}, toolConfigurationKey, extra = {}) {
  const record = {id: 'c1', model: {provider: 'p', modelId: 'm'}, permissionMode: 'full-access', cwd: '/tmp', status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user', source: 'sidepanel'}};
  const made = [];
  const server = createAgentServer({
    store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage() {}, listAllMessageRows: async () => []},
    buildPrompt: async () => 'prompt',
    resolveModel: async () => ({model: {id: 'm', name: 'm', api: 'openai-completions', provider: 'p', baseUrl: 'http://127.0.0.1:9', reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 1000, maxTokens: 100, ...modelOptions}}),
    whyUnavailable: () => 'unavailable', defaultSelection: () => ({provider: 'p', modelId: 'm'}), stream,
    toolConfigurationKey, ...extra,
    toolset: () => {
      const tools = toolConfigurationKey?.() === 'browser' ? [{
        name: 'browser_open', label: 'Browser', description: 'Open the fixture page.', parameters: {type: 'object', properties: {}},
        execute: async () => ({content: []}),
      }] : [];
      const toolset = {policies: [], disposed: 0, tools, permit: () => ({verdict: 'allow'}), remember() {}, fitResult: (_m, _t, _i, result) => result,
        async dispose() { toolset.disposed++; }, bind() {}, policy(fields) { toolset.policies.push(fields); }};
      made.push(toolset);
      return toolset;
    },
  });
  return {server, record, made};
}

/** A chat whose tool takes a moment to honour Stop, on a model whose calls after Stop end at once as aborted. */
function windingDown(replies) {
  const runs = createRuns(4);
  const started = [], seen = [], base = scripted({advance() {}}, replies, seen);
  const slow = {name: 'slow', label: 'Slow', description: 'Slow.', parameters: {type: 'object', properties: {}},
    execute: (_id, _args, signal) => new Promise(resolve => {
      started.push(Date.now());
      signal.addEventListener('abort', () => setTimeout(() => resolve({content: [{type: 'text', text: 'stopped'}], details: {}}), 30), {once: true});
    })};
  const stream = () => (model, context, options) => {
    if (!options?.signal?.aborted) return base(model, context, options);
    const aborted = createAssistantMessageEventStream();
    aborted.push({type: 'error', reason: 'aborted', error: {role: 'assistant', content: [], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'aborted', errorMessage: 'Request was aborted', timestamp: Date.now()}});
    aborted.end?.();
    return aborted;
  };
  const record = {id: 'c1', model: {provider: 'p', modelId: 'm'}, permissionMode: 'full-access', cwd: '/tmp', status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user'}};
  const server = createAgentServer({
    trackRunning: runs.running,
    store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage() {}, listAllMessageRows: async () => []},
    buildPrompt: async () => 'prompt', resolveModel: async () => ({model: {...MODEL, api: 'openai-completions'}}), whyUnavailable: () => 'unavailable',
    defaultSelection: () => ({provider: 'p', modelId: 'm'}), stream,
    toolset: () => ({tools: [slow], permit: () => ({verdict: 'allow'}), remember() {}, fitResult: (_m, _t, _i, result) => result, async dispose() {}, bind() {}}),
  });
  const until = async condition => { while (!condition()) await new Promise(resolve => setTimeout(resolve, 5)); };
  return {server, record, started, seen, until, runs};
}
const said = (words, timestamp = Date.now()) => ({role: 'user', content: [{type: 'text', text: words}], timestamp});

test('a run the session begins itself after Stop is the server\'s to track: Stop ends it, and nothing is left running (9.1)', async () => {
  const chat = windingDown([reply([call('c1', 'slow', {})], 'toolUse'), reply([call('c2', 'slow', {})], 'toolUse')]);
  await chat.server.begin(0, chat.record.id, said('Start.'));
  await chat.until(() => chat.started.length === 1);
  // A steer the server sees as one for the running turn, and Stop in the same tick: the steer waits and begins the next run.
  const steered = chat.server.steer(0, chat.record.id, said('Steer.'));
  await chat.server.interrupt(0, chat.record.id, () => assert.fail('the run is loaded'));
  await steered;
  await chat.until(() => chat.started.length === 2);
  assert.equal(chat.server.isRunning(0, chat.record.id), true, 'the run it began is tracked');
  assert.equal(chat.runs.runningSessionCount, 1, 'the new turn still owns the chat');
  await chat.server.interrupt(0, chat.record.id, () => assert.fail('a run is going, so Stop reaches it'));
  await chat.server.waitForIdle(0, chat.record.id);
  assert.deepEqual([chat.record.status, chat.server.isRunning(0, chat.record.id), chat.seen.length], ['interrupted', false, 2]);
  assert.equal(chat.runs.runningSessionCount, 0);
});

test('Stop, send, Stop: the stopped run stays tracked until it has ended, and the message stays queued (9.1)', async () => {
  const chat = windingDown([reply([call('c1', 'slow', {})], 'toolUse'), reply([text('Never.')])]);
  await chat.server.begin(0, chat.record.id, said('Start.'));
  await chat.until(() => chat.started.length === 1);
  await chat.server.interrupt(0, chat.record.id, () => assert.fail('the run is loaded'));
  await chat.server.steer(0, chat.record.id, said('Then this.'));
  await chat.server.interrupt(0, chat.record.id, () => assert.fail('the run is still winding down'));
  assert.equal(chat.server.isRunning(0, chat.record.id), true, 'still winding down');
  assert.equal(chat.runs.runningSessionCount, 1, 'the tool has not finished stopping');
  await chat.server.waitForIdle(0, chat.record.id);
  assert.equal(chat.runs.runningSessionCount, 0);
  assert.deepEqual([chat.record.status, chat.seen.length, chat.record.queuedMessages.map(message => message.content[0].text)], ['interrupted', 1, ['Then this.']]);
});

test('Stop can cancel a turn immediately after steering an idle chat', async () => {
  const {server, record} = harness(() => scripted({advance() {}}, [{...reply([text('Delayed')]), hold: new Promise(() => {})}]));
  await server.steer(0, record.id, {role: 'user', content: 'Begin a turn.', timestamp: Date.now()});
  await server.interrupt(0, record.id, () => assert.fail('The accepted turn should already be loaded.'));
  await server.waitForIdle(0, record.id);
  assert.equal(record.status, 'interrupted');
});


test('the account retry policy reaches a loaded chat', async () => {
  let calls = 0;
  const answer = scripted({advance() {}}, [reply([], 'error', '529 overloaded'), reply([text('Recovered.')])]);
  const {server, record} = harness(() => (model, context, options) => (calls++, answer(model, context, options)), {}, undefined,
    {retry: () => ({enabled: true, maxRetries: 1, baseDelayMs: 7})});
  await server.begin(0, record.id, {role: 'user', content: 'Try again.', timestamp: Date.now()});
  await server.waitForIdle(0, record.id);
  assert.equal(calls, 2);
  assert.equal(record.status, 'idle');
});

test('the saved reasoning level reaches the provider, and a level the model lacks runs as the pages show it: High', async () => {
  const seen = [];
  const {server, record} = harness(() => (model, context, options) => {
    seen.push(options.reasoning);
    return scripted({advance() {}}, [reply([text('Done.')])])(model, context, options);
  }, {reasoning: true, thinkingLevelMap: {off: null}});
  const ask = async content => {
    await server.begin(0, record.id, {role: 'user', content, timestamp: Date.now()});
    await server.waitForIdle(0, record.id);
  };
  record.model.thinkingLevel = 'high';
  await ask('Think it through.');
  record.model.thinkingLevel = 'off';
  await server.refreshLoadedSessionModel(0, record.id);
  await ask('Use the effort the model has.');
  assert.deepEqual(seen, ['high', 'high'], 'Off is gone from this model: fitThinkingLevel, not the lowest level');
});

test('an open chat sends each request on the provider\'s current key, headers and address; a provider disconnected since fails in the load\'s words', async () => {
  const sent = [], rows = [];
  let connection = {apiKey: 'sk-old', baseUrl: 'http://127.0.0.1:9/old', headers: {'x-team': 'old'}};
  const record = {id: 'c1', model: {provider: 'p', modelId: 'm'}, permissionMode: 'full-access', cwd: '/tmp', status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user', source: 'sidepanel'}};
  const server = createAgentServer({
    store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage: (_account, _id, row) => void rows.push(row), listAllMessageRows: async () => []},
    buildPrompt: async () => 'prompt',
    resolveModel: async () => connection && {apiKey: connection.apiKey, model: {id: 'm', name: 'm', api: 'openai-completions', provider: 'p', baseUrl: connection.baseUrl, headers: connection.headers, reasoning: false, input: ['text'],
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 1000, maxTokens: 100}},
    whyUnavailable: () => 'no-key', defaultSelection: () => ({provider: 'p', modelId: 'm'}),
    stream: () => (model, context, options) => {
      sent.push({apiKey: options.apiKey, baseUrl: model.baseUrl, headers: model.headers});
      return scripted({advance() {}}, [reply([text('Done.')])])(model, context, options);
    },
  });
  const ask = async content => {
    await server.begin(0, record.id, {role: 'user', content, timestamp: Date.now()});
    await server.waitForIdle(0, record.id);
  };
  await ask('First.');
  // The key is replaced in Settings while the chat stays loaded: the retry carries the new one.
  connection = {apiKey: 'sk-new', baseUrl: 'http://127.0.0.1:9/new', headers: {'x-team': 'new'}};
  await ask('Try again.');
  assert.deepEqual(sent, [{apiKey: 'sk-old', baseUrl: 'http://127.0.0.1:9/old', headers: {'x-team': 'old'}}, {apiKey: 'sk-new', baseUrl: 'http://127.0.0.1:9/new', headers: {'x-team': 'new'}}]);
  connection = undefined;
  await ask('After Disconnect.');
  assert.equal(sent.length, 2, 'nothing is sent on the key that was removed');
  assert.equal(rows.findLast(row => row.role === 'assistant').errorMessage, 'No API key found for p. Add one in Settings › Models.');
});

test('a prewarmed instructions update is not marked stored until the transcript carries it', async () => {
  const transcript = [
    {role: 'user', content: 'Earlier question.', timestamp: 1},
    {role: 'assistant', content: [{type: 'text', text: 'Earlier answer.'}], stopReason: 'stop', timestamp: 2},
  ], stored = [];
  const record = {id: 'c1', model: {provider: 'p', modelId: 'm'}, permissionMode: 'full-access', cwd: '/tmp', status: 'idle', queuedMessages: [], steeringMessages: [],
    trigger: {type: 'user', source: 'sidepanel'}, systemPrompt: 'old prompt', harnessId: 'v1', projectId: null, parentId: null, incognito: false, runtimeConfig: {}};
  const server = createAgentServer({
    store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage: (_account, _id, row) => void transcript.push(row),
      listAllMessageRows: async () => transcript.map((msg, index) => ({id: String(index), msg}))},
    buildPrompt: async () => 'new prompt',
    resolveModel: async () => ({model: {id: 'm', name: 'm', api: 'openai-completions', provider: 'p', baseUrl: 'http://127.0.0.1:9', reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 1000, maxTokens: 100}}),
    whyUnavailable: () => 'unavailable', defaultSelection: () => ({provider: 'p', modelId: 'm'}),
    stream: () => scripted({advance() {}}, [reply([text('Done.')])]),
    identity: () => ({stale: () => true, stored: (_chat, prompt) => void stored.push(prompt)}),
  });
  await server.prewarm(0, record.id);
  assert.deepEqual(stored, [], 'prewarm alone cannot lose the in-memory update');
  await server.begin(0, record.id, {role: 'user', content: 'Continue.', timestamp: 3});
  await server.waitForIdle(0, record.id);
  assert.deepEqual(stored, ['new prompt']);
  assert.ok(transcript.some(row => row.role === 'system-message' && row.kind === 'instructions_update'), 'the update is durable before the stamp');
});

test('a policy change reaches the loaded chat\'s toolset, and an idle chat is let go to load again with it', async () => {
  const {server, made} = harness();
  await server.prewarm(0, 'c1');
  assert.ok(server.getLoadedAgent(0, 'c1'), 'loaded');
  await server.refreshLoadedSessionPolicy(0, 'c1', {permissionMode: 'guard'});
  assert.deepEqual(made[0].policies, [{permissionMode: 'guard'}]);
  assert.equal(made[0].disposed, 1, 'its toolset was disposed');
  assert.equal(server.getLoadedAgent(0, 'c1'), undefined, 'the next turn loads it again');
  await server.prewarm(0, 'c1');
  assert.equal(made.length, 2, 'a fresh toolset for the new policy');
});

test('a binding change lets an idle loaded chat go; a chat not loaded is left alone', async () => {
  const {server, made} = harness();
  await server.refreshLoadedSessionBrowserBinding(0, 'c1', {profileId: 'P', browserMode: 'default', windowId: 2});
  assert.equal(made.length, 0);
  await server.prewarm(0, 'c1');
  await server.refreshLoadedSessionBrowserBinding(0, 'c1', {profileId: 'P', browserMode: 'default', windowId: 2});
  assert.equal(made[0].disposed, 1);
  assert.equal(server.getLoadedAgent(0, 'c1'), undefined);
});

test('an existing chat follows Computer Use settings on its next idle turn', {timeout: 5000}, async () => {
  let configuration = 'off';
  const seen = [], started = Promise.withResolvers(), release = Promise.withResolvers();
  const {server, record, made} = harness(() => (model, context, options) => {
    const hold = seen.length === 1 ? release.promise : undefined;
    const declarations = context.messages.find(message => message.role === 'system')?.toolsAdded ?? [];
    seen.push(declarations.map(tool => tool.name));
    if (hold) started.resolve();
    return scripted({advance() {}}, [{...reply([text('Done.')]), hold}])(model, context, options);
  }, {contextWindow: 100_000}, () => configuration);
  const begin = content => server.begin(0, record.id, {role: 'user', content, timestamp: Date.now()});
  try {
    await begin('Before enabling browsing.');
    await server.waitForIdle(0, record.id);
    configuration = 'browser';
    await begin('Use the newly enabled tools in this same chat.');
    await started.promise;
    configuration = 'off';
    await server.prewarm(0, record.id);
    assert.equal(made.length, 2, 'the active turn retains its tool context');
    assert.equal(made[1].disposed, 0);
    release.resolve();
    await server.waitForIdle(0, record.id);
    await Promise.all([server.prewarm(0, record.id), server.prewarm(0, record.id)]);
    await begin('After disabling browsing.');
    await server.waitForIdle(0, record.id);
    assert.deepEqual(seen, [[], ['browser_open'], []]);
    assert.deepEqual(made.map(toolset => toolset.disposed), [1, 1, 0], 'concurrent callers share the replacement');
  } finally {
    release.resolve();
    await server.close();
  }
});

test('the toolset\'s next decision follows the new mode: Full access allows a write that Read only then refuses', async () => {
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const {chatToolset} = await import('../src/engine/toolset.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aux-policy-')), cwd = path.join(root, 'task', 'u', '0', 'sessions', 'c1');
  fs.mkdirSync(cwd, {recursive: true});
  const toolset = chatToolset({id: 'c1', cwd, permissionMode: 'full-access', permission: null},
    {accountRoot: path.join(root, 'task', 'u', '0'), controlHome: path.join(root, 'control'), taskHome: path.join(root, 'task'), saveToolState() {}, accountPermission: undefined});
  const write = {tool: 'write_file', args: {file_path: path.join(cwd, 'notes.txt'), content: 'x'}};
  assert.equal(toolset.permit(write).verdict, 'allow');
  toolset.policy({permissionMode: 'read-only'});
  assert.notEqual(toolset.permit(write).verdict, 'allow');
  fs.rmSync(root, {recursive: true, force: true});
});

// Item 1's regression at the engine level, with the real toolset: Full access, then Read only while loaded.
async function realHarness() {
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const {chatToolset} = await import('../src/engine/toolset.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aux-policy-engine-')), accountRoot = path.join(root, 'task', 'u', '0'), cwd = path.join(accountRoot, 'sessions', 'c1');
  fs.mkdirSync(cwd, {recursive: true});
  const record = {id: 'c1', model: {provider: 'p', modelId: 'm'}, permissionMode: 'full-access', permission: null, cwd, status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user', source: 'sidepanel'}};
  const toolsets = [];
  const server = createAgentServer({
    store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage() {}, listAllMessageRows: async () => []},
    buildPrompt: async () => 'prompt',
    resolveModel: async () => ({model: {id: 'm', name: 'm', api: 'openai-completions', provider: 'p', baseUrl: 'http://127.0.0.1:9', reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 1000, maxTokens: 100}}),
    whyUnavailable: () => 'unavailable', defaultSelection: () => ({provider: 'p', modelId: 'm'}),
    // A turn that never answers: the chat stays running until the test ends it.
    stream: () => () => ({[Symbol.asyncIterator]: () => ({next: () => new Promise(() => {})}), result: () => new Promise(() => {})}),
    toolset: (_accountId, chat) => {
      const made = chatToolset({...chat}, {accountRoot, controlHome: path.join(root, 'control'), taskHome: path.join(root, 'task'), saveToolState() {}});
      toolsets.push(made);
      return made;
    },
  });
  const write = {tool: 'write_file', args: {file_path: path.join(cwd, 'notes.txt'), content: 'x'}};
  return {server, record, toolsets, write, done: () => fs.rmSync(root, {recursive: true, force: true})};
}

test('Full access, then Read only while the chat is loaded and idle: the next write is refused (it loads again on the new mode)', async () => {
  const {server, record, toolsets, write, done} = await realHarness();
  await server.prewarm(0, 'c1');
  assert.equal(toolsets[0].permit(write).verdict, 'allow');
  Object.assign(record, {permissionMode: 'read-only'});
  await server.refreshLoadedSessionPolicy(0, 'c1', {permissionMode: 'read-only'});
  await server.prewarm(0, 'c1');
  assert.equal(toolsets.length, 2);
  assert.notEqual(toolsets[1].permit(write).verdict, 'allow');
  done();
});

test('Full access, then Read only mid-run: the running chat\'s next write is refused at once', async () => {
  const {server, record, toolsets, write, done} = await realHarness();
  await server.begin(0, 'c1', {role: 'user', content: [{type: 'text', text: 'go'}], timestamp: Date.now()});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(server.isRunning(0, 'c1'), true);
  assert.equal(toolsets[0].permit(write).verdict, 'allow');
  Object.assign(record, {permissionMode: 'read-only'});
  await server.refreshLoadedSessionPolicy(0, 'c1', {permissionMode: 'read-only'});
  assert.equal(toolsets.length, 1, 'the running chat keeps its session');
  assert.notEqual(toolsets[0].permit(write).verdict, 'allow');
  done();
});

test('liveToolCalls: a loaded chat\'s last three tool calls, oldest first; none for a chat not loaded', async () => {
  const {server} = harness();
  assert.deepEqual(await server.getRecentToolCalls(0, 'c1'), []);
  await server.prewarm(0, 'c1');
  const agent = await server.getLoadedAgent(0, 'c1'), call = id => ({type: 'toolCall', id, name: 'repl', arguments: {code: id}});
  agent.messages.push({role: 'assistant', content: [call('a'), {type: 'text', text: 'x'}, call('b')]}, {role: 'toolResult'}, {role: 'assistant', content: [call('c'), call('d')]});
  assert.deepEqual((await server.getRecentToolCalls(0, 'c1', 3)).map(part => part.id), ['b', 'c', 'd']);
});

test('a provider session id is the chat\'s own; a side chat and a forked child share the parent\'s, another child is its worker', () => {
  assert.equal(providerSessionId({id: 'c1', parentId: null, trigger: {type: 'user'}}), 'c1');
  assert.equal(providerSessionId({id: 's1', parentId: 'c1', trigger: {type: 'sidechat'}}), 'c1');
  assert.equal(providerSessionId({id: 'f1', parentId: 'c1', trigger: {type: 'subagent', profile: 'fork_self'}}), 'c1');
  assert.equal(providerSessionId({id: 'w1', parentId: 'c1', trigger: {type: 'subagent', profile: 'code_explorer'}}), 'c1:code_explorer');
});

test('provider session resources close only when the last chat sharing the provider key is disposed', async () => {
  const {registerSessionResourceCleanup} = await import('@earendil-works/pi-ai'), cleanups = [];
  const unregister = registerSessionResourceCleanup(id => cleanups.push(id));
  const base = {model: {provider: 'p', modelId: 'm'}, permissionMode: 'full-access', cwd: '/tmp', status: 'idle', queuedMessages: [], steeringMessages: [], systemPrompt: '', projectId: null, incognito: false, runtimeConfig: {}};
  const records = {c1: {...base, id: 'c1', parentId: null, trigger: {type: 'user'}}, s1: {...base, id: 's1', parentId: 'c1', trigger: {type: 'sidechat'}}};
  const server = createAgentServer({
    store: {get: (_account, id) => records[id], update: (_account, id, fields) => Object.assign(records[id], fields), appendMessage() {}, listAllMessageRows: async () => []},
    buildPrompt: async () => 'prompt', resolveModel: async () => ({model: {id: 'm', name: 'm', api: 'openai-completions', provider: 'p', baseUrl: 'http://127.0.0.1:9', reasoning: false, input: ['text'],
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 1000, maxTokens: 100}}),
    whyUnavailable: () => 'unavailable', defaultSelection: () => ({provider: 'p', modelId: 'm'}), stream: () => undefined,
  });
  try {
    await server.prewarm(0, 'c1');
    await server.prewarm(0, 's1');
    await server.disposeSession(0, 's1');
    assert.deepEqual(cleanups, [], 'the parent still uses the shared provider session');
    await server.disposeSession(0, 'c1');
    assert.deepEqual(cleanups, ['c1']);
  } finally {
    unregister();
    await server.close().catch(() => {});
  }
});

test('switching to Full access answers a waiting permission card, never a hand-off or a final-step confirm', async () => {
  const {server, record} = harness(), answered = [];
  // An idle chat is let go after a policy change, so each case loads it again; a waiting chat in use is running.
  const waiting = async (request, extra = {}) => {
    await server.prewarm(0, record.id);
    const agent = await server.getLoadedAgent(0, record.id);
    agent.resolveSuspension = (toolCallId, response, id) => answered.push([toolCallId, response.verdict, id]);
    agent.suspension = {id: `S${answered.length}`, kind: 'approval', toolCallId: 't', request, createdAt: '', ...extra};
  };
  const switched = () => server.refreshLoadedSessionPolicy(0, record.id, {permissionMode: 'full-access'});

  await waiting({scope: {type: 'tool', tool: 'computer_handoff', args: {risk: 'needs-you'}}});
  await switched();
  assert.deepEqual(answered, [], 'a hand-off needs the person whatever the mode');
  await waiting({scope: {type: 'tool', tool: 'pull_request', args: {}}, once: true});
  await switched();
  assert.deepEqual(answered, [], 'an outward action asks every time');

  await waiting({scope: {type: 'tool', tool: 'browser_open', args: {risk: 'scope'}}});
  await switched();
  assert.deepEqual(answered, [['t', 'allow', 'S0']]);
  await waiting({scope: {type: 'network', url: 'https://example.com'}}, {beforeExecution: true});
  await switched();
  assert.deepEqual(answered.at(-1), ['t', 'allow', 'S1']);

  record.runtimeConfig = {finalConfirm: true};
  await waiting({scope: {type: 'tool', tool: 'browser_open', args: {risk: 'scope'}}});
  await switched();
  assert.equal(answered.length, 2, 'Ask before acting keeps its asks');
});

test('a forked child starts from its parent\'s context up to the spawning reply, then its directive, on the parent\'s prompt; a person\'s chat asks for the long cache', async () => {
  const said = (role, words, timestamp, extra = {}) => ({role, content: [{type: 'text', text: words}], timestamp, ...extra});
  const model = {...MODEL, api: 'anthropic-messages', provider: 'anthropic', baseUrl: 'https://api.anthropic.com'}, replied = {api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', usage: {totalTokens: 1}};
  const parentRows = [
    {id: '10', msg: said('user', 'Plan the trip.', 1)}, {id: '20', msg: said('assistant', 'Two options.', 2, replied)}, {id: '30', msg: said('user', 'Try both.', 3)},
    {id: '40', msg: {role: 'assistant', content: [{type: 'toolCall', id: 'spawn1', name: 'subagent', arguments: {}}], timestamp: 4, ...replied, stopReason: 'toolUse'}},
    {id: '50', msg: said('user', 'Something the parent said later.', 5)},
  ];
  const base = {model: {provider: model.provider, modelId: model.id}, status: 'idle', queuedMessages: [], steeringMessages: [], systemPrompt: '', harnessId: 'v1', projectId: null, incognito: false, runtimeConfig: {}};
  const fork = (id, toolCallId) => ({...base, id, parentId: 'p1', trigger: {type: 'subagent', profile: 'fork_self', toolCallId}});
  const records = {p1: {...base, id: 'p1', parentId: null, trigger: {type: 'user'}}, f1: fork('f1', 'spawn1'), f2: fork('f2', 'gone')};
  const seen = [], retention = [], answer = scripted({advance() {}}, [reply([text('On it.')]), reply([text('Hello.')]), reply([text('Without it.')])], seen);
  const server = createAgentServer({
    store: {get: (_account, id) => records[id], update: (_account, id, fields) => Object.assign(records[id], fields), appendMessage() {},
      listAllMessageRows: async (_account, id) => id === 'p1' ? parentRows : [], getLatestTurn: () => undefined},
    buildPrompt: async () => 'You are Aux.', resolveModel: async () => ({model}), whyUnavailable: () => 'unavailable',
    defaultSelection: () => ({provider: model.provider, modelId: model.id}),
    stream: () => (streamModel, context, options) => { retention.push(options.cacheRetention); return answer(streamModel, context, options); },
  });
  const textOf = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('');
  const prompt = async (id, words, timestamp) => {
    await server.begin(0, id, {role: 'user', content: [{type: 'text', text: words}], timestamp});
    await server.waitForIdle(0, id);
  };
  try {
    await prompt('f1', 'Look at option two.', 6);
    const sent = seen[0].messages;
    assert.deepEqual(sent.map(message => message.role), ['system', 'user', 'assistant', 'user', 'user', 'user']);
    assert.deepEqual([sent[0].content, textOf(sent[1]), textOf(sent[3]), textOf(sent[5])], ['You are Aux.', 'Plan the trip.', 'Try both.', 'Look at option two.']);
    assert.match(textOf(sent[4]), /## Sub-agent/, 'the directive follows the copied conversation');
    assert.ok(!JSON.stringify(sent).includes('later') && !textOf(sent[4]).includes('could not be read'), 'nothing the parent said after the spawning reply');
    await prompt('p1', 'Hi.', 7);
    assert.deepEqual(retention, ['short', 'long'], 'a sub-agent keeps the short retention; the person\'s chat asks for the long one');
    // A fork whose spawning reply is not in the parent's transcript is told it has no copy.
    await prompt('f2', 'Go on.', 8);
    assert.deepEqual(seen[2].messages.map(message => message.role), ['system', 'user', 'user']);
    assert.match(textOf(seen[2].messages[1]), /could not be read, so you do not have it/);
  } finally {
    await server.close().catch(() => {});
  }
});

test('the long cache is asked for only where the endpoint keeps one: Anthropic\'s own Messages API and OpenAI\'s own Responses API (6.2)', async () => {
  const {cacheRetentionOf} = await import('../src/engine/load.ts'), person = {trigger: {type: 'user'}};
  const anthropic = 'https://api.anthropic.com', openai = 'https://api.openai.com/v1';
  assert.deepEqual([['anthropic-messages', anthropic], ['openai-responses', openai], ['openai-completions', openai], ['bedrock-converse-stream', 'https://bedrock-runtime.us-east-1.amazonaws.com']]
    .map(([api, baseUrl]) => cacheRetentionOf(person, {api, baseUrl})), ['long', 'long', 'short', 'short']);
  // The same API shape on another endpoint keeps the short one.
  assert.deepEqual([['anthropic-messages', 'https://api.kimi.com/coding'], ['anthropic-messages', 'https://api.minimax.io/anthropic'], ['openai-responses', 'https://api.githubcopilot.com'], ['anthropic-messages', 'https://proxy.example.com']]
    .map(([api, baseUrl]) => cacheRetentionOf(person, {api, baseUrl})), ['short', 'short', 'short', 'short']);
  assert.equal(cacheRetentionOf(person, {api: 'anthropic-messages', baseUrl: anthropic, compat: {supportsLongCacheRetention: false}}), 'short');
  assert.equal(cacheRetentionOf({trigger: {type: 'routine'}}, {api: 'anthropic-messages', baseUrl: anthropic}), 'short');
});

test('a message queued during the compaction at a run\'s end runs once the run has ended, as a run of its own', async () => {
  const chat = {id: 'c1', model: {provider: MODEL.provider, modelId: MODEL.id}, status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user'}, systemPrompt: '',
    harnessId: 'v1', projectId: null, parentId: null, incognito: false, runtimeConfig: {}};
  const rows = [], ends = [], seen = [];
  let server, calls = 0;
  const summary = '## Goal\nx\n## Decisions\nx\n## Done\nx\n## Open work\nx\n## References\nx\n## Waiting\nx';
  const answer = scripted({advance() {}}, [reply([text('y'.repeat(2000))]), reply([text(summary)]), reply([text('Got the later one.')])], seen);
  server = createAgentServer({
    store: {get: () => chat, update: (_account, _id, fields) => Object.assign(chat, fields), appendMessage: (_account, _id, row) => void rows.push(row),
      listAllMessageRows: async () => rows.map((msg, index) => ({id: String(index), msg})), getLatestTurn: () => undefined},
    buildPrompt: async () => 'You are Aux.', resolveModel: async () => ({model: MODEL}), whyUnavailable: () => 'unavailable',
    defaultSelection: () => ({provider: MODEL.provider, modelId: MODEL.id}),
    compaction: () => ({enabled: true, background: false, reserveTokens: 50, keepRecentTokens: 1, threshold: 300, prompt: () => 'Summarise.'}),
    onEvent: (_account, _id, event) => void (event.type === 'agent_end' && ends.push(event)),
    stream: () => async (model, context, options) => {
      // The second call is the summary at the run's end: a message is queued while it is written.
      if (++calls === 2) await server.queue(0, 'c1', {role: 'user', content: [{type: 'text', text: 'Later.'}], timestamp: Date.now()});
      return answer(model, context, options);
    },
  });
  try {
    await server.begin(0, 'c1', {role: 'user', content: [{type: 'text', text: 'Say a lot.'}], timestamp: 1});
    for (let at = 0; at < 200 && (seen.length < 3 || server.isRunning(0, 'c1')); at++) await server.waitForIdle(0, 'c1');
    assert.equal(seen.length, 3);
    assert.match(JSON.stringify(seen[2].messages.at(-1)), /Later\./);
    assert.deepEqual([ends.length, chat.status, chat.queuedMessages], [2, 'idle', []], 'each run has its own end');
  } finally {
    await server.close().catch(() => {});
  }
});

test('Send now claims the latest queued row only once across concurrent and stale requests', async () => {
  const seen = [];
  const {server, record} = harness(() => scripted({advance() {}}, [reply([text('Done.')])], seen));
  record.status = 'interrupted';
  record.queuedMessages = [said('Original.', 10)];
  await server.updateQueuedMessage(0, record.id, {timestamp: 10}, 'Edited.');
  const send = () => server.steerQueued(0, record.id, 10);
  await Promise.all([send(), send()]);
  await server.waitForIdle(0, record.id);
  await send();
  await server.waitForIdle(0, record.id);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].messages.filter(row => row.role === 'user').map(row => row.content[0].text), ['Edited.']);
  assert.deepEqual(record.queuedMessages, []);
});
