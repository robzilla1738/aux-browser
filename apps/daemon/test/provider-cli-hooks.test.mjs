// The local agent CLIs' hooks (entry-hooks.md B3, B4, B4a; the gate's B7): a CLI model resolves with no key and its calls,
// quick ones included, reach the CLI through the wrapped runtime; detection starts behind the inventory; a CLI default
// stays while detection runs; a CLI turn gets the host, its steps come back through emit as a native turn's, and a steer
// reaches the running turn instead of ending it.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createModelManagers} from '../src/models/manager.ts';
import {oneShot} from '../src/models/one-shot.ts';
import {MODEL, TOOLS} from './engine-fixtures.mjs';
import {loadBundle} from './helpers.mjs';

const CLI_MODEL = {id: 'sonnet', name: 'Claude Code Sonnet', api: 'aux-provider-cli', provider: 'claude-code', baseUrl: '', reasoning: true, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
  contextWindow: 200_000, maxTokens: 32_000};
const final = (text, model = CLI_MODEL) => ({role: 'assistant', content: [{type: 'text', text}], api: model.api, provider: model.provider, model: model.id,
  usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'stop', timestamp: Date.now()});
/** A stream as the CLI module answers: start, one text block, done, end. */
function answer(createStream, text) {
  const stream = createStream(), message = final(text);
  queueMicrotask(() => {
    stream.push({type: 'start', partial: {...message, content: []}});
    stream.push({type: 'done', reason: 'stop', message});
    stream.end();
  });
  return stream;
}

function fakeCli() {
  const cli = {calls: [], wrapped: 0, keys: 0, closed: [],
    owns: id => id === 'claude-code',
    resolveModel: async (id, provider) => ({model: {...CLI_MODEL, id, provider}, apiKey: ''}),
    decorateModels: list => list, decorateInventory: value => value,
    wrapRuntime(runtime, createStream) {
      cli.wrapped++;
      const original = runtime.streamSimple;
      runtime.stream = runtime.streamSimple = (model, context, options) => model.api === 'aux-provider-cli' ? (cli.calls.push({model, options}), answer(createStream, 'From the CLI.')) : original.call(runtime, model, context, options);
      return runtime;
    },
    inventoryKey: () => (cli.keys++, 'rows'), providerIds: () => ['claude-code'], quickModel: selection => selection.provider === 'claude-code' ? {...selection, modelId: 'haiku'} : selection,
    closeChat: id => cli.closed.push(id)};
  return cli;
}

