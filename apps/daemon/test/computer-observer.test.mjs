import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {test} from 'node:test';

const {createObserverManager, eventInput} = await import(new URL('../src/computer/observer.ts', import.meta.url).href);

function fakeProcess() {
  const child = new EventEmitter(), sent = [];
  Object.assign(child, {pid: 77, stdout: new PassThrough(), stderr: new PassThrough(), killed: [], closed: false,
    stdin: new Writable({write(chunk, _encoding, done) { sent.push(...String(chunk).trim().split('\n').map(line => JSON.parse(line))); done(); }}),
    kill(signal) { this.killed.push(signal); this.emit('exit', null, signal); this.emit('close', null, signal); },
    auxClose() { this.closed = true; this.emit('exit', 0, null); this.emit('close', 0, null); }});
  child.say = line => child.stdout.write(`${JSON.stringify(line)}\n`);
  return {child, sent};
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
function setup({enabled = true} = {}) {
  let ca = {enabled, pausedUntil: null, captureTypedText: false, screenOcr: true, rules: [{scope: 'app', bundleId: 'com.1password.1password', behavior: 'do_not_observe'}, {scope: 'url', urlDomain: 'bank.example', behavior: 'do_not_observe'}]};
  const processes = [], recorded = [], suppressed = [], warnings = [];
  let clock = 1_000_000;
  const manager = createObserverManager({
    available: () => true, open: () => { const made = fakeProcess(); processes.push(made); return made.child; }, currentAccountId: () => 0,
    settings: () => ({get: () => ca, setAsync: async change => { ca = change(ca); }}),
    recents: () => [{appName: 'Notes', bundleId: 'com.apple.Notes', domains: ['www.bank.example', 'notes.example']}],
    record: async (accountId, input) => void recorded.push(input), suppression: (accountId, reason, at, count) => suppressed.push([reason, count]),
    clear: async () => {}, clearAppSession: async () => {}, attention() {}, browserSignal() {}, attendedSince: () => true, openSettings: async () => {},
    logger: {warn: message => warnings.push(message)}, now: () => clock,
  });
  return {manager, processes, recorded, suppressed, warnings, settings: () => ca, advance: ms => { clock += ms; }};
}

test('starting: the policy, the menu and resume; health makes it running; an invalid line is skipped', async () => {
  const {manager, processes, warnings} = setup();
  await manager.reconcile(0);
  const {child, sent} = processes[0];
  assert.deepEqual(sent.slice(0, 3), [
    {command: 'policy', excludedBundleIds: ['com.1password.1password'], excludedDomains: ['bank.example'], captureTypedText: false, screenText: true},
    {command: 'menu', recentApplications: [{name: 'Notes', bundleId: 'com.apple.Notes', isExcluded: false, domains: [{domain: 'www.bank.example', isExcluded: true}, {domain: 'notes.example', isExcluded: false}]}]},
    {command: 'resume'}]);
  assert.equal(manager.status(0).state, 'starting');
  child.say({type: 'health', state: 'running', accessibilityTrusted: true, pid: 77});
  child.stdout.write('not json\n');
  await tick();
  assert.deepEqual([manager.status(0).state, manager.status(0).health.accessibilityTrusted, warnings], ['running', true, ['Ignored invalid helper NDJSON']]);
  assert.equal(manager.status(1).state, 'stopped', 'another account sees it stopped');
  await manager.stop();
  assert.equal(child.closed, true);
});

test('events become ledger inputs without a target\'s value; suppression reasons are mapped; menu actions edit the rules', async () => {
  const {manager, processes, recorded, suppressed, settings} = setup();
  await manager.reconcile(0);
  const {child, sent} = processes[0];
  child.say({type: 'event', event: {occurredAt: 5, source: 'mac_ax', appName: 'Notes', bundleId: 'com.apple.Notes', windowTitle: 'Groceries', kind: 'mouse.click',
    payload: {button: 'left', clickCount: 1}, target: {role: 'AXButton', title: 'New Note', value: 'secret'}, ax: {mode: 'diffFromPrevious', text: 'AXButton title="New Note"'}}});
  child.say({type: 'suppression', bucketStartedAt: 0, counts: {'secure-target': 2, 'excluded-domain': 1, weird: 1}});
  child.say({type: 'menu-action', action: 'exclude-application', bundleId: 'com.apple.Notes'});
  await tick();
  assert.deepEqual(recorded[0], {occurredAt: 5, source: 'mac_ax', appName: 'Notes', bundleId: 'com.apple.Notes', windowTitle: 'Groceries', target: {role: 'AXButton', title: 'New Note'}, kind: 'mouse.click',
    payload: {kind: 'mouse.click', button: 'left', clickCount: 1, axMode: 'diffFromPrevious'}, content: 'AXButton title="New Note"'});
  assert.deepEqual(suppressed, [['secure-input', 2], ['blocked-url', 1], ['policy', 1]]);
  assert.ok(settings().rules.some(rule => rule.bundleId === 'com.apple.Notes'));
  assert.deepEqual(sent.slice(-2).map(line => line.command), ['policy', 'menu']);
  await manager.stop();
});

test('invokes: a result resolves one; the helper exiting refuses the rest and restarts it; the heartbeat kills a silent one', async () => {
  const {manager, processes, advance, warnings} = setup();
  await manager.reconcile(0);
  const {child, sent} = processes[0];
  const listed = manager.invoke(0, 'applications.list');
  await tick();
  const asked = sent.at(-1);
  assert.deepEqual([asked.command, asked.name, asked.id], ['invoke', 'applications.list', 'inv-1']);
  const result = [{name: 'Café ☕', bundleId: 'com.example.cafe'}];
  for (const byte of Buffer.from(JSON.stringify({type: 'result', id: 'inv-1', ok: true, data: result}) + '\n')) child.stdout.write(Buffer.from([byte]));
  assert.deepEqual(await listed, result);
  const waiting = manager.invoke(0, 'discard-context-awareness-buffer');
  await tick();
  advance(36_000);
  manager.heartbeat();
  await assert.rejects(waiting, /native helper exited \(code null, signal SIGKILL\)/);
  assert.deepEqual([warnings.at(-1), manager.status(0).state, manager.status(0).restartAttempt], ['[ContextAwareness] Native helper heartbeat timed out', 'backoff', 1]);
  await manager.stop();
  assert.equal(processes.length, 1, 'stopped before the restart');
});

test('capture off stops it; a session reason and typed text are kept as the ledger takes them', async () => {
  const {manager, processes, settings} = setup();
  await manager.reconcile(0);
  settings().enabled = false;
  await manager.reconcile(0);
  assert.equal(processes[0].child.closed, true);
  assert.deepEqual(eventInput({occurredAt: 1, source: 'mac_ax', appName: 'A', bundleId: 'b', kind: 'session.started', payload: {reason: 'screensSleep'}}).payload, {kind: 'session.started', reason: 'sleep'});
  const typed = eventInput({occurredAt: 1, source: 'mac_ax', appName: 'A', bundleId: 'b', kind: 'keyboard.text_input', payload: {text: 'hello', typedCharacters: 5}});
  assert.deepEqual([typed.payload, typed.content], [{kind: 'keyboard.text_input', characterCount: 5, draft: true}, 'hello']);
});

test('on a daemon, the observer\'s recent apps come from the ledger store itself (contextAwareness.pause no longer fails)', async () => {
  const {startTestDaemon} = await import('./helpers.mjs');
  const server = await startTestDaemon();
  try {
    const api = await server.running.api(), bindings = await api.bindings();
    const {observerDeps} = await import(new URL('../src/computer/index.ts', import.meta.url).href);
    const deps = await observerDeps(server.running.daemon, bindings);
    assert.ok(Array.isArray(deps.recents(0)), 'the recent apps are a list');
  } finally {
    await server.close();
  }
});

test('the computer-use stop starts the observer\'s close, then the bridge\'s, without waiting for the first', async () => {
  const {startTestDaemon} = await import('./helpers.mjs');
  const server = await startTestDaemon();
  try {
    const {daemon} = server.running, bindings = await (await server.running.api()).bindings();
    const {closeComputerUse, computerUseBridge, observerManager} = await import(new URL('../src/computer/index.ts', import.meta.url).href);
    const observer = await observerManager(daemon, bindings), bridge = computerUseBridge(daemon), started = [];
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    // Each waits on a helper slow to exit until the test lets it.
    observer.close = async () => { started.push('observer'); await finished; };
    bridge.closeAll = async () => { started.push('bridge'); await finished; };
    const closed = closeComputerUse(daemon);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, ['observer', 'bridge']);
    finish();
    await closed;
  } finally {
    await server.close();
  }
});

