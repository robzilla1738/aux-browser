// Hermetic: what the extension bridge answers itself.
import assert from 'node:assert/strict';
import test from 'node:test';
import {create, pickDirectory} from './bridge/server.mjs';

test('the folder picker opens with bound browser actions on, through the supervised launcher', async () => {
  const ran = [];
  const capture = async (file, args) => (ran.push([file, ...args]), {exitCode: 0, stdout: '/Users/me/code/app/\n', stderr: ''});
  const Server = create({Hono: class {}, logger: console, bridge: {
    usesBoundBrowserActions: () => true,
    runOwnedBrowserAction: async (_, command) => { throw Error(`Browser action is unavailable: ${command.method}`); },
    requireSupervisedTasks: () => {}, capture,
  }});
  const result = await new Server().sendCommandToExtension({method: 'Aux.pickDirectory', params: {prompt: 'Choose "a" folder'}}, {});
  assert.deepEqual(result, {status: 'selected', path: '/Users/me/code/app'});
  assert.deepEqual(ran, [['/usr/bin/osascript', '-e', 'set chosenDirectory to choose folder with prompt "Choose \\"a\\" folder"', '-e', 'POSIX path of chosenDirectory']]);
});

test('a cancelled picker is cancelled, and any other failure says why', async () => {
  assert.deepEqual(await pickDirectory(async () => ({exitCode: 1, stdout: '', stderr: 'execution error: User canceled. (-128)'})), {status: 'cancelled'});
  await assert.rejects(pickDirectory(async () => ({exitCode: 1, stdout: '', stderr: 'execution error: Not authorized'})), /Not authorized/);
});

/** The bridge over a stand-in socket layer: `open(origin)` is a socket opening at /extension. */
function bridge(extra = {}) {
  let sockets;
  const Hono = class { get(route, handler) { if (route === '/extension') sockets = handler; } post() {} };
  const b = {upgradeWebSocket: factory => factory, isConnectedFromLocalhost: () => true, parseWsData: data => JSON.parse(data),
    safeWebsocketSend: (ws, message) => { ws.frames.push(message); return true; },
    safeWebsocketClose: (ws, code, reason) => ws.close(code, reason),
    usesBoundBrowserActions: () => false, requireSupervisedTasks: () => {},
    protocol: {registerMessageSchema: {safeParse: message => message?.method === 'register' ? {success: true, data: message} : {success: false}},
      pingMessageResponseSchema: {safeParse: message => ({data: message?.method === 'pong' ? message : undefined})},
      runCommandMessageResponseSchema: {safeParse: message => ({data: Number.isSafeInteger(message?.id) && 'result' in message ? message : undefined})}},
    commands: {organizationSyncChangedSchema: {safeParse: () => ({success: false})}}, ...extra};
  const Server = create({Hono, logger: {info() {}, warn() {}}, bridge: b}), server = new Server();
  server.createRouter();
  const open = origin => {
    const events = sockets({req: {header: name => name === 'origin' ? origin : undefined}});
    const ws = {readyState: 1, frames: [], sent: [], send(text) { this.sent.push(JSON.parse(text)); }, close(code, reason) {
      if (this.readyState === 3) return;
      this.closed = code;
      this.closeReason = reason;
      this.readyState = 3;
      events.onClose({code, reason});
    }};
    events.onOpen({}, ws);
    return {ws, send: message => events.onMessage({data: JSON.stringify(message)})};
  };
  return {server, open};
}
const ROUTE = {accountId: 0, profileId: 'Default', browserMode: 'default'};

// Separate wall time from interval delivery: a sleeping event loop delivers one overdue tick on resume.
const heartbeatClock = t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({apis: ['setInterval']});
  return (intervalElapsed = 5_000, wallElapsed = intervalElapsed) => {
    now += wallElapsed;
    t.mock.timers.tick(intervalElapsed);
  };
};
const pings = extension => extension.ws.frames.filter(frame => frame.method === 'ping').length;
const register = (open, connectionId) => {
  const extension = open('chrome-extension://aux');
  extension.send({method: 'register', connectionId, route: ROUTE});
  return extension;
};

async function pendingRead(server, extension) {
  const promise = server.sendCommandToExtension({method: 'Aux.runBoundBrowserAction', params: {
    owner: '0:heartbeat-test', taskId: 'read-test', command: {method: 'Runtime.evaluate', params: {expression: 'document.title'}},
  }}, {...ROUTE, auxBoundBrowserAction: true, timeoutMs: 60_000});
  const outcome = promise.then(result => ({result}), error => ({error: error.message, code: error.code}));
  await new Promise(setImmediate);
  const request = extension.ws.sent.at(-1);
  assert.equal(request.command.params.command.method, 'Runtime.evaluate');
  return {outcome, answer: value => extension.send({id: request.id, result: {value}})};
}

