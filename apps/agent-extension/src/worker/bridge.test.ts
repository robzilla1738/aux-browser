import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BACKOFF_MS, createBridge, RETRY_MS, VERIFY_EVERY_MS, WRONG_ROUTE, type CommandContext, type Route} from './bridge.ts';
import {createLease} from './lease.ts';
import {createState} from './state.ts';
import {counter, fakeBrowser, fakeClock, fakeDaemon, settle} from './testing/fakes.ts';

const ROUTE: Route = {accountId: 7, profileId: 'profile-1', browserMode: 'default'};

function setup({status}: {status?: () => Promise<boolean>} = {}) {
  const clock = fakeClock();
  const server = fakeDaemon();
  const uuid = counter();
  const lease = createLease({uuid, isServiceWorker: true});
  const {chrome} = fakeBrowser().wake();
  const disconnects: string[] = [];
  let route = ROUTE;
  const handlers: Record<string, (params: Record<string, unknown>, context: CommandContext) => Promise<unknown>> = {
    'Test.echo': async params => params,
    'Test.fail': async () => Promise.reject(new Error('It broke')),
    // A refusal that names its kind (relay.ts `PageMoved`): its code and data go beside the words.
    'Test.moved': async () => Promise.reject(Object.assign(new Error('The page changed.'), {code: 'AUX_PAGE_MOVED_BEFORE_DISPATCH', data: {url: 'https://example.com/', method: 'Input.dispatchMouseEvent'}})),
    'Test.wait': (_, {signal}) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  };
  const bridge = createBridge({
    resolveRoute: async () => route,
    openSocket: async () => server.openSocket(),
    httpStatus: async ({profileId, browserMode}) => status ? status() : ((await server.daemon.get('/extension-bridge', {profileId, browserMode})) as {connected: boolean}).connected,
    commands: {has: method => method in handlers, run: (method, params, context) => handlers[method]!(params, context)},
    lease,
    displaced: createState(chrome.storage.session, lease).slot<string | null>('bridge-displaced', null),
    now: clock.now,
    timer: clock.timer,
    uuid,
    onDisconnected: reason => void disconnects.push(reason),
    warn: () => {},
  });
  /** The sockets tried when the last `ensure` settled: later ones are the retries after it. */
  const settled = {sockets: 0};
  /** `ensure`, with time moved on far enough for every back-off wait. */
  const ensure = async (ms = 10_000) => {
    const done = bridge.ensure().then(
      () => 'connected',
      (failure: Error) => failure.message,
    ).finally(() => (settled.sockets = server.sockets.length));
    await clock.advance(ms);
    return done;
  };
  const replies = () =>
    server.sockets
      .at(-1)!
      .sent.filter(frame => 'id' in frame && frame.method === undefined)
      .sort((a, b) => Number(a.id) - Number(b.id));
  return {clock, server, bridge, ensure, settled, disconnects, replies, setRoute: (next: Route) => void (route = next)};
}

test('registers with a new connection id and waits for the daemon to confirm it', async () => {
  const {server, ensure, bridge} = setup();
  assert.equal(await ensure(), 'connected');
  const [register] = server.connection()!.sent;
  assert.deepEqual(register, {method: 'register', connectionId: '00000000-0000-4000-8000-000000000001', route: ROUTE});
  assert.deepEqual(bridge.route(), ROUTE);
});

test('a socket is tried five times, waiting 0, 250, 750, 1,500 and 3,000 ms before each', async () => {
  const {server, clock, bridge} = setup();
  server.state.failOpens = 4;
  const done = bridge.ensure();
  const opened: number[] = [];
  let waited = 0;
  for (const pause of BACKOFF_MS) {
    await clock.advance(pause);
    waited += pause;
    opened.push(server.sockets.length);
  }
  await done;
  assert.deepEqual(opened, [1, 2, 3, 4, 5]);
  assert.equal(waited, 5_500);
  assert.ok(server.connection());
});

test('five failures fail the attempt; no answer from the daemon is "daemon disconnected"', async () => {
  const {server, ensure, settled} = setup();
  server.state.failOpens = 99;
  assert.equal(await ensure(), 'Extension bridge socket failed');
  assert.equal(settled.sockets, 5);
  server.state.isUp = false;
  // Let a retry already under way finish before counting.
  await ensure();
  const tried = server.sockets.length;
  assert.equal(await ensure(), 'daemon disconnected');
  assert.equal(server.sockets.length, tried, 'no socket is tried while the daemon does not answer');
});

test('a registration the daemon never confirms counts as a failed try', async () => {
  const {server, ensure, settled} = setup();
  server.state.answersRegister = false;
  // Five tries, each waiting its five seconds, and the back-off between them.
  assert.equal(await ensure(40_000), 'Extension bridge registration timed out');
  assert.equal(settled.sockets, 5);
});

