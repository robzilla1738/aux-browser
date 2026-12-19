import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import path from 'node:path';
import {after, test} from 'node:test';
import {toolsForModel} from '../src/engine/model-tools.ts';
import {directLauncher} from '../src/tools/shell.ts';
import {compatibleContextWindows, localServerRefusal} from '../src/models/manager.ts';
import {startTestDaemon} from './helpers.mjs';
import {customProviderFormats, KEY_PROVIDERS} from '../../agent-extension/src/settings/pages/connect.ts';

// A `!command` key runs as `sh -c <command>` through the daemon's launcher, which has 10 s to answer. The test's launcher
// answers that one command in this process, so a loaded Mac's slow start of sh can't use those 10 s up; every other
// program starts directly.
const KEY_COMMAND = 'printf from-command', keyCommands = [];
const launcher = (file, args, options) => {
  if (file !== '/bin/sh' || args[0] !== '-c' || args[1] !== KEY_COMMAND) return directLauncher(file, args, options);
  keyCommands.push([file, ...args]);
  options.onStdout(Buffer.from('from-command\n'));
  return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
};
const server = await startTestDaemon({start: {launcher}}), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const account = path.join(server.home, 'control/u/0'), A = {accountId: 0};
const provider = (apiKey, extra = {}) => ({providers: {mine: {baseUrl: 'http://mine.invalid/v1', api: 'openai-completions', ...apiKey ? {apiKey} : {}, models: [{id: 'm-1'}], ...extra}}});
after(() => server.close());

test('a key or header value the daemon would write starting with ! or $ is refused; one written by hand stays', async () => {
  const refused = /cannot start with ! or \$ here/;
  await assert.rejects(caller.models.setCustomProvidersConfig({...A, ...provider('!cat ~/.secret')}), {code: 'BAD_REQUEST', message: refused});
  await assert.rejects(caller.models.setCustomProvidersConfig({...A, ...provider('$OPENAI_API_KEY')}), {code: 'BAD_REQUEST', message: refused});
  await assert.rejects(caller.models.setCustomProvidersConfig({...A, ...provider(undefined, {headers: {authorization: '!security find-generic-password'}})}), {code: 'BAD_REQUEST', message: refused});
  // Written by hand, with a comment and a trailing comma: read, and kept when the UI saves the provider without its key.
  mkdirSync(account, {recursive: true});
  writeFileSync(path.join(account, 'models.json'), '{\n  // my proxy\n  "providers": {"mine": {"baseUrl": "http://mine.invalid/v1", "api": "openai-completions", "apiKey": "!op read op://k", "models": [{"id": "m-1"},]}}\n}\n');
  assert.deepEqual((await caller.models.getCustomProviderConfig({...A, providerId: 'mine'})).providerConfig, {baseUrl: 'http://mine.invalid/v1', api: 'openai-completions', models: [{id: 'm-1'}]});
  await caller.models.setCustomProvidersConfig({...A, ...provider(undefined, {name: 'Mine'})});
  assert.equal(JSON.parse(readFileSync(path.join(account, 'models.json'), 'utf8')).providers.mine.apiKey, '!op read op://k');
  assert.ok((await caller.models.listAvailable(A)).some(model => model.provider === 'mine' && model.id === 'm-1' && model.contextWindow === 128_000));
});

test('a literal key is the custom provider\'s credential, never a Settings item; credentials.json is private', async () => {
  await caller.models.setCustomProvidersConfig({...A, providers: {other: {baseUrl: 'http://other.invalid/v1', api: 'openai-completions', apiKey: 'sk-other', models: [{id: 'o-1'}]}}});
  const file = path.join(account, 'credentials.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8'))['custom:other'], {type: 'api_key', key: 'sk-other'});
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!(await caller.models.listCredentials(A)).some(item => item.providerId.startsWith('custom:')));
  await caller.models.removeCustomProviderConfig({...A, providerId: 'other'});
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))['custom:other'], undefined);
});

test('a custom provider cannot be saved under an id it would never be listed under: a built-in provider’s, a gateway’s or an agent CLI’s', async () => {
  const config = {baseUrl: 'http://reserved.invalid/v1', api: 'openai-completions', models: [{id: 'm'}]};
  for (const id of ['cerebras', 'together', 'openai', 'vercel-ai-gateway', 'claude-code'])
    await assert.rejects(caller.models.setCustomProvidersConfig({...A, providers: {[id]: config}}), {code: 'BAD_REQUEST', message: new RegExp(`“${id}” is a built-in provider\\. Use another id\\.`)}, id);
  assert.equal((await caller.models.getCustomProviderConfig({...A, providerId: 'cerebras'})).providerConfig, null, 'nothing was written');
});

