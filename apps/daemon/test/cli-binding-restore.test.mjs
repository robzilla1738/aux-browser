import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createAgentServer} = await import('../src/engine/server.ts');

const CLI = {trigger: {type: 'user', source: 'cli'}};
const OLD_CLI = {trigger: undefined, title: 'Aux CLI', ephemeral: true, incognito: false};
// The CLI binding's rule (bridge/binding.mjs isCliSession), as cliBinding gives it.
const isCliSession = ({trigger, title, ephemeral, incognito}) => trigger?.type === 'user' && (trigger.source === 'cli' || trigger.client === 'cli')
  || trigger === undefined && title === 'Aux CLI' && ephemeral === true && incognito === false;

/** Loads `chat` and answers what its record holds after, and how many resolves the load asked for. */
async function load(chat, resolve = async (_accountId, profileId = 'Default') => ({profileId, browserMode: 'default', windowId: 7, anchorTargetId: 't1'}), windowOpen = async () => true, resolveSpace) {
  const record = {id: 'c1', model: null, ...chat}, asked = [];
  let resolved = 0;
  const server = createAgentServer({
    store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage() {}, listAllMessageRows: async () => []},
    cliBinding: {isCliSession, resolve: (accountId, profileId) => (resolved++, asked.push(profileId), resolve(accountId, profileId, record)), windowOpen, resolveSpace},
    buildPrompt: async () => { throw Object.assign(new Error('stopped at the prompt'), {stopped: true}); },
    resolveModel: async () => undefined, whyUnavailable: () => 'unavailable', defaultSelection: () => ({}), stream: () => undefined,
  });
  const error = await server.prewarm(0, 'c1').then(() => undefined, failure => failure);
  return {record, resolved, asked, error};
}

test('a CLI chat whose binding has no mode gets the default one, its profile and window kept', async () => {
  const {record, resolved, error} = await load({...CLI, browserBinding: {profileId: 'Work', windowId: 3}});
  assert.deepEqual(record.browserBinding, {profileId: 'Work', windowId: 3, browserMode: 'default'});
  assert.equal(resolved, 0);
  assert.equal(error?.stopped, true);
});

test('an old CLI chat with no binding gets the resolved one', async () => {
  const {record, resolved} = await load({...OLD_CLI, browserBinding: null});
  assert.deepEqual(record.browserBinding, {profileId: 'Default', browserMode: 'default', windowId: 7, anchorTargetId: 't1'});
  assert.equal(resolved, 1);
});

test('a binding with a mode, and a chat that is not the CLI\'s, are left alone', async () => {
  for (const chat of [{...CLI, browserBinding: {profileId: 'Work', browserMode: 'incognito', windowId: 3}}, {trigger: {type: 'user'}, browserBinding: null},
    {...OLD_CLI, title: 'Aux CLI (2)', browserBinding: null}]) {
    const {record, resolved} = await load(chat);
    assert.deepEqual(record.browserBinding, chat.browserBinding);
    assert.equal(resolved, 0);
  }
});

test('a failed resolve fails the load with the binding error, and nothing is written', async () => {
  const refusal = Object.assign(new Error('No Aux browser profile is connected.'), {code: 'no-profile'});
  const {record, error} = await load({...CLI, browserBinding: null}, async () => { throw refusal; });
  assert.equal(error, refusal);
  assert.equal(record.browserBinding, null);
});

test('routine runs bind before their prompt to a window in their own browser profile, dropping stale tab anchors', async () => {
  for (const type of ['routine', 'standalone-routine']) {
    const {asked, record, error} = await load({trigger: {type}, browserBinding: {profileId: 'Work', browserMode: 'default', anchorTargetId: 'old'}});
    assert.deepEqual(asked, ['Work']);
    assert.deepEqual(record.browserBinding, {profileId: 'Work', browserMode: 'default', windowId: 7, anchorTargetId: 't1'});
    assert.equal(error?.stopped, true);
  }
});

test('routine runs never borrow another profile, a regular window for incognito or a different Space', async () => {
  const trigger = {type: 'routine'}, work = {profileId: 'Work', browserMode: 'default'};
  for (const browserBinding of [null, {...work, profileId: ''}, {...work, browserMode: 'incognito'}, {...work, spaceId: 'specific'}, {...work, windowId: 7}]) {
    const {record, resolved} = await load({trigger, browserBinding});
    assert.deepEqual(record.browserBinding, browserBinding);
    assert.equal(resolved, 0);
  }
  for (const resolve of [async () => ({...work, profileId: 'Other', windowId: 3}), async () => { throw new Error('No window'); }]) {
    const {record, error} = await load({trigger, browserBinding: work}, resolve);
    assert.deepEqual(record.browserBinding, work);
    assert.equal(error?.stopped, true);
  }
});

