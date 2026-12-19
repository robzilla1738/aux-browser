// Connecting a model provider: the acceptance list of model-connect.md that needs no screen.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {connectGroups, credentialOf, CUSTOM_PROVIDER_TEMPLATE, customProviderFormat, customProviderFormats, customProviders, customProviderTemplate, dialogEnding, dialogTitle, indented, KEY_PROVIDERS, keyError, keyFailure, keyProviderOf, localServerConfig, LOCAL_SERVERS, nextCustomProviderId, saveFailure} from './connect.ts';

test('a provider’s dialog: its title when new and when edited, its text’s ending, and MiMo’s regions', () => {
  const openai = keyProviderOf('openai')!;
  assert.deepEqual([dialogTitle(openai, false), dialogTitle(openai, true), dialogEnding(openai), dialogEnding(keyProviderOf('vercel-ai-gateway')!)], ['Connect with OpenAI', 'Update OpenAI', 'to get your API key.', 'to create an API key.']);
  assert.deepEqual([dialogTitle(keyProviderOf('xiaomi-token-plan-cn')!, true), keyProviderOf('nobody')], ['Update MiMo Token Plan', undefined]);
});

test('a key must not be blank; Cloudflare needs all three; the failure toasts', () => {
  assert.deepEqual([keyError('openai', {key: '  '}), keyError('openai', {key: 'sk-1'}), keyError('cloudflare-ai-gateway', {key: 'cf'}), keyError('cloudflare-ai-gateway', {key: 'cf', accountId: 'a'}), keyError('cloudflare-ai-gateway', {key: 'cf', accountId: 'a', gatewayId: 'default'})], ['Please enter your API key', undefined, 'Please enter your Cloudflare account ID', 'Please enter your Cloudflare gateway ID', undefined]);
  assert.deepEqual([credentialOf('openai', {key: ' sk-1 ', accountId: 'ignored'}), credentialOf('cloudflare-ai-gateway', {key: 'cf', accountId: ' a ', gatewayId: 'g'})], [{type: 'api_key', key: 'sk-1'}, {type: 'api_key', key: 'cf', accountId: 'a', gatewayId: 'g'}]);
  assert.deepEqual([keyFailure('openai', {message: 'boom'}), keyFailure('openai', {code: 'BAD_REQUEST', message: 'That key is revoked.'}), keyFailure('commandcode', {message: 'Paid plan needed.'}), keyFailure('cloudflare-ai-gateway', {code: 'BAD_REQUEST', message: 'x'})], ['Failed to connect with API key', 'That key is revoked.', 'Paid plan needed.', 'x']);
  // A Cloudflare token is checked when it is saved: Cloudflare's refusal is the daemon's bad request, in its own words.
  assert.equal(keyFailure('cloudflare-ai-gateway', {message: 'socket hang up'}), 'Failed to connect Cloudflare AI Gateway');
  // A key the Keychain did not save says so in the daemon's words, not as a failed connection.
  assert.equal(keyFailure('openai', {code: 'SERVICE_UNAVAILABLE', appCode: 'AUX_SECRET_NOT_SAVED', message: 'This provider key was not saved: the Keychain is unavailable.'}), 'This provider key was not saved: the Keychain is unavailable.');
  assert.equal(new URL(KEY_PROVIDERS.find(provider => provider.id === 'minimax')!.link!.address).host, 'platform.minimax.io', 'the international console, as the provider’s API is');
});

test('a custom provider’s JSON: the dialog’s own template saves, an empty key is no key, and a refusal says what is wrong', () => {
  assert.deepEqual(customProviders(CUSTOM_PROVIDER_TEMPLATE), {providers: {'my-provider': {api: 'openai-completions', baseUrl: 'https://example.com/v1', models: [{id: 'model-name'}]}}});
  assert.deepEqual((customProviders('{"a": {"apiKey": "sk-1"}, "b": {"apiKey": ""}}') as {providers: object}).providers, {a: {apiKey: 'sk-1'}, b: {}});
  // The daemon's validation, as tRPC sends it, and its own sentences.
  const issues = JSON.stringify([{code: 'invalid_format', format: 'url', path: ['providers', 'my-provider', 'baseUrl'], message: 'Invalid URL'}, {code: 'too_small', path: ['providers', 'my-provider', 'models'], message: 'Too small: expected array to have >=1 items'},
    {code: 'custom', path: ['providers', 'cerebras'], message: '“cerebras” is a built-in provider. Use another id.'}]);
  assert.equal(saveFailure({message: issues}), 'my-provider › baseUrl: Invalid URL · my-provider › models: Too small: expected array to have >=1 items · “cerebras” is a built-in provider. Use another id.');
  assert.equal(saveFailure({message: 'A key or header value cannot start with ! or $ here; edit models.json by hand to use a command or an environment variable.'}), 'A key or header value cannot start with ! or $ here; edit models.json by hand to use a command or an environment variable.');
  assert.deepEqual([saveFailure({}), saveFailure({message: 'TypeError: x is not a function'}), saveFailure({message: '{"a":1}'})], [undefined, undefined, undefined]);
});

