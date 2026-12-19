import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

// No browser connects here: a command for a profile fails once the bridge's wait for its connection is over, which is
// short for this daemon (8 s in the product).
const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}}), {daemon} = server.running;
after(() => server.close());
const {callProcedure, openLocal, NO_DEVICE} = await server.bundle.loadSync();

test('a phone\'s procedure runs for the link\'s account, whatever account its input names', async () => {
  const status = await callProcedure(daemon, 0, 'remoteControl.status', {accountId: 5});
  assert.equal(status.status, 'disabled');
  assert.deepEqual(status.capabilities, {protocolVersion: 1, features: ['chat-cursor-v1', 'chat-resync-v1', 'chat-search-v1', 'task-start-request-id-v1', 'code-review-v1',
    'cli-plan-mode-v1', 'durable-chat-command-v1', 'tailscale-preview-v1', 'paired-preview-v1', 'dictation-vocabulary-v1', 'dictation-vocabulary-100-v1', 'question-evidence-v1',
    'codex-async-questions-v1', 'model-usage-report-v1', 'acp-thread-controls-v1', 'github-issue-writes-v1', 'atomic-plan-approval-v1', 'project-clone-v1', 'sealed-rpc-seg-v1', 'bookmarks-sync-v1', 'terminal-stream-v1', 'swarm-v1',
    'code-project-files-v1', 'code-compare-paths-v1', 'chat-goals-v1', 'widgets-v1', 'widgets-state-v1']});
  assert.deepEqual(await callProcedure(daemon, 0, 'widgets.list', {}), {enabled: true, widgets: []});
  assert.deepEqual(status, await callProcedure(daemon, 0, 'remoteControl.status', {}));
  await assert.rejects(callProcedure(daemon, 0, 'remoteControl.noSuch', {}), /No procedure found/);
});

test('a phone can plan a GitHub clone into a new Project, as the Projects page can', async () => {
  // Past the client check, the link itself is read: a bad one is refused for what it is, not for who asked.
  await assert.rejects(callProcedure(daemon, 0, 'projects.planGitHubClone', {url: 'https://example.com/acme/site'}), /Paste a GitHub repository/);
});

test('turned on with no device registration, it says why it cannot connect', async () => {
  const on = await callProcedure(daemon, 0, 'remoteControl.enable', {});
  assert.deepEqual([on.status, on.error], ['connecting', NO_DEVICE]);
  // Pairing comes with the switch, not a second one; a hand-started daemon has no Keychain custody, so it offers none.
  assert.deepEqual(on.direct, {available: false, enrolled: false, local: false, listening: false});
  await assert.rejects(callProcedure(daemon, 0, 'remoteControl.pairingInvitation', {}), /signed Mac secure store/);
  assert.deepEqual(await callProcedure(daemon, 0, 'remoteControl.pairedDevices', {}), []);
  assert.equal((await callProcedure(daemon, 0, 'remoteControl.disable', {})).status, 'disabled');
});

test('a phone\'s stream opens the daemon\'s own socket in process, and closing it closes that socket', async () => {
  const local = openLocal(daemon, 0, '/ws/event-bus?pattern=routine:*&ready=1'), got = [], closed = [];
  local.onMessage(text => got.push(JSON.parse(text)));
  local.onClose(code => closed.push(code));
  await daemon.bus.emit('routine:changed', {accountId: 0, routineId: 'r1'});
  await daemon.bus.emit('routine:changed', {accountId: 1, routineId: 'r2'});
  assert.deepEqual(got, [{op: 'ready'}, {op: 'event', name: 'routine:changed', data: {accountId: 0, routineId: 'r1'}}]);
  local.close(1000);
  assert.deepEqual(closed, [1000]);
  const missing = openLocal(daemon, 0, '/ws/no-such-stream'), ended = [];
  missing.onClose(code => ended.push(code));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ended, [4404]);
});