test('a delayed first heartbeat leaves a healthy connection and its pending read in place', async t => {
  const tick = heartbeatClock(t);
  const {server, open} = bridge();
  t.after(() => server.stop());
  const extension = register(open, 'c1');
  const read = await pendingRead(server, extension);
  assert.equal(pings(extension), 0);
  tick(5_000, 21_000);
  if (extension.ws.readyState === 1) {
    extension.send({method: 'pong'});
    read.answer('Fixture page');
  }
  assert.deepEqual({closed: extension.ws.closed, reason: extension.ws.closeReason, pings: pings(extension), read: await read.outcome},
    {closed: undefined, reason: undefined, pings: 1, read: {result: {value: 'Fixture page'}}});
});

test('a pong resets the heartbeat and three later unanswered probes close a stale connection', async t => {
  const tick = heartbeatClock(t);
  const {server, open} = bridge();
  t.after(() => server.stop());
  const extension = register(open, 'c1');
  tick(4_999);
  assert.equal(pings(extension), 0);
  tick(1);
  assert.equal(pings(extension), 1);
  extension.send({method: 'pong'});
  const read = await pendingRead(server, extension);
  for (const count of [2, 3, 4]) {
    tick();
    assert.equal(pings(extension), count);
    assert.equal(extension.ws.closed, undefined);
  }
  tick();
  assert.equal(extension.ws.closed, 1011);
  assert.equal(extension.ws.closeReason, 'heartbeat timeout');
  assert.equal((await read.outcome).error, 'extension disconnected');
  assert.deepEqual(server.listConnectedProfiles(0), []);
  tick();
  assert.equal(pings(extension), 4);
});

test('replacing a socket resets its heartbeat and stopping cleans up the new socket', async t => {
  const tick = heartbeatClock(t);
  const {server, open} = bridge();
  t.after(() => server.stop());
  const superseded = register(open, 'c1');
  const oldRead = await pendingRead(server, superseded);
  tick();
  tick();
  tick();
  const replacement = register(open, 'c2');
  assert.equal(superseded.ws.closed, 1012);
  assert.equal((await oldRead.outcome).error, 'replaced by newer connection');
  const newRead = await pendingRead(server, replacement);
  tick(5_000, 21_000);
  assert.equal(pings(superseded), 3);
  assert.equal(pings(replacement), 1);
  assert.equal(replacement.ws.closed, undefined);
  replacement.send({method: 'pong'});
  newRead.answer('Replacement page');
  assert.deepEqual(await newRead.outcome, {result: {value: 'Replacement page'}});
  await server.stop();
  assert.equal(replacement.ws.closed, 1001);
  tick();
  assert.equal(pings(replacement), 1);
  assert.deepEqual(server.listConnectedProfiles(0), []);
});

test('D-22: a socket refused at open registers nothing it sends before the close lands', async () => {
  const {server, open} = bridge();
  const refused = open('https://evil.example');
  refused.send({method: 'register', connectionId: 'c1', route: ROUTE});
  assert.equal(refused.ws.closed, 1008);
  assert.deepEqual(server.listConnectedProfiles(0), []);
  await server.stop();
});

test('D-23: a command waits for its profile to connect, with no polling, and is sent once it registers', async t => {
  const {server, open} = bridge();
  t.after(() => server.stop());
  const reply = server.sendCommandToExtension({method: 'Aux.ownsTarget', params: {targetId: 't'}}, {...ROUTE, timeoutMs: 1000});
  await new Promise(setImmediate);
  const extension = open('chrome-extension://aux');
  extension.send({method: 'register', connectionId: 'c1', route: ROUTE});
  await new Promise(setImmediate);
  const [request] = extension.ws.sent;
  assert.equal(request.command.method, 'Aux.ownsTarget');
  extension.send({id: request.id, result: {owned: true}});
  assert.deepEqual(await reply, {owned: true});
  await assert.rejects(server.sendCommandToExtension({method: 'Aux.ownsTarget', params: {}}, {...ROUTE, profileId: 'Other', timeoutMs: 20}),
    /not connected to this browser profile/);
});