test('local model discovery authenticates one selected endpoint, with new or saved credentials', async () => {
  const headers = [];
  const local = createServer((req, res) => {
    if (!req.url.startsWith('/v1/')) return void res.writeHead(404).end();
    headers.push(req.headers.authorization ?? null);
    if (req.headers.authorization !== 'Bearer fixture') res.writeHead(401).end();
    else res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({data: [{id: 'local-chat'}]}));
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${local.address().port}/v1`, input = {...A, preset: 'lm-studio', baseUrl};
  const providerId = 'lab-auth';
  try {
    const check = extra => caller.models.checkLocalProviderModels({...input, ...extra});
    await assert.rejects(check({}), {code: 'UNAUTHORIZED'});
    assert.equal((await check({apiKey: 'fixture'})).models[0].id, 'local-chat');
    await caller.models.setCustomProvidersConfig({...A, providers: {[providerId]: {driver: 'lm-studio', baseUrl, api: 'openai-completions', apiKey: 'fixture', models: [{id: 'local-chat'}]}}});
    assert.equal((await check({providerId})).models[0].id, 'local-chat');
    await assert.rejects(check({providerId, baseUrl: baseUrl + '/different'}), {code: 'UNAUTHORIZED'});
    // The saved server is also asked its model list once, with its key, for each model's context length.
    assert.deepEqual(headers, [null, 'Bearer fixture', 'Bearer fixture', 'Bearer fixture', null]);
  } finally {
    await caller.models.removeCustomProviderConfig({...A, providerId});
    await new Promise(resolve => local.close(resolve));
  }
});

test('a local server may be on this Mac, the person\'s network or tailnet over HTTP, in any spelling, or anywhere over HTTPS', () => {
  for (const base of ['http://127.0.0.1:11434', 'http://localhost:1234/v1', 'http://192.168.1.20:11434', 'http://10.0.0.5:8000/v1', 'http://gpu.local:1234/v1',
    'http://100.101.102.103:11434', 'http://box.tail1234.ts.net:11434', 'http://gpu:8000/v1', 'http://[fd7a:115c:a1e0::1]:11434', 'https://models.example.com/v1',
    'http://[::ffff:127.0.0.1]:11434', 'http://169.254.169.254:8000/v1'])
    assert.equal(localServerRefusal(base), undefined, base);
  assert.match(localServerRefusal('http://models.example.com/v1'), /https:\/\//);
  assert.match(localServerRefusal('file:///etc/passwd'), /http:\/\//);
});

test('an OpenAI-compatible local server\'s own sizes: LM Studio\'s loaded length, then vLLM\'s and llama.cpp\'s list fields', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/api/v0/models') return void response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({data: [{id: 'studio', loaded_context_length: 65_536, max_context_length: 131_072}]}));
    if (request.url === '/v1/models') return void response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({data: [{id: 'studio', max_model_len: 8}, {id: 'vllm', max_model_len: 40_960}, {id: 'llama', meta: {n_ctx_train: 131_072}}, {id: 'bare'}]}));
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const windows = await compatibleContextWindows(`http://127.0.0.1:${server.address().port}/v1`);
    assert.deepEqual([...windows], [['studio', 65_536], ['vllm', 40_960], ['llama', 131_072]]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('two local servers of one driver retain separate models, names, credentials, and removal', async () => {
  await caller.models.setCustomProvidersConfig({...A, providers: {
    'ollama-first': {name: 'Desk', driver: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', models: [{id: 'llama-one'}]},
    'ollama-second': {name: 'Lab', driver: 'ollama', baseUrl: 'http://127.0.0.1:11435/v1', api: 'openai-completions', apiKey: 'local-secret', models: [{id: 'llama-two'}]},
  }});
  const rows = (await caller.models.listSettingsInventory(A)).connectedProviders.filter(row => row.driver === 'ollama');
  assert.deepEqual(rows.map(({providerId, name}) => [providerId, name]), [['ollama-first', 'Desk'], ['ollama-second', 'Lab']]);
  assert.deepEqual(rows.map(({providerId, instanceId, kind, capabilities}) => [providerId, instanceId, kind, capabilities.modelRefresh, capabilities.localModelDiscovery]),
    [['ollama-first', 'ollama-first', 'local', false, true], ['ollama-second', 'ollama-second', 'local', false, true]]);
  const models = (await caller.models.listAvailable(A)).filter(model => model.provider.startsWith('ollama-'));
  assert.deepEqual(models.map(({provider, providerName, id}) => [provider, providerName, id]), [['ollama-first', 'Desk', 'llama-one'], ['ollama-second', 'Lab', 'llama-two']]);
  // A server that can't say a model's size (none answers here) gives it 32K until it can.
  assert.equal(models[1].contextWindow, 32_768);
  await caller.models.removeCustomProviderConfig({...A, providerId: 'ollama-first'});
  assert.ok((await caller.models.listAvailable(A)).some(model => model.provider === 'ollama-second'));
});

test('Ollama and LM Studio post streaming completions without credentials and preserve a configured bearer', async () => {
  const requests = [];
  const fixture = createServer(async (request, response) => {
    if (request.method !== 'POST') return void response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    const {model, stream} = JSON.parse(body);
    requests.push([request.method, request.url, model, stream, request.headers.authorization]);
    response.writeHead(200, {'Content-Type': 'text/event-stream'});
    const chunk = {id: 'chat', object: 'chat.completion.chunk', created: 1, model, choices: [{index: 0, delta: {role: 'assistant', content: 'Hello'}, finish_reason: 'stop'}]};
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${fixture.address().port}/v1`;
    const config = {baseUrl, api: 'openai-completions', models: [{id: 'aux-check:latest'}]};
    const providers = {'ollama-guest': {...config, driver: 'ollama'}, 'lm-studio': config,
      'protected-server': {...config, driver: 'lm-studio', apiKey: 'fixture-key'}};
    await caller.models.setCustomProvidersConfig({...A, providers});
    const {modelManagers} = await server.bundle.loadModels();
    const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
    for (const id of Object.keys(providers)) {
      const {model, apiKey} = await manager.resolve('aux-check:latest', id);
      const stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Hello', timestamp: 1}]}, {apiKey});
      assert.deepEqual((await stream.result()).content, [{type: 'text', text: 'Hello'}]);
    }
    // The Ollama server is also asked each model's size (`/api/show`, test/model-setup.test.mjs); the chats are these three.
    assert.deepEqual(requests.filter(([, url]) => url === '/v1/chat/completions'), [undefined, undefined, 'Bearer fixture-key'].map(auth => ['POST', '/v1/chat/completions', 'aux-check:latest', true, auth]));
  } finally {
    await new Promise(resolve => fixture.close(resolve));
  }
});

test('custom OpenAI Responses and Anthropic Messages stream from the base URLs shown in Settings', async () => {
  const fixtures = [
    {
      format: 'openai-responses',
      path: '/v1/responses',
      events: [
        {type: 'response.output_item.done', output_index: 0, item: {id: 'item', type: 'message', content: [{type: 'output_text', text: 'Hello'}]}},
        {type: 'response.completed', response: {id: 'reply', status: 'completed'}},
      ],
    },
    {
      format: 'anthropic-messages',
      path: '/v1/messages',
      events: [
        {type: 'message_start', message: {id: 'msg', model: 'served', usage: {input_tokens: 1}}},
        {type: 'content_block_start', index: 0, content_block: {type: 'text', text: 'Hello'}},
        {type: 'content_block_stop', index: 0},
        {type: 'message_delta', delta: {stop_reason: 'end_turn'}, usage: {output_tokens: 1}},
        {type: 'message_stop'},
      ],
    },
  ];
  const {modelManagers} = await server.bundle.loadModels();
  const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
  for (const {format, path, events} of fixtures) {
    const providerId = `custom-test-${format}`;
    const example = customProviderFormats().find(option => option.value === format);
    const baseUrl = example.exampleBase.replace(new URL(example.exampleBase).origin, 'http://proxy.invalid');
    await caller.models.setCustomProvidersConfig({...A, providers: {[providerId]: {api: format, baseUrl, models: [{id: 'served'}]}}});
    try {
      const {model, apiKey} = await manager.resolve('served', providerId);
      assert.equal(model.api, format);
      const calls = [];
      const fetch = async (input, init) => {
        const request = new Request(input, init);
        const body = await request.json();
        calls.push([new URL(request.url).pathname, body.model, body.stream, request.headers.get('authorization'), request.headers.get('x-api-key')]);
        return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {headers: {'Content-Type': 'text/event-stream'}});
      };
      const stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Hello', timestamp: 1}]}, {apiKey, fetch});
      const reply = await stream.result();
      assert.equal(reply.stopReason, 'stop', reply.errorMessage);
      assert.deepEqual(reply.content.map(({type, text}) => [type, text]), [['text', 'Hello']]);
      assert.deepEqual(calls, [[path, 'served', true, null, null]]);
    } finally {
      await caller.models.removeCustomProviderConfig({...A, providerId});
    }
  }
});

test('OpenRouter Auto keeps the charge from a streamed usage event with the normalized tokens', async () => {
  const {modelManagers} = await server.bundle.loadModels();
  const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
  const model = manager.getBuiltInModels('openrouter').find(model => model.id === 'openrouter/auto');
  assert.ok(model);
  const envelope = {id: 'gen-fixture', object: 'chat.completion.chunk', model: 'openrouter/auto', created: 1};
  const text = {...envelope, choices: [{index: 0, delta: {role: 'assistant', content: 'Hello'}, finish_reason: 'stop'}]};
  const usage = {...envelope, choices: [], usage: {prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, cost: 0.000142}};
  const stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Hello', timestamp: 1}]}, {
    apiKey: 'fixture-key',
    fetch: async () => new Response(`data: ${JSON.stringify(text)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`, {headers: {'Content-Type': 'text/event-stream'}}),
  });
  const reply = await stream.result();
  assert.deepEqual([reply.content, reply.usage.totalTokens, reply.usage.cost.total, reply.auxCostKind],
    [[{type: 'text', text: 'Hello'}], 16, 0.000142, 'api-reported']);
});

test('direct Gemini computer use round-trips native actions and screenshots through Generate Content', async () => {
  const {modelManagers} = await server.bundle.loadModels();
  const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
  const known = manager.getBuiltInModels('google').find(model => model.id === 'gemini-3.8-flash');
  assert.ok(known);
  const calls = [], requests = [];
  const image = {type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='};
  const screenshot = {content: [image], details: {width: 2000, height: 1000, region: [100, 50, 1000, 500]}};
  const macTools = ['mac_look', 'mac_pointer', 'mac_keys'].map(name => ({name, label: name, description: name,
    parameters: {type: 'object', properties: {}}, async execute(_id, args) {
      calls.push([name, args]);
      return name === 'mac_look' ? screenshot : {content: [{type: 'text', text: 'Clicked.'}], details: {}};
    }}));
  const click = {id: 'click-fixture', name: 'click', args: {x: 500, y: 250, intent: 'Select the control'}};
  const thoughtSignature = 'dGhvdWdodC1maXh0dXJl';
  const fixture = createServer(async (req, response) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({path: req.url, body: JSON.parse(raw)});
    const part = requests.length === 2 ? {functionCall: click, thoughtSignature} : {text: 'OK'};
    const chunk = {candidates: [{content: {role: 'model', parts: [part]}, finishReason: 'STOP'}]};
    response.writeHead(200, {'Content-Type': 'text/event-stream'}).end(`data: ${JSON.stringify(chunk)}\n\n`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const model = {...known, baseUrl: `http://127.0.0.1:${fixture.address().port}/v1beta`};
    const user = {role: 'user', content: 'Select the control.', timestamp: 1};
    const stream = (tools, messages) => manager.streamSimple(model, {tools, messages}, {apiKey: 'fixture-key'});
    const plain = await stream(toolsForModel(macTools, model), [user]);
    assert.equal((await plain.result()).content[0]?.text, 'OK');
    assert.deepEqual(requests[0].body.tools.flatMap(tool => tool.functionDeclarations.map(part => part.name)), ['mac_look', 'mac_pointer', 'mac_keys']);

    const tools = toolsForModel(macTools, model, {nativeComputer: true});
    const named = name => tools.find(tool => tool.name === name);
    await named('mac_look').execute('select-window', {windowId: 42});
    const first = await (await stream(tools, [user])).result();
    assert.equal(first.stopReason, 'toolUse', first.errorMessage);
    assert.deepEqual(first.content, [{type: 'toolCall', id: click.id, name: click.name, arguments: click.args, thoughtSignature}]);
    assert.match(requests[1].path, /\/models\/gemini-3\.8-flash:streamGenerateContent\?alt=sse/);
    assert.deepEqual(requests[1].body.tools.map(tool => tool.functionDeclarations?.map(declaration => declaration.name) ?? tool.computerUse), [
      ['mac_look', 'mac_pointer', 'mac_keys'], {environment: 'ENVIRONMENT_DESKTOP', excludedPredefinedFunctions: ['mouse_down', 'mouse_up', 'key_down', 'key_up']},
    ]);

    const {content} = await named(click.name).execute(click.id, click.args);
    assert.deepEqual(calls.slice(1), [['mac_pointer', {windowId: 42, kind: 'click', points: [[600, 175]]}], ['mac_look', {windowId: 42}]]);
    const toolResult = {role: 'toolResult', toolCallId: click.id, toolName: click.name, content, isError: false, timestamp: 2};
    const final = await (await stream(tools, [user, first, toolResult])).result();
    assert.equal(final.content[0]?.text, 'OK');
    assert.deepEqual(requests[2].body.contents[1].parts, [{functionCall: click, thoughtSignature}]);
    assert.deepEqual(requests[2].body.contents[2].parts, [{functionResponse: {name: click.name, id: click.id, response: {output: 'Clicked.'},
      parts: [{inlineData: {mimeType: image.mimeType, data: image.data}}]}}]);
  } finally {
    await new Promise(resolve => fixture.close(resolve));
  }
});

test('Vercel gateway cache affinity reaches one-shot and simple calls through the model manager', async () => {
  const {modelManagers} = await server.bundle.loadModels();
  const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0), payloads = [];
  const model = {id: 'anthropic/claude-sonnet-4.6', name: 'Claude', api: 'openai-completions', provider: 'vercel-ai-gateway', baseUrl: 'https://ai-gateway.vercel.sh/v1',
    reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 1000, maxTokens: 100};
  const chunk = {id: 'chat', object: 'chat.completion.chunk', created: 1, model: model.id, choices: [{index: 0, delta: {role: 'assistant', content: 'Hello'}, finish_reason: 'stop'}]};
  const stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Hello', timestamp: 1}]}, {
    apiKey: 'fixture-key', sessionId: 'one-shot-scope',
    fetch: async (_url, init) => (payloads.push(JSON.parse(init.body)), new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {headers: {'Content-Type': 'text/event-stream'}})),
  });
  assert.equal((await stream.result()).content[0].text, 'Hello');
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].providerOptions.gateway.caching, 'auto');
  assert.match(payloads[0].providerOptions.gateway.sessionId, /^[0-9a-f]{64}$/);
  const cacheControls = [], walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      if (value.cache_control) cacheControls.push(value.cache_control);
      Object.values(value).forEach(walk);
    }
  };
  walk(payloads[0]);
  assert.ok(cacheControls.some(control => control.type === 'ephemeral'), 'anthropic/* behind the gateway carries explicit cache breakpoints');
});

