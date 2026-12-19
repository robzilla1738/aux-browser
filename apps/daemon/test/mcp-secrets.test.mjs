import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createMcpSecrets, mcpOAuthProviderClass} from '../src/mcp/oauth.ts';
import {assertSecureKey, MAX_SECURE_VALUE, SECURE_STORE_FAILED} from '../src/secure-families.ts';

const remote = {enabled: true, transport: 'streamable-http', url: 'https://mcp.example/mcp', auth: {type: 'auto'}};
const token = value => ({access_token: value, token_type: 'bearer'});
function fixture() {
  const values = new Map(), calls = [], fault = {save: undefined, clear: undefined};
  const secrets = createMcpSecrets({
    read(key) {assertSecureKey(key); return values.get(key);},
    save(key, value) {
      assertSecureKey(key); calls.push(['save', key]);
      if (fault.save?.test(key)) throw Error('controlled save failure');
      if (Buffer.byteLength(value) > MAX_SECURE_VALUE) throw Error(SECURE_STORE_FAILED);
      values.set(key, value);
    },
    clear(key) {
      assertSecureKey(key); calls.push(['clear', key]);
      if (fault.clear?.test(key)) throw Error('controlled clear failure');
      values.delete(key);
    },
  });
  const Provider = mcpOAuthProviderClass(secrets, () => 'http://127.0.0.1:21520/mcp/oauth/callback');
  return {values, calls, fault, secrets, provider: (accountId, serverName) => new Provider({accountId, serverName, settings: remote})};
}

test('existing credentials and indexes retain their bytes while wide names use a separate account-scoped family', () => {
  const {values, provider, secrets} = fixture(), legacy = JSON.stringify({tokens: token('existing-fixture'), identity: 'https://mcp.example/mcp|'});
  values.set('mcp:7:docs', legacy); values.set('mcp:index:7', '["docs"]');
  assert.equal(provider(7, 'docs').tokens().access_token, 'existing-fixture');
  const name = 'A project documentation server with a long name';
  const wide = provider(7, name); wide.saveTokens(token('wide-fixture'));
  provider(8, name).saveTokens(token('another-account'));
  assert.equal(values.get('mcp:7:docs'), legacy);
  assert.equal(values.get('mcp:index:7'), '["docs"]');
  const [digest] = JSON.parse(values.get('mcp:v2:index:7'));
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(values.has(`mcp:7:${name}`), false);
  secrets.clear(7, name);
  assert.equal(values.has(`mcp:v2:7:${digest}`), false);
  assert.equal(values.has('mcp:v2:index:7'), false);
  assert.equal(provider(7, 'docs').tokens().access_token, 'existing-fixture');
  assert.equal(provider(8, name).tokens().access_token, 'another-account');
  assert.throws(() => wide.saveTokens(token('late')), /credential changed/);
});

test('long, Unicode, colon and distinct lone-surrogate names never truncate or alias', () => {
  const {values, provider} = fixture();
  const names = ['x'.repeat(33), 'x'.repeat(33) + 'a', 'x'.repeat(33) + 'b', '文档.example', '\ud800', '\ud801', 'a:b', 'x'.repeat(100_000)];
  names.forEach((name, i) => provider(0, name).saveTokens(token(`fixture-${i}`)));
  names.forEach((name, i) => assert.equal(provider(0, name).tokens().access_token, `fixture-${i}`));
  const index = JSON.parse(values.get('mcp:v2:index:0'));
  assert.equal(index.length, names.length);
  assert.equal(new Set(index).size, names.length);
  assert.ok(index.every(part => /^[0-9a-f]{64}$/.test(part)));
  assert.ok(Buffer.byteLength(values.get('mcp:v2:index:0')) < 1024);
});

test('stored OAuth values accept only declared fields, including names inherited from Object', () => {
  const {values, provider} = fixture();
  for (const field of ['constructor', 'toString', '__proto__']) {
    values.set('mcp:0:docs', JSON.stringify({[field]: 'fixture'}));
    assert.throws(() => provider(0, 'docs').tokens(), /Stored OAuth credential.*invalid/);
  }
});

test('an index write failure stores no credential; a later state failure leaves an indexed, removable entry', () => {
  const {values, calls, fault, provider, secrets} = fixture(), wide = provider(0, 'x'.repeat(33));
  fault.save = /^mcp:v2:index:0$/;
  assert.throws(() => wide.saveTokens(token('fixture')), /controlled save failure/);
  assert.equal(values.size, 0);
  fault.save = /^mcp:v2:0:/;
  assert.throws(() => wide.saveTokens(token('fixture')), /controlled save failure/);
  const [part] = JSON.parse(values.get('mcp:v2:index:0'));
  assert.equal(values.has(`mcp:v2:0:${part}`), false);
  assert.equal(calls.findIndex(([, key]) => key === 'mcp:v2:index:0') < calls.findIndex(([, key]) => key === `mcp:v2:0:${part}`), true);
  fault.save = undefined;
  wide.saveTokens(token('retried'));
  assert.equal(wide.tokens().access_token, 'retried');
  secrets.clearAccount(0);
  assert.equal(values.size, 0);
});