test('ping is answered with pong', async () => {
  const {server, ensure} = setup();
  await ensure();
  const socket = server.connection()!;
  socket.receive({method: 'ping'});
  await settle();
  assert.deepEqual(socket.sent.at(-1), {method: 'pong'});
});

test('a command runs and is answered; an unknown one, a failing one and a wrongly routed one are refused, a coded one with its code', async () => {
  const {server, ensure, replies} = setup();
  await ensure();
  const socket = server.connection()!;
  socket.receive({method: 'runCommand', id: 1, route: ROUTE, command: {method: 'Test.echo', params: {a: 1}}});
  socket.receive({method: 'runCommand', id: 2, route: ROUTE, command: {method: 'Test.nothing', params: {}}});
  socket.receive({method: 'runCommand', id: 3, route: ROUTE, command: {method: 'Test.fail', params: {}}});
  socket.receive({method: 'runCommand', id: 4, route: {...ROUTE, profileId: 'another'}, command: {method: 'Test.echo', params: {}}});
  socket.receive({method: 'runCommand', id: 5, route: {...ROUTE, browserMode: 'incognito'}, command: {method: 'Test.echo', params: {}}});
  socket.receive({method: 'runCommand', id: 6, route: ROUTE, command: {method: 'Test.moved', params: {}}});
  await settle();
  assert.deepEqual(replies(), [
    {id: 1, result: {a: 1}},
    {id: 2, result: null, error: 'Unsupported command: Test.nothing'},
    {id: 3, result: null, error: 'It broke'},
    {id: 4, result: null, error: WRONG_ROUTE},
    {id: 5, result: null, error: WRONG_ROUTE},
    {id: 6, result: null, error: 'The page changed.', code: 'AUX_PAGE_MOVED_BEFORE_DISPATCH', data: {url: 'https://example.com/', method: 'Input.dispatchMouseEvent'}},
  ]);
});

test('a cancelled command answers with an error', async () => {
  const {server, ensure, replies} = setup();
  await ensure();
  const socket = server.connection()!;
  socket.receive({method: 'runCommand', id: 9, route: ROUTE, command: {method: 'Test.wait', params: {}}});
  await settle();
  socket.receive({method: 'cancelCommand', id: 9});
  await settle();
  assert.deepEqual(replies(), [{id: 9, result: null, error: 'Extension command was cancelled'}]);
});

test('a closed socket aborts everything running, closes the browser tasks, and reconnects', async () => {
  const {server, ensure, clock, disconnects} = setup();
  await ensure();
  const first = server.connection()!;
  let aborted = '';
  first.receive({method: 'runCommand', id: 1, route: ROUTE, command: {method: 'Test.wait', params: {}}});
  await settle();
  first.onmessage = null;
  first.serverClose(1011, 'heartbeat timeout');
  await clock.advance(10_000);
  aborted = disconnects.join();
  assert.equal(aborted, 'heartbeat timeout');
  assert.notEqual(server.connection(), first);
  assert.ok(server.connection(), 'a new socket is registered');
});

for (const staleStatus of [true, false]) {
  test(`a close during status verification recovers once when HTTP reports ${staleStatus}`, async () => {
    const readingStatus = Promise.withResolvers<void>();
    const oldStatus = Promise.withResolvers<boolean>();
    let requests = 0;
    const {server, ensure, clock, bridge, disconnects} = setup({status: async () => {
      if (++requests !== 2) return false;
      readingStatus.resolve();
      return oldStatus.promise;
    }});
    assert.equal(await ensure(), 'connected');
    const first = server.connection()!;
    const sent = first.send;
    first.send = data => {
      if (JSON.parse(data).method !== 'aux.bridgeStatus') sent(data);
    };
    await clock.advance(VERIFY_EVERY_MS);
    const reconciling = bridge.ensure();
    await clock.advance(2_000);
    await readingStatus.promise;
    first.serverClose(1006, 'fixture closed while HTTP status was pending');
    await settle();
    oldStatus.resolve(staleStatus);
    await reconciling;
    await clock.advance(1_000);
    assert.deepEqual(disconnects, ['fixture closed while HTTP status was pending']);
    assert.equal(server.sockets.length, 2);
    assert.notEqual(server.connection(), first);
    assert.ok(server.connection());
    bridge.stop();
  });
}

test('displaced by a newer connection: no reconnect until the daemon reports none for the route', async () => {
  const {server, ensure, clock} = setup();
  await ensure();
  server.displace();
  const release = server.holdRoute(ROUTE);
  await clock.advance(10_000);
  assert.equal(server.sockets.length, 1, 'it does not reconnect by itself');
  assert.equal(await ensure(), 'connected');
  assert.equal(server.sockets.length, 1, 'nor when asked, while the daemon still holds another connection');
  release();
  assert.equal(await ensure(), 'connected');
  assert.equal(server.sockets.length, 2);
  assert.equal(server.connection(), server.sockets[1]);
});