test('resolve: a custom provider\'s model with its key and header values, a `$NAME` key from the environment, a `!command` key run; nothing for a provider not connected', async () => {
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings());
  writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {
    keyed: {baseUrl: 'http://keyed.invalid/v1', api: 'openai-completions', apiKey: 'sk-literal', headers: {'x-team': '$AUX_TEST_TEAM'}, models: [{id: 'k-1', contextWindow: 1000}]},
    env: {baseUrl: 'http://env.invalid/v1', api: 'openai-completions', apiKey: '${AUX_TEST_KEY}', models: [{id: 'e-1'}]},
    command: {baseUrl: 'http://command.invalid/v1', api: 'openai-completions', apiKey: `!${KEY_COMMAND}`, models: [{id: 'c-1'}]}}}));
  process.env.AUX_TEST_TEAM = 'garden';
  process.env.AUX_TEST_KEY = 'sk-from-env';
  const manager = managers(0);
  const keyed = await manager.resolve('k-1', 'keyed');
  assert.deepEqual([keyed.apiKey, keyed.model.headers, keyed.model.contextWindow, keyed.model.provider], ['sk-literal', {'x-team': 'garden'}, 1000, 'keyed']);
  assert.equal((await manager.resolve('e-1', 'env')).apiKey, 'sk-from-env');
  assert.equal((await manager.resolve('c-1', 'command')).apiKey, 'from-command', 'the command\'s output, trimmed');
  assert.deepEqual(keyCommands, [['/bin/sh', '-c', KEY_COMMAND]], 'run once, by the shell, through the daemon\'s launcher');
  assert.equal(await manager.resolve('k-2', 'keyed'), undefined);
  assert.equal(await manager.resolve('gpt-6-luna', 'openai'), undefined);
  assert.deepEqual([manager.isManagedAuthProvider('claude-code'), manager.isManagedAuthProvider('openai')], [true, false]);
  delete process.env.AUX_TEST_TEAM;
  delete process.env.AUX_TEST_KEY;
});

