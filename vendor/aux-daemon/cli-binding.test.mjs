import assert from 'node:assert/strict';
import test from 'node:test';
import {create} from './namespaces/sessions.mjs';

// The router's own procedure builder, reduced to the handler: input(schema).mutation(fn) is fn.
const procedure = new Proxy({}, {get: () => () => new Proxy({}, {get: (_, kind) => kind === 'mutation' || kind === 'query' ? fn => fn : () => procedure})});
// Any schema the router builds: every call and property returns the same chain.
const schema = new Proxy(function () {}, {get: () => schema, apply: () => schema});

function router() {
  const resolved = [], created = [];
  // What this test defines; anything else the router reads while it is built is a schema.
  const sessions = new Proxy({
    isCliSession: input => input.trigger?.source === 'cli',
    resolveCliBrowserBinding: async (accountId, profileId) => {
      resolved.push(profileId);
      return {profileId: profileId ?? 'only', browserMode: 'default', windowId: 7, anchorTargetId: 'tab-1'};
    },
    createSession: async (accountId, input) => { created.push(input); return {id: 's1', ...input}; },
    GlobalAgentSessionServer: {prewarm: async () => {}},
  }, {get: (defined, name) => name in defined ? defined[name] : schema});
  const routes = create({accountProcedure: procedure, z: schema, TRPCError: Error, sessions});
  return {createChat: input => routes.create({ctx: {accountId: 0}, input}), resolved, created};
}

const cli = {trigger: {type: 'user', source: 'cli'}};

test('a CLI chat that names its profile is bound to that profile, so several open profiles are no obstacle', async () => {
  const {createChat, resolved, created} = router();
  await createChat({...cli, browserBinding: {profileId: 'space-profile'}});
  assert.deepEqual(resolved, ['space-profile']);
  assert.equal(created[0].browserBinding.windowId, 7);
  assert.equal(created[0].activeTabTargetId, 'tab-1');
});

test('a CLI chat with no profile named is still bound the way the daemon chooses', async () => {
  const {createChat, resolved} = router();
  await createChat({...cli});
  assert.deepEqual(resolved, [undefined]);
});

test('a binding already resolved to a window is kept as it is', async () => {
  const {createChat, resolved, created} = router();
  const binding = {profileId: 'p', browserMode: 'default', windowId: 3};
  await createChat({...cli, browserBinding: binding});
  assert.deepEqual(resolved, []);
  assert.deepEqual(created[0].browserBinding, binding);
});

test('a profile that refuses browser tasks because its Aux sign-in is paused is named as that, not as a window lookup that failed', async () => {
  const {create: createBinding} = await import('./bridge/binding.mjs');
  class CliBrowserBindingError extends Error { constructor(reason, message) { super(message ?? reason); this.reason = reason; } }
  const binding = refusal => createBinding({logger: {info() {}, warn() {}}, bridge: {
    CliBrowserBindingError, BRIDGE_CONNECTION_REPLACED_MESSAGE: 'replaced by newer connection', RESOLVE_BINDING_UNSUPPORTED_MESSAGE: 'Unsupported command: Aux.resolveBindingWindow',
    AccountRegistry: {getAccount: () => ({email: 'person@example.com'}), getAll: () => ({profileAccountBindings: {home: {profileId: 'home', accountId: 0, profileIndex: 0}}})},
    globalExtensionBridge: {listConnectedProfiles: () => [{profileId: 'home'}], sendCommandToExtension: async () => { throw Error(refusal); }},
  }});
  const paused = await binding('Aux sign-in is paused for this Space, so browser tasks are off. Sign in again in Settings › Account. [checks=111011]').resolveCliBrowserBinding(0).catch(error => error);
  assert.equal(paused.reason, 'sign-in-paused');
  assert.match(paused.message, /^Aux sign-in is paused for account u0 — pers\*\*\*@example\.com \("Profile 0"\).*Settings › Account/);
  // The same refusal from a worker that words it the old way, and another check failing.
  assert.equal((await binding('The native browser profile binding changed. [checks=111011]').resolveCliBrowserBinding(0).catch(error => error)).reason, 'sign-in-paused');
  assert.equal((await binding('The native browser profile binding changed. [checks=101111]').resolveCliBrowserBinding(0).catch(error => error)).reason, 'binding-command-failed');
});

test('with several data groups open and none named, the account\'s main one is chosen, and a stray pair still asks', async () => {
  const {create: createBinding} = await import('./bridge/binding.mjs');
  class CliBrowserBindingError extends Error { constructor(reason, message) { super(message ?? reason); this.reason = reason; } }
  const asked = [];
  const binding = groups => createBinding({logger: {info() {}, warn() {}}, bridge: {
    CliBrowserBindingError, BRIDGE_CONNECTION_REPLACED_MESSAGE: 'replaced by newer connection', RESOLVE_BINDING_UNSUPPORTED_MESSAGE: 'Unsupported command: Aux.resolveBindingWindow',
    AccountRegistry: {getAccount: () => ({email: 'person@example.com'}), getAll: () => ({profileAccountBindings: groups})},
    globalExtensionBridge: {listConnectedProfiles: () => Object.keys(groups).map(profileId => ({profileId})), sendCommandToExtension: async (_command, route) => {
      asked.push(route.profileId);
      throw Error('extension disconnected');
    }},
  }});
  const two = {main: {profileId: 'main', accountId: 0, profileIndex: 0}, work: {profileId: 'work', accountId: 0, profileIndex: 1}};
  assert.equal((await binding(two).resolveCliBrowserBinding(0).catch(error => error)).reason, 'bridge-unreachable');
  assert.deepEqual(asked, ['main']);
  const stray = await binding({a: {profileId: 'a', accountId: 0, profileIndex: 1}, b: {profileId: 'b', accountId: 0, profileIndex: 2}}).resolveCliBrowserBinding(0).catch(error => error);
  assert.equal(stray.reason, 'multiple-profiles');
  assert.match(stray.message, /'aux list' shows this Mac's profile ids/);
});