test('a chat the phone starts is stored with the phone\'s trigger (remote-control-and-alerts.md 2)', async () => {
  daemon.data.accounts.ensureProfileAccount?.({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  const made = await callProcedure(daemon, 0, 'sessions.create', {trigger: {type: 'user', source: 'remote'}});
  const stored = await callProcedure(daemon, 0, 'sessions.get', {sessionId: made.session?.id ?? made.id});
  assert.deepEqual((stored.session ?? stored).trigger, {type: 'user', source: 'remote'});
});

test('with two Spaces open, a chat the phone starts is bound to the home Space, the account\'s first profile', async () => {
  for (const [profileId, profileIndex] of [['Default', 0], ['Profile 1', 1]]) daemon.data.accounts.ensureProfileAccount({profileId, profileIndex, profilePath: `/User Data/${profileId}`});
  const {bridge} = daemon, real = {list: bridge.listConnectedProfiles, run: bridge.runCommand}, asked = [];
  bridge.listConnectedProfiles = () => ['Profile 1', 'Default'].map(profileId => ({accountId: 0, connectionId: profileId, profileId, browserMode: 'default'}));
  bridge.runCommand = async (command, route) => {
    if (command.method !== 'Aux.resolveBindingWindow') throw new Error(`Unexpected command ${command.method}`);
    asked.push(route.profileId);
    return {status: 'ok', windowId: 7, via: 'single-window', anchorTargetId: 't1', diagnostics: {windowCount: 1, windowCountByType: {normal: 1}, tabCount: 1}};
  };
  try {
    const made = await callProcedure(daemon, 0, 'sessions.create', {trigger: {type: 'user', source: 'remote'}});
    const stored = await callProcedure(daemon, 0, 'sessions.get', {sessionId: made.session?.id ?? made.id});
    assert.deepEqual(asked, ['Default']);
    assert.deepEqual((stored.session ?? stored).browserBinding, {profileId: 'Default', browserMode: 'default', windowId: 7, anchorTargetId: 't1'});
  } finally {
    Object.assign(bridge, {listConnectedProfiles: real.list, runCommand: real.run});
  }
});

test('a paired phone reads and writes the account standing instructions (AGENTS.md) through settings context files', async () => {
  const initial = await callProcedure(daemon, 0, 'settings.readContextFile', {accountId: 99, fileName: 'AGENTS.md'});
  assert.equal(typeof initial.content, 'string');
  const next = '# Instructions\n\nKeep answers brief and lead with the result.\n';
  assert.deepEqual(await callProcedure(daemon, 0, 'settings.writeContextFile', {accountId: 99, fileName: 'AGENTS.md', content: next}), {success: true});
  assert.deepEqual(await callProcedure(daemon, 0, 'settings.readContextFile', {accountId: 99, fileName: 'AGENTS.md'}), {content: next});
});

test('widget notifications are scoped to the paired account and carry no card data', async () => {
  const stream = openLocal(daemon, 0, '/ws/event-bus?pattern=widgets:changed&ready=1');
  const messages = [];
  stream.onMessage(text => messages.push(JSON.parse(text)));
  try {
    await daemon.bus.emit('widgets:changed', {accountId: 1});
    await daemon.bus.emit('widgets:changed', {accountId: 0});
    assert.deepEqual(messages, [{op: 'ready'}, {op: 'event', name: 'widgets:changed', data: {accountId: 0}}]);
  } finally {
    stream.close(1000);
  }
});

test('paired phones can edit a saved custom widget without leaking its state into the gallery', async t => {
  // This test daemon has no Keychain. Supply a throwaway device key only to its widget library.
  const linked = process._linkedBinding;
  const key = Buffer.alloc(32, 77).toString('base64');
  const fresh = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}});
  t.after(() => fresh.close());
  const host = fresh.running.daemon;
  const call = (name, input) => callProcedure(host, 0, 'widgets.' + name, {...input, accountId: 33});
  const binding = t.mock.method(process, '_linkedBinding', name => name === 'aux_owned_native' ? {
    run(command) {
      assert.equal(command, 'dk-unwrap');
      return JSON.stringify({dk: key});
    },
  } : linked.call(process, name));
  const spec = {title: 'Scratchpad', size: 'medium', pins: {home: true, mini: false}, intervalMinutes: 0,
    kind: 'custom', html: '<textarea></textarea>', source: {kind: 'manual'}, paused: true};
  const {id} = await call('save', {spec});
  binding.mock.restore();
  const values = {note: 'Just for this widget.'};
  assert.deepEqual(await call('state', {id}), {version: 0, values: {}});
  assert.deepEqual(await call('updateState', {id, version: 0, values}), {version: 1, values});
  assert.deepEqual(await call('state', {id}), {version: 1, values});
  assert.doesNotMatch(JSON.stringify(await call('list', {})), /Just for this widget/);
  await assert.rejects(call('updateState', {id, version: 0, values: {note: 'stale'}}));
});
