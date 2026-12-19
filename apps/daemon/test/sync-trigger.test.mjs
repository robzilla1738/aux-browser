// Sync now (sync-controls contract; agent-sync-categories): refused while paused here or on the account; a paused category
// makes no request of its own (Memory: no Projects; Settings: no routine settings or devices); the agent pass, the chats'
// discovery and the organization pass in that order, a waiting chat or organization work refusing the request.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createTrigger, SYNC_PAUSED, SYNC_PAUSED_REMOTE, ORGANIZATION_WAITING, REGISTER_DEVICE} = await import(new URL('../src/sync/trigger.ts', import.meta.url).href);

function harness(options = {}) {
  const world = {enabled: true, remote: {sync: true}, flags: {}, registered: true, organization: {status: 'synced', error: null, pending: {}}, chats: async () => {}, ...options};
  const calls = [];
  const trigger = createTrigger({
    isSyncEnabled: () => world.enabled, flags: () => world.flags,
    get: async (_accountId, route) => (calls.push(route), route === '/users/settings' ? world.remote : route === '/auth/devices' ? {devices: [{ikSigKeyFingerprint: 'sha256:x'}]} : {}),
    head: async () => void calls.push('head'), registered: () => world.registered,
    agentPass: async () => void calls.push('agent'), discoverChats: async () => (calls.push('chats'), world.chats()),
    organization: {trigger: async () => void calls.push('organization'), status: () => world.organization},
  });
  return {trigger, world, calls};
}

test('paused here or on the account: refused before anything else', async () => {
  const off = harness({enabled: false});
  await assert.rejects(off.trigger(0), {message: SYNC_PAUSED});
  assert.deepEqual(off.calls, []);
  const remote = harness({remote: {sync: false}});
  await assert.rejects(remote.trigger(0), {message: SYNC_PAUSED_REMOTE});
  assert.deepEqual(remote.calls, ['/users/settings']);
});

test('every category on: the reads, the heads, then the agent pass, the chats and the organization pass', async () => {
  const h = harness();
  await h.trigger(0);
  assert.deepEqual(h.calls, ['/users/settings', '/projects?format=sealed', '/users/settings', '/auth/devices', 'head', 'head', 'agent', 'chats', 'organization']);
  const unregistered = harness({registered: false});
  await assert.rejects(unregistered.trigger(0), {message: REGISTER_DEVICE});
});

test('paused Memory and Settings make no Projects or routine requests', async () => {
  const h = harness({flags: {syncMemory: false, syncSettings: false}, registered: false});
  await h.trigger(0);
  assert.deepEqual(h.calls, ['/users/settings', 'head', 'head', 'agent', 'chats', 'organization']);
});

test('a waiting chat, organization work waiting or an organization error refuses the request', async () => {
  await assert.rejects(harness({chats: async () => { throw Error('Some chats are still waiting to restore.'); }}).trigger(0), /still waiting/);
  await assert.rejects(harness({organization: {status: 'pending', error: null, pending: {'spaces:native-inbox': {count: 1}}}}).trigger(0), {message: ORGANIZATION_WAITING});
  await assert.rejects(harness({organization: {status: 'error', error: 'quota', pending: {}}}).trigger(0), {message: 'quota'});
});
