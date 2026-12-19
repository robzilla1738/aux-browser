// Aux's custom-provider key (D3): a literal key is stored as its own credential, `custom:<providerId>`, so
// the existing encrypted credentials.json and its Sync API keys switch carry it; models.json never does. A
// custom provider that reuses a built-in id never touches the built-in provider's credential, or the reverse.
import assert from 'node:assert/strict';
import test from 'node:test';
import {create, customKeyId, literalProviderKey} from './namespaces/models.mjs';

const NOT_SAVED = 'AUX_SECRET_NOT_SAVED';
function harness({providers = {}, credentials = {}, refuse = false} = {}) {
  const rerouted = [], forgotten = [], renamed = [];
  // A Keychain that refuses: the change holds (as the model manager holds it), and says it was not saved.
  const held = () => { if (refuse) throw Object.assign(new Error('This provider\'s key was not saved'), {appCode: NOT_SAVED}); };
  const store = {
    getModelsJsonProvider: id => providers[id], setModelsJsonProvider: (id, value) => { providers[id] = value; held(); },
    removeModelsJsonProvider: id => { delete providers[id]; held(); },
    credentials: {get: id => credentials[id], set: (id, value) => { credentials[id] = value; }, setAsync: async (id, value) => { credentials[id] = value; }, remove: id => { delete credentials[id]; }, removeAsync: async id => { delete credentials[id]; }},
    rewriteRoutingSelectionsToAvailableModels: async () => void rerouted.push(true),
  };
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const z = new Proxy(() => z, {get: () => () => z});
  // Every other registry export the namespace reads is a schema or helper these routes never call.
  const named = {models: () => store, reservedCustomProviderIds: new Set(['openai', 'anthropic', 'openrouter']), isSecretNotSaved: error => error?.appCode === NOT_SAVED,
    preserveExistingCustomProviderSecrets: (next, previous) => ({...next, ...(next.apiKey === undefined && previous?.apiKey !== undefined ? {apiKey: previous.apiKey} : {}), ...(next.headers === undefined && previous?.headers ? {headers: previous.headers} : {})}),
    renameCustomProviderReferences: async (_models, oldId, newId) => void renamed.push([oldId, newId]),
    forgetSecret: value => void forgotten.push(value)};
  const routes = create({accountProcedure: procedure, z, TRPCError: Error, models: new Proxy(named, {get: (target, key) => key in target ? target[key] : z})});
  const save = (providers, extra = {}) => routes.setCustomProvidersConfig({ctx: {accountId: 0}, input: {providers, ...extra}});
  const remove = providerId => routes.removeCustomProviderConfig({ctx: {accountId: 0}, input: {providerId}});
  return {save, remove, providers, credentials, rerouted, forgotten, renamed};
}
const proxy = (apiKey, extra = {}) => ({baseUrl: 'https://synthetic.invalid/v1', models: [{id: 'm'}], ...(apiKey === undefined ? {} : {apiKey}), ...extra});
const builtIn = {type: 'api_key', key: 'sk-builtin-openai-0000'};

test('only a literal key counts: env-var names and commands stay on this Mac', () => {
  assert.equal(literalProviderKey('sk-synthetic-0000'), true);
  for (const local of ['SYNTHETIC_KEY', '!op read op://vault/synthetic', '', undefined, null]) assert.equal(literalProviderKey(local), false, String(local));
  assert.equal(customKeyId('openai'), 'custom:openai');
});

test('a custom openai proxy and the built-in openai key are both kept, each under its own identity', async () => {
  const {save, remove, credentials} = harness({credentials: {openai: builtIn}});
  await save({openai: proxy('sk-proxy-openai-0000'), env: proxy('SYNTHETIC_KEY')});
  assert.deepEqual(credentials, {openai: builtIn, 'custom:openai': {type: 'api_key', key: 'sk-proxy-openai-0000'}},
    'the built-in key is untouched, the proxy key is its own credential, and an env-var name is not carried');
  await remove('openai');
  assert.deepEqual(credentials, {openai: builtIn}, 'removing the proxy removes only its own key');
});

