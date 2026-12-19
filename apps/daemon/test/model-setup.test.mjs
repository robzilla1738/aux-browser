import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createModelManagers, isReservedProviderId, preserveExistingCustomProviderSecrets} = await import('../src/models/manager.ts');
const {preferredDefault} = await import('../src/models/default-model.ts');
const {quickSelection} = await import('../src/models/quick-model.ts');

// Every request a manager makes goes to `answer`: nothing leaves this Mac.
const realFetch = globalThis.fetch, homes = [];
const offline = async () => { throw new Error('offline'); }, local = (url, init) => url.startsWith('http://127.0.0.1:') ? realFetch(url, init) : offline();
let answer = offline;
globalThis.fetch = (url, init) => answer(String(url), init);
after(() => {
  globalThis.fetch = realFetch;
  for (const home of homes) rmSync(home, {recursive: true, force: true});
});

/** A stand-in server on this Mac that answers only `method path`: another test's request to a port it once had is a 404,
 * not a request of this test's. */
async function standIn(route, handle) {
  const server = createServer(async (request, response) => {
    if (`${request.method} ${request.url}` !== route) return void response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    handle(JSON.parse(body), request, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {port: server.address().port, close: () => new Promise(resolve => server.close(resolve))};
}

const HOSTED = {provider: 'aux', modelId: 'gpt-6-luna', thinkingLevel: 'medium', fastMode: false};
const FACTORY = {defaultModel: HOSTED};
const fact = (releaseDate, input, extra = {}) => ({contextWindow: 200000, maxTokens: 32000, input: ['text'], supportsTools: true, releaseDate, cost: {input, output: input * 5}, ...extra});
/** An account's manager on a new folder: `described` is what models.dev is held to say; `cliModels` are a local agent CLI's,
 * `cli` the CLI providers known before any is detected, `removed` the custom agents' model ids that are no longer added and
 * `credentials` the keys stored before it starts. */
async function account({described = {}, providers, cliModels = [], cli = [], removed = new Set(), credentials} = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-model-setup-')), values = new Map([['defaultModel', HOSTED], ['modelCategories', {}], ['customModels', []]]);
  homes.push(home);
  writeFileSync(path.join(home, 'models-dev.json'), JSON.stringify({version: 1, checkedAt: Date.now(), providers: described}));
  if (providers) writeFileSync(path.join(home, 'models.json'), JSON.stringify({providers}));
  // Keys stored before the manager starts, as after a restart.
  if (credentials) writeFileSync(path.join(home, 'credentials.json'), JSON.stringify(credentials));
  const owned = new Set([...cli, ...cliModels.map(model => model.provider)]), updatedProjects = [];
  const managers = await createModelManagers({
    modelsJsonPath: () => path.join(home, 'models.json'), credentialsJsonPath: () => path.join(home, 'credentials.json'), publicMetadataCachePath: path.join(home, 'models-dev.json'),
    // As the real store: an unset key reads as its factory default.
    settings: () => ({get: key => values.get(key), set: (key, update) => values.set(key, update(values.get(key)) ?? FACTORY[key]).get(key), setAsync: async (key, update) => values.set(key, update(values.get(key)) ?? FACTORY[key]).get(key)}),
    providerCli: async () => ({owns: id => owned.has(id), providerIds: () => [...owned], decorateModels: list => [...list, ...cliModels], decorateInventory: value => value, resolveModel: async () => undefined,
      isRemovedModel: (provider, modelId) => provider === 'local-agent-cli' && removed.has(modelId)}),
    credentialsChanged() {}, inventoryChanged() {}, projectUpdated: (_accountId, projectId) => void updatedProjects.push(projectId), runCommand: async () => ({exitCode: 1, stdout: ''}), keychain: 'plain',
  });
  return {manager: managers(0), values, updatedProjects};
}
const key = {type: 'api_key', key: 'test-key'};

test('the default model is the provider’s most capable current general one: never retired, a preview, toolless or one-job', () => {
  const model = (id, input, extra = {}) => ({id, name: id, cost: {input}, ...extra}), from = facts => id => facts[id];
  // OpenAI as it lists today: the flagship at $10, over the newer standard Sol, the small Luna and the deprecated o1 at $15.
  const openai = {'gpt-6-astra': fact('2026-09-04', 10), 'gpt-6-sol': fact('2026-09-22', 2), 'gpt-6.1-sol': fact('2026-09-29', 2), 'gpt-6-luna': fact('2026-09-22', 0.1), 'gpt-4.1': fact('2025-04-14', 2),
    'gpt-realtime-2.1': {notChat: true}, 'o1': fact('2024-12-05', 15, {status: 'deprecated'})};
  assert.equal(preferredDefault('openai', [model('gpt-6-astra', 10), model('gpt-6.1-sol', 2), model('gpt-6-sol', 2), model('gpt-6-luna', 0.1), model('gpt-realtime-2.1', 4), model('gpt-4.1', 2), model('o1', 15)], from(openai)).id, 'gpt-6-astra');
  // Mistral: the first is an id models.dev no longer lists; a beta, a deprecated one, a code model, one older than the newest by 180 days and another maker's cheaper model are passed over; the alias beats its dated snapshot.
  const mistral = {'pixtral-12b': fact('2024-09-01', 0.15, {status: 'deprecated'}), 'mistral-large-latest': fact('2026-10-06', 0.5, {status: 'beta'}), 'mistral-medium-2604': fact('2026-04-29', 1.5),
    'mistral-medium-latest': fact('2026-04-29', 1.5), 'mistral-small-latest': fact('2026-03-16', 0.15), 'codestral-latest': fact('2026-08-01', 2), 'zai-glm-5-3': fact('2026-08-14', 1.4), 'mistral-large-2512': fact('2024-11-01', 2)};
  const listed = [model('devstral-small-2505', 0.1), model('pixtral-12b', 0.15), model('zai-glm-5-3', 1.4), model('mistral-medium-2604', 1.5), model('mistral-large-2512', 2), model('codestral-latest', 2),
    model('mistral-large-latest', 0.5), model('mistral-medium-latest', 1.5), model('mistral-small-latest', 0.15)];
  assert.equal(preferredDefault('mistral', listed, from(mistral)).id, 'mistral-medium-latest');
  // Deep research and deep thinking variants cost the most and are slow by design: passed over; a `pro` flagship is the default.
  const google = {'gemini-4-pro': fact('2026-09-10', 4), 'gemini-4-deep-think': fact('2026-09-20', 30), 'gemini-4-flash': fact('2026-09-10', 0.3), 'o9-deep-research': fact('2026-09-01', 10), 'gemini-4-pro-batch': fact('2026-09-10', 2)};
  assert.equal(preferredDefault('google', Object.keys(google).map(id => model(id, google[id].cost.input)), from(google)).id, 'gemini-4-pro');
  // A model that cannot call tools is passed over, by the provider's word or models.dev's.
  assert.equal(preferredDefault('p', [model('a-1', 2, {supportsTools: false}), model('b-1', 2), model('c-1', 0.5)], from({'a-1': fact('2026-09-01', 2), 'b-1': fact('2026-09-01', 2, {supportsTools: false}), 'c-1': fact('2026-09-01', 0.5)})).id, 'c-1');
  // A provider models.dev does not describe is chosen by name and price alone; a speed variant is never the default.
  assert.equal(preferredDefault('kimi-coding', [model('k3', 3), model('k3-256k', 0), model('kimi-for-coding', 0.95), model('kimi-for-coding-highspeed', 1.9)], () => undefined).id, 'k3');
  // A plan lists no prices: its house family's first model that is not a small tier.
  const plan = ['glm-5.3', 'deepseek-v4-pro', 'qwen3.8-flash', 'qwen3.8-max', 'qwen3.7-plus'].map(id => model(id, 0));
  assert.equal(preferredDefault('qwen-token-plan', plan, () => undefined).id, 'qwen3.8-max');
  assert.equal(preferredDefault('xiaomi-token-plan-sgp', [model('mimo-v2.6-flash', 0), model('mimo-v2.6-pro', 0)], () => undefined).id, 'mimo-v2.6-pro');
  // Nothing passes: the list's first, as before.
  assert.equal(preferredDefault('p', [model('only-preview', 1), model('other-beta', 1)], () => undefined).id, 'only-preview');
});

test('a first key’s default is chosen in the daemon from the provider’s list as it is now, and leads the ids setup reads', async () => {
  const {manager, values} = await account({described: {
    mistral: {'mistral-medium-latest': fact('2026-04-29', 1.5), 'mistral-small-latest': fact('2026-03-16', 0.15), 'pixtral-12b': fact('2024-09-01', 0.15, {status: 'deprecated'})},
    openai: {'gpt-6-astra': fact('2026-09-04', 10), 'gpt-6-sol': fact('2026-09-22', 2), 'gpt-6.1-sol': fact('2026-09-29', 12, {contextWindow: 1050000, maxTokens: 128000}), 'gpt-6-luna': fact('2026-09-22', 0.1)}}});
  manager.credentials.set('mistral', key);
  assert.deepEqual(await manager.rewriteRoutingSelectionsToAvailableModels(), {defaultModel: {provider: 'mistral', modelId: 'mistral-medium-latest', thinkingLevel: 'medium', fastMode: false}, modelCategories: {}});
  const inventory = await manager.listSettingsInventory();
  assert.equal(inventory.visibleModelIdsByProvider.mistral[0], 'mistral-medium-latest', 'setup takes the provider’s first id');
  assert.equal(inventory.availableModels.filter(model => model.provider === 'mistral').length, inventory.visibleModelIdsByProvider.mistral.length);
  assert.notEqual(inventory.availableModels.find(model => model.provider === 'mistral').id, 'mistral-medium-latest', 'the list keeps its own order');

  // OpenAI lists a model newer than the built-in list, its new flagship: it is read before the default is chosen, with its own models.dev numbers.
  manager.credentials.remove('mistral');
  values.set('defaultModel', HOSTED);
  const asked = [];
  answer = async url => {
    asked.push(url);
    return url === 'https://api.openai.com/v1/models' ? Response.json({data: ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'text-embedding-3-small'].map(id => ({id}))}) : offline();
  };
  manager.credentials.set('openai', key);
  await manager.readProviderModels('openai');
  assert.equal((await manager.rewriteRoutingSelectionsToAvailableModels()).defaultModel.modelId, 'gpt-6.1-sol');
  const sol = (await manager.listAvailable()).find(model => model.id === 'gpt-6.1-sol');
  assert.deepEqual([sol.contextWindow, sol.maxTokens, sol.provenance.source], [1050000, 128000, 'models.dev']);
  assert.ok(asked.includes('https://api.openai.com/v1/models'));
  answer = offline;
});

test('a local agent CLI’s default and /moa’s picks are its best current chat models by models.dev, not its list’s order; a CLI models.dev does not describe keeps its own first', async () => {
  // OpenCode lists models alphabetically, Google's deep-research agents first; Claude Code lists its own ranking.
  const cliModel = (provider, id) => ({id, name: id, provider, reasoning: true, contextWindow: 1000000, maxTokens: 64000, availableThinkingLevels: ['off', 'high'], supportsFastMode: false, supportsVision: true});
  const opencode = ['google/deep-research-max-preview-04-2026', 'google/deep-research-preview-04-2026', 'google/gemini-2.5-flash', 'google/gemini-4-argon', 'google/gemini-4-neon', 'google/gemini-old']
    .map(id => cliModel('opencode-cli', id));
  const {manager} = await account({providers: {mine: {baseUrl: 'http://mine.invalid/v1', api: 'openai-completions', apiKey: 'k', models: [{id: 'm-1'}, {id: 'm-2'}]}},
    cliModels: [...opencode, ...['default', 'opus', 'haiku', 'sonnet'].map(id => cliModel('claude-code', id))], described: {google: {
    'deep-research-max-preview-04-2026': {notChat: true}, 'deep-research-preview-04-2026': {notChat: true}, 'gemini-2.5-flash': fact('2025-06-17', 0.3),
    'gemini-4-argon': fact('2026-09-30', 1.25), 'gemini-4-neon': fact('2026-11-18', 3), 'gemini-old': fact('2026-10-01', 9, {status: 'deprecated'})}}});
  const inventory = await manager.listSettingsInventory();
  assert.equal(inventory.visibleModelIdsByProvider['opencode-cli'][0], 'google/gemini-4-neon', 'setup takes the CLI’s best current chat model');
  // What models.dev says no chat runs on (Google's deep-research agents) is not listed; a deprecated model stays for a choice
  // by hand, marked and last.
  const offered = [...opencode.map(model => model.id).filter(id => !/deep-research|gemini-old/.test(id)), 'google/gemini-old'];
  const opencodeOf = list => list.filter(model => model.provider === 'opencode-cli');
  assert.deepEqual(inventory.visibleModelIdsByProvider['opencode-cli'], ['google/gemini-4-neon', ...offered.filter(id => id !== 'google/gemini-4-neon')]);
  assert.deepEqual(opencodeOf(inventory.availableModels).map(model => [model.id, model.deprecated]), offered.map(id => [id, id === 'google/gemini-old' || undefined]));
  assert.deepEqual(opencodeOf(await manager.listAvailable()).map(model => model.id), offered);
  assert.equal(inventory.visibleModelIdsByProvider['claude-code'][0], 'default');
  assert.deepEqual((await manager.listPreferred(3)).map(model => `${model.provider}:${model.id}`),
    ['mine:m-1', 'mine:m-2', 'opencode-cli:google/gemini-4-neon', 'opencode-cli:google/gemini-4-argon', 'opencode-cli:google/gemini-2.5-flash',
      'claude-code:default', 'claude-code:opus', 'claude-code:haiku'],
    'chosen first (never a deep-research agent, a deprecated model or one models.dev does not describe), then each list in order: every provider gives up to three');
});

test('a provider’s model models.dev marks deprecated stays listed, marked and after the rest, and Aux never picks it', async () => {
  const listed = async described => {
    // `elsewhere` keeps the held catalog valid while it says nothing of Mistral's models.
    const {manager, values} = await account({described: {elsewhere: {x: fact('2026-01-01', 1)}, mistral: described}});
    manager.credentials.set('mistral', key);
    return {manager, values, ids: (await manager.listAvailable()).filter(model => model.provider === 'mistral').map(model => model.id)};
  };
  const {ids: [first, ...rest]} = await listed({});
  assert.ok(rest.length, 'the built-in list has models to test with');
  // Every one deprecated but the last: the last is the only one Aux picks, and the rest follow it, marked.
  const last = rest.at(-1), others = [first, ...rest.slice(0, -1)];
  const {manager, values, ids} = await listed(Object.fromEntries([...others.map(id => [id, fact('2026-04-29', 1.5, {status: 'deprecated'})]), [last, fact('2026-03-16', 0.15)]]));
  assert.deepEqual(ids, [last, ...others]);
  assert.ok((await manager.listAvailable()).filter(model => model.provider === 'mistral' && model.id !== last).every(model => model.deprecated === true));
  await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.equal(values.get('defaultModel').modelId, last, 'the default');
  assert.deepEqual((await manager.listPreferred(3)).map(model => model.id), [last], '/moa');
  // A person's own choice of a deprecated model stands.
  values.set('defaultModel', {provider: 'mistral', modelId: first, thinkingLevel: 'medium', fastMode: false});
  await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.equal(values.get('defaultModel').modelId, first);
});

test('the default leaves the hosted placeholder as soon as a list holds a usable model, by any path; the quick model follows', async () => {
  // Nothing connected: the placeholder stays, and nothing answers a one-off request.
  const empty = await account();
  await empty.manager.listAvailable();
  assert.deepEqual(empty.values.get('defaultModel'), HOSTED);
  assert.equal(await quickSelection({get: name => empty.values.get(name)}, empty.manager), undefined);
  // A local agent CLI found on this Mac, with no key saved and no setup step run: the first list a page reads adopts it.
  const cliModel = {id: 'claude-sonnet-5', name: 'Claude Sonnet 5', provider: 'claude-code', reasoning: true, contextWindow: 1000000, maxTokens: 64000, availableThinkingLevels: ['off', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true};
  const {manager, values} = await account({cliModels: [cliModel]}), settings = {get: name => values.get(name)};
  assert.deepEqual(await quickSelection(settings, manager, selection => ({...selection, modelId: 'claude-haiku-5-5'})),
    {provider: 'claude-code', modelId: 'claude-haiku-5-5', thinkingLevel: 'medium', fastMode: false}, 'Tidy Tabs and download names run on the CLI’s own fast model');
  values.set('defaultModel', HOSTED);
  await manager.listAvailable();
  assert.deepEqual(values.get('defaultModel'), {provider: 'claude-code', modelId: 'claude-sonnet-5', thinkingLevel: 'medium', fastMode: false});
  // A default the person chose is never moved by a list.
  const chosen = {provider: 'claude-code', modelId: 'claude-sonnet-5', thinkingLevel: 'high', fastMode: false};
  values.set('defaultModel', chosen);
  await manager.listSettingsInventory();
  assert.deepEqual(values.get('defaultModel'), chosen);
});

test('disconnecting a provider moves the default to another usable model, or to none when it was the only one', async () => {
  const described = {mistral: {'mistral-medium-latest': fact('2026-04-29', 1.5)}, openai: {'gpt-6.1-sol': fact('2026-09-29', 2)}};
  // A never-connected home: the placeholder, and upkeep leaves it alone.
  const fresh = await account({described});
  assert.deepEqual((await fresh.manager.rewriteRoutingSelectionsToAvailableModels()).defaultModel, HOSTED);
  // Two providers, the default on the first: disconnecting it moves the default to the other's.
  const {manager, values} = await account({described});
  manager.credentials.set('mistral', key);
  manager.credentials.set('openai', key);
  await manager.rewriteRoutingSelectionsToAvailableModels();
  const first = values.get('defaultModel').provider, other = first === 'mistral' ? 'openai' : 'mistral';
  await manager.removeCredential(first);
  assert.equal((await manager.rewriteRoutingSelectionsToAvailableModels()).defaultModel.provider, other);
  // The last one disconnected: no default names it, the category overrides on it are dropped, and nothing answers a one-off request.
  values.set('modelCategories', {fast: values.get('defaultModel')});
  await manager.removeCredential(other);
  assert.deepEqual(await manager.listAvailable(), []);
  assert.deepEqual(await manager.rewriteRoutingSelectionsToAvailableModels(), {defaultModel: HOSTED, modelCategories: {}});
  assert.deepEqual(values.get('defaultModel'), HOSTED);
  assert.equal(await quickSelection({get: name => values.get(name)}, manager), undefined);
});

test('removing a custom agent leaves no default or override on it: each moves to the documented fallback, where a CLI not detected yet keeps its own', async () => {
  const described = {mistral: {'mistral-medium-latest': fact('2026-04-29', 1.5)}}, removed = new Set();
  const agent = {provider: 'local-agent-cli', modelId: 'agent-6570ad41e623', thinkingLevel: 'off', fastMode: false}, mistral = {provider: 'mistral', modelId: 'mistral-medium-latest'};
  // The agent is still added but not detected yet (no model of the CLI is listed): every choice of it stays.
  const {manager, values, updatedProjects} = await account({described, cli: ['local-agent-cli'], removed});
  manager.credentials.set('mistral', key);
  const chosen = {defaultModel: agent, modelCategories: {fast: agent}, codeWritingModel: agent, contextAwareness: {enabled: true, summaryModel: agent},
    projectModelPolicies: {kept: {preferred: mistral, allowedProviders: ['mistral']}, agent: {preferred: agent, allowedProviders: []}}};
  for (const [name, value] of Object.entries(chosen)) values.set(name, value);
  await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.deepEqual(Object.fromEntries(Object.keys(chosen).map(name => [name, values.get(name)])), chosen);
  // Removed: the default moves to the first usable provider's default, and each override is dropped.
  removed.add(agent.modelId);
  assert.deepEqual(await manager.rewriteRoutingSelectionsToAvailableModels(), {defaultModel: {...mistral, thinkingLevel: 'off', fastMode: false}, modelCategories: {}});
  assert.deepEqual([values.get('codeWritingModel') ?? null, values.get('contextAwareness'), values.get('projectModelPolicies'), updatedProjects],
    [null, {enabled: true}, {...chosen.projectModelPolicies, agent: {preferred: null, allowedProviders: []}}, ['agent']]);
});

test('upkeep keeps a choice of a model only the provider’s own list has until that list is read, after a start and after a key changes', async () => {
  const described = {openai: {'gpt-6.1-sol': fact('2026-09-29', 2), 'gpt-live-only': fact('2026-11-20', 2)}}, live = {provider: 'openai', modelId: 'gpt-live-only'};
  // OpenAI's list answers when the test says, with the ids it is given.
  let list;
  const held = () => Promise.withResolvers();
  answer = async url => (url === 'https://api.openai.com/v1/models' ? list.promise : offline());
  const listed = ids => list.resolve(Response.json({data: ids.map(id => ({id}))}));
  // A start with the key stored and the list not read yet: the built-in list lacks the model, and nothing moves off it.
  list = held();
  const {manager, values, updatedProjects} = await account({described, credentials: {openai: key}});
  const chosen = {defaultModel: {...live, thinkingLevel: 'high', fastMode: false}, modelCategories: {deep: {...live, thinkingLevel: 'high'}}, codeWritingModel: live,
    contextAwareness: {enabled: true, summaryModel: {...live, thinkingLevel: 'off', fastMode: false}}, projectModelPolicies: {live: {preferred: live, allowedProviders: ['openai']}}};
  for (const [name, value] of Object.entries(chosen)) values.set(name, value);
  const kept = () => Object.fromEntries(Object.keys(chosen).map(name => [name, values.get(name)]));
  await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.deepEqual(kept(), chosen, 'kept before the list is read');
  listed(['gpt-live-only', 'gpt-6.1-sol']);
  await manager.readProviderModels('openai');
  await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.deepEqual(kept(), chosen, 'kept once the list holds it');
  // Another key saved: every list is read again, and until then the choices stand.
  list = held();
  manager.credentials.set('mistral', key);
  await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.deepEqual(kept(), chosen, 'kept after a key changes');
  // The list read without it: each moves off it.
  listed(['gpt-6.1-sol']);
  await manager.readProviderModels('openai');
  const {defaultModel, modelCategories} = await manager.rewriteRoutingSelectionsToAvailableModels();
  assert.deepEqual([defaultModel.modelId === live.modelId, modelCategories, values.get('codeWritingModel') ?? null, values.get('contextAwareness'), values.get('projectModelPolicies').live.preferred, updatedProjects],
    [false, {}, null, {enabled: true}, null, ['live']]);
  answer = offline;
});

test('a lasso runs on any provider: with no fast model of the known ones, the account’s default answers', async () => {
  const {manager, values} = await account({providers: {mine: {baseUrl: 'http://mine.invalid/v1', api: 'openai-completions', apiKey: 'k', models: [{id: 'm-1'}]}}}), settings = {get: name => values.get(name)};
  assert.equal(await manager.resolveByCategory('fast'), undefined, 'no OpenAI, Anthropic, Google or gateway model is connected');
  values.set('modelCategories', {fast: {provider: 'gone', modelId: 'x', thinkingLevel: 'off'}});
  assert.deepEqual(await quickSelection(settings, manager, undefined, {override: false}), {provider: 'mine', modelId: 'm-1', thinkingLevel: 'off', fastMode: false});
});

test('a custom OpenAI-compatible endpoint runs with no key, and one with a key still sends it', async () => {
  const seen = [];
  const fixture = await standIn('POST /v1/chat/completions', ({model}, request, response) => {
    seen.push([request.url, request.headers.authorization]);
    response.writeHead(200, {'Content-Type': 'text/event-stream'});
    response.end(`data: ${JSON.stringify({id: 'chat', object: 'chat.completion.chunk', created: 1, model, choices: [{index: 0, delta: {role: 'assistant', content: 'Hello'}, finish_reason: 'stop'}]})}\n\ndata: [DONE]\n\n`);
  });
  try {
    const config = {baseUrl: `http://127.0.0.1:${fixture.port}/v1`, api: 'openai-completions', models: [{id: 'served'}]};
    const {manager} = await account({providers: {'my-server': config, 'my-keyed': {...config, apiKey: 'fixture-key'}}});
    answer = local;
    for (const id of ['my-server', 'my-keyed']) {
      const {model, apiKey} = await manager.resolve('served', id), stream = await manager.streamSimple(model, {messages: [{role: 'user', content: 'Hello', timestamp: 1}]}, {apiKey});
      assert.deepEqual((await stream.result()).content, [{type: 'text', text: 'Hello'}], id);
    }
    assert.deepEqual(seen, [['/v1/chat/completions', undefined], ['/v1/chat/completions', 'Bearer fixture-key']]);
  } finally {
    answer = offline;
    await fixture.close();
  }
});

test('a custom provider cannot take an id it would never be listed under', async () => {
  // The sixteen built-in ids the page's own list misses, among the rest.
  for (const id of ['amazon-bedrock', 'ant-ling', 'azure-openai-responses', 'baseten', 'cerebras', 'cloudflare-workers-ai', 'fireworks', 'google-vertex', 'huggingface', 'minimax-cn', 'nvidia',
    'qwen-token-plan-cn', 'qwen-token-plan-individual', 'radius', 'together', 'meta-muse', 'openai', 'openrouter', 'vercel-ai-gateway', 'commandcode', 'custom:mine']) assert.equal(isReservedProviderId(id), true, id);
  for (const id of ['my-server', 'ollama', 'lm-studio', 'ollama-0d9f']) assert.equal(isReservedProviderId(id), false, id);
  const {manager} = await account({providers: {cerebras: {baseUrl: 'http://x.invalid/v1', api: 'openai-completions', models: [{id: 'm'}]}, mine: {baseUrl: 'http://x.invalid/v1', api: 'openai-completions', models: [{id: 'm'}]}}});
  assert.deepEqual(manager.customProviderIds(), ['mine'], 'which is why the id is refused when the page saves it');
});

test('an Ollama model takes the context length its server reports; a size set by hand stays, through the dialog’s save too', async () => {
  const asked = [];
  const ollama = await standIn('POST /api/show', ({model}, request, response) => {
    asked.push(model);
    const shown = {'built:latest': {model_info: {'general.architecture': 'llama', 'llama.context_length': 131072}}, 'set:latest': {parameters: 'temperature 0.7\nnum_ctx 8192\nstop "<end>"', model_info: {'qwen.context_length': 262144}}}[model];
    response.writeHead(shown ? 200 : 404, {'content-type': 'application/json'}).end(JSON.stringify(shown ?? {error: 'model not found'}));
  });
  try {
    const models = [{id: 'built:latest'}, {id: 'set:latest'}, {id: 'unknown:latest'}, {id: 'mine:latest', contextWindow: 32000}];
    const {manager} = await account({providers: {'ollama-desk': {name: 'Desk', driver: 'ollama', baseUrl: `http://127.0.0.1:${ollama.port}/v1`, api: 'openai-completions', models}}});
    answer = local;
    const sizes = Object.fromEntries((await manager.listAvailable()).map(model => [model.id, model.contextWindow]));
    assert.deepEqual(sizes, {'built:latest': 131072, 'set:latest': 8192, 'unknown:latest': 32_768, 'mine:latest': 32000});
    assert.deepEqual(asked.toSorted(), ['built:latest', 'set:latest', 'unknown:latest'], 'asked once for each model with no size of its own, at the server’s root');
    assert.equal((await manager.resolve('built:latest', 'ollama-desk')).model.contextWindow, 131072);
    await manager.listAvailable();
    assert.equal(asked.length, 3, 'kept until the provider changes');
    // The dialog saves its models by id alone.
    const saved = preserveExistingCustomProviderSecrets({name: 'Desk', driver: 'ollama', baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', models: [{id: 'mine:latest'}, {id: 'new:latest'}]}, manager.getModelsJsonProvider('ollama-desk'));
    assert.deepEqual(saved.models, [{id: 'mine:latest', contextWindow: 32000}, {id: 'new:latest'}]);
    // A custom provider's JSON says what it means: a size taken out there is gone.
    assert.deepEqual(preserveExistingCustomProviderSecrets({baseUrl: 'http://x.invalid/v1', models: [{id: 'm'}]}, {baseUrl: 'http://x.invalid/v1', models: [{id: 'm', contextWindow: 9000}]}).models, [{id: 'm'}]);
  } finally {
    answer = offline;
    await ollama.close();
  }
});

test('a key revoked since it was verified: Refresh says so, and the provider’s row keeps the reason', async () => {
  const {manager} = await account();
  manager.credentials.set('openai', {...key, verification: 'verified'});
  answer = async (url, init) => url !== 'https://api.openai.com/v1/models' ? offline()
    : init.headers.authorization === 'Bearer replaced' ? Response.json({data: [{id: 'gpt-6-sol'}]}) : new Response('{"error":{"message":"Incorrect API key provided"}}', {status: 401});
  try {
    const words = 'OpenAI model discovery failed. Check the connected API key and its permissions (HTTP 401). Your existing models are unchanged.';
    await assert.rejects(manager.refreshProvider('openai'), {code: 'UNAUTHORIZED', message: words});
    const row = (await manager.listSettingsInventory()).connectedProviders.find(provider => provider.providerId === 'openai');
    assert.equal(row.catalogError, words);
    assert.ok((await manager.listAvailable()).some(model => model.provider === 'openai'), 'the built-in list stands');
    // A new key clears it.
    manager.credentials.set('openai', {...key, key: 'replaced'});
    await manager.refreshProvider('openai');
    assert.equal((await manager.listSettingsInventory()).connectedProviders.find(provider => provider.providerId === 'openai').catalogError, undefined);
  } finally {
    answer = offline;
  }
});