test('the menu\'s Settings opens in a connected profile of the account, on a home with several Spaces', async () => {
  const {startTestDaemon} = await import('./helpers.mjs');
  const server = await startTestDaemon();
  try {
    const {daemon} = server.running, api = await server.running.api(), bindings = await api.bindings();
    for (const profileId of ['p-home', 'p-work', 'p-play']) daemon.data.accounts.ensureProfileAccount({profileId, boundAccountId: 0});
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`), asked = [];
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.method !== 'runCommand') return;
      asked.push([message.command.method, message.route.profileId]);
      socket.send(JSON.stringify({id: message.id, result: {success: true}}));
    };
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the bridge socket did not open')); });
    socket.send(JSON.stringify({method: 'register', connectionId: 'c1', route: {accountId: 0, profileId: 'p-play', browserMode: 'default'}}));
    const bridge = await daemon.bridge.instance();
    for (const deadline = Date.now() + 10_000; !bridge.listConnectedProfiles(0).length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
    const {observerDeps} = await import(new URL('../src/computer/index.ts', import.meta.url).href);
    // The daemon answers Aux.openProfileUrl itself through the browser's DevTools connection, which a test daemon has none
    // of: the route it is asked on is what this checks.
    const runCommand = daemon.bridge.runCommand;
    daemon.bridge.runCommand = async (command, route) => void asked.push([command.method, route.profileId, command.params?.url]);
    try {
      await (await observerDeps(daemon, bindings)).openSettings(0);
    } finally {
      daemon.bridge.runCommand = runCommand;
    }
    assert.deepEqual(asked, [['Aux.openProfileUrl', 'p-play', 'chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm/main.html#/u/0/settings/experiments/context-awareness']], 'the connected profile, not the first one bound');
    socket.close();
  } finally {
    await server.close();
  }
});

test('a write the helper\'s input refuses later ends the helper and restarts it; it never throws out of the daemon', async () => {
  // The dev-ui-189 host run: the native input refused a write ("closed or backpressured"), the stream emitted 'error' after
  // write() had returned, nobody heard it, and the daemon died of an uncaught exception.
  const {manager, processes, warnings} = setup();
  await manager.reconcile(0);
  const {child} = processes[0];
  let uncaught;
  const onUncaught = error => { uncaught = error; };
  process.on('uncaughtException', onUncaught);
  try {
    child.stdin.destroy(new Error('Computer Use input is closed or backpressured'));
    await tick();
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.equal(uncaught, undefined);
  assert.deepEqual(child.killed, ['SIGKILL']);
  assert.ok(warnings.includes('[ContextAwareness] Native helper input failed'));
  assert.equal(manager.status(0).state, 'backoff', 'its exit schedules the restart');
  await manager.stop();
});

test('Alex\'s helper\'s health line (a key the recorded schema does not name) makes it running, as today\'s zod check does (dev-ui-193)', async () => {
  const {manager, processes, warnings} = setup();
  await manager.reconcile(0);
  const {child} = processes[0];
  // The line ObserverApp.swift health() sends; inputMonitoring is the helper's own, which today's schema drops.
  child.say({type: 'health', state: 'running', protocolVersion: 1, accessibilityTrusted: true, screenRecordingTrusted: true, inputCaptureAvailable: false,
    inputMonitoring: 'not-used', observerRegistrationFailures: 0, secureInput: false, permissionSheetVisible: false, systemSessionActive: true, idle: false,
    pid: 77, observerPid: 77, responsibleSelf: true, capture: {bundleId: 'com.apple.finder', captures: 3, emptyCaptures: 0, lastTreeBytes: 812, maxTreeBytes: 4096}});
  await tick();
  assert.deepEqual([manager.status(0).state, warnings], ['running', []]);
  // A line whose named key has the wrong type is still refused.
  child.say({type: 'health', state: 'running', accessibilityTrusted: 'yes'});
  await tick();
  assert.deepEqual(warnings, ['Ignored invalid helper NDJSON']);
  await manager.stop();
});


test('the Screen OCR setting reaches the helper policy', async () => {
  const {manager, processes, settings} = setup();
  await manager.reconcile(0);
  settings().screenOcr = false;
  await manager.reconcile(0);
  assert.equal(processes[0].sent.filter(line => line.command === 'policy').at(-1).screenText, false);
  await manager.stop();
});

test('requestHealth resolves cleanly on stop without leaking waiters', async () => {
  const {manager} = setup();
  await manager.reconcile(0);
  const pending = manager.requestHealth(0);
  await manager.stop();
  await pending;
  assert.equal(manager.status(0).state, 'stopped');
});

test('the single menu routes only the active account’s helper commands and forgets them at exit', async () => {
  const {manager, processes} = setup();
  await manager.reconcile(0);
  const {child, sent} = processes[0];
  const command = crypto.randomUUID();
  const items = JSON.stringify([{title: 'Resume', command}]);
  child.say({type: 'status-menu', items});
  await tick();
  assert.equal(manager.statusMenu(0), items);
  assert.equal(manager.statusMenu(1), undefined);
  assert.equal(manager.runMenuCommand(1, command), false);
  assert.equal(manager.runMenuCommand(0, command), true);
  assert.deepEqual(sent.at(-1), {command: 'status-menu', id: command});
  await manager.stop();
  assert.equal(manager.statusMenu(0), undefined);
  assert.equal(manager.runMenuCommand(0, command), false);
});
