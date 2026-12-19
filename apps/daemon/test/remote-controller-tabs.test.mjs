// A paired `aux` CLI's chats and REPLs name the device that started them (src/remote/handler.ts), so the sidebar groups
// their tabs as "<name> Tabs" apart from Aux's own Agent Tabs. Only the Mac's record of the device names it.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {controllerName, createRemoteHandler} = await import(new URL('../src/remote/handler.ts', import.meta.url).href);

test('a device name becomes a short controller name', () => {
  for (const [name, short] of [['Grok Bot', 'Grok'], ['grok-bot', 'grok'], ['Muse_bot', 'Muse'], ['MuseBot', 'Muse'], ['Muse', 'Muse'],
    ['Robot', 'Robot'], ['Chatbot', 'Chatbot'], ['Bot', 'Bot'], ['  Grok \t Bot  ', 'Grok'], ['Gr‮ok\u0007 Bot', 'Grok'],
    ['A very long automation name for the Mac', 'A very long automation…'], ['​', undefined]])
    assert.equal(controllerName(name), short, name);
  assert.equal([...controllerName('x'.repeat(64))].length, 24);
});

test('a chat or REPL a paired CLI starts carries its device\'s controller name; a phone\'s and a claimed one do not', async () => {
  const started = (deviceName, path, payload) => new Promise(resolve => createRemoteHandler({accountId: 3, ...deviceName ? {deviceName} : {},
    call: async (_path, input) => resolve(input), deliver: () => {}, openLocal: () => { throw new Error('not used'); }})
    .receive({ch: 'rpc', id: 'r1', dir: 'req', path, payload}));
  const message = {role: 'user', content: 'Open GitHub', timestamp: 1};

  assert.deepEqual((await started('Grok Bot', 'sessions.createAndPrompt', {message, trigger: {type: 'user', source: 'cli', controller: 'Aux'}})).trigger,
    {type: 'user', source: 'remote', client: 'cli', controller: 'Grok'});
  assert.deepEqual((await started('Alex’s iPhone', 'sessions.create', {trigger: {type: 'user', source: 'phone', controller: 'Grok'}})).trigger,
    {type: 'user', source: 'remote'}, 'the phone app is Aux\'s own: its chats stay in Agent Tabs');
  assert.deepEqual(await started('Grok Bot', 'cli.replStart', {profileId: 'Default', controller: 'Aux'}), {profileId: 'Default', accountId: 3, controller: 'Grok'});
  assert.deepEqual(await started('Grok Bot', 'cli.browserRoute', {operation: 'open', url: 'https://example.com', controller: 'Aux'}), {operation: 'open', url: 'https://example.com', accountId: 3, controller: 'Grok'});
  assert.deepEqual(await started(undefined, 'cli.replStart', {controller: 'Aux'}), {accountId: 3});
  assert.deepEqual(await started('Grok Bot', 'sessions.get', {sessionId: 's1'}), {sessionId: 's1', accountId: 3}, 'other calls are unchanged');
});