test('an account clear invalidates unsaved flows and keeps both indexes until failed native clears can retry', () => {
  const {values, fault, provider, secrets} = fixture();
  const old = provider(0, 'docs'), wide = provider(0, 'x'.repeat(33)), pending = provider(0, 'never-saved-but-long-server-name-12345');
  old.saveTokens(token('old')); wide.saveTokens(token('wide'));
  provider(1, 'x'.repeat(33)).saveTokens(token('unrelated'));
  fault.clear = /^mcp:v2:0:/;
  assert.throws(() => secrets.clearAccount(0), /controlled clear failure/);
  assert.ok(values.has('mcp:index:0') && values.has('mcp:v2:index:0'));
  for (const flow of [old, wide, pending]) assert.throws(() => flow.saveTokens(token('late')), /credential changed/);
  fault.clear = undefined; secrets.clearAccount(0);
  assert.equal([...values.keys()].some(key => key.startsWith('mcp:0:') || key.startsWith('mcp:v2:0:') || key === 'mcp:index:0' || key === 'mcp:v2:index:0'), false);
  assert.equal(provider(1, 'x'.repeat(33)).tokens().access_token, 'unrelated');
});

test('a full index refuses the write before a credential is saved', () => {
  const {values, calls, provider} = fixture();
  const index = JSON.stringify(Array.from({length: 244}, (_, i) => i.toString(16).padStart(64, '0')));
  assert.ok(Buffer.byteLength(index) <= MAX_SECURE_VALUE);
  values.set('mcp:v2:index:0', index);
  assert.throws(() => provider(0, 'another-long-server-name-that-needs-a-digest').saveTokens(token('fixture')), {message: SECURE_STORE_FAILED});
  assert.equal(values.size, 1); assert.equal(values.get('mcp:v2:index:0'), index);
  assert.equal(calls.length, 0);
});

test('a known legacy credential left without an index by an older failed save is cleared after being read', () => {
  const {values, secrets} = fixture();
  values.set('mcp:0:orphan', JSON.stringify({tokens: token('known-fixture')}));
  assert.equal(secrets.read(0, 'orphan', 'https://mcp.example/mcp|').tokens.access_token, 'known-fixture');
  secrets.clearAccount(0);
  assert.equal(values.size, 0);
});

test('a malformed index never becomes an arbitrary clear key and still invalidates a known pending flow', () => {
  for (const invalid of [JSON.stringify(['1:foreign-key']), 'private-fixture-not-json']) {
    const {values, calls, provider, secrets} = fixture(), pending = provider(0, 'a-pending-long-server-name-123456789');
    values.set('mcp:v2:index:0', invalid);
    values.set('mcp:1:docs', JSON.stringify({tokens: token('unrelated')}));
    assert.throws(() => secrets.clearAccount(0), {message: 'The stored MCP credential index is invalid.'});
    assert.equal(calls.length, 0);
    assert.ok(values.has('mcp:1:docs'));
    assert.throws(() => pending.saveTokens(token('late')), /credential changed/);
  }
});

test('McpSecrets and MCP namespace forget replaced or deleted secret references', async () => {
  const values = new Map(), forgotten = [];
  const secrets = createMcpSecrets({
    read: key => values.get(key),
    save: (key, value) => values.set(key, value),
    clear: key => values.delete(key),
  }, undefined, value => forgotten.push(value));
  secrets.setClientSecret(0, 'docs', remote, 'op://Dev/Mcp1/secret');
  secrets.setClientSecret(0, 'docs', remote, 'op://Dev/Mcp2/secret');
  assert.deepEqual(forgotten, ['op://Dev/Mcp1/secret']);
  secrets.clear(0, 'docs');
  assert.deepEqual(forgotten, ['op://Dev/Mcp1/secret', 'op://Dev/Mcp2/secret']);
  secrets.setClientSecret(0, 'other', remote, 'op://Dev/Mcp3/secret');
  secrets.clearAccount(0);
  assert.deepEqual(forgotten, ['op://Dev/Mcp1/secret', 'op://Dev/Mcp2/secret', 'op://Dev/Mcp3/secret']);

  const {create} = await import('../../../vendor/aux-daemon/namespaces/mcp.mjs');
  const mcpForgotten = [];
  let state = {mcp: {servers: {
    files: {enabled: false, transport: 'stdio', command: 'x', args: [], env: {KEY: 'op://Dev/Env1/secret', KEEP: 'op://Dev/Keep/secret'}},
  }, inventories: {}}};
  const store = {
    get: () => state.mcp,
    getAll: () => state,
    setAsync: async (_key, update) => { state = {mcp: update(structuredClone(state.mcp))}; return {settings: state}; },
  };
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const z = new Proxy(() => z, {get: () => () => z});
  const routes = create({accountProcedure: procedure, mcp: {
    settings: () => store, isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    serverNameSchema: z, serverSettingsSchema: z, serverInput: z,
    disconnectMcpServer: async () => {}, forgetMcpConnectionStatus: () => {},
    forgetSecret: value => mcpForgotten.push(value),
  }});
  await routes.saveServer({ctx: {accountId: 0}, input: {
    name: 'files',
    server: {enabled: false, transport: 'stdio', command: 'x', args: [], env: {KEY: 'op://Dev/Env2/secret', KEEP: 'op://Dev/Keep/secret'}},
  }});
  assert.deepEqual(mcpForgotten, ['op://Dev/Env1/secret'], 'saveServer forgets only replaced references');
  await routes.deleteServer({ctx: {accountId: 0}, input: {name: 'files'}});
  assert.deepEqual(mcpForgotten.sort(), ['op://Dev/Env1/secret', 'op://Dev/Env2/secret', 'op://Dev/Keep/secret']);
});
