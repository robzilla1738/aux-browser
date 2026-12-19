import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {settingsControl, changesSettings} = await import(new URL('../src/agent/settings-control.ts', import.meta.url).href);
const {sendFeedback} = await import(new URL('../src/agent/feedback.ts', import.meta.url).href);
const {MCP_TOOLS} = await import(new URL('../src/provider-cli/aux-daemon.mjs', import.meta.url).href);

const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-settings-tool-')));
after(() => rmSync(home, {recursive: true, force: true}));
const folder = path.join(home, 'work');
mkdirSync(folder, {recursive: true});

/** The account's models, as `models.listAvailable` gives them: two providers offer a grok-4.7. */
const MODELS = [{provider: 'openai', id: 'gpt-5.1', name: 'GPT-5.1'}, {provider: 'anthropic', id: 'claude-opus', name: 'Claude Opus'},
  {provider: 'cursor-cli', id: 'grok-4.7', name: 'Grok 4.7'}, {provider: 'grok-cli', id: 'grok-4.7', name: 'grok-4.7'}, {provider: 'cursor-cli', id: 'muse-ember-1.0', name: 'Muse Ember'}];
/** A daemon with the settings procedures and one browser profile, recording what is called. */
function fakeDaemon() {
  const settings = {defaultModel: {provider: 'openai', modelId: 'gpt-5.1', thinkingLevel: 'high'}, experimental: {sync: true, promptSuggestions: false}};
  const calls = [], commands = [], events = [], kept = {};
  const prefs = {getConfirmToQuitEnabled: true};
  const daemon = {
    api: async () => ({
      call: async (procedure, input) => {
        calls.push([procedure, input]);
        if (procedure === 'settings.getAll') return settings;
        if (procedure === 'settings.get') return settings[input.key];
        // The store's answer (vendor/aux-daemon/namespaces/settings.mjs `write`): every setting now, and what it held back.
        if (procedure === 'settings.set') return {settings: {...settings, [input.key]: (settings[input.key] = input.value)}, warnings: []};
        if (procedure === 'settings.patch') return {settings: {...settings, [input.key]: (settings[input.key] = {...settings[input.key], ...input.patch})}, warnings: []};
        if (procedure === 'models.listAvailable') return MODELS;
        if (procedure === 'routines.create') return {id: 'r1', name: input.name};
        return null;
      },
      schemaOf: async procedure => procedure === 'routines.runNow' ? {kind: 'mutation', inputs: [{type: 'object', properties: {accountId: {type: 'number'}, routineId: {type: 'string'}}, required: ['accountId', 'routineId']}]} : undefined,
    }),
    bridge: {runCommand: async (command, route) => {
      commands.push([command, route]);
      const {api, method, args, key} = command.params;
      if (api === 'storage' || api === 'pageStorage') {
        if ('value' in command.params) kept[`${api}:${key}`] = command.params.value;
        return {value: kept[`${api}:${key}`] ?? null};
      }
      if (method.startsWith('get')) return {value: prefs[method]};
      prefs[method.replace(/^set/, 'get')] = args[0];
      return {value: {success: true}};
    }},
    bus: {emit: (name, data) => void events.push([name, data])},
  };
  return {daemon, settings, calls, commands, events, kept};
}

test('it reads and writes the account\'s settings through the settings procedures, a field by its path, with the chat\'s account', async () => {
  const {daemon, settings, calls} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  assert.deepEqual(await control.get('defaultModel'), settings.defaultModel);
  await control.set('defaultModel', {provider: 'anthropic', modelId: 'claude-opus', thinkingLevel: 'max'});
  assert.deepEqual(calls.at(-1), ['settings.set', {key: 'defaultModel', value: {provider: 'anthropic', modelId: 'claude-opus', thinkingLevel: 'max', fastMode: false}, accountId: 7}]);
  assert.deepEqual(await control.set('experimental.promptSuggestions', true), {value: settings.experimental});
  assert.deepEqual(calls.at(-1), ['settings.patch', {key: 'experimental', patch: {promptSuggestions: true}, accountId: 7}]);
  assert.equal(settings.experimental.sync, true, 'the other fields stay');
});