test('scoped schedules and restored chats use only a matching Space, keeping explicitly targeted CLI projects intact', async () => {
  const route = {profileId: 'shared', spaceId: 'office', browserMode: 'default'};
  const stale = {...route, windowId: 8, anchorTargetId: 'stale'};
  const current = {windowId: 7, anchorTargetId: 'new'};
  const calls = [];
  const resolveSpace = async (...args) => { calls.push(args); return current; };
  const restore = (chat, resolve = resolveSpace) => load(chat, undefined, undefined, resolve);
  const routine = await restore({trigger: {type: 'routine'}, browserBinding: route});
  const restored = await restore({trigger: {type: 'user'}, browserBinding: stale});
  assert.deepEqual(routine.record.browserBinding, {...route, ...current});
  assert.deepEqual(restored.record.browserBinding, {...route, ...current});
  assert.deepEqual((await restore({...CLI, browserBinding: stale})).record.browserBinding, stale);
  assert.deepEqual(calls, [[0, 'shared', 'office', undefined], [0, 'shared', 'office', 8]]);
  const closed = await restore({browserBinding: stale}, async () => undefined);
  assert.deepEqual(closed.record.browserBinding, route);
  assert.equal(closed.resolved, 0, 'no profile-only fallback when another Space is focused');
});

test('a browser window resolved asynchronously cannot replace a newer binding', async () => {
  const work = {profileId: 'Work', browserMode: 'default'};
  const {record} = await load({trigger: {type: 'routine'}, browserBinding: work}, async (_accountId, _profileId, current) => {
    current.browserBinding = {...work, windowId: 42};
    return {...work, windowId: 7};
  });
  assert.deepEqual(record.browserBinding, {...work, windowId: 42});
});

// Aux's difference (5b, a stale window): window ids change on every launch.
test('a default binding from an earlier launch is bound to its profile\'s current window, its old tab anchor dropped', async () => {
  const {record, asked, error} = await load({...CLI, browserBinding: {profileId: 'Work', browserMode: 'default', windowId: 673479820, anchorTargetId: 'old'}},
    async (_accountId, profileId) => ({profileId, browserMode: 'default', windowId: 12}), async (_accountId, profileId, windowId) => !(profileId === 'Work' && windowId === 673479820));
  assert.deepEqual(record.browserBinding, {profileId: 'Work', browserMode: 'default', windowId: 12});
  assert.deepEqual(asked, ['Work']);
  assert.equal(error?.stopped, true);
});

test('an open window, a browser that can\'t say, and an incognito binding are kept as they are', async () => {
  for (const [binding, open] of [[{profileId: 'Work', browserMode: 'default', windowId: 3}, true], [{profileId: 'Work', browserMode: 'default', windowId: 3}, undefined],
    [{profileId: 'Work', browserMode: 'incognito', windowId: 3}, false]]) {
    const {record, resolved} = await load({...CLI, browserBinding: binding}, undefined, async () => open);
    assert.deepEqual(record.browserBinding, binding);
    assert.equal(resolved, 0);
  }
});

test('a gone window never moves the binding to another profile', async () => {
  const binding = {profileId: 'Work', browserMode: 'default', windowId: 3};
  const {record} = await load({...CLI, browserBinding: binding}, async () => ({profileId: 'Default', browserMode: 'default', windowId: 9}), async () => false);
  assert.deepEqual(record.browserBinding, binding);
});

test('a gone window with no window to take its place fails the load with the binding\'s plain error, and nothing is written', async () => {
  const binding = {profileId: 'Work', browserMode: 'default', windowId: 3};
  const refusal = Object.assign(new Error('No browser window is open for account u0 ("Work"). Open a window in that Aux profile and retry, or pick another account with --account.'), {code: 'no-normal-window'});
  const {record, error} = await load({...CLI, browserBinding: binding}, async () => { throw refusal; }, async () => false);
  assert.equal(error, refusal);
  assert.deepEqual(record.browserBinding, binding);
});

const HOME_CHAT = {id: 'guK1PkXmI4FfiDW9', projectId: null, parentId: null, branchedFrom: null, title: 'Aux', trigger: {type: 'user', source: 'sidepanel'},
  triggerIdempotencyKey: null, routineId: null, channelRouteKey: null, status: 'idle', harnessId: 'v1',
  model: {provider: 'claude-code', modelId: 'claude-sonnet-5', thinkingLevel: 'medium', fastMode: false}, permissionMode: 'guard',
  contextWindow: {usedTokens: 68458, totalTokens: 200000}, queuedMessages: [], steeringMessages: [], suspension: null, activeTabTargetId: null,
  browserBinding: {profileId: '4a75a5ce-0920-4826-a1f4-1fef8aa1b6a4', browserMode: 'default', windowId: 673479820, anchorTargetId: 'B5024A424D4F16F99F1B03F43C3E46D8'},
  incognito: false, ephemeral: false, readAt: new Date(1794691259000), archivedAt: null, pinnedAt: null, createdAt: new Date(1793377868000), updatedAt: new Date(1794723020000)};