test('a key stored under the bare id by 2d00c697a moves only when it provably came from the custom provider', async () => {
  const {save, credentials} = harness({
    providers: {mine: proxy('sk-mine-0000'), openai: proxy('sk-same-0000')},
    credentials: {mine: {type: 'api_key', key: 'sk-mine-0000'}, openai: {type: 'api_key', key: 'sk-same-0000'}}});
  await save({mine: proxy(), openai: proxy()});
  assert.deepEqual(credentials.mine, undefined, 'a non-built-in bare key matching its provider moved');
  assert.deepEqual(credentials['custom:mine'], {type: 'api_key', key: 'sk-mine-0000'});
  assert.deepEqual(credentials.openai, {type: 'api_key', key: 'sk-same-0000'}, 'a built-in credential is never touched, even with a matching key');
  assert.deepEqual(credentials['custom:openai'], {type: 'api_key', key: 'sk-same-0000'}, 'the proxy still gets its own copy');
});

test('a second Mac uses the synced key once the same provider is configured there, and only for that provider', async () => {
  const {save, providers, credentials} = harness({credentials: {'custom:mine': {type: 'api_key', key: 'sk-synced-0000'}, openai: builtIn}});
  await save({mine: proxy(), other: proxy()});
  assert.equal(providers.mine.apiKey, 'sk-synced-0000', 'the custom provider reads its own synced key');
  assert.equal(providers.other.apiKey, undefined, 'another provider gets nothing');
  await save({openai: proxy()});
  assert.equal(providers.openai.apiKey, undefined, 'a custom openai never reads the built-in openai key');
  assert.deepEqual(credentials.openai, builtIn);
  await save({mine: proxy('sk-typed-here-0000')});
  assert.equal(providers.mine.apiKey, 'sk-typed-here-0000', 'a key typed on this Mac wins');
  assert.deepEqual(credentials['custom:mine'], {type: 'api_key', key: 'sk-typed-here-0000'});
});

test('removing a provider leaves a credential it did not write', async () => {
  const {save, remove, credentials} = harness();
  await save({mine: proxy('sk-synthetic-0000')});
  credentials['custom:mine'] = {type: 'api_key', key: 'sk-synthetic-replaced'};
  await remove('mine');
  assert.deepEqual(credentials, {'custom:mine': {type: 'api_key', key: 'sk-synthetic-replaced'}});
});