test('a browser setting goes to the worker in the chat\'s profile, is read back, and open Settings pages hear it', async () => {
  const {daemon, commands, events} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  assert.equal(await control.get('browser.askBeforeQuitting'), true);
  assert.equal((await control.set('browser.askBeforeQuitting', false)).value, false);
  assert.deepEqual(commands.find(([command]) => command.params.method === 'setConfirmToQuitEnabled'),
    [{method: 'Aux.browserSetting', params: {api: 'preferences', method: 'setConfirmToQuitEnabled', args: [false]}}, {accountId: 7, profileId: 'profile-1', browserMode: 'default'}]);
  assert.deepEqual(events, [['browser-settings:changed', {accountId: 7, key: 'browser.askBeforeQuitting'}]]);
  await assert.rejects(settingsControl(daemon, 7, () => undefined).get('browser.askBeforeQuitting'), /No Aux window/);
});

test('New tab mode, Actions, Remember last choice and Screen reader announcements are kept as Settings keeps them, and open pages hear the change', async () => {
  const {daemon, commands, events, kept} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  assert.deepEqual(await Promise.all(['browser.newTabMode', 'browser.askBeforeActing', 'browser.rememberLastAccess', 'browser.screenReaderAnnouncements'].map(key => control.get(key))), ['search', true, false, 'status'], 'nothing saved reads as Settings shows it');
  assert.equal((await control.set('browser.newTabMode', 'ask')).value, 'ask');
  assert.deepEqual(commands.at(-2), [{method: 'Aux.browserSetting', params: {api: 'pageStorage', key: 'aux.new-tab.omnibox-mode.v2', value: 'ask'}}, {accountId: 7, profileId: 'profile-1', browserMode: 'default'}]);
  assert.equal((await control.set('browser.askBeforeActing', false)).value, false);
  assert.equal((await control.set('browser.rememberLastAccess', true)).value, true);
  assert.equal((await control.set('browser.screenReaderAnnouncements', 'steps')).value, 'steps');
  assert.deepEqual(kept, {'pageStorage:aux.new-tab.omnibox-mode.v2': 'ask', 'storage:aux.last-final-confirm.v2': 'false', 'pageStorage:aux.remember-permission-mode.v1': 'true', 'pageStorage:aux.chat-screen-reader.v1': 'steps'});
  assert.deepEqual(events.map(([, data]) => data.key), ['browser.newTabMode', 'browser.askBeforeActing', 'browser.rememberLastAccess', 'browser.screenReaderAnnouncements']);
  await assert.rejects(control.set('browser.newTabMode', 'chat'), /takes "search" or "ask"/);
  await assert.rejects(control.set('browser.rememberLastAccess', 'yes'), /takes true or false/);
  const listed = (await control.list('General')).settings.find(setting => setting.key === 'browser.newTabMode');
  assert.deepEqual([listed.value, listed.values], ['ask', ['search', 'ask']]);
  assert.equal('note' in (await control.list()), false, 'nothing is left out');
});

test('chat reading preferences round-trip in the format open chats consume', async () => {
  const {daemon, kept} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  const keys = ['browser.chatWidth', 'browser.chatLineHeight', 'browser.wrapLines'];
  assert.deepEqual(await Promise.all(keys.map(key => control.get(key))), ['default', 'default', true]);
  assert.equal((await control.set(keys[0], 'wider')).value, 'wider');
  assert.equal((await control.set(keys[1], 'compact')).value, 'compact');
  assert.equal((await control.set(keys[2], false)).value, false);
  assert.deepEqual(kept, {'pageStorage:aux.chat.width.v2': 'wider', 'pageStorage:aux.chat.lineHeight.v1': 'compact', 'pageStorage:aux.code.wrap-lines.v1': '0'});
  assert.equal((await control.set(keys[2], true)).value, true);
  assert.equal(kept['pageStorage:aux.code.wrap-lines.v1'], '1');
  await assert.rejects(control.set(keys[1], 'large'), /takes "default" or "compact" or "relaxed"/);
});

