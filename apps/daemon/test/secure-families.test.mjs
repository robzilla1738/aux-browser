import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {allowedSecureKey, SECURE_STORE_FAILED} = await import(new URL('../src/secure-families.ts', import.meta.url).href);
const {createMcpSecrets} = await import(new URL('../src/mcp/oauth.ts', import.meta.url).href), {fileSecureStore} = await import(new URL('../src/secure-store.ts', import.meta.url).href);
const {channelSecretKey} = await import(new URL('../src/channels/secrets.ts', import.meta.url).href);
const {syncKeyItem} = await import(new URL('../src/auth/sync-key.ts', import.meta.url).href);
const {sessionItem} = await import(new URL('../src/data/accounts.ts', import.meta.url).href);

test('the families, exactly', () => {
  const uuid = randomUUID();
  for (const key of ['aux.csk_0', 'aux.csk_12', 'aux.csk_9007199254740991', 'aux.credentials_0', 'aux.models_3', 'mcp:0:docs', 'mcp:7:a-B_9', `mcp:0:${'x'.repeat(32)}`, 'mcp:index:0',
    'mcp:v2:index:0', `mcp:v2:7:${'a'.repeat(64)}`, `mcp:v2:9007199254740991:${'0'.repeat(64)}`,
    `aux.channel.v1.u0.${uuid}.slack.bot`, `aux.channel.v1.u2.${uuid}.slack.app`, `aux.channel.v1.u0.${uuid}.telegram.bot`, `aux.channel.v1.u0.${uuid}.discord.bot`,
    'aux.remote.v1.identity', 'aux.remote.v1.devices_0', 'aux.remote.v1.devices_9007199254740991', 'aux.session.v1_0', 'aux.session.v1_9007199254740991']) assert.ok(allowedSecureKey(key), key);
  for (const key of ['', 'aux.own.csk:0', 'aux.csk_', 'aux.csk_01', 'aux.csk_9007199254740992', 'aux.csk_-1', 'aux.credentials_x', 'aux.models_0 ', `aux.external-pwm.v1.${uuid}.${randomUUID()}`,
    'mcp:0', 'mcp:0:', 'mcp:0:a.b', `mcp:0:${'x'.repeat(33)}`, 'mcp:01:x', 'mcp:index:x', 'mcp:0:x:y', 'MCP:0:x', 'mcp:index:0:', `aux.channel.v1.u0.${uuid.toUpperCase()}.slack.bot`,
    'mcp:v2:index:01', 'mcp:v2:index:x', `mcp:v2:01:${'a'.repeat(64)}`, `mcp:v2:0:${'A'.repeat(64)}`, `mcp:v2:0:${'a'.repeat(63)}`, `mcp:v2:0:${'a'.repeat(65)}`, `mcp:v3:0:${'a'.repeat(64)}`,
    `aux.channel.v1.u0.${uuid}.telegram.app`, `aux.channel.v1.u0.${uuid}.irc.bot`, `aux.channel.v1.0.${uuid}.slack.bot`, `aux.channel.v1.u0.${uuid}.slack.bot.x`, 'aux.csk_0é', `mcp:0:${'x'.repeat(600)}`,
    'aux.remote.v1.devices_', 'aux.remote.v1.devices_01', 'aux.remote.v1.devices_9007199254740992', 'aux.remote.v2.identity', 'aux.session.v1_', 'aux.session.v1_01', 'aux.session.v2_0', 'aux.session_0']) {
    assert.equal(allowedSecureKey(key), false, key);
  }
});

test('the stand-in file store refuses as the native does: a key outside the families, a value over 16,384 bytes', () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-secure-')), store = fileSecureStore(path.join(folder, 'secure-store.json'));
  try {
    for (const work of [() => store.read('aux.own.csk:0'), () => store.save('aux.own.csk:0', '{}'), () => store.clear('aux.own.csk:0'), () => store.save('mcp:0:x', 'x'.repeat(16_385))]) {
      assert.throws(work, {message: SECURE_STORE_FAILED});
    }
    store.save('mcp:0:x', 'x'.repeat(16_384));
    assert.equal(store.read('mcp:0:x').length, 16_384);
    assert.equal(store.read('mcp:index:0'), undefined, 'a missing item reads as none');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('each caller in src names a key of its family', () => {
  assert.ok(allowedSecureKey(syncKeyItem(0)) && allowedSecureKey(syncKeyItem(41)));
  // MCP OAuth: the server's value and the index.
  const keys = [], recording = {read: key => (keys.push(key), undefined), save: key => void keys.push(key), clear: key => void keys.push(key)};
  const secrets = createMcpSecrets(recording);
  secrets.read(0, 'docs', '');
  secrets.clear(0, 'docs');
  assert.ok(keys.length && keys.every(allowedSecureKey), keys.join(' '));
  assert.ok(keys.includes('mcp:index:0'));
  // Channel secrets, with a connection id as the channel runtime makes one.
  for (const [platform, kind] of [['slack', 'bot'], ['slack', 'app'], ['telegram', 'bot'], ['discord', 'bot']]) assert.ok(allowedSecureKey(channelSecretKey(0, randomUUID(), platform, kind)));
  // An account's session (data/accounts.ts).
  assert.ok(allowedSecureKey(sessionItem(0)) && allowedSecureKey(sessionItem(41)));
  // Provider keys: models.ts names `aux.${item}_${accountId}` for credentials and models.
  for (const item of ['credentials', 'models']) assert.ok(allowedSecureKey(`aux.${item}_0`));
});

test('long MCP names can start OAuth through the versioned family; raw legacy keys stay restricted', async () => {
  const mcp = await import(new URL('../src/mcp/mcp.ts', import.meta.url).href);
  mcp.configureMcpHost({authProvider: () => ({})});
  const remote = {enabled: true, transport: 'streamable-http', url: 'https://mcp.example/mcp', auth: {type: 'auto'}};
  assert.ok(await mcp.createTransport('x'.repeat(33), remote, 0));
  assert.ok(await mcp.createTransport('docs', remote, 0), 'a name the store holds connects');
  assert.ok(await mcp.createTransport('x'.repeat(33), {...remote, auth: {type: 'none'}}, 0), 'a server that doesn\'t sign in keeps any name');
  const cleared = [];
  createMcpSecrets({read: () => undefined, save() {}, clear: key => void cleared.push(key)}).clear(0, 'x'.repeat(33));
  assert.match(cleared[0], /^mcp:v2:0:[0-9a-f]{64}$/);
  assert.equal(cleared[1], 'mcp:v2:index:0');
});