test('an open socket is reconciled with the daemon at most every 30 s', async () => {
  const {server, ensure, clock} = setup();
  await ensure();
  const socket = server.connection()!;
  const asks = () => socket.sent.filter(frame => frame.method === 'aux.bridgeStatus').length;
  await ensure();
  assert.equal(asks(), 0, 'verified a moment ago: nothing is asked');
  await clock.advance(VERIFY_EVERY_MS);
  await ensure();
  assert.equal(asks(), 1);
  await ensure();
  assert.equal(asks(), 1);
});

test('an open socket the daemon does not know is closed and replaced', async () => {
  const {server, ensure, clock, disconnects} = setup();
  await ensure();
  const stale = server.connection()!;
  // The daemon forgot this connection (it restarted, say) while the socket still looks open here.
  stale.route = {...ROUTE, profileId: 'forgotten'};
  await clock.advance(VERIFY_EVERY_MS);
  assert.equal(await ensure(), 'connected');
  assert.deepEqual(disconnects, ['bridge_status_mismatch']);
  assert.equal(server.sockets.length, 2);
});

test('a profile change reconnects only when the route changed', async () => {
  const {server, bridge, ensure, clock, disconnects, setRoute} = setup();
  await ensure();
  await bridge.profileChanged();
  assert.equal(server.sockets.length, 1, 'same route, open socket: nothing happens');
  setRoute({...ROUTE, profileId: 'profile-2'});
  server.state.profileId = 'profile-2';
  const changed = bridge.profileChanged();
  await clock.advance(10_000);
  await changed;
  assert.deepEqual(disconnects, ['profile_context_changed']);
  assert.equal(bridge.route()?.profileId, 'profile-2');
});

test('an attempt begun for the old profile stops when the profile changes', async () => {
  const {server, bridge, clock, setRoute} = setup();
  server.state.failOpens = 2;
  const stale = bridge.ensure();
  await clock.advance(0);
  setRoute({...ROUTE, profileId: 'profile-2'});
  server.state.profileId = 'profile-2';
  server.state.failOpens = 0;
  const changed = bridge.profileChanged();
  await clock.advance(10_000);
  await Promise.all([stale, changed]);
  const registered = server.sockets.flatMap(socket => socket.sent.filter(frame => frame.method === 'register').map(frame => (frame.route as Route).profileId));
  assert.deepEqual(registered, ['profile-2'], 'nothing was registered for the old profile');
});

test('a restarted daemon: the four Spaces’ workers are back within the last retry wait of it being ready, each on its own route', async () => {
  const clock = fakeClock();
  const server = fakeDaemon();
  const uuid = counter();
  const lease = createLease({uuid, isServiceWorker: true});
  const {chrome} = fakeBrowser().wake();
  // A home with four Spaces: four profiles bound to one account, each with its own worker.
  const routes: Route[] = ['P1', 'P2', 'P3', 'P4'].map(profileId => ({accountId: 7, profileId, browserMode: 'default'}));
  const bridges = routes.map(route =>
    createBridge({
      resolveRoute: async () => route,
      openSocket: async () => server.openSocket(),
      httpStatus: async ({profileId, browserMode}) => ((await server.daemon.get('/extension-bridge', {profileId, browserMode})) as {connected: boolean}).connected,
      commands: {has: () => false, run: async () => undefined},
      lease,
      displaced: createState(chrome.storage.session, lease).slot<string | null>(`bridge-displaced-${route.profileId}`, null),
      now: clock.now,
      timer: clock.timer,
      uuid,
      onDisconnected: () => {},
      warn: () => {},
    }),
  );
  const connected = async () => (await Promise.all(routes.map(async ({profileId, browserMode}) => ((await server.daemon.get('/extension-bridge', {profileId, browserMode})) as {connected: boolean}).connected))).every(Boolean);
  await Promise.all(bridges.map(bridge => bridge.ensure()));
  assert.ok(await connected());

  for (const outageMs of [3_000, 20_000, 120_000]) {
    // The daemon goes away: every socket drops, and nothing answers until it is ready again.
    server.state.isUp = false;
    for (const socket of server.sockets) if (socket.readyState === 1) socket.serverClose(1006, 'daemon gone');
    await clock.advance(outageMs);
    assert.deepEqual(bridges.map(bridge => bridge.route()), routes.map(() => undefined), 'no worker holds a connection while the daemon is down');
    server.state.isUp = true;
    const ready = clock.now();
    while (!(await connected()) && clock.now() - ready < 30_000) await clock.advance(50);
    const waited = clock.now() - ready;
    assert.ok(waited <= RETRY_MS.at(-1)! + 50, `after a ${outageMs / 1000} s outage the bridge was back ${waited} ms after the daemon was ready`);
    assert.deepEqual(bridges.map(bridge => bridge.route()), routes, 'each worker registered its own profile');
  }
  bridges.forEach(bridge => bridge.stop());
});