test('New Tab hints is on until turned off, kept as the digits New Tab reads', async () => {
  const {daemon, kept} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  assert.equal(await control.get('browser.newTabHints'), true);
  assert.equal((await control.set('browser.newTabHints', false)).value, false);
  assert.deepEqual(kept, {'pageStorage:aux.new-tab.hints.v1': '0'});
  assert.equal((await control.set('browser.newTabHints', true)).value, true);
  assert.equal(kept['pageStorage:aux.new-tab.hints.v1'], '1');
});

test('any procedure runs with the chat\'s account, and describe gives its input without accountId; unknown ones are named', async () => {
  const {daemon, calls} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  assert.deepEqual(await control.call('routines.create', {environment: 'device', name: 'Brief', prompt: 'Summarise my day', rrule: 'FREQ=DAILY;BYHOUR=8'}), {id: 'r1', name: 'Brief'});
  assert.equal(calls.at(-1)[1].accountId, 7);
  assert.deepEqual(await control.describe('routines.runNow'), {kind: 'mutation', input: {type: 'object', properties: {routineId: {type: 'string'}}, required: ['routineId']}});
  await assert.rejects(control.call('routines.nothing', {}), /No procedure routines.nothing/);
  await assert.rejects(control.call('browser.commitCommand', []), /not a browser call Aux offers/);
  assert.match(JSON.stringify(await control.describe('browser')), /browser\.setKeyboardShortcut/);
});

test('reads never change anything; a set, a mutation and a browser setter do', () => {
  assert.equal(changesSettings('list', undefined), false);
  assert.equal(changesSettings('get', 'defaultModel'), false);
  assert.equal(changesSettings('call', 'routines.list'), false);
  assert.equal(changesSettings('call', 'browser.getThemeState'), false);
  assert.equal(changesSettings('set', 'defaultModel'), true);
  assert.equal(changesSettings('call', 'routines.runNow'), true);
  assert.equal(changesSettings('call', 'browser.applyTheme'), true);
});

const host = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'), saveToolState() {},
  settings: () => settingsControl(fakeDaemon().daemon, 0, () => 'profile-1'), feedback: async () => {}};
const chat = extra => ({id: 'c', cwd: folder, permissionMode: 'guard', ...extra});

test('every chat of the person\'s with tools has both, and so does a local agent CLI\'s turn; setup does not', () => {
  for (const extra of [{}, {trigger: {type: 'routine'}}, {parentId: 'p', trigger: {type: 'subagent'}}, {permissionMode: 'read-only'}])
    assert.deepEqual(['aux_settings', 'submit_feedback'].map(name => chatToolset(chat(extra), host).names.includes(name)), [true, true], JSON.stringify(extra));
  assert.equal(chatToolset(chat({trigger: {type: 'onboarding'}}), host).names.includes('aux_settings'), false);
  assert.ok(MCP_TOOLS.includes('aux_settings') && MCP_TOOLS.includes('submit_feedback'));
});

test('a setting changes in Auto and Full access and never in Read only; a changing procedure asks in Auto (an "always" sticks); a read runs in every mode', () => {
  const verdict = (extra, args) => chatToolset(chat(extra), host).permit({tool: 'aux_settings', args}).verdict;
  const change = {action: 'set', key: 'defaultPermissionMode', value: 'full-access'}, read = {action: 'list'};
  const procedure = {action: 'call', procedure: 'mcp.deleteServer', input: {id: 's1'}};
  assert.deepEqual(['read-only', 'guard', 'full-access'].map(mode => verdict({permissionMode: mode}, change)), ['deny', 'allow', 'allow']);
  assert.deepEqual(['read-only', 'guard', 'full-access'].map(mode => verdict({permissionMode: mode}, procedure)), ['deny', 'ask', 'allow']);
  assert.deepEqual(['read-only', 'guard', 'full-access'].map(mode => verdict({permissionMode: mode}, read)), ['allow', 'allow', 'allow']);
  const toolset = chatToolset(chat({}), host);
  toolset.remember({tool: 'aux_settings', args: procedure, scope: {type: 'tool', tool: 'aux_settings'}});
  assert.equal(toolset.permit({tool: 'aux_settings', args: procedure}).verdict, 'allow');
});