test('the API format picker follows the daemon schema and keeps the rest of the provider JSON', () => {
  const schemas = JSON.parse(readFileSync(new URL('../../../../daemon/src/schemas/bound-schemas.json', import.meta.url), 'utf8'));
  assert.deepEqual(customProviderFormats().map(format => format.value).sort(), [...schemas.customProviderConfigSchema.properties.api.enum].sort());

  const anthropic = customProviderFormats().find(format => format.value === 'anthropic-messages')!;
  const template = customProviderFormat(CUSTOM_PROVIDER_TEMPLATE)!;
  assert.equal(template.api, 'openai-completions');
  assert.deepEqual(customProviders(template.withFormat(anthropic.value, anthropic.exampleBase)), {
    providers: {'my-provider': {api: 'anthropic-messages', baseUrl: 'https://example.com', models: [{id: 'model-name'}]}},
  });

  const saved = {providers: {liftgate: {api: 'anthropic-messages', baseUrl: 'http://localhost:6000/proxy', headers: {'x-site': 'work'}, models: [{id: 'model-a'}, {id: 'model-b', api: 'openai-completions'}]}}};
  const customized = customProviderFormat(JSON.stringify(saved))!;
  assert.equal(customized.api, 'anthropic-messages');
  const next = JSON.parse(customized.withFormat('openai-responses', 'https://example.com/v1'));
  assert.deepEqual(next, {providers: {liftgate: {...saved.providers.liftgate, api: 'openai-responses'}}});
  assert.equal(customProviderFormat('{"first": {}, "second": {}}'), undefined);
  assert.equal(customProviderFormat('{'), undefined);
});

test('the Connect menu’s groups follow the search', () => {
  assert.deepEqual(connectGroups('', [{id: 'codex', name: 'Codex'}]).map(group => [group.title, group.items.length]), [['On this Mac', 3], ['API keys', 23]]);
  assert.deepEqual(connectGroups('olla', []), [{title: 'On this Mac', items: [{id: 'ollama', name: 'Ollama'}]}]);
  assert.deepEqual(connectGroups('cursor sdk', []), [{title: 'API keys', items: [{id: 'cursor-sdk', name: 'Cursor SDK'}]}]);
  assert.deepEqual(connectGroups('zzz', []), []);
});

test('custom JSON: commands and environment values in a key or header, and built-in ids, are refused; Tab indents the selected lines', () => {
  const ok = '{"my-server": {"api": "openai-completions", "baseUrl": "http://localhost:8000/v1", "apiKey": "cost is $$5 and $!", "models": [{"id": "m"}]}}';
  assert.deepEqual(Object.keys((customProviders(ok) as {providers: object}).providers), ['my-server']);
  assert.deepEqual(Object.keys((customProviders(`{"providers": ${ok}}`) as {providers: object}).providers), ['my-server']);
  const refused = (text: string) => (customProviders(text) as {error: string}).error;
  assert.match(refused('{"a": {"apiKey": "!op read key"}}'), /Commands/);
  assert.match(refused('{"a": {"apiKey": "$OPENAI_KEY"}}'), /environment values/);
  assert.match(refused('{"a": {"headers": {"x": "Bearer ${TOKEN}"}}}'), /environment values/);
  assert.match(refused('{"a": {"models": [{"id": "m", "headers": {"x": "!cat key"}}]}}'), /Commands/);
  assert.match(refused('{"openai": {}}'), /built-in provider/);
  // Only a key or a header resolves as a command or an environment value: a name, a model id or a price may say `$` or `!`.
  const literal = '{"ollama": {"name": "$5 box!", "api": "openai-completions", "baseUrl": "http://gpu.local:11434/v1", "models": [{"id": "!draft", "name": "$PATH-free"}]}}';
  assert.deepEqual(Object.keys((customProviders(literal) as {providers: object}).providers), ['ollama']);
  assert.deepEqual([refused('{nope'), refused('[]'), refused('{}')], ['This is not valid JSON.', 'Paste one object: the provider’s id, then its settings.', 'The JSON names no provider.']);
  assert.deepEqual(indented('a\nb\nc', 2, 5, false), {text: 'a\n  b\n  c', start: 4, end: 9});
  assert.deepEqual(indented('a\n  b\n c', 4, 8, true), {text: 'a\nb\nc', start: 2, end: 5});
  assert.deepEqual(localServerConfig(LOCAL_SERVERS[0], 'ollama-first', {name: ' My Ollama ', baseUrl: ' http://localhost:11434/v1 ', apiKey: '', models: ['llama4']}),
    {'ollama-first': {name: 'My Ollama', driver: 'ollama', api: 'openai-completions', baseUrl: 'http://localhost:11434/v1', models: [{id: 'llama4'}]}});
});

