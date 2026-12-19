import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const {accounts} = server.running.daemon.data;
after(() => server.close());
const put = (file, text = 'x') => { mkdirSync(path.dirname(file), {recursive: true}); writeFileSync(file, text); };
const SLACK = 'aaaa1111-0000-4000-8000-000000000001', TELEGRAM = 'aaaa1111-0000-4000-8000-000000000002';
const keysOf = id => [`aux.credentials_${id}`, `aux.models_${id}`, `aux.remote.v1.devices_${id}`, `aux.session.v1_${id}`,
  `aux.channel.v1.u${id}.${SLACK}.slack.bot`, `aux.channel.v1.u${id}.${SLACK}.slack.app`, `aux.channel.v1.u${id}.${TELEGRAM}.telegram.bot`, `mcp:${id}:sample`, `mcp:index:${id}`];
function credentials(daemon, id, live) {
  const state = daemon.data.stateSqlite(id);
  const add = state.prepare('INSERT INTO channel_connections (id, platform, display_name, enabled) VALUES (?, ?, ?, 0)');
  add.run(SLACK, 'slack', 'Slack');
  add.run(TELEGRAM, 'telegram', 'Telegram');
  const entries = ids => Object.fromEntries(ids.flatMap(each => keysOf(each).map(key => [key, key.startsWith('mcp:index:') ? '["sample"]' : 'placeholder'])));
  const kept = {...entries([live]), 'aux.remote.v1.identity': 'installation', [`aux.csk_${id}`]: 'typed custody'};
  const file = path.join(daemon.config.controlHome, 'secure-store.json');
  put(file, JSON.stringify({...kept, ...entries([id])}));
  return {file, kept};
}

test('a deleted profile takes its own account and that account\'s data, keeping its passwords; the installation account stays', async () => {
  // Every Space shares the installation's account unless it has its own.
  const installation = accounts.ensureProfileAccount({profileId: 'home-space', profileIndex: 0}).id;
  assert.equal(installation, accounts.getAll().installationAccountId);
  // An account of its own for the second profile (a Space with its own account), bound to it.
  const made = accounts.addAccount({name: 'Spare', provider: 'anonymous', mode: 'local'});
  const spare = accounts.ensureProfileAccount({profileId: 'gone-space', boundAccountId: made.id});
  assert.equal(spare.id, made.id);
  assert.notEqual(spare.id, accounts.getAll().installationAccountId);
  const control = path.join(server.home, 'control/u', String(spare.id)), task = path.join(server.home, 'task/u', String(spare.id));
  put(path.join(control, 'settings.json'), '{}');
  put(path.join(control, 'passwords', 'vault.json'), '{}');
  put(path.join(task, 'memory', 'MEMORY.md'), '# Notes');
  const {file, kept: secretsKept} = credentials(server.running.daemon, spare.id, installation);
  const removed = await caller.accounts.removeProfileBinding({profileId: 'gone-space'});
  assert.equal(removed.removedAccountId, spare.id);
  assert.equal(accounts.getAccount(spare.id), undefined);
  assert.deepEqual([existsSync(path.join(control, 'settings.json')), existsSync(path.join(control, 'passwords', 'vault.json')), existsSync(task)], [false, true, false]);
  // The MCP clear succeeded, so nothing waits for the next start.
  assert.equal(existsSync(path.join(server.home, 'mcp-credential-cleanup.json')), false);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), secretsKept);
  assert.deepEqual(accounts.pendingAccountRemovals(), []);
  assert.ok(accounts.addAccount({name: 'Replacement', provider: 'anonymous', mode: 'local'}).id > spare.id);
  // The installation's own account is never removed this way, even when its profile goes.
  const kept = await caller.accounts.removeProfileBinding({profileId: 'home-space'});
  assert.equal(kept?.removedAccountId, undefined);
  assert.ok(accounts.getAccount(installation));
});