test('a gateway\'s picked model resolves from models.json with the gateway\'s key; a keyed gateway is in every list, whatever an old build marked on its entry', async () => {
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings());
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify({'vercel-ai-gateway': {type: 'api_key', key: 'vck-test'}}));
  writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {'vercel-ai-gateway': {auxDisconnected: true, models: [
    {id: 'openai/gpt-6-luna', name: 'GPT-6 Luna', api: 'openai-completions', baseUrl: 'https://ai-gateway.vercel.sh/v1', reasoning: true, input: ['text'], contextWindow: 1_050_000, maxTokens: 128_000}]}}}));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}');
  try {
    const manager = managers(0), resolved = await manager.resolve('openai/gpt-6-luna', 'vercel-ai-gateway');
    assert.deepEqual([resolved?.model.id, resolved?.model.baseUrl, resolved?.apiKey], ['openai/gpt-6-luna', 'https://ai-gateway.vercel.sh/v1', 'vck-test']);
    assert.equal(await manager.resolve('openai/not-picked', 'vercel-ai-gateway'), undefined);
    assert.deepEqual((await manager.listAvailable()).filter(model => model.provider === 'vercel-ai-gateway').map(model => model.id), ['openai/gpt-6-luna'], 'the keyed gateway\'s picks are listed');
    const inventory = await manager.listSettingsInventory();
    assert.ok(inventory.connectedProviders.some(row => row.providerId === 'vercel-ai-gateway'), 'and Settings shows the same provider');
    assert.deepEqual(inventory.visibleModelIdsByProvider['vercel-ai-gateway'], ['openai/gpt-6-luna']);
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    assert.equal(await manager.resolve('openai/gpt-6-luna', 'vercel-ai-gateway'), undefined, 'no key, no model');
    assert.ok(!(await manager.listAvailable()).some(model => model.provider === 'vercel-ai-gateway'), 'nor any listed');
  } finally { globalThis.fetch = realFetch; }
});

test('subscription usage: no key is no request; a failing endpoint is asked once, then left alone a minute, answering no usage', async () => {
  const realFetch = globalThis.fetch, asked = [];
  globalThis.fetch = async url => (asked.push(String(url)), new Response('down', {status: 503}));
  try {
    await caller.models.setCredential({...A, providerId: 'kimi-code', credential: {type: 'api_key', key: 'sk-kimi'}});
    const usage = providerId => caller.models.getSubscriptionUsage({...A, providerId});
    assert.deepEqual(await usage('claude-code'), {providerId: 'claude-code', usage: null, state: 'active'});
    assert.equal(asked.length, 0, 'no key, no request');
    assert.equal((await usage('kimi-code')).usage, null);
    assert.equal((await usage('kimi-code')).usage, null);
    assert.deepEqual(asked, ['https://api.kimi.com/coding/v1/usages'], 'asked once, then left alone');
    await caller.models.removeCredential({...A, providerId: 'kimi-code'});
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a new gateway or OpenRouter model can be searched, picked and resolved with the stored key', async () => {
  const realFetch = globalThis.fetch, requests = [];
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings());
  const definition = {id: 'example/new-chat', name: 'New Chat', type: 'language', context_window: 200000, context_length: 200000,
    max_tokens: 16000, top_provider: {max_completion_tokens: 16000}, modalities: {input: ['text'], output: ['text']}, architecture: {output_modalities: ['text']}};
  globalThis.fetch = async (url, options) => {
    requests.push({url: String(url), authorization: options.headers.authorization});
    return Response.json({data: [definition, ...Array.from({length: 65}, (_, i) => ({...definition, id: `catalog/chat-${i}`, name: `Catalog Chat ${i}`}))]});
  };
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify({'vercel-ai-gateway': {type: 'api_key', key: 'gateway-test'}, openrouter: {type: 'api_key', key: 'router-test'}}));
  writeFileSync(path.join(account, 'models.json'), '{"providers":{}}');
  try {
    const id = 'vercel-ai-gateway', manager = managers(0);
    const cold = await manager.resolve('catalog/chat-64', id);
    assert.deepEqual([cold?.model.id, cold?.model.baseUrl, cold?.apiKey], ['catalog/chat-64', 'https://ai-gateway.vercel.sh/v1', 'gateway-test']);
    const inventory = await caller.models.listSettingsInventory(A);
    for (const providerId of [id, 'openrouter']) {
      assert.equal(inventory.availableModels.filter(m => m.provider === providerId).length, 66);
      assert.equal(inventory.visibleModelIdsByProvider[providerId].length, 66);
    }
    assert.equal((await caller.models.searchAiGatewayModels({...A, providerId: id, query: ''})).length, 66);
    assert.equal((await caller.models.searchOpenRouterModels({...A, query: ''})).length, 66);
    const found = await caller.models.searchAiGatewayModels({...A, providerId: 'vercel-ai-gateway', query: 'New Chat'});
    assert.equal(found[0]?.id, definition.id);
    await caller.models.setAiGatewayModelIds({...A, providerId: 'vercel-ai-gateway', modelIds: [definition.id]});
    assert.equal(await manager.resolve('catalog/chat-64', id), undefined, 'explicit picks restrict the catalog used by chat');
    const gateway = await managers(0).resolve(definition.id, 'vercel-ai-gateway');
    assert.deepEqual([gateway?.model.baseUrl, gateway?.model.contextWindow, gateway?.apiKey], ['https://ai-gateway.vercel.sh/v1', 200000, 'gateway-test']);
    assert.ok((await managers(0).listAvailable()).some(model => model.provider === 'vercel-ai-gateway' && model.id === definition.id));
    assert.equal((await caller.models.searchOpenRouterModels({...A, query: 'new-chat'}))[0]?.id, definition.id);
    await caller.models.setOpenRouterModelIds({...A, modelIds: [definition.id]});
    assert.ok((await caller.models.listOpenRouterModelIds(A)).includes(definition.id));
    const router = await managers(0).resolve(definition.id, 'openrouter');
    assert.deepEqual([router?.model.baseUrl, router?.apiKey], ['https://openrouter.ai/api/v1', 'router-test']);
    assert.ok((await managers(0).listAvailable()).some(model => model.provider === 'openrouter' && model.id === definition.id));
    await caller.models.setAiGatewayModelIds({...A, providerId: id, modelIds: []});
    assert.equal((await manager.resolve('catalog/chat-64', id))?.model.id, 'catalog/chat-64');
    assert.deepEqual(requests, [{url: 'https://ai-gateway.vercel.sh/v1/models', authorization: 'Bearer gateway-test'}, {url: 'https://openrouter.ai/api/v1/models', authorization: undefined}]);
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    assert.deepEqual(await caller.models.searchAiGatewayModels({...A, providerId: 'vercel-ai-gateway', query: ''}), []);
    assert.equal(await managers(0).resolve(definition.id, 'vercel-ai-gateway'), undefined);
    assert.equal(requests.length, 2, 'removing the key also stops discovery');
  } finally {
    globalThis.fetch = realFetch;
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), '{"providers":{}}');
  }
});