test('his home chat, as stored, is bound to its profile\'s current window after a relaunch; it is not a CLI chat', async () => {
  assert.equal(isCliSession(HOME_CHAT), false);
  const asked = [];
  const {record, error} = await load(structuredClone(HOME_CHAT), async (_accountId, profileId) => ({profileId, browserMode: 'default', windowId: 673558319, anchorTargetId: 'NEW'}),
    async (accountId, profileId, windowId) => (asked.push([accountId, profileId, windowId]), false));
  assert.deepEqual(asked, [[0, '4a75a5ce-0920-4826-a1f4-1fef8aa1b6a4', 673479820]]);
  assert.deepEqual(record.browserBinding, {profileId: '4a75a5ce-0920-4826-a1f4-1fef8aa1b6a4', browserMode: 'default', windowId: 673558319, anchorTargetId: 'NEW'});
  assert.equal(error?.stopped, true);
});

test('a chat that is not the CLI\'s loads with its binding kept when no window can take its place; an incognito chat is never checked', async () => {
  const binding = {profileId: 'Work', browserMode: 'default', windowId: 3};
  const failed = await load({trigger: {type: 'user', source: 'sidepanel'}, browserBinding: binding}, async () => { throw new Error('No browser window is open'); }, async () => false);
  assert.deepEqual(failed.record.browserBinding, binding);
  assert.equal(failed.error?.stopped, true, 'the load went on');
  const hidden = await load({trigger: {type: 'user', source: 'sidepanel'}, incognito: true, browserBinding: binding}, undefined, async () => false);
  assert.deepEqual(hidden.record.browserBinding, binding);
  assert.equal(hidden.resolved, 0);
});

// The window check itself (browser/cli-binding.ts profileWindowOpen), against a stand-in bridge.
const {profileWindowOpen} = await import('../src/browser/cli-binding.ts');
function bridge({connected = ['Default'], reply = async () => [{id: 5, type: 'normal'}, {id: 6, type: 'popup'}]} = {}) {
  const sent = [];
  return {sent, listConnectedProfiles: (_accountId, mode) => (mode === 'default' ? connected.map(profileId => ({profileId})) : []),
    runCommand: async (command, route) => (sent.push({command, route}), reply())};
}

test('the window check asks the profile\'s own extension, and only a normal window counts', async () => {
  const live = bridge();
  assert.equal(await profileWindowOpen(live)(0, 'Default', 5), true);
  assert.equal(await profileWindowOpen(live)(0, 'Default', 6), false, 'a popup with that id is not the chat\'s window');
  assert.equal(await profileWindowOpen(live)(0, 'Default', 673479820), false);
  assert.deepEqual(live.sent[0], {command: {method: 'Aux.callExtensionMV3Api', params: {method: 'chrome.windows.getAll', args: [{}]}},
    route: {accountId: 0, profileId: 'Default', browserMode: 'default', timeoutMs: 3000}});
});

test('a Space whose profile is not loaded is not waited for, and a failed or odd answer can\'t say', async () => {
  const notLoaded = bridge({connected: ['Default']});
  assert.equal(await profileWindowOpen(notLoaded)(0, '8d1c12a4-4d33-49aa-8539-c5750966a1b7', 5), undefined);
  assert.equal(notLoaded.sent.length, 0, 'nothing sent to a profile that isn\'t connected');
  assert.equal(await profileWindowOpen(bridge({reply: async () => { throw new Error('extension request timeout: 3000'); }}))(0, 'Default', 5), undefined);
  assert.equal(await profileWindowOpen(bridge({reply: async () => ({windows: []})}))(0, 'Default', 5), undefined);
});

// A channel chat for unpaired senders has no tools of Aux's; a local agent CLI would bring its own, past Aux's gate.
test('a chat that only answers does not load on a local agent CLI\'s model, whoever chose it, and its toolset is let go', async () => {
  const {UNPAIRED_CLI_MODEL} = await import('../src/engine/server.ts');
  const load = async (api, answersOnly) => {
    const record = {id: 'c1', model: {provider: 'claude-code', modelId: 'sonnet'}, trigger: {type: 'channel', unpaired: answersOnly}, systemPrompt: 'You are Aux.'};
    let disposed = 0;
    const server = createAgentServer({
      store: {get: () => record, update: (_account, _id, fields) => Object.assign(record, fields), appendMessage() {}, listAllMessageRows: async () => []},
      buildPrompt: async () => 'You are Aux.', whyUnavailable: () => 'unavailable', defaultSelection: () => record.model, stream: () => () => { throw new Error('no call is made'); },
      resolveModel: async () => ({model: {id: 'sonnet', provider: 'claude-code', api, contextWindow: 200_000, maxTokens: 8000, input: ['text'], reasoning: false}, apiKey: ''}),
      toolset: () => ({tools: [], answersOnly, permit: () => ({verdict: 'deny'}), remember() {}, dispose: async () => void disposed++, bind() {}, fitResult: (_message, _tool, _id, result) => result}),
    });
    return {error: await server.prewarm(0, 'c1').then(() => undefined, failure => failure), disposed};
  };
  const refused = await load('aux-provider-cli', true);
  assert.deepEqual([refused.error?.message, refused.disposed], [UNPAIRED_CLI_MODEL, 1]);
  assert.equal((await load('aux-provider-cli', false)).error, undefined, 'a paired principal\'s chat runs on the CLI as before');
  assert.equal((await load('openai-completions', true)).error, undefined, 'and an unpaired sender\'s on any other model');
});
