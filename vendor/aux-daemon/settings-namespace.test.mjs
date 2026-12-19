// settings.set and settings.patch: a patch is merged with what is stored when the write runs, so a page's stale copy
// never undoes the daemon's own writes or turns sync off; only a patch naming `sync` reaches the service; every reply
// hides MCP secrets, the pause-sync one included (CORE-1).
import assert from 'node:assert/strict';
import test from 'node:test';
import {z} from './own-layer/packages/zod.mjs';
import {create} from './namespaces/settings.mjs';

const MCP = {servers: {
  files: {enabled: true, transport: 'stdio', command: 'x', args: [], env: {TOKEN: 'secret-env'}},
  docs: {enabled: true, transport: 'streamable-http', url: 'https://mcp.example', auth: {type: 'headers', headers: {Authorization: 'secret-header'}}},
}};

function harness(stored) {
  let data = structuredClone(stored);
  const remote = [], changed = [];
  const store = {
    get: key => structuredClone(data[key]),
    getAll: () => structuredClone(data),
    // The store's own schema: a sync switch is a boolean.
    check: (key, value) => z.object({experimental: z.object({sync: z.boolean().optional()}).passthrough().optional()}).passthrough().safeParse({...data, [key]: value}),
    setAsync: async (key, update) => {
      data = {...data, [key]: update(structuredClone(data[key]))};
      changed.push(key);
      return {settings: structuredClone(data), warnings: []};
    },
  };
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const routes = create({accountProcedure: procedure, settings: {
    settings: () => store,
    setInputSchema: z.object({key: z.string(), value: z.unknown()}).refine(input => input.key !== 'timezone' || typeof input.value === 'string'),
    putRemoteUserSettings: async (_accountId, partial) => void remote.push(partial),
    isContextAwarenessSupported: () => true, accountHasAllowedPlan: () => true, reconcileContextAwareness: async () => {},
  }});
  const ctx = {accountId: 0, account: {mode: 'cloud', authStatus: 'active', userId: 'u1'}};
  return {routes, ctx, remote, changed, store, written: () => data};
}

test('a patch keeps what was written since the page read: sync stays on and a new grant stays listed', async () => {
  const {routes, ctx, remote, store, written} = harness({experimental: {sync: true, syncPreferencesVersion: 1}, mcp: MCP});
  // Settings read `experimental` here; then sign-in and a Computer Use grant wrote it.
  await store.setAsync('experimental', value => ({...value, computerUseAllowedApps: [{chat: 'c1', bundleId: 'com.apple.Notes', app: 'Notes'}]}));
  await routes.patch({ctx, input: {key: 'experimental', patch: {promptSuggestions: true}}});
  assert.deepEqual(written().experimental, {sync: true, syncPreferencesVersion: 1, promptSuggestions: true, computerUseAllowedApps: [{chat: 'c1', bundleId: 'com.apple.Notes', app: 'Notes'}]});
  assert.deepEqual(remote, [], 'a patch that leaves out sync never reaches the service');
});

test('pausing sync by patch writes here first, tells the service, and its reply hides MCP secrets', async () => {
  const {routes, ctx, remote, changed} = harness({experimental: {sync: true, keepAwakeWhileAgentsWork: false}, mcp: MCP});
  const reply = await routes.patch({ctx, input: {key: 'experimental', patch: {sync: false}}});
  assert.deepEqual([changed, remote], [['experimental'], [{sync: false}]]);
  assert.deepEqual(reply.settings.experimental, {sync: false, keepAwakeWhileAgentsWork: false});
  assert.deepEqual(reply.settings.mcp.servers.files.env, {TOKEN: ''});
  assert.deepEqual(reply.settings.mcp.servers.docs.auth.headers, {Authorization: ''});
  // The whole-value form leaves through the same exit.
  const whole = await routes.set({ctx, input: {key: 'experimental', value: {sync: false}}});
  assert.deepEqual(whole.settings.mcp.servers.files.env, {TOKEN: ''});
});

test('a patch needs an object-valued key and a valid result, and is refused before anything is sent', async () => {
  const {routes, ctx, remote, changed} = harness({timezone: 'America/Chicago', customModels: [], experimental: {}});
  await assert.rejects(routes.patch({ctx, input: {key: 'timezone', patch: {zone: 'UTC'}}}), {code: 'BAD_REQUEST'});
  await assert.rejects(routes.patch({ctx, input: {key: 'customModels', patch: {0: {}}}}), {code: 'BAD_REQUEST'});
  // The input schema leaves experimental open; the store's schema still refuses a sync that is not a boolean, before the service hears of it.
  await assert.rejects(routes.patch({ctx, input: {key: 'experimental', patch: {sync: 'yes'}}}), {code: 'BAD_REQUEST'});
  await assert.rejects(routes.set({ctx, input: {key: 'experimental', value: {sync: 'yes'}}}), {code: 'BAD_REQUEST'});
  assert.deepEqual([changed, remote], [[], []]);
});