test('setCredential and removeCredential forget replaced, removed and disconnected secret references', async () => {
  const forgotten = [], credentials = {openai: {type: 'api_key', key: 'op://Dev/Old/credential'}, 'claude-code': {type: 'api_key', key: 'op://Dev/Cli/credential'}};
  let turnedOff;
  const store = {
    getModelsJsonProvider: () => undefined,
    setModelsJsonProvider: async () => {},
    removeModelsJsonProvider: async () => {},
    readProviderModels: async () => {},
    removeCredential: async id => { delete credentials[id]; },
    credentials: {get: id => credentials[id], setAsync: async (id, value) => { credentials[id] = value; }, removeAsync: async id => { delete credentials[id]; }},
    rewriteRoutingSelectionsToAvailableModels: async () => {},
  };
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const z = new Proxy(() => z, {get: () => () => z});
  const named = {
    models: () => store,
    isUnsupportedProviderId: () => false,
    keyToCheck: async credential => credential,
    forgetSecret: value => forgotten.push(value),
    providerCli: {owns: id => id === 'claude-code', setTurnedOff: (id, off) => { turnedOff = [id, off]; }},
    logger: {warn() {}},
  };
  const routes = create({accountProcedure: procedure, z, TRPCError: Error, models: new Proxy(named, {get: (target, key) => key in target ? target[key] : z})});
  const realFetch = globalThis.fetch;
  let status = 200;
  globalThis.fetch = async () => new Response(JSON.stringify({data: []}), {status});
  try {
    status = 401;
    await assert.rejects(
      routes.setCredential({ctx: {accountId: 0}, input: {providerId: 'openai', credential: {type: 'api_key', key: 'op://Dev/Rejected/credential'}}}),
      /didn’t accept/,
    );
    assert.deepEqual(forgotten, ['op://Dev/Rejected/credential'], 'a rejected credential reference is forgotten');
    status = 200;
    await routes.setCredential({ctx: {accountId: 0}, input: {providerId: 'openai', credential: {type: 'api_key', key: 'op://Dev/New/credential'}}});
    assert.deepEqual(forgotten, ['op://Dev/Rejected/credential', 'op://Dev/Old/credential'], 'replacing a credential forgets the previous key reference');
    await routes.removeCredential({ctx: {accountId: 0}, input: {providerId: 'openai'}});
    assert.deepEqual(forgotten, ['op://Dev/Rejected/credential', 'op://Dev/Old/credential', 'op://Dev/New/credential'], 'removing a credential forgets its key reference');
    await routes.removeCredential({ctx: {accountId: 0}, input: {providerId: 'claude-code'}});
    assert.deepEqual(turnedOff, ['claude-code', true]);
    assert.deepEqual(forgotten.at(-1), 'op://Dev/Cli/credential', 'disconnecting a provider CLI forgets any stored key reference');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a key the Keychain did not save still holds: every provider is configured, routing is kept up, and the reply says it was not saved', async () => {
  const {save, providers, credentials, rerouted} = harness({refuse: true});
  await assert.rejects(save({one: proxy('sk-one-0000'), two: proxy('sk-two-0000')}), {appCode: NOT_SAVED});
  assert.deepEqual([providers.one.apiKey, providers.two.apiKey], ['sk-one-0000', 'sk-two-0000']);
  assert.deepEqual(Object.keys(credentials).sort(), ['custom:one', 'custom:two']);
  assert.equal(rerouted.length, 1);
});

test('removing a custom provider the Keychain did not save still removes its own credential and forgets its key, then says so', async () => {
  const {remove, providers, credentials, forgotten, rerouted} = harness({providers: {mine: proxy('sk-mine-0000')}, credentials: {'custom:mine': {type: 'api_key', key: 'sk-mine-0000'}}, refuse: true});
  await assert.rejects(remove('mine'), {appCode: NOT_SAVED});
  assert.deepEqual([providers, credentials, forgotten, rerouted.length], [{}, {}, ['sk-mine-0000'], 1]);
});

test('allowOverwrite: false prevents silently clobbering an existing custom provider, while replaceProviderId renames atomically and preserves secrets', async () => {
  const {save, providers, credentials, forgotten, renamed} = harness();
  await save({first: proxy('sk-first-0000', {name: 'First', headers: {'x-secret': 'h1'}})}, {allowOverwrite: false});
  await assert.rejects(save({first: proxy('sk-other-0000')}, {allowOverwrite: false}), {code: 'CONFLICT'});
  assert.equal(providers.first.apiKey, 'sk-first-0000', 'existing provider untouched on conflict');
  await save({second: proxy('sk-second-0000', {name: 'Second'})}, {allowOverwrite: false});
  assert.deepEqual(Object.keys(providers).sort(), ['first', 'second']);
  // Editing display name in-place keeps secrets and credentials intact.
  await save({first: proxy(undefined, {name: 'First Renamed'})}, {replaceProviderId: 'first', allowOverwrite: false});
  assert.deepEqual([providers.first.name, providers.first.apiKey, providers.first.headers], ['First Renamed', 'sk-first-0000', {'x-secret': 'h1'}]);
  // Renaming onto an existing id is refused with CONFLICT.
  await assert.rejects(save({second: proxy(undefined, {name: 'Collide'})}, {replaceProviderId: 'first', allowOverwrite: false}), {code: 'CONFLICT'});
  assert.equal(providers.second.name, 'Second');
  // Renaming to multiple ids is refused with BAD_REQUEST.
  await assert.rejects(save({a: proxy(), b: proxy()}, {replaceProviderId: 'first', allowOverwrite: false}), {code: 'BAD_REQUEST'});
  // Atomic rename preserves redacted apiKey + headers, migrates custom:<id> credential without forgetting the moved key, and calls renameCustomProviderReferences.
  await save({'first-v2': proxy(undefined, {name: 'First V2'})}, {replaceProviderId: 'first', allowOverwrite: false});
  assert.equal(providers.first, undefined);
  assert.deepEqual([providers['first-v2'].name, providers['first-v2'].apiKey, providers['first-v2'].headers], ['First V2', 'sk-first-0000', {'x-secret': 'h1'}]);
  assert.equal(credentials['custom:first'], undefined);
  assert.deepEqual(credentials['custom:first-v2'], {type: 'api_key', key: 'sk-first-0000'});
  assert.deepEqual(renamed, [['first', 'first-v2']]);
  assert.deepEqual(forgotten, [], 'moved secret is not forgotten');
  // clearApiKey removes saved literal key + custom credential while keeping headers.
  await save({'first-v2': proxy(undefined, {name: 'First V2'})}, {replaceProviderId: 'first-v2', allowOverwrite: false, clearApiKey: true});
  assert.deepEqual([providers['first-v2'].apiKey, providers['first-v2'].headers, credentials['custom:first-v2']], [undefined, {'x-secret': 'h1'}, undefined]);
  assert.deepEqual(forgotten, ['sk-first-0000']);
});