test('custom provider IDs, display names, collision checks, and atomic rename rules', () => {
  assert.equal(nextCustomProviderId([]), 'my-provider');
  assert.equal(nextCustomProviderId(['my-provider']), 'my-provider-2');
  assert.equal(nextCustomProviderId(['my-provider', 'my-provider-2']), 'my-provider-3');
  assert.equal(nextCustomProviderId(['my-provider'], 'DeepSeek Lab'), 'deepseek-lab');
  assert.equal(nextCustomProviderId(['deepseek-lab'], 'DeepSeek Lab'), 'deepseek-lab-2');
  assert.equal(nextCustomProviderId([], 'OpenAI'), 'openai-custom');
  assert.equal(nextCustomProviderId(['openai-custom'], 'OpenAI'), 'openai-custom-2');
  assert.equal(nextCustomProviderId([], 'kimi-code'), 'kimi-code-custom');
  assert.equal(nextCustomProviderId(['my-provider'], '深度求索'), 'my-provider-2');

  const secondTemplate = customProviderTemplate(['my-provider']);
  assert.deepEqual(Object.keys(JSON.parse(secondTemplate)), ['my-provider-2']);

  const draft = customProviderFormat(secondTemplate)!;
  assert.deepEqual([draft.id, draft.name], ['my-provider-2', undefined]);
  const renamed = draft.withName('DeepSeek Relay', 'deepseek-relay');
  assert.deepEqual(JSON.parse(renamed), {
    'deepseek-relay': {name: 'DeepSeek Relay', api: 'openai-completions', baseUrl: 'https://example.com/v1', apiKey: '', models: [{id: 'model-name'}]},
  });
  const updated = customProviderFormat(renamed)!.withName('Work Relay');
  assert.equal(JSON.parse(updated)['deepseek-relay'].name, 'Work Relay');
  const cleared = customProviderFormat(updated)!.withName('   ');
  assert.equal('name' in JSON.parse(cleared)['deepseek-relay'], false);
  const wrapped = customProviderFormat(JSON.stringify({providers: {liftgate: {api: 'openai-completions', baseUrl: 'http://localhost:8000/v1', models: [{id: 'm'}]}} }))!;
  assert.equal(JSON.parse(wrapped.withName('Liftgate')).providers.liftgate.name, 'Liftgate');

  assert.equal(
    (customProviders(CUSTOM_PROVIDER_TEMPLATE, ['my-provider']) as {error: string}).error,
    'A provider with ID “my-provider” already exists. Use another ID or edit the existing one.',
  );
  assert.deepEqual(Object.keys((customProviders(CUSTOM_PROVIDER_TEMPLATE, ['my-provider'], 'my-provider') as {providers: object}).providers), ['my-provider']);
  assert.equal(
    (customProviders('{"other": {}}', ['my-provider', 'other'], 'my-provider') as {error: string}).error,
    'A provider with ID “other” already exists. Use another ID or edit the existing one.',
  );
  assert.equal(
    (customProviders('{"a": {}, "b": {}}', ['my-provider'], 'my-provider') as {error: string}).error,
    'Rename one provider at a time, or keep “my-provider” in the JSON.',
  );
  assert.deepEqual(Object.keys((customProviders('{"a": {}, "b": {}}', ['my-provider']) as {providers: object}).providers), ['a', 'b']);
  for (const reservedId of ['chatgpt', 'meta-muse', 'xai-grok-oauth', 'kimi-code', 'custom-json']) {
    assert.match((customProviders(JSON.stringify({[reservedId]: {}})) as {error: string}).error, /built-in provider/);
  }
  assert.deepEqual(
    (customProviders('{"a": {"name": "  Work  ", "apiKey": ""}, "b": {"name": "   "}}') as {providers: object}).providers,
    {a: {name: 'Work'}, b: {}},
  );
});