test('feedback goes as the feedback form sends it, with the session when signed in, and a refusal is worded', async () => {
  const sent = [];
  const reply = (status, body) => async form => (sent.push(form), new Response(JSON.stringify(body), {status}));
  await sendFeedback({category: 'idea', message: ' I don\'t like the logo ', contact: 'me@example.com'}, {version: '1.0.0', systemVersion: async () => '15.4', anonymous: reply(201, {ok: true})});
  const form = sent.at(-1);
  assert.deepEqual(Object.fromEntries(form), {category: 'idea', message: 'I don\'t like the logo', contact: 'me@example.com', version: 'Aux 1.0.0', system: 'macOS 15.4'});
  let anonymous = 0;
  await sendFeedback({category: 'bug', message: 'Broken'}, {version: '1', systemVersion: async () => undefined, signedIn: reply(201, {ok: true}), anonymous: async () => (anonymous++, new Response('{}'))});
  assert.equal(anonymous, 0, 'a signed-in account sends with its session');
  await assert.rejects(sendFeedback({category: 'bug', message: 'x'}, {version: '1', systemVersion: async () => undefined, anonymous: reply(429, {code: 'RATE_LIMITED'})}), /a lot of feedback/);
  await assert.rejects(sendFeedback({category: 'bug', message: '  '}, {version: '1', anonymous: reply(201, {ok: true})}), /Say what the feedback is/);
});

test('a value that does not fit says what the setting takes and why in words, never the validator\'s issue list; describe takes a setting\'s key', async () => {
  const {daemon} = fakeDaemon();
  const api = await daemon.api(), call = api.call;
  // The settings procedures reject a string for an object setting with the validator's JSON, as the real router does.
  daemon.api = async () => ({...api, call: async (procedure, input) => {
    if (procedure === 'settings.set' && typeof input.value === 'string') throw new Error('[{"code":"invalid_type","expected":"object","path":["value"],"message":"Expected object, received string"}]');
    return call(procedure, input);
  }});
  const control = settingsControl(daemon, 7, () => 'profile-1');
  const refused = await control.set('compaction', 'on at 80').then(() => undefined, error => error.message);
  assert.match(refused, /^compaction was not changed: the value does not fit what it takes \(value: Expected object, received string\)\. It was sent as text; send the value itself\./);
  assert.match(refused, /Send only the fields to change/);
  assert.doesNotMatch(refused, /invalid_type/);
  await assert.rejects(control.set('noSuchSetting', 1), /not a setting Aux has/);
  const field = await control.describe('defaultModel.thinkingLevel');
  assert.deepEqual([field.value, field.schema.enum.includes('high'), field.change], ['high', true, 'set "defaultModel.thinkingLevel" with a value of this schema']);
  assert.equal((await control.describe('defaultModel')).section, 'Models');
});