test('a gateway outage exposes an actionable provider error and a refresh retries immediately', async () => {
  const id = 'vercel-ai-gateway', realFetch = globalThis.fetch;
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify({[id]: {type: 'api_key', key: 'gateway-retry'}}));
  writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {local: {api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1', models: [{id: 'local-chat'}]}}}));
  globalThis.fetch = async () => new Response('unavailable', {status: 403});
  try {
    const before = await caller.models.listSettingsInventory(A);
    assert.match(before.connectedProviders.find(row => row.providerId === id).catalogError, /check the connected API key.*403/i);
    assert.ok(before.availableModels.some(model => model.id === 'local-chat'));
    await assert.rejects(caller.models.searchAiGatewayModels({...A, providerId: id, query: ''}), /HTTP 403/);
    globalThis.fetch = async () => Response.json({data: [{id: 'example/chat', type: 'language'}]});
    await caller.models.refreshProvider({...A, providerId: id});
    const after = await caller.models.listSettingsInventory(A);
    assert.equal(after.connectedProviders.find(row => row.providerId === id).catalogError, undefined);
    assert.deepEqual(after.visibleModelIdsByProvider[id], ['example/chat']);
  } finally {
    globalThis.fetch = realFetch;
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), '{"providers":{}}');
  }
});