test('a bound command waits out its chat\'s Ask first card instead of being cancelled, and gets its whole limit again once the card is answered', {timeout: 10_000}, async () => {
  let waiting = true;
  const {server, open} = bridge({askFirstCardWaiting: owner => waiting && owner === '0:chat'});
  const extension = open('chrome-extension://aux');
  extension.send({method: 'register', connectionId: 'c1', route: ROUTE});
  await new Promise(setImmediate);
  let cancelled = 0;
  const reply = server.sendCommandToExtension({method: 'Aux.runBoundBrowserAction', params: {owner: '0:chat'}},
    {...ROUTE, timeoutMs: 300, auxBoundBrowserAction: true, auxCancelBoundBrowserAction: () => { cancelled++; }});
  // A released one, held by the same card: let go after the card, never cancelled.
  const release = new AbortController();
  const released = server.sendCommandToExtension({method: 'Aux.runBoundBrowserAction', params: {owner: '0:chat'}},
    {...ROUTE, timeoutMs: 300, release: release.signal, auxBoundBrowserAction: true});
  await new Promise(resolve => setTimeout(resolve, 700));
  const cancels = () => extension.ws.frames.filter(frame => frame.method === 'cancelCommand').length;
  assert.equal(cancels() + cancelled, 0, 'nothing cancelled while the card waits, past the limit twice over');
  waiting = false;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(cancels() + cancelled, 0, 'answered: not cancelled at once');
  release.abort(new Error('the step ended'));
  await assert.rejects(released, /the step ended/);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(cancels(), 1, 'the whole limit after the answer, then the cancel as before; the released one gets none');
  assert.equal(cancelled, 1);
  extension.send({id: extension.ws.sent[0].id, result: {}});
  await reply;
  await server.stop();
});

test('a caller that stops waiting releases its command: no cancel is sent, so the task stays open, and the late answer ends its hold', async () => {
  const held = [];
  const {server, open} = bridge({holdUntilBrowserActionEnds: (error, ended) => held.push({error, ended})});
  const extension = open('chrome-extension://aux');
  extension.send({method: 'register', connectionId: 'c1', route: ROUTE});
  await new Promise(setImmediate);
  let cancelled = 0;
  const release = new AbortController();
  const reply = server.sendCommandToExtension({method: 'Aux.runBoundBrowserAction', params: {owner: '0:chat'}},
    {...ROUTE, timeoutMs: 60, release: release.signal, auxBoundBrowserAction: true, auxCancelBoundBrowserAction: () => { cancelled++; }});
  await new Promise(resolve => setTimeout(resolve, 10));
  release.abort(new Error('Navigation to https://slow.test/ did not finish within 10 ms.'));
  await assert.rejects(reply, /did not finish within 10 ms/);
  // Past the command's own limit: nothing was cancelled, since its caller let it go first.
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(extension.ws.frames.filter(frame => frame.method === 'cancelCommand').length + cancelled, 0);
  assert.equal(held.length, 1, 'held until it ends in the browser');
  let ended = false;
  void held[0].ended.then(() => { ended = true; });
  extension.send({id: extension.ws.sent[0].id, result: {}});
  await new Promise(setImmediate);
  assert.equal(ended, true, 'the late answer ends the hold');
  // A command released before it was sent never goes.
  const early = new AbortController();
  early.abort(new Error('given up'));
  await assert.rejects(server.sendCommandToExtension({method: 'Aux.runBoundBrowserAction', params: {}}, {...ROUTE, release: early.signal, auxBoundBrowserAction: true}), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});
  assert.equal(extension.ws.sent.length, 1);
  await server.stop();
});

test('Open in browser from an Aux page opens the profile window with bound browser actions on', async () => {
  let post;
  const Hono = class { get() {} post(route, handler) { if (route === '/command') post = handler; } };
  const opened = [];
  const Server = create({Hono, logger: {info() {}, warn() {}}, bridge: {
    upgradeWebSocket: factory => factory, isConnectedFromLocalhost: () => true, isTrustedLocalUiOrigin: origin => origin === 'chrome-extension://aux',
    protocol: {commandRequestSchema: {parse: body => body}},
    usesBoundBrowserActions: () => true,
    runOwnedBrowserAction: async (_, command) => { throw Error(`An explicit regular profile, account and task window are required: ${command.method}`); },
    ensureProfileWindow: async (...args) => { opened.push(args); },
  }});
  new Server().createRouter();
  const request = origin => {
    let answer;
    const body = {command: {method: 'Aux.openProfileUrl', params: {url: 'chrome-extension://aux/index.html#/u/0/tasks/s1/'}}, route: ROUTE};
    return post({req: {json: async () => body, header: name => name === 'origin' ? origin : undefined},
      json: (value, status = 200) => (answer = {value, status})}).then(() => answer);
  };
  assert.deepEqual(await request('chrome-extension://aux'), {value: {success: true}, status: 200});
  assert.deepEqual(opened, [[0, 'Default', 'chrome-extension://aux/index.html#/u/0/tasks/s1/', true]]);
  assert.deepEqual(await request('https://evil.example'), {value: {error: 'forbidden'}, status: 403});
  assert.equal(opened.length, 1);
});