test('a model choice takes only the fields to change, a model by its name, and JSON text as the object it encodes, in one write', async () => {
  const {daemon, settings, calls} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  assert.deepEqual(await control.set('defaultModel', '{"provider": "cursor-cli", "modelId": "grok-4.7", "thinkingLevel": "high", "fastMode": false}'),
    {value: {provider: 'cursor-cli', modelId: 'grok-4.7', thinkingLevel: 'high', fastMode: false}});
  // A name alone: the one provider whose model has it, the effort kept.
  settings.defaultModel = {provider: 'openai', modelId: 'gpt-5.1', thinkingLevel: 'high', fastMode: false};
  const writes = calls.length;
  assert.deepEqual((await control.set('defaultModel', {modelId: 'Grok 4.7'})).value, {provider: 'cursor-cli', modelId: 'grok-4.7', thinkingLevel: 'high', fastMode: false});
  assert.deepEqual(calls.slice(writes).map(([procedure]) => procedure).filter(name => name.startsWith('settings.s')), ['settings.set'], 'one write');
  // An id two providers offer, from a provider that has neither: refused with both, nothing written.
  settings.defaultModel = {provider: 'openai', modelId: 'gpt-5.1', thinkingLevel: 'high', fastMode: false};
  await assert.rejects(control.set('defaultModel.modelId', 'grok-4.7'), /offered by more than one provider: cursor-cli\/grok-4\.7 \("Grok 4\.7"\), grok-cli\/grok-4\.7\. Give the provider too/);
  assert.equal(settings.defaultModel.modelId, 'gpt-5.1');
  // A model no provider has: refused with close ones, nothing written; a provider the account hasn't: refused with the real ones.
  await assert.rejects(control.set('defaultModel', {modelId: 'grok'}), /no connected model is "grok"\. Close ones: cursor-cli\/grok-4\.7/);
  await assert.rejects(control.set('defaultModel', {provider: 'xai', modelId: 'grok-4.7'}), /no connected provider is called "xai"\. The providers are openai, anthropic, cursor-cli, grok-cli/);
  assert.equal(settings.defaultModel.modelId, 'gpt-5.1');
  // The effort alone changes nothing else and needs no model lookup.
  assert.equal((await control.set('defaultModel.thinkingLevel', 'max')).value.thinkingLevel, 'max');
  // One kind of sub-agent work, by name, merged into the map.
  settings.modelCategories = {fast: {provider: 'openai', modelId: 'gpt-5.1', thinkingLevel: 'low', fastMode: false}};
  await control.set('modelCategories.deep', {modelId: 'Claude Opus', thinkingLevel: 'max'});
  assert.deepEqual(settings.modelCategories, {fast: {provider: 'openai', modelId: 'gpt-5.1', thinkingLevel: 'low', fastMode: false},
    deep: {provider: 'anthropic', modelId: 'claude-opus', thinkingLevel: 'max', fastMode: false}});
  // A kind never set starts from its built-in choice, so it keeps an effort; null puts it back; the whole map replaces.
  settings.modelCategories = {};
  assert.deepEqual((await control.set('modelCategories.deep', 'Grok 4.7')).value.deep, {provider: 'cursor-cli', modelId: 'grok-4.7', thinkingLevel: 'high', fastMode: false});
  assert.deepEqual((await control.set('modelCategories.deep', null)).value, {});
  assert.deepEqual(Object.keys((await control.set('modelCategories', {fast: 'GPT-5.1'})).value), ['fast']);
  await assert.rejects(control.set('defaultModel', null), /always names a model/);
  await assert.rejects(control.set('codeWritingModel.fastMode', true), /not a field of the coding model/);
  // The coding model by name, optional effort, and back to the default.
  assert.deepEqual((await control.set('codeWritingModel', 'Muse Ember')).value, {provider: 'cursor-cli', modelId: 'muse-ember-1.0'});
  assert.deepEqual((await control.set('codeWritingModel.thinkingLevel', 'high')).value, {provider: 'cursor-cli', modelId: 'muse-ember-1.0', thinkingLevel: 'high'});
  assert.equal((await control.set('codeWritingModel', null)).value, null);
  // describe names the providers a choice takes.
  assert.deepEqual((await control.describe('defaultModel')).schema.properties.provider, {type: 'string', enum: ['openai', 'anthropic', 'cursor-cli', 'grok-cli']});
});

test('an object setting given some of its fields changes only those, under the store\'s lock', async () => {
  const {daemon, settings, calls} = fakeDaemon(), control = settingsControl(daemon, 7, () => 'profile-1');
  settings.retry = {enabled: true, maxRetries: 10, baseDelayMs: 2000, maxDelayMs: 60000};
  assert.deepEqual(await control.set('retry', {maxRetries: 3}), {value: {enabled: true, maxRetries: 3, baseDelayMs: 2000, maxDelayMs: 60000}});
  assert.deepEqual(calls.at(-1), ['settings.patch', {key: 'retry', patch: {maxRetries: 3}, accountId: 7}]);
  // A whole value still replaces it.
  await control.set('retry', {enabled: false, maxRetries: 1, baseDelayMs: 100, maxDelayMs: 200});
  assert.equal(calls.at(-1)[0], 'settings.set');
});