test('Vercel advertises and sends only a model’s supported reasoning efforts, including for old picks', async t => {
  const providerId = 'vercel-ai-gateway', base = 'https://ai-gateway.vercel.sh/v1';
  const muse = 'meta/muse-spark-1.3-contributor', optional = 'example/optional-thinking', toggle = 'example/toggle', unknown = 'example/unknown';
  const museEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const listing = [{id: muse, reasoning_options: [{type: 'effort', values: museEfforts}]},
    {id: optional, reasoning_options: [{type: 'toggle'}, {type: 'effort', values: ['none', 'low']}]},
    {id: toggle, tags: ['reasoning'], reasoning_options: [{type: 'toggle', values: ['none', 'low']}]},
    {id: unknown, tags: ['reasoning'], reasoning_options: [{type: 'effort', values: ['unsupported']}]}];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${base}/models`) return Response.json({data: listing});
    assert.equal(request.url, `${base}/chat/completions`);
    const body = await request.json();
    requests.push([body.model, body.reasoning, body.reasoning_effort]);
    return new Response('data: [DONE]\n\n', {headers: {'Content-Type': 'text/event-stream'}});
  });
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings());
  const saved = {id: muse, name: 'Previously picked Muse', reasoning: true, contextWindow: 100_000};
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify({[providerId]: {type: 'api_key', key: 'vercel-effort-fixture'}}));
  writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {[providerId]: {models: [saved]}}}));
  try {
    const manager = managers(0);
    const active = (await manager.listAvailable()).filter(model => model.provider === providerId);
    assert.deepEqual(active.map(model => [model.id, model.name, model.availableThinkingLevels]), [[muse, saved.name, museEfforts]]);
    assert.equal(await manager.resolve(optional, providerId), undefined, 'the catalog does not widen saved picks');
    const send = async (id, reasoning) => {
      const {model, apiKey} = await manager.resolve(id, providerId);
      const stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Fixture', timestamp: 1}]}, {apiKey, reasoning});
      await stream.result();
    };
    await send(muse, 'off');
    await send(muse, 'max');
    const results = await caller.models.searchAiGatewayModels({...A, providerId, query: ''});
    assert.deepEqual(results.find(model => model.id === optional).availableThinkingLevels, ['off', 'low']);
    const defaults = ['off', 'minimal', 'low', 'medium', 'high'];
    assert.deepEqual(results.find(model => model.id === toggle).availableThinkingLevels, defaults);
    assert.deepEqual(results.find(model => model.id === unknown).availableThinkingLevels, defaults);
    await caller.models.setAiGatewayModelIds({...A, providerId, modelIds: [muse, optional, toggle]});
    const stored = JSON.parse(readFileSync(path.join(account, 'models.json'), 'utf8')).providers[providerId].models;
    assert.deepEqual(stored.slice(0, 2).map(model => model.thinkingLevelMap.off), [null, 'none']);
    await send(optional, undefined);
    await send(toggle, 'low');
    assert.deepEqual(requests, [[muse, {effort: 'minimal'}, undefined], [muse, {effort: 'max'}, undefined],
      [optional, {effort: 'none'}, undefined], [toggle, undefined, 'low']]);
  } finally {
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), '{"providers":{}}');
  }
});

test('Cloudflare picks from its supported bundled providers and retains its existing compat transport', async () => {
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings());
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify({'cloudflare-ai-gateway': {type: 'api_key', key: 'cf-test', accountId: 'test-account', gatewayId: 'test-gateway'}}));
  writeFileSync(path.join(account, 'models.json'), '{"providers":{}}');
  try {
    const [model] = await caller.models.searchAiGatewayModels({...A, providerId: 'cloudflare-ai-gateway', query: ''});
    assert.ok(model?.id.startsWith('anthropic/'));
    await caller.models.setAiGatewayModelIds({...A, providerId: 'cloudflare-ai-gateway', modelIds: [model.id]});
    const resolved = await managers(0).resolve(model.id, 'cloudflare-ai-gateway');
    assert.deepEqual([resolved?.model.baseUrl, resolved?.apiKey], ['https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat', 'cf-test']);
    assert.ok((await managers(0).listAvailable()).some(item => item.provider === 'cloudflare-ai-gateway' && item.id === model.id));
  } finally {
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), '{"providers":{}}');
  }
});

test('Command Code connects a stored key to its public inventory and uses each model’s advertised API', async () => {
  const realFetch = globalThis.fetch, providerId = 'commandcode', key = 'command-code-fixture', root = 'https://api.commandcode.ai/provider';
  const chat = {id: 'test/chat', context_length: 131_072, supported_endpoints: ['/chat/completions', '/responses'], baseUrl: 'https://example.invalid'};
  const claude = {id: 'claude-test', supported_endpoints: ['/messages']};
  const responses = {id: 'test/responses', supported_endpoints: ['/responses']};
  const requests = [];
  let catalogStatus = 200;
  const anthropicEvents = [
    {type: 'message_start', message: {id: 'msg', model: claude.id, usage: {input_tokens: 1}}},
    {type: 'content_block_start', index: 0, content_block: {type: 'text', text: 'Hello'}},
    {type: 'content_block_stop', index: 0},
    {type: 'message_delta', delta: {stop_reason: 'end_turn'}, usage: {output_tokens: 1}},
    {type: 'message_stop'},
  ];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init), parsed = new URL(request.url), url = parsed.origin + parsed.pathname;
    requests.push([url, request.headers.get('authorization'), request.headers.get('x-api-key')]);
    if (url === `${root}/v1/models`) return Response.json({data: [chat, claude, responses, {id: 'decision', supported_endpoints: ['/systemone']}]}, {status: catalogStatus});
    const headers = {'Content-Type': 'text/event-stream'};
    if (url === `${root}/v1/chat/completions`) {
      const chunk = {id: 'chat', object: 'chat.completion.chunk', created: 1, model: chat.id, choices: [{index: 0, delta: {role: 'assistant', content: 'Hello'}, finish_reason: 'stop'}]};
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {headers});
    }
    assert.equal(url, `${root}/v1/messages`);
    return new Response(anthropicEvents.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {headers});
  };
  try {
    await caller.models.setCredential({...A, providerId, credential: {type: 'api_key', key}});
    const inventory = await caller.models.listSettingsInventory(A);
    const connected = inventory.connectedProviders.filter(row => row.providerId === providerId);
    assert.equal(connected.length, 1);
    assert.equal(connected[0].capabilities.modelRefresh, true);
    assert.deepEqual(new Set(inventory.visibleModelIdsByProvider[providerId]), new Set([chat.id, claude.id, responses.id]));
    assert.deepEqual(requests, [[`${root}/v1/models`, null, null]], 'model discovery stays public when a key is saved');

    const {modelManagers} = await server.bundle.loadModels();
    const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
    for (const id of [chat.id, claude.id]) {
      const {model, apiKey} = await manager.resolve(id, providerId);
      const stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Hello', timestamp: 1}]}, {apiKey});
      const result = await stream.result();
      assert.deepEqual(result.content, [{type: 'text', text: 'Hello'}], `${id}: ${result.errorMessage ?? result.stopReason}`);
    }
    assert.deepEqual(requests.slice(1), [[`${root}/v1/chat/completions`, `Bearer ${key}`, null], [`${root}/v1/messages`, null, key]]);
    const resolved = await manager.resolve(responses.id, providerId);
    assert.equal(resolved.model.api, 'openai-responses');
    assert.equal(resolved.model.baseUrl, `${root}/v1`);

    catalogStatus = 503;
    await assert.rejects(caller.models.refreshProvider({...A, providerId}), /Command Code model discovery failed.*503/);
    assert.equal((await manager.resolve(chat.id, providerId))?.model.contextWindow, chat.context_length);
    await caller.models.removeCredential({...A, providerId});
    assert.equal(await manager.resolve(chat.id, providerId), undefined);
    assert.ok(!(await caller.models.listAvailable(A)).some(model => model.provider === providerId));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Refresh models asks the connected provider and exposes a new member of a known family', async () => {
  const realFetch = globalThis.fetch, requests = [];
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings());
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify({openai: {type: 'api_key', key: 'openai-test'}}));
  const {promise: response, resolve: answer} = Promise.withResolvers();
  globalThis.fetch = async (url, options) => {
    requests.push({url: String(url), authorization: options.headers.authorization});
    return response;
  };
  try {
    const cached = await managers(0).listAvailable();
    assert.ok(cached.some(model => model.provider === 'openai'), 'the bundled list is usable before the provider answers');
    const refresh = caller.models.refreshProvider({...A, providerId: 'openai'});
    answer(Response.json({data: [{id: 'gpt-6.1-sol-new', context_window: 200000, max_output_tokens: 24000}, {id: 'gpt-5.4'}, {id: 'gpt-6-luna'}]}));
    const result = await refresh;
    assert.equal(typeof result.checkedAt, 'number');
    // A listed id the built-in list lacks is also looked up in the public catalogs, with no key (vendor/aux-daemon/provider-models.test.mjs).
    const toOpenAI = () => requests.filter(request => request.url.startsWith('https://api.openai.com/'));
    assert.deepEqual(toOpenAI(), [{url: 'https://api.openai.com/v1/models', authorization: 'Bearer openai-test'}], 'the explicit refresh joins the background check');
    assert.ok(requests.every(request => request.authorization === undefined || request.url.startsWith('https://api.openai.com/')), 'the key goes to its provider alone');
    const listed = (await managers(0).listAvailable()).find(model => model.provider === 'openai' && model.id === 'gpt-6.1-sol-new');
    assert.equal(listed?.contextWindow, 200000);
    assert.equal(listed?.provenance?.source, 'related-model');
    assert.equal(listed?.provenance?.availability, 'provider');
    const providerRow = (await caller.models.listSettingsInventory(A)).connectedProviders.find(row => row.providerId === 'openai');
    assert.equal(typeof providerRow.checkedAt, 'number');
    assert.ok(providerRow.estimated?.some(model => model.name === listed.name));
    assert.equal((await managers(0).resolve('gpt-6.1-sol-new', 'openai'))?.apiKey, 'openai-test');
    const manager = managers(0), exact = {provider: 'openai', modelId: 'gpt-5.4', thinkingLevel: 'medium'};
    manager.settings.set('defaultModel', () => exact);
    manager.settings.set('modelCategories', () => ({fast: exact}));
    assert.equal((await manager.resolve('gpt-5.4', 'openai'))?.model.id, 'gpt-5.4');
    assert.equal((await manager.resolveByCategory('fast')).modelId, 'gpt-5.4');
    assert.equal((await caller.models.ensureRoutingSelectionsAvailable(A)).defaultModel.modelId, 'gpt-5.4');
    globalThis.fetch = async () => new Response('', {status: 429});
    await assert.rejects(caller.models.refreshProvider({...A, providerId: 'openai'}), /existing models are unchanged/);
    assert.ok((await managers(0).listAvailable()).some(model => model.id === 'gpt-6.1-sol-new'), 'failed refresh preserves the previous inventory');
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    await caller.models.refreshProvider({...A, providerId: 'openai'});
    assert.equal(toOpenAI().length, 1, 'no key, no catalog request');
  } finally {
    globalThis.fetch = realFetch;
    writeFileSync(path.join(account, 'credentials.json'), '{}');
  }
});

test('Cursor SDK connects with its own scoped credential and exposes screenshots through Auto', async () => {
  const providerId = 'cursor-sdk', key = 'cursor-sdk-fixture-key';
  assert.ok(!(await caller.models.listAvailable(A)).some(model => model.provider === providerId));
  const originalFetch = globalThis.fetch;
  const out = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== 'https://api2.cursor.sh/auth/exchange_user_api_key') throw new Error('Unrequested connection');
    out.push([request.method, request.headers.get('authorization'), await request.json()]);
    return Response.json({accessToken: 'fixture-result'});
  };
  try {
    await caller.models.setCredential({...A, providerId, credential: {type: 'api_key', key}});
    const inventory = await caller.models.listSettingsInventory(A);
    const added = inventory.connectedProviders.find(row => row.providerId === providerId);
    assert.deepEqual([added?.kind, added?.type, added?.verification], ['api', 'api_key', 'verified']);
    assert.ok(!JSON.stringify(inventory).includes(key));
    assert.deepEqual(inventory.availableModels.filter(model => model.provider === providerId).map(model => [model.id, model.supportsVision]), [['auto', true]]);
    const {modelManagers} = await server.bundle.loadModels();
    const modelManager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
    const resolved = await modelManager.resolve('auto', providerId);
    assert.deepEqual([resolved?.model.api, resolved?.model.provider, resolved?.apiKey], ['aux-provider-cli', providerId, key]);
    assert.deepEqual(out, [['POST', 'Bearer ' + key, {}]]);
    await modelManager.removeCredential(providerId);
    assert.equal(await modelManager.resolve('auto', providerId), undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('every provider a person can connect with a key is in the model lists wherever Settings lists it; one whose models are only its own list says why while that list is down', async () => {
  const {modelManagers} = await server.bundle.loadModels(), managers = await modelManagers(server.running.daemon, await api.bindings()), manager = managers(0);
  // Every API-key provider of the Connect dialog (settings/pages/connect.ts), Cloudflare's with its account and gateway.
  writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {}}));
  writeFileSync(path.join(account, 'credentials.json'), JSON.stringify(Object.fromEntries(KEY_PROVIDERS.map(({id}) =>
    [id, {type: 'api_key', key: `key-${id}`, ...(id === 'cloudflare-ai-gateway' ? {accountId: 'account', gatewayId: 'gateway'} : {})}]))));
  const realFetch = globalThis.fetch;
  let isUp = false;
  globalThis.fetch = async url => {
    const at = String(url);
    if (isUp && at.startsWith('https://ai-gateway.vercel.sh/')) return Response.json({data: [{id: 'openai/gpt-x', name: 'GPT X', type: 'language'}]});
    if (isUp && at.includes('commandcode')) return Response.json({data: [{id: 'cc-1', name: 'CC One', supported_endpoints: ['/chat/completions']}]});
    return new Response('down', {status: 503});
  };
  const unlisted = async () => {
    const listed = new Set((await manager.listAvailable()).map(model => model.provider)), {connectedProviders} = await manager.listSettingsInventory();
    // A coding CLI installed on this machine is listed too, as its own kind of row; the claim is about key providers.
    const keyed = connectedProviders.filter(row => row.type !== 'cli');
    assert.deepEqual(keyed.map(row => row.providerId).sort(), KEY_PROVIDERS.map(({id}) => id).sort(), 'Settings lists each');
    return keyed.filter(row => !listed.has(row.providerId)).map(row => [row.providerId, typeof row.catalogError]).sort();
  };
  try {
    for (const id of ['commandcode', 'vercel-ai-gateway']) await manager.refreshProvider(id).catch(() => {});
    assert.deepEqual(await unlisted(), [['commandcode', 'string'], ['vercel-ai-gateway', 'string']]);
    isUp = true;
    for (const id of ['commandcode', 'vercel-ai-gateway']) await manager.refreshProvider(id);
    assert.deepEqual(await unlisted(), []);
  } finally {
    globalThis.fetch = realFetch;
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {}}));
  }
});

test('Meta Muse Spark 1.3 Contributor connects with an LLM_ key via OpenAI Responses API with full capabilities and streaming tool calls', async () => {
  const providerId = 'meta', modelId = 'muse-spark-1.3-contributor', key = 'LLM_fixture_contributor_key';
  const originalFetch = globalThis.fetch;
  const requests = [];
  const sse = (...events) => new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    {status: 200, headers: {'content-type': 'text/event-stream'}});
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = request.url;
    if (url === 'https://api.meta.ai/v1/models') {
      requests.push(['GET', url, request.headers.get('authorization')]);
      return Response.json({data: [{id: modelId}, {id: 'muse-spark-1.3'}]});
    }
    if (url === 'https://api.meta.ai/v1/responses') {
      const body = await request.json();
      requests.push(['POST', url, request.headers.get('authorization'), {model: body.model, reasoning: body.reasoning, tools: body.tools?.map(tool => tool.name), max_output_tokens: body.max_output_tokens}]);
      return sse(
        {type: 'response.created', response: {id: 'resp_1', status: 'in_progress'}},
        {type: 'response.output_item.added', output_index: 0, item: {type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_time', arguments: ''}},
        {type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{}'},
        {type: 'response.output_item.done', output_index: 0, item: {type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_time', arguments: '{}'}},
        {type: 'response.completed', response: {id: 'resp_1', status: 'completed', usage: {input_tokens: 100, output_tokens: 20, total_tokens: 120}}},
      );
    }
    return new Response('refused', {status: 503});
  };
  try {
    await caller.models.setCredential({...A, providerId, credential: {type: 'api_key', key}});
    const available = await caller.models.listAvailable(A);
    const contributor = available.find(model => model.provider === providerId && model.id === modelId);
    assert.ok(contributor, 'muse-spark-1.3-contributor is listed');
    assert.deepEqual([contributor.name, contributor.contextWindow, contributor.maxTokens, contributor.reasoning, contributor.supportsVision],
      ['Muse Spark 1.3 Contributor', 1_048_576, 131_072, true, true]);
    assert.deepEqual(contributor.availableThinkingLevels, ['minimal', 'low', 'medium', 'high', 'xhigh']);

    const {modelManagers} = await server.bundle.loadModels();
    const manager = (await modelManagers(server.running.daemon, await api.bindings()))(0);
    const resolved = await manager.resolve(modelId, providerId);
    assert.deepEqual([resolved?.model.api, resolved?.model.baseUrl, resolved?.apiKey], ['openai-responses', 'https://api.meta.ai/v1', key]);

    const stream = await manager.streamSimple(resolved.model, {
      systemPrompt: 'You are Aux.',
      messages: [{role: 'user', content: 'What time is it?', timestamp: 1}],
      tools: [{name: 'get_time', description: 'Return the current time.', parameters: {type: 'object', properties: {}}}],
    }, {apiKey: resolved.apiKey, reasoning: 'high'});
    const reply = await stream.result();
    assert.equal(reply.stopReason, 'toolUse');
    assert.deepEqual(reply.content.filter(part => part.type === 'toolCall').map(part => [part.name, part.arguments]), [['get_time', {}]]);
    const post = requests.find(entry => entry[0] === 'POST');
    assert.deepEqual(post, ['POST', 'https://api.meta.ai/v1/responses', `Bearer ${key}`,
      {model: modelId, reasoning: {effort: 'high', summary: 'auto'}, tools: ['get_time'], max_output_tokens: 131_072}]);
    await manager.removeCredential(providerId);
  } finally {
    globalThis.fetch = originalFetch;
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {}}));
  }
});

test('multiple custom providers coexist without overwrite and atomic rename migrates secrets, credentials, settings, sessions and routines', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const settings = (await api.bindings()).settings(0);
  const base = (name, modelId, extra = {}) => ({name, api: 'openai-completions', baseUrl: `https://${modelId}.invalid/v1`, models: [{id: modelId, name: `${name} Model`, ...extra.modelExtra}], ...extra.providerExtra});
  try {
    // 1. Add two distinct custom providers (including Unicode display name); collision with allowOverwrite: false is refused.
    await caller.models.setCustomProvidersConfig({
      ...A, allowOverwrite: false,
      providers: {'custom-one': base('DeepSeek Proxy', 'ds-v3', {providerExtra: {apiKey: 'sk-custom-one', headers: {'x-org': 'org-1'}}, modelExtra: {headers: {'x-model': 'm-secret'}}})},
    });
    await assert.rejects(
      caller.models.setCustomProvidersConfig({...A, allowOverwrite: false, providers: {'custom-one': base('Overwrite Attempt', 'other')}}),
      {code: 'CONFLICT', message: /already exists/},
    );
    await caller.models.setCustomProvidersConfig({
      ...A, allowOverwrite: false,
      providers: {'custom-two': base('硅基流动', 'qwen-3', {providerExtra: {apiKey: 'sk-custom-two'}})},
    });
    const inv1 = await caller.models.listSettingsInventory(A);
    assert.deepEqual(
      inv1.connectedProviders.filter(p => p.providerId.startsWith('custom-')).map(p => [p.providerId, p.name]).sort(),
      [['custom-one', 'DeepSeek Proxy'], ['custom-two', '硅基流动']],
    );

    // 2. Edit display name in-place without resending secrets: name updates, secrets stay intact.
    await caller.models.setCustomProvidersConfig({
      ...A, replaceProviderId: 'custom-one', allowOverwrite: false,
      providers: {'custom-one': base('DeepSeek Production', 'ds-v3')},
    });
    const avail1 = await caller.models.listAvailable(A);
    assert.equal(avail1.find(m => m.provider === 'custom-one')?.providerName, 'DeepSeek Production');

    // 3. Wire every setting + a project policy + a session + a routine to custom-one/ds-v3 before renaming its providerId.
    const sel = {provider: 'custom-one', modelId: 'ds-v3', thinkingLevel: 'off', fastMode: false};
    settings.set('defaultModel', () => sel);
    settings.set('modelCategories', () => ({fast: sel}));
    settings.set('codeWritingModel', () => ({provider: 'custom-one', modelId: 'ds-v3'}));
    settings.set('imageGenerationModel', () => ({provider: 'custom-one', modelId: 'ds-v3'}));
    settings.set('contextAwareness', current => ({...(current ?? {}), summaryModel: sel}));
    settings.set('compaction', current => ({...(current ?? {}), modelThresholdTokens: {'custom-one/ds-v3': 64_000, 'custom-two/qwen-3': 32_000}}));
    settings.set('projectModelPolicies', () => ({proj1: {preferred: {provider: 'custom-one', modelId: 'ds-v3'}, allowedProviders: ['custom-one', 'custom-two']}}));
    const chat = await caller.sessions.create({...A, title: 'Custom provider chat', model: sel});
    const db = new DatabaseSync(path.join(account, 'state.db'));
    db.prepare(`insert into routines (id, type, environment, name, prompt, rrule, status, created_at, updated_at, metadata, session_config)
      values (?, 'standalone', 'device', 'Check', 'hi', 'FREQ=DAILY', 'active', 1, 1, '{}', ?)`).run('r-custom-rename', JSON.stringify({model: sel}));
    db.close();

    // 4. Colliding rename is refused; multi-key rename is refused.
    await assert.rejects(
      caller.models.setCustomProvidersConfig({...A, replaceProviderId: 'custom-one', allowOverwrite: false, providers: {'custom-two': base('Clash', 'ds-v3')}}),
      {code: 'CONFLICT'},
    );
    await assert.rejects(
      caller.models.setCustomProvidersConfig({...A, replaceProviderId: 'custom-one', allowOverwrite: false, providers: {'a-new': base('A', 'm1'), 'b-new': base('B', 'm2')}}),
      {code: 'BAD_REQUEST'},
    );

    // 5. Atomic rename custom-one -> deepseek-prod preserves redacted secrets, moves synced credential, and migrates all references.
    await caller.models.setCustomProvidersConfig({
      ...A, replaceProviderId: 'custom-one', allowOverwrite: false,
      providers: {'deepseek-prod': base('DeepSeek Prod', 'ds-v3')},
    });
    const storedModels = JSON.parse(readFileSync(path.join(account, 'models.json'), 'utf8')).providers;
    assert.equal(storedModels['custom-one'], undefined);
    assert.deepEqual(
      [storedModels['deepseek-prod'].name, storedModels['deepseek-prod'].apiKey, storedModels['deepseek-prod'].headers, storedModels['deepseek-prod'].models[0].headers],
      ['DeepSeek Prod', 'sk-custom-one', {'x-org': 'org-1'}, {'x-model': 'm-secret'}],
    );
    const storedCreds = JSON.parse(readFileSync(path.join(account, 'credentials.json'), 'utf8'));
    assert.equal(storedCreds['custom:custom-one'], undefined);
    assert.deepEqual(storedCreds['custom:deepseek-prod'], {type: 'api_key', key: 'sk-custom-one'});
    assert.equal(settings.get('defaultModel').provider, 'deepseek-prod');
    assert.equal(settings.get('modelCategories').fast.provider, 'deepseek-prod');
    assert.equal(settings.get('codeWritingModel').provider, 'deepseek-prod');
    assert.equal(settings.get('imageGenerationModel').provider, 'deepseek-prod');
    assert.equal(settings.get('contextAwareness').summaryModel.provider, 'deepseek-prod');
    assert.deepEqual(settings.get('compaction').modelThresholdTokens, {'deepseek-prod/ds-v3': 64_000, 'custom-two/qwen-3': 32_000});
    assert.deepEqual(settings.get('projectModelPolicies').proj1, {preferred: {provider: 'deepseek-prod', modelId: 'ds-v3'}, allowedProviders: ['deepseek-prod', 'custom-two']});
    assert.equal((await caller.sessions.get({...A, sessionId: chat.id})).model.provider, 'deepseek-prod');
    const dbCheck = new DatabaseSync(path.join(account, 'state.db'));
    assert.equal(JSON.parse(dbCheck.prepare('select session_config from routines where id = ?').get('r-custom-rename').session_config).model.provider, 'deepseek-prod');
    dbCheck.prepare('delete from routines where id = ?').run('r-custom-rename');
    dbCheck.close();
  } finally {
    settings.set('defaultModel', () => undefined);
    settings.set('modelCategories', () => ({}));
    settings.set('codeWritingModel', () => null);
    settings.set('imageGenerationModel', () => null);
    settings.set('projectModelPolicies', () => ({}));
    writeFileSync(path.join(account, 'credentials.json'), '{}');
    writeFileSync(path.join(account, 'models.json'), JSON.stringify({providers: {}}));
  }
});
