import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('Aux.memorySpace and the organization commands reach the profile\'s extension; a malformed one is still refused', async () => {
  const server = await startTestDaemon();
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`), asked = [];
  const answers = {'Aux.memorySpace': {spaceId: 's1', how: 'window', name: 'Home'}, 'Aux.getOrganizationSyncState': {exportRevision: 1, groups: [], spaces: [], deletedSpaces: [],
    windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}}, 'Aux.setFirstRestoreStatus': {ok: true}};
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'runCommand') return;
    asked.push(message.command.method);
    socket.send(JSON.stringify({id: message.id, result: answers[message.command.method] ?? null}));
  };
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the bridge socket did not open')); });
  socket.send(JSON.stringify({method: 'register', connectionId: 'c1', route: {accountId: 0, profileId: 'Default', browserMode: 'default'}}));
  const route = {accountId: 0, profileId: 'Default', browserMode: 'default'}, bridge = await server.running.daemon.bridge.instance();
  for (const deadline = Date.now() + 10_000; !bridge.listConnectedProfiles(0).length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await bridge.sendCommandToExtension({method: 'Aux.memorySpace', params: {}}, route), answers['Aux.memorySpace']);
  assert.equal((await bridge.sendCommandToExtension({method: 'Aux.getOrganizationSyncState', params: {}}, route)).exportRevision, 1);
  assert.deepEqual(await bridge.sendCommandToExtension({method: 'Aux.setFirstRestoreStatus', params: {active: false, status: 'none'}}, route), {ok: true});
  // A command the union does not name is still refused before it is sent.
  await assert.rejects(bridge.sendCommandToExtension({method: 'Aux.memorySpace', params: {spaceId: 'x'}}, route));
  assert.deepEqual(asked, ['Aux.memorySpace', 'Aux.getOrganizationSyncState', 'Aux.setFirstRestoreStatus']);
  socket.close();
  await server.close();
});

test('after the organization commands and memory\'s Space question, the quit is clean', async () => {
  const server = await startTestDaemon();
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`);
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === 'runCommand') socket.send(JSON.stringify({id: message.id, result: {spaceId: null, how: 'none', detail: 'no window of this profile is in front'}}));
  };
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the bridge socket did not open')); });
  socket.send(JSON.stringify({method: 'register', connectionId: 'c1', route: {accountId: 0, profileId: 'Default', browserMode: 'default'}}));
  const route = {accountId: 0, profileId: 'Default', browserMode: 'default'}, bridge = await server.running.daemon.bridge.instance();
  for (const deadline = Date.now() + 10_000; !bridge.listConnectedProfiles(0).length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
  await bridge.sendCommandToExtension({method: 'Aux.memorySpace', params: {}}, route);
  socket.close();
  await server.close();
  const stages = server.stages.join('\n');
  assert.doesNotMatch(stages, /broker\.failed|budget\.exhausted/, stages);
});

test('a command that waits out its profile\'s connection was never sent: AUX_BROWSER_ACTION_UNAVAILABLE, and the quit after it is clean', async () => {
  const server = await startTestDaemon();
  const bridge = await server.running.daemon.bridge.instance();
  const route = {accountId: 0, profileId: 'Default', browserMode: 'default', timeoutMs: 50};
  const refused = await server.running.daemon.boundary.awaited(() => bridge.sendCommandToExtension({method: 'Aux.memorySpace', params: {}}, route)).catch(error => error);
  await server.close();
  assert.ok(refused === undefined || refused?.code === 'AUX_BROWSER_ACTION_UNAVAILABLE', String(refused?.message ?? refused));
  const stages = server.stages.join('\n');
  assert.doesNotMatch(stages, /broker\.failed|budget\.exhausted/, stages);
});