test('a restart completes an interrupted retirement and keeps an occupied legacy cleanup slot intact', async () => {
  const first = await startTestDaemon();
  let restarted;
  try {
    const daemon = first.running.daemon, registry = daemon.data.accounts, primary = registry.getCurrentAccountId();
    const retired = registry.ensureProfileAccount({profileId: 'retire', profileIndex: 1, localOnly: true});
    const {file, kept} = credentials(daemon, retired.id, primary);
    registry.removeProfileBinding({profileId: 'retire'});
    assert.deepEqual(registry.pendingAccountRemovals(), [retired.id]);
    const replacement = registry.ensureProfileAccount({profileId: 'new', profileIndex: retired.id, localOnly: true});
    assert.ok(replacement.id > retired.id);
    const legacy = path.join(first.home, 'mcp-credential-cleanup.json');
    const legacyOnly = replacement.id + 5;
    put(legacy, JSON.stringify({accountIds: [primary, legacyOnly]}));
    const existing = JSON.parse(readFileSync(file, 'utf8'));
    put(file, JSON.stringify({...existing, [`mcp:index:${legacyOnly}`]: '["sample"]', [`mcp:${legacyOnly}:sample`]: 'legacy'}));
    await daemon.shutdown('restart an interrupted retirement');
    restarted = await startTestDaemon({env: {AUX_HOME: first.home}});
    const restored = restarted.running.daemon.data.accounts;
    assert.deepEqual(restored.pendingAccountRemovals(), []);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), kept);
    assert.equal(restored.installationAccountId(), primary);
    assert.ok(restored.getAccount(replacement.id));
    assert.ok(restored.addAccount({name: 'Later', provider: 'anonymous', mode: 'local'}).id > legacyOnly);
    assert.equal(existsSync(legacy), false, 'nothing is left on the legacy list, so it goes');
  } finally {
    await restarted?.close();
    await first.close();
  }
});


test('a secure-store failure retains the catalog and restart clears all remaining secrets', {skip: process.getuid?.() === 0}, async () => {
  const first = await startTestDaemon();
  let restarted;
  try {
    const api = await first.running.api(), daemon = first.running.daemon, registry = daemon.data.accounts;
    const requester = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const retired = registry.ensureProfileAccount({profileId: 'retire', profileIndex: 1, localOnly: true});
    const {file, kept} = credentials(daemon, retired.id, registry.installationAccountId());
    const state = daemon.data.paths.stateDb(retired.id);
    chmodSync(file, 0o400);
    await requester.accounts.removeProfileBinding({profileId: 'retire'});
    assert.equal(registry.getAccount(retired.id), undefined);
    assert.deepEqual(registry.pendingAccountRemovals(), [retired.id]);
    assert.ok(existsSync(state));
    chmodSync(file, 0o600);
    await daemon.shutdown('retry credentials on start');
    restarted = await startTestDaemon({env: {AUX_HOME: first.home}});
    assert.deepEqual(restarted.running.daemon.data.accounts.pendingAccountRemovals(), []);
    assert.equal(existsSync(state), false);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), kept);
  } finally {
    await restarted?.close();
    await first.close();
  }
});


test('the legacy cleanup list keeps what a start could not clear, and goes once it is empty', {skip: process.getuid?.() === 0}, async () => {
  const first = await startTestDaemon(), later = [];
  try {
    const legacy = path.join(first.home, 'mcp-credential-cleanup.json'), file = path.join(first.running.daemon.config.controlHome, 'secure-store.json');
    const restart = async reason => {
      await (later.at(-1) ?? first).running.daemon.shutdown(reason);
      later.push(await startTestDaemon({env: {AUX_HOME: first.home}}));
    };
    // The empty list an earlier build left behind costs nothing after the next start.
    put(legacy, JSON.stringify({accountIds: []}, null, 2));
    await restart('an empty legacy list');
    assert.equal(existsSync(legacy), false);
    const legacyOnly = later[0].running.daemon.data.accounts.getCurrentAccountId() + 5, kept = {'aux.remote.v1.identity': 'installation'};
    put(file, JSON.stringify({...kept, [`mcp:index:${legacyOnly}`]: '["sample"]', [`mcp:${legacyOnly}:sample`]: 'legacy'}));
    put(legacy, JSON.stringify({accountIds: [legacyOnly]}));
    chmodSync(file, 0o400);
    await restart('a start that cannot clear the credentials');
    assert.deepEqual(JSON.parse(readFileSync(legacy, 'utf8')), {accountIds: [legacyOnly]});
    chmodSync(file, 0o600);
    await restart('a start that can');
    assert.equal(existsSync(legacy), false);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), kept);
  } finally {
    for (const server of later.toReversed()) await server.close();
    await first.close();
  }
});