test('the model manager: no key for a CLI, every call to its model through the wrapped runtime (quick ones too), detection behind the inventory, the default kept', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-cli-hooks-')), cli = fakeCli();
  let settings = {defaultModel: {provider: 'claude-code', modelId: 'sonnet', thinkingLevel: 'medium', fastMode: false}};
  try {
    const managers = await createModelManagers({modelsJsonPath: () => path.join(home, 'models.json'), credentialsJsonPath: () => path.join(home, 'credentials.json'),
      settings: () => ({get: key => settings[key], set: (key, change) => void (settings = {...settings, [key]: change(settings[key])}), setAsync: async (key, change) => void (settings = {...settings, [key]: change(settings[key])})}),
      providerCli: async () => cli, credentialsChanged() {}, inventoryChanged() {}, runCommand: async () => ({exitCode: 1, stdout: ''}), keychain: 'plain'});
    const manager = managers(0);
    assert.equal(await manager.getApiKeyForProvider('claude-code'), '');
    const resolved = await manager.resolve('sonnet', 'claude-code');
    assert.deepEqual([resolved.model.api, resolved.apiKey], ['aux-provider-cli', '']);
    const stream = await manager.streamSimple(resolved.model, {systemPrompt: 'You are Aux.', messages: []}, {sessionId: 'chat-1'});
    assert.equal((await stream.result()).content[0].text, 'From the CLI.');
    const quick = await oneShot(manager, {provider: 'claude-code', modelId: 'haiku'}, {system: 'Write a title', text: 'Garden beds'});
    assert.equal(quick.text, 'From the CLI.', 'a quick call on a CLI model reaches the CLI');
    assert.deepEqual([cli.wrapped, cli.calls.length, cli.calls[0].options.sessionId], [1, 2, 'chat-1'], 'wrapped once; the chat call carries its id, the quick one none');
    assert.equal(cli.calls[1].options.sessionId, undefined);
    await manager.listSettingsInventory();
    assert.equal(cli.keys, 1, 'each inventory read starts a detection');
    await manager.rewriteRoutingSelectionsToAvailableModels();
    assert.deepEqual(settings.defaultModel, {provider: 'claude-code', modelId: 'sonnet', thinkingLevel: 'medium', fastMode: false}, 'a CLI default stays while detection runs');
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('a CLI turn: the call carries the chat\'s id and the host; its steps come back through emit and are stored; a steer reaches the running turn', async () => {
  const engine = await (await loadBundle()).loadEngine(), memory = engine.memoryChatStore(), seen = {};
  let steered;
  const steerTaken = new Promise(resolve => { steered = resolve; });
  const streamFn = (model, context, options) => {
    const host = options.auxProviderCli, stream = engine.createAssistantMessageEventStream();
    Object.assign(seen, {sessionId: options.sessionId, tools: host.tools().map(tool => tool.name), system: host.context().systemPrompt, folders: host.folders(), cwd: host.cwd()});
    seen.prepared = host.prepareArguments(TOOLS[0], {type: 'toolCall', id: 'x', name: TOOLS[0].name, arguments: {name: 'note'}});
    void (async () => {
      const unwatch = host.steering.watch(async () => steered(await host.steering.take()));
      // One step, the four parts the module sends.
      const call = {type: 'toolCall', id: 'cli_1', name: 'read_file', arguments: {path: '/tmp/a'}};
      await host.emit({type: 'tool_execution_start', toolCallId: 'cli_1', toolName: 'read_file', args: call.arguments});
      await host.emit({type: 'tool_execution_end', toolCallId: 'cli_1', toolName: 'read_file', result: {content: [{type: 'text', text: 'hello'}]}, isError: false});
      const row = {...final('Reading.', model), content: [{type: 'text', text: 'Reading.'}, call], stopReason: 'toolUse'};
      await host.emit({type: 'message_start', message: row});
      await host.emit({type: 'message_end', message: row});
      const result = {role: 'toolResult', toolCallId: 'cli_1', toolName: 'read_file', content: [{type: 'text', text: 'hello'}], isError: false, timestamp: Date.now()};
      await host.emit({type: 'message_start', message: result});
      await host.emit({type: 'message_end', message: result});
      seen.steer = await steerTaken;
      unwatch();
      const message = final('Done.', model);
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
    })();
    return stream;
  };
  const session = new engine.ChatSession({model: {...MODEL, ...CLI_MODEL}, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn, store: memory.store, sleep: async () => {},
    cli: {sessionId: 'chat-cli', folders: () => ['/Users/me/garden'], cwd: () => '/Users/me/garden'}});
  const run = session.prompt({role: 'user', content: [{type: 'text', text: 'Read the file.'}], timestamp: Date.now()});
  for (let tries = 0; tries < 100 && !memory.state.rows.some(row => row.role === 'toolResult'); tries++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await session.steer({role: 'user', content: [{type: 'text', text: 'Also the other one.'}], timestamp: Date.now()}), 'steered');
  await run;
  assert.deepEqual([seen.sessionId, seen.system, seen.folders, seen.cwd], ['chat-cli', 'You are Aux.', ['/Users/me/garden'], '/Users/me/garden']);
  assert.deepEqual(seen.tools, TOOLS.map(tool => tool.name));
  assert.deepEqual(seen.prepared, {name: 'note'}, 'the whole call in, the validated arguments out');
  assert.equal(seen.steer.length, 1, 'the steer reached the running turn');
  const roles = memory.state.rows.filter(row => row.role !== 'turn-lifecycle').map(row => row.role === 'assistant' ? `assistant:${row.stopReason}` : row.role);
  // The steer's own record (9.1) lands where it was sent, as in a native turn.
  assert.deepEqual(roles, ['user', 'assistant:toolUse', 'toolResult', 'steering', 'assistant:stop']);
});

test('a CLI\'s own action: the turn reads the chat\'s access, and the card\'s decision goes back with the verdict (always, cancel, reply)', async () => {
  const engine = await (await loadBundle()).loadEngine(), memory = engine.memoryChatStore(), verdicts = [], remembered = [];
  let access = 'guard', session;
  const answers = [{verdict: 'allow', decision: 'always-for-this-chat'}, {verdict: 'deny', decision: 'cancel'}, {verdict: 'allow', decision: 'reply', message: 'Use staging.'}, {verdict: 'allow', decision: 'once'},
    {verdict: 'allow', decision: 'always-for-this-chat'}];
  const streamFn = (model, context, options) => {
    const host = options.auxProviderCli, stream = engine.createAssistantMessageEventStream();
    void (async () => {
      verdicts.push(host.access());
      access = 'read-only';
      verdicts.push(host.access());
      for (const [index, answer] of answers.entries()) {
        const file = index === 4, toolCall = {type: 'toolCall', id: `aux_cli_${index}`, name: file ? 'read_file' : 'bash', arguments: file ? {path: '/elsewhere/a', auxApproval: {source: 'cli', kind: 'read'}} : {command: 'make', auxApproval: {source: 'cli', kind: 'command'}}};
        const asked = host.beforeToolCall({assistantMessage: {role: 'assistant', content: [toolCall], timestamp: Date.now()}, toolCall, args: toolCall.arguments, context: host.context()});
        for (let tries = 0; tries < 100 && session.suspension?.toolCallId !== toolCall.id; tries++) await new Promise(resolve => setTimeout(resolve, 5));
        session.resolveSuspension(toolCall.id, answer);
        verdicts.push(await asked);
      }
      const message = final('Done.', model);
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
    })();
    return stream;
  };
  session = new engine.ChatSession({model: {...MODEL, ...CLI_MODEL}, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn, store: memory.store, sleep: async () => {},
    permit: ({tool}) => ({verdict: 'ask', scope: tool === 'read_file' ? {type: 'file', path: '/elsewhere/a', mode: 'read'} : {type: 'tool', tool}}), remember: call => remembered.push(call.tool),
    cli: {sessionId: 'chat-cli', folders: () => [], access: () => access, cwd: () => '/Users/me/garden'}});
  await session.prompt({role: 'user', content: [{type: 'text', text: 'Build it.'}], timestamp: Date.now()});
  assert.deepEqual(verdicts.slice(0, 2), ['guard', 'read-only'], 'read at each action, since the person can change it while a turn runs');
  assert.deepEqual(verdicts.slice(2), [{decision: 'always-for-this-chat'}, {block: true, reason: 'Permission denied: the user cancelled bash. Do not retry it; wait for the user.', decision: 'cancel'},
    {block: true, reason: 'Permission denied: the user did not allow bash. They replied: Use staging.', decision: 'reply', message: 'Use staging.'}, undefined, {decision: 'always-for-this-chat'}]);
  // The CLI lane keeps "always" for a command by its exact text; only a file grant is the chat's own to keep.
  assert.deepEqual(remembered, ['read_file']);
});

test('a CLI that went on by itself: its turn starts from the hidden wake message, shown once to the CLI as woken; a suggestion is shown, never stored', async () => {
  const engine = await (await loadBundle()).loadEngine(), memory = engine.memoryChatStore(), calls = [], ended = [];
  let wake;
  const streamFn = (model, context, options) => {
    const host = options.auxProviderCli, stream = engine.createAssistantMessageEventStream();
    calls.push({woken: host.woken(), again: host.woken(), suggestions: host.suggestions(), title: host.title(), last: context.messages.at(-1)});
    wake = host.wake;
    const message = {...final('Done.', model), auxSuggestion: 'Now run the tests'};
    queueMicrotask(() => { stream.push({type: 'start', partial: {...message, content: []}}); stream.push({type: 'done', reason: 'stop', message}); stream.end(); });
    return stream;
  };
  const woken = [];
  const session = new engine.ChatSession({model: {...MODEL, ...CLI_MODEL}, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn, store: memory.store, sleep: async () => {},
    cli: {sessionId: 'chat-wake', folders: () => [], cwd: () => '/Users/me/garden', suggestions: () => true, title: () => 'Garden beds', wake: () => woken.push(1)}});
  session.subscribe(event => { if (event.type === 'message_end' && event.message.role === 'assistant') ended.push(event.message.auxSuggestion); });
  await session.prompt({role: 'user', content: [{type: 'text', text: 'Plant them.'}], timestamp: Date.now()});
  wake();
  await session.prompt({role: 'system-message', kind: 'cli_wake', content: 'The coding agent went on by itself after its last reply: work it had left running finished.', metadata: {}, timestamp: Date.now()});
  assert.deepEqual(calls.map(({woken, again, suggestions, title}) => [woken, again, suggestions, title]), [[false, false, true, 'Garden beds'], [true, false, true, 'Garden beds']]);
  assert.match(JSON.stringify(calls[1].last.content), /went on by itself/, 'the wake message is the CLI\'s context, the model\'s if the chat moves to another');
  assert.deepEqual(woken, [1]);
  assert.deepEqual(ended, ['Now run the tests', 'Now run the tests'], 'the view hears the suggestion');
  assert.ok(memory.state.rows.filter(row => row.role === 'assistant').every(row => !('auxSuggestion' in row)), 'the stored reply has none');
  assert.ok(memory.state.rows.some(row => row.role === 'system-message' && row.kind === 'cli_wake'));
});
