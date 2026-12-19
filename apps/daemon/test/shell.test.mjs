import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createPublicKey, generateKeyPairSync, randomBytes, verify} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {DIST, readyLine, record, request, signChallenge, startTestDaemon, tempHome} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());
const UNAUTHORIZED = {error: {code: 'UNAUTHORIZED', message: 'Missing or invalid daemon Authorization.'}};

test('GET / and GET /health give the same reply, without a token', async () => {
  const [root, health] = await Promise.all([server.ask('GET', '/'), server.ask('GET', '/health')]);
  assert.equal(root.status, 200);
  assert.deepEqual(root.body, health.body);
  assert.deepEqual(Object.keys(health.body), ['service', 'version', 'pid', 'host', 'port', 'ready', 'status', 'startedAt', 'runningSessionCount', 'semaphore']);
  assert.deepEqual({...health.body, version: '', startedAt: ''}, {service: 'aux-daemon', version: '', pid: process.pid, host: '127.0.0.1', port: server.port, ready: true, status: 'idle',
    startedAt: '', runningSessionCount: 0, semaphore: {available: 200, capacity: 200}});
  assert.equal((await server.bundle.loadHealthSchema()).safeParse(health.body).success, true);
});

test('a running chat and a held run slot show in the health reply', async () => {
  const {runs} = server.running.daemon, done = runs.running('chat-1'), slot = await runs.acquire(), release = () => slot.release();
  const {body} = await server.ask('GET', '/health');
  assert.deepEqual([body.status, body.runningSessionCount, body.semaphore], ['running', 1, {available: 199, capacity: 200}]);
  done();
  release();
  release();
  assert.deepEqual((await server.ask('GET', '/health')).body.semaphore, {available: 200, capacity: 200});
});

test('only a loopback Host with no port or the daemon\'s own is served, on public routes too', async () => {
  for (const host of ['localhost', `localhost:${server.port}`, '127.0.0.1', `[::1]:${server.port}`]) assert.equal((await server.ask('GET', '/health', {host})).status, 200, host);
  for (const host of ['example.com', '127.0.0.1:9', `evil.test:${server.port}`, `localhost.evil.test:${server.port}`]) {
    const reply = await server.ask('GET', '/health', {host});
    assert.deepEqual([reply.status, reply.body], [403, {error: {code: 'FORBIDDEN', message: 'Invalid Host header.'}}], host);
  }
});

test('everything but health and the exchange needs the token, so a stranger cannot tell which routes exist', async () => {
  for (const [method, target] of [['GET', '/auth/daemon/verify'], ['GET', '/trpc/accounts.current'], ['POST', '/shutdown'], ['GET', '/no-such-route'], ['GET', '/extension-bridge'],
    ['GET', '/session/for-chrome/recents?accountId=0']]) {
    const reply = await server.ask(method, target);
    assert.deepEqual([reply.status, reply.body], [401, UNAUTHORIZED], `${method} ${target}`);
  }
  assert.deepEqual((await server.ask('GET', '/auth/daemon/verify', {headers: {authorization: 'Bearer abc.def.ghi'}})).body, UNAUTHORIZED);
});

test('a signed challenge buys a token once; the token opens the protected routes', async () => {
  const {body: challenge} = await server.ask('GET', '/auth/daemon/challenge?clientKind=cli');
  assert.match(challenge.challengeId, /^[0-9a-f-]{36}$/);
  assert.equal(Buffer.from(challenge.challenge, 'base64').length, 32);
  const body = {challengeId: challenge.challengeId, signedChallenge: signChallenge(server.privateKey, challenge.challenge)};
  const session = await server.ask('POST', '/auth/daemon/session', {body});
  assert.equal(session.status, 200);
  assert.deepEqual([session.body.expiresInSeconds, session.body.token_type], [86400, 'AuxDaemonSessionToken']);
  const claims = JSON.parse(Buffer.from(session.body.access_token.split('.')[1], 'base64url'));
  assert.deepEqual([claims.iss, claims.aud, claims.sub, claims.exp - claims.iat], ['aux-daemon', 'aux-daemon-localhost', 'cli', 86400]);
  const headers = {authorization: `AuxDaemonSessionToken ${session.body.access_token}`};
  assert.deepEqual((await server.ask('GET', '/auth/daemon/verify', {headers})).body, {ok: true});
  assert.deepEqual((await server.ask('GET', '/no-such-route', {headers})).body, {error: {code: 'NOT_FOUND', message: 'API not found'}});
  // The same signed challenge again: spent.
  const replay = await server.ask('POST', '/auth/daemon/session', {body});
  assert.deepEqual([replay.status, replay.body], [401, {error: {code: 'UNAUTHORIZED', message: 'Invalid daemon authorization challenge.'}}]);
});

test('a challenge asked for with a nonce carries the daemon\'s proof of itself, which is never a signed challenge', async () => {
  const nonce = randomBytes(32), target = `/auth/daemon/challenge?clientKind=cli&nonce=${encodeURIComponent(nonce.toString('base64'))}`;
  const {body: challenge} = await server.ask('GET', target);
  const signed = Buffer.concat([Buffer.from('Aux Daemon Proof v1\0'), nonce, Buffer.from(challenge.challenge, 'base64')]);
  assert.ok(verify('sha256', signed, {key: server.publicKey, dsaEncoding: 'der'}, Buffer.from(challenge.proof, 'base64')), 'the installation key signed the prefix, the nonce and the challenge');
  const {verifyProof, parseNonce} = await import(new URL('../src/auth/authority.ts', import.meta.url).href), keys = server.bundle.staticKeys([server.publicKey.export({type: 'spki', format: 'pem'})]);
  assert.equal(await verifyProof(keys, nonce, challenge.challenge, challenge.proof), true);
  assert.equal(await verifyProof(keys, randomBytes(32), challenge.challenge, challenge.proof), false, 'another nonce');
  assert.equal(await verifyProof(keys, nonce, randomBytes(32).toString('base64'), challenge.proof), false, 'another challenge');
  assert.equal(await verifyProof(server.bundle.staticKeys([generateKeyPairSync('ec', {namedCurve: 'prime256v1'}).publicKey.export({type: 'spki', format: 'pem'})]), nonce, challenge.challenge, challenge.proof), false, 'another installation');
  assert.equal(await verifyProof(keys, nonce, challenge.challenge, undefined), false);
  // The proof cannot be handed back as the client's signature, for this challenge or one whose bytes the caller chose.
  const asProof = await server.ask('POST', '/auth/daemon/session', {body: {challengeId: challenge.challengeId, signedChallenge: challenge.proof}});
  assert.equal(asProof.status, 401);
  // No nonce, no proof; a nonce that is not 32 bytes of canonical base64 is refused.
  assert.equal('proof' in (await server.ask('GET', '/auth/daemon/challenge?clientKind=cli')).body, false);
  for (const bad of ['', 'abc', randomBytes(31).toString('base64'), randomBytes(33).toString('base64'), `${nonce.toString('base64url')}`.replace(/[A-Za-z0-9]$/, '!')]) {
    assert.equal((await server.ask('GET', `/auth/daemon/challenge?clientKind=cli&nonce=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
  assert.equal(parseNonce(nonce.toString('base64')).equals(nonce), true);
});

test('a wrong signature, another key, an unknown challenge and a bad body are all refused, and spend the challenge', async () => {
  const refused = async body => {
    const reply = await server.ask('POST', '/auth/daemon/session', {body});
    assert.deepEqual([reply.status, reply.body.error?.code], [401, 'UNAUTHORIZED'], JSON.stringify(body));
  };
  const fresh = async () => (await server.ask('GET', '/auth/daemon/challenge?clientKind=chromium')).body;
  const other = generateKeyPairSync('ec', {namedCurve: 'prime256v1'}).privateKey;
  let challenge = await fresh();
  await refused({challengeId: challenge.challengeId, signedChallenge: signChallenge(other, challenge.challenge)});
  // A good signature after the failed attempt: the challenge is already spent.
  await refused({challengeId: challenge.challengeId, signedChallenge: signChallenge(server.privateKey, challenge.challenge)});
  challenge = await fresh();
  await refused({challengeId: challenge.challengeId, signedChallenge: 'AAAA'});
  await refused({challengeId: '00000000-0000-4000-8000-000000000000', signedChallenge: 'AAAA'});
  await refused({});
  await refused('not json');
  // A signature over the challenge alone, without the fixed prefix, is not accepted.
  challenge = await fresh();
  const {sign} = await import('node:crypto');
  await refused({challengeId: challenge.challengeId, signedChallenge: sign('sha256', Buffer.from(challenge.challenge, 'base64'), server.privateKey).toString('base64')});
});

test('an unknown client kind and a token that is not shaped like one are the caller\'s mistake (400, not today\'s 500)', async () => {
  for (const target of ['/auth/daemon/challenge', '/auth/daemon/challenge?clientKind=someone-else']) {
    const reply = await server.ask('GET', target);
    assert.deepEqual([reply.status, reply.body.error.code], [400, 'BAD_REQUEST'], target);
  }
  const reply = await server.ask('GET', '/auth/daemon/verify', {headers: {authorization: 'AuxDaemonSessionToken not-a-token'}});
  assert.deepEqual([reply.status, reply.body.error.code], [400, 'BAD_REQUEST']);
});

test('a token with a changed claim, and a token from another daemon, are refused', async () => {
  const token = await server.token(), [head, payload, signature] = token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  const forged = [head, Buffer.from(JSON.stringify({...claims, sub: 'chromium'})).toString('base64url'), signature].join('.');
  const none = [Buffer.from(JSON.stringify({alg: 'none', typ: 'JWT'})).toString('base64url'), payload, 'AAAA'].join('.');
  for (const bad of [forged, none]) assert.equal((await server.ask('GET', '/auth/daemon/verify', {headers: {authorization: `AuxDaemonSessionToken ${bad}`}})).status, 401);
  const second = await startTestDaemon();
  try {
    assert.equal((await second.ask('GET', '/auth/daemon/verify', {headers: {authorization: `AuxDaemonSessionToken ${token}`}})).status, 401);
  } finally {
    await second.close();
  }
});

test('at most 1024 challenges are held: the oldest goes first, and one expires after 30 seconds', async () => {
  const {generateKeyPairSync: pair} = await import('node:crypto');
  const {publicKey, privateKey} = pair('ec', {namedCurve: 'prime256v1'});
  // The authority alone, with a clock the test moves.
  let now = 1_000_000;
  const {startDaemon, readConfig, staticKeys, createLogger} = server.bundle, {home, remove} = tempHome();
  const running = await startDaemon(readConfig({AUX_HOME: home, AUX_PORT: '0'}, () => undefined), {logger: createLogger({write() {}, console: false}), stageLog() {}, nativeStandIn: true, keys: staticKeys([publicKey.export({type: 'spki', format: 'pem'})])});
  try {
    const {authority} = running.daemon, realNow = Date.now;
    Date.now = () => now;
    try {
      const first = await authority.challenge('cli');
      for (let index = 0; index < 1024; index++) await authority.challenge('cli');
      assert.equal(await authority.session(first.challengeId, signChallenge(privateKey, first.challenge)), null, 'the oldest challenge was kept past 1024');
      const late = await authority.challenge('cli');
      now += 30_001;
      assert.equal(await authority.session(late.challengeId, signChallenge(privateKey, late.challenge)), null, 'an expired challenge was accepted');
      const live = await authority.challenge('cli');
      now += 29_000;
      const session = await authority.session(live.challengeId, signChallenge(privateKey, live.challenge));
      assert.equal(session?.token_type, 'AuxDaemonSessionToken');
      assert.equal((await authority.check(session.access_token)).ok, true);
      now += 86_400_000;
      assert.deepEqual(await authority.check(session.access_token), {ok: false, reason: 'invalid'});
    } finally {
      Date.now = realNow;
    }
  } finally {
    await running.daemon.shutdown('test over');
    remove();
  }
});

test('while start-up is in progress only health, shutdown and the exchange answer; the rest is 503', async () => {
  let release, held;
  const gate = new Promise(resolve => { release = resolve; });
  const starting = await startTestDaemon({start: {beforeReady: daemon => { held = daemon; return gate; }}, port: () => held?.port});
  try {
    while (!held) await new Promise(resolve => setTimeout(resolve, 5));
    const health = await starting.ask('GET', '/health');
    assert.deepEqual([health.status, health.body.ready], [200, false]);
    const blocked = await starting.ask('GET', '/session/for-chrome/recents?accountId=0');
    assert.deepEqual([blocked.status, blocked.body], [503, {error: {code: 'SERVICE_UNAVAILABLE', message: 'Daemon startup is still in progress.'}}]);
    assert.equal((await starting.ask('GET', '/trpc/accounts.current')).status, 503);
    assert.equal((await starting.ask('GET', '/auth/daemon/challenge?clientKind=cli')).status, 200);
    assert.equal((await starting.ask('GET', '/auth/daemon/verify')).status, 401);
    release();
    await starting.started;
    assert.equal((await starting.ask('GET', '/health')).body.ready, true);
  } finally {
    release();
    await starting.close();
  }
});

test('a preflight is answered without a token and authorizes nothing; only the product\'s own origins are admitted', async () => {
  const origin = 'chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm', own = `http://localhost:${server.port}`;
  const preflight = await server.ask('OPTIONS', '/trpc/accounts.current', {headers: {origin, 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true'}});
  assert.deepEqual([preflight.status, preflight.headers['access-control-allow-origin'], preflight.headers['access-control-allow-methods'], preflight.headers['access-control-allow-private-network'], preflight.headers.vary],
    [204, origin, 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'true', 'Origin, Access-Control-Request-Private-Network']);
  const stranger = await server.ask('OPTIONS', '/trpc/accounts.current', {headers: {origin: 'https://example.com', 'access-control-request-method': 'POST'}});
  assert.deepEqual([stranger.status, stranger.headers['access-control-allow-origin']], [204, undefined]);
  for (const admitted of [origin, own, 'https://app.withaux.com', 'https://app.getaux.co']) assert.equal((await server.ask('GET', '/health', {headers: {origin: admitted}})).headers['access-control-allow-origin'], admitted);
  const untrusted = {error: {code: 'FORBIDDEN', message: 'Untrusted request origin.'}};
  const refused = await server.ask('GET', '/health', {headers: {origin: 'https://example.com'}});
  assert.deepEqual([refused.status, refused.body, refused.headers['access-control-allow-origin']], [403, untrusted, undefined]);
  // The service's app may read public routes; behind the token only the product's own UI is trusted.
  for (const service of ['https://app.withaux.com', 'https://app.getaux.co']) {
    assert.deepEqual((await server.authorized('GET', '/auth/daemon/verify', {headers: {origin: service}})).body, untrusted);
  }
  assert.equal((await server.authorized('GET', '/auth/daemon/verify', {headers: {origin}})).status, 200);
  // A cross-site fetch that hides its origin is refused; a navigation to the OAuth callback is the one exception.
  assert.deepEqual((await server.ask('GET', '/health', {headers: {'sec-fetch-site': 'cross-site'}})).body, untrusted);
  assert.equal((await server.ask('GET', '/health', {headers: {'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate'}})).status, 403);
  assert.notEqual((await server.ask('GET', '/mcp/oauth/callback', {headers: {'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate'}})).status, 403);
  assert.equal((await server.ask('POST', '/shutdown', {headers: {origin}})).status, 401);
});

test('a request carries an id, a form body is refused where JSON is expected, and a meta route says what was wrong with its input', async () => {
  assert.equal((await server.ask('GET', '/health', {headers: {'x-request-id': 'abc-123'}})).headers['x-request-id'], 'abc-123');
  assert.match((await server.ask('GET', '/health')).headers['x-request-id'], /^[0-9a-f-]{36}$/);
  const form = await server.ask('POST', '/auth/daemon/session', {body: 'a=b', headers: {'content-type': 'application/x-www-form-urlencoded'}});
  assert.deepEqual([form.status, form.body], [415, {error: {code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Expected application/json.'}}]);
  assert.equal((await server.ask('POST', '/auth/daemon/session')).status, 401, 'an empty body is not a media type error');
  const invalid = await server.authorized('POST', '/accounts/profile-binding', {body: {profileId: ''}});
  assert.deepEqual([invalid.status, invalid.body.error.code, invalid.body.error.message, Array.isArray(invalid.body.error.details)], [400, 'BAD_REQUEST', 'Invalid request', true]);
  const bound = await server.authorized('POST', '/accounts/profile-binding', {body: {profileId: 'p-http', userId: 'user-1', accountId: 0}});
  assert.deepEqual([bound.status, bound.body.profileId, bound.body.accountId], [200, 'p-http', 0]);
  const clash = await server.authorized('POST', '/accounts/profile-binding', {body: {profileId: 'p-http', userId: 'user-2'}});
  assert.deepEqual([clash.status, clash.body.error.code], [409, 'CONFLICT']);
  // The same refusal over tRPC carries the daemon's finer code.
  const wire = await server.authorized('POST', '/trpc/accounts.bindProfile', {body: {profileId: 'p-http', userId: 'user-2'}});
  assert.deepEqual([wire.status, wire.body.error.data.code, wire.body.error.data.appCode], [409, 'CONFLICT', 'AUX_PROFILE_ALREADY_BOUND_TO_DIFFERENT_ACCOUNT']);
  assert.equal((await server.authorized('POST', '/accounts/profile-binding/delete', {body: {profileId: 'p-http'}})).status, 200);
});

test('an account-scoped route checks its account; a contract route not built yet says so behind the same checks', async () => {
  const bad = await server.authorized('GET', '/session/for-chrome/recents?accountId=abc');
  assert.deepEqual([bad.status, bad.body], [400, {error: {code: 'BAD_REQUEST', message: 'accountId must be a non-negative integer'}}]);
  const unknown = await server.authorized('GET', '/session/for-chrome/recents?accountId=7');
  assert.deepEqual([unknown.status, unknown.body], [404, {error: {code: 'NOT_FOUND', message: 'Account not found'}}]);
  for (const target of ['/agents/chat/chat-1?accountId=0', '/agents/chat/chat-1']) {
    const reply = await server.authorized('GET', target);
    assert.deepEqual([reply.status, reply.body.error.code], [501, 'NOT_IMPLEMENTED'], target);
  }
  assert.deepEqual((await server.authorized('GET', '/extension-bridge')).body, {connected: false, connectionCount: 0});
  assert.equal((await server.authorized('GET', '/extension-bridge?browserMode=sideways')).status, 400);
});

test('a WebSocket offers the token as a subprotocol, which the server answers with; anything else is refused before the upgrade', async () => {
  const token = await server.token(), url = path => `ws://127.0.0.1:${server.port}${path}`;
  const release = server.running.sockets.route('/ws/test/:name', (socket, {params, clientKind}) => {
    socket.on('message', data => socket.send(JSON.stringify({echo: String(data), name: params.name, clientKind})));
  });
  const closedWith = target => new Promise(resolve => {
    const socket = target instanceof WebSocket ? target : new WebSocket(...target);
    socket.onerror = () => resolve('refused');
    socket.onopen = () => resolve('opened');
  });
  try {
    const socket = new WebSocket(url('/ws/test/garden'), `aux.daemon.auth.${token}`);
    const reply = await new Promise((resolve, reject) => {
      socket.onopen = () => socket.send('hello');
      socket.onmessage = event => resolve(JSON.parse(event.data));
      socket.onerror = () => reject(Error('the socket did not open'));
    });
    assert.deepEqual(reply, {echo: 'hello', name: 'garden', clientKind: 'agent-manager-extension'});
    assert.equal(socket.protocol, `aux.daemon.auth.${token}`);
    socket.close();
    assert.equal(await closedWith([url('/ws/test/garden')]), 'refused', 'no token');
    assert.equal(await closedWith([url('/ws/test/garden'), 'aux.daemon.auth.abc.def.ghi']), 'refused', 'a bad token');
    assert.equal(await closedWith([url('/ws/nothing-here'), `aux.daemon.auth.${token}`]), 'refused', 'an unclaimed path');
    assert.deepEqual(await server.running.builtRoutes().then(routes => routes.filter(route => route.includes('/ws/'))), ['GET /ws/event-bus', 'GET /ws/sessions/:sessionId', 'GET /ws/test/:name']);
  } finally {
    release();
  }
});

test('a log line is one JSON object, the request\'s id rides along, and a secret under any key is never written', async () => {
  const lines = [], shown = [], logger = server.bundle.createLogger({fileLevel: 'debug', write: line => lines.push(line), console: line => shown.push(line), now: () => new Date(0)});
  logger.child({accountId: 3}).warn('exchange failed', {authorization: 'AuxDaemonSessionToken abc', nested: {apiKey: 'sk-1', note: 'kept'}, big: 10n});
  logger.alert('look at this', {error: new TypeError('boom')});
  logger.info('quiet');
  const [first, second] = lines.map(line => JSON.parse(line));
  assert.deepEqual(first, {t: '1970-01-01T00:00:00.000Z', lvl: 'warn', pid: process.pid, msg: 'exchange failed', accountId: 3, authorization: '[redacted]', nested: {apiKey: '[redacted]', note: 'kept'}, big: '10'});
  assert.deepEqual([second.lvl, second.msg, second.error.name, second.error.message, typeof second.error.stack], ['alert', 'look at this', 'TypeError', 'boom', 'string']);
  assert.ok(lines.every(line => line.endsWith('\n') && !line.includes('sk-1') && !line.includes('abc')));
  // The console gets warnings and worse, as plain text when it is not a terminal.
  assert.equal(shown.length, 2);
  assert.match(shown[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d WARN  exchange failed accountId=3 /);
  assert.ok(!shown.join('').includes('\x1b['));
  // The daemon's own log: when it was ready and what had loaded by then; a refused request with its id; never a token.
  const ready = server.lines.find(line => line.msg === 'ready');
  assert.deepEqual([ready.port, ready.lazyBeforeReady], [server.port, []]);
  await server.ask('GET', '/auth/daemon/verify', {headers: {'x-request-id': 'log-me'}});
  const refused = server.lines.find(line => line.requestId === 'log-me');
  assert.match(refused.msg, /^GET \/auth\/daemon\/verify – HTTP 401 Unauthorized – \d+ms$/);
  assert.ok(!JSON.stringify(server.lines).includes('eyJ'), 'a token reached the log');
});

test('CORE-7: opening a day\'s log file removes the daily files more than 30 days old, and nothing else', () => {
  const {home, remove} = tempHome(), folder = path.join(home, 'logs');
  try {
    mkdirSync(folder, {recursive: true});
    const names = ['daemon-2026-01-30.log', 'daemon-2026-01-31.log', 'daemon-2026-03-01.log', 'daemon-startup.log', 'notes.txt'];
    for (const name of names) writeFileSync(path.join(folder, name), 'x');
    const logger = server.bundle.createLogger({directory: folder, console: false, now: () => new Date(2026, 2, 2, 12)});
    logger.info('first line of the day');
    logger.close();
    assert.deepEqual(readdirSync(folder).sort(), ['daemon-2026-01-31.log', 'daemon-2026-03-01.log', 'daemon-2026-03-02.log', 'daemon-startup.log', 'notes.txt']);
  } finally {
    remove();
  }
});

test('the configuration: defaults, the test variables, and no home ever assumed', () => {
  const {readConfig, ConfigError} = server.bundle, none = () => undefined;
  assert.throws(() => readConfig({}, none), ConfigError);
  assert.throws(() => readConfig({AUX_HOME: 'relative/home'}, none), ConfigError);
  const config = readConfig({AUX_CONTROL_HOME: '/tmp/x/c', AUX_TASK_HOME: '/tmp/x/t', AUX_HOST: 'example.com', AUX_PORT: 'http'}, none);
  assert.deepEqual([config.host, config.port, config.controlHome, config.taskHome, config.runCapacity], ['127.0.0.1', 21520, '/tmp/x/c', '/tmp/x/t', 200]);
  assert.equal(readConfig({AUX_HOME: '/tmp/x', AUX_PORT: '4000', AUX_HOST: 'localhost'}, none).port, 4000);
  // The native host's roots win over the environment; a shape this daemon does not read is refused.
  assert.equal(readConfig({AUX_HOME: '/tmp/x'}, () => ({controlHome: '/n/control', taskHome: '/n/task'})).controlHome, '/n/control');
  // Provider keys a shell left in the environment are dropped at load.
  const env = {PATH: '/bin', ANTHROPIC_API_KEY: 'a', OPENAI_BASE_URL: 'b', SOME_API_KEY: 'c', TZ: 'UTC', AUX_HOME: '/tmp/x'};
  assert.deepEqual(server.bundle.dropProviderVariables(env).sort(), ['ANTHROPIC_API_KEY', 'OPENAI_BASE_URL', 'SOME_API_KEY']);
  assert.deepEqual(Object.keys(env).sort(), ['AUX_HOME', 'PATH', 'TZ']);
});

test('the run limit serves waiters in order, and a waiter that is aborted leaves the line', async () => {
  const {Semaphore} = server.bundle, limit = new Semaphore(1), order = [];
  assert.throws(() => new Semaphore(0), /Semaphore capacity must be an integer >= 1/);
  const first = await limit.acquire(), abort = new AbortController();
  const second = limit.acquire().then(slot => { order.push(1); return slot; }), gone = limit.acquire(abort.signal), third = limit.acquire().then(slot => { order.push(2); return slot; });
  abort.abort();
  await assert.rejects(gone, {name: 'AbortError', message: 'Operation aborted'});
  await assert.rejects(limit.acquire(AbortSignal.abort()), {name: 'AbortError'});
  first.release();
  first.release();
  (await second)[Symbol.dispose]();
  (await third).release();
  assert.deepEqual([order, limit.available], [[1, 2], 1]);
});

test('an event reaches the sockets of its account whose pattern matches; chat updates are coalesced', async () => {
  const {matchesPattern} = server.bundle;
  assert.deepEqual([matchesPattern('session:*', 'session:updated'), matchesPattern('session:*', 'message:added'), matchesPattern('*', 'anything'), matchesPattern('session:updated', 'session:updated:x'), matchesPattern('a.b', 'axb')],
    [true, false, true, false, false]);
  const token = await server.token(), got = [];
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws/event-bus?pattern=session:*&accountId=0`, `aux.daemon.auth.${token}`);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the event socket did not open')); });
  socket.onmessage = event => got.push(JSON.parse(event.data));
  const {bus} = server.running.daemon;
  await bus.emit('message:added', {accountId: 0, sessionId: 'c1'});
  await bus.emit('session:created', {accountId: 9, sessionId: 'other-account'});
  await bus.emit('session:created', {accountId: 0, sessionId: 'c1', session: {id: 'c1', title: 'Garden', systemPrompt: 'never sent'}});
  for (const title of ['a', 'b', 'c']) await bus.emit('session:updated', {accountId: 0, sessionId: 'c1', session: {id: 'c1', title}});
  await bus.emit('session:updated', {accountId: 0, sessionId: 'c2', session: {id: 'c2', title: 'z'}});
  // Wait for what must arrive, not for a length of time: the last update of each chat.
  const updates = chat => got.filter(message => message.name === 'session:updated' && message.data.sessionId === chat).map(message => message.data.session.title);
  for (const deadline = Date.now() + 20_000; !(updates('c1').at(-1) === 'c' && updates('c2').length) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
  socket.close();
  assert.deepEqual(got[0], {op: 'event', name: 'session:created', data: {accountId: 0, sessionId: 'c1', session: {id: 'c1', title: 'Garden'}}});
  assert.deepEqual(got.map(message => message.name).filter(name => !name.startsWith('session:')), [], 'an event outside the pattern, or another account\'s, arrived');
  // Updates that land inside one 16 ms window go out as the last of them; on an idle machine all three do.
  assert.deepEqual([updates('c1').at(-1), updates('c1').length <= 3, updates('c2')], ['c', true, ['z']]);
  const unknown = new WebSocket(`ws://127.0.0.1:${server.port}/ws/event-bus?accountId=7`, `aux.daemon.auth.${token}`);
  assert.equal(await new Promise(resolve => { unknown.onerror = () => resolve('refused'); unknown.onopen = () => resolve('opened'); }), 'refused');
});

test('POST /shutdown answers, stops everything registered at once, closes storage and lets the process end', async () => {
  const stopping = await startTestDaemon();
  const {daemon, closed} = stopping.running, port = stopping.port, stopped = [];
  daemon.data.stateSqlite(0).exec('SELECT 1');
  daemon.onStop('channels', async () => { await new Promise(resolve => setTimeout(resolve, 20)); stopped.push('channels'); });
  daemon.onStop('intervals', () => { stopped.push('intervals'); });
  const reply = await stopping.authorized('POST', '/shutdown');
  assert.deepEqual([reply.status, reply.body, reply.headers.connection], [200, {status: 'shutting_down'}, 'close']);
  await closed;
  assert.deepEqual([daemon.ready, daemon.shuttingDown, stopped], [false, true, ['intervals', 'channels']]);
  await assert.rejects(request(port, 'GET', '/health'), /ECONNREFUSED/);
  assert.throws(() => daemon.data.stateSqlite(0), /closed/);
  assert.deepEqual(stopping.lines.filter(line => ['shutting down', 'stopped'].includes(line.msg)).map(line => line.msg), ['shutting down', 'stopped']);
  // Both stops started before either settled (channels first, in today's order), and storage closed last.
  const stages = stopping.stages.map(line => line.replace('[Aux shutdown stage] ', ''));
  assert.ok(stages.indexOf('channels.start') < stages.indexOf('intervals.settled') || stages.indexOf('intervals.start') < stages.indexOf('channels.settled'));
  // After the transports: the write boundary's own close ending with native admission closed, then Aux's own stages.
  const outer = stages.filter(line => line.split(' ')[0].split('.').length === 2);
  assert.deepEqual(outer.slice(-9), ['telemetry.start', 'telemetry.settled', 'broker.start', 'broker.settled', 'bridge.start', 'bridge.settled', 'storage.start', 'storage.settled', 'daemon.exit']);
  assert.ok(stages.some(line => line.startsWith('broker.admission.settled')), stages.join('\n'));
  await stopping.close();
});

test('a failed stop closes transports and retains native custody until the unclean exit', {timeout: 5000}, async t => {
  const exits = [], failing = await startTestDaemon({start: {exit: status => exits.push(status), shutdownBudgetMs: 60}});
  const {daemon, server, sockets, closed} = failing.running;
  t.after(async () => {
    if (server.listening) {
      await sockets.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await failing.close();
  });
  const token = await failing.token();
  const socket = new WebSocket(`ws://127.0.0.1:${failing.port}/ws/event-bus`, `aux.daemon.auth.${token}`);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  const disconnected = new Promise(resolve => socket.addEventListener('close', resolve, {once: true}));
  failing.running.daemon.onStop('outbox', () => { throw Error('still sending'); });
  let clean = false;
  closed.then(() => { clean = true; });
  await daemon.shutdown('test');
  assert.equal(server.listening, false);
  await disconnected;
  await assert.rejects(failing.ask('GET', '/health'), {code: 'ECONNREFUSED'});
  for (const deadline = Date.now() + 1000; !exits.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([clean, exits], [false, [75]]);
  assert.ok(failing.stages.includes('[Aux shutdown stage] outbox.failed still sending'));
  assert.ok(failing.stages.includes('[Aux shutdown stage] transports.settled'));
  assert.ok(failing.lines.some(line => line.msg === 'Shutdown remains incomplete; native owner retained'));
  assert.ok(!failing.stages.some(line => /\] (fetches|broker|bridge|storage)\.start/.test(line)), failing.stages.join('\n'));
});

test('a starting daemon that finds the port taken keeps a same-or-newer daemon and replaces an older one', async t => {
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await Promise.resolve().then(stop).catch(() => {});
  });
  const {compareVersions, takeOver, readConfig, startDaemon, staticKeys, createLogger, KeptExistingDaemon} = server.bundle;
  assert.deepEqual([compareVersions('1.2.3.4', '1.2.3.10'), compareVersions('2.0.0.0', '1.9.9.9'), compareVersions('1.0.0.1', '1.0.0.1'), compareVersions('1.0', '1.0.0.1'), compareVersions(undefined, '1.0.0.1'),
    compareVersions('1.0.0', '1.0.0.0'), compareVersions('1.0.0', '1.0.1'), compareVersions('1.0.1', '1.0.0.9')],
    [-1, 1, 0, undefined, undefined, 0, -1, 1]);
  const quiet = createLogger({write() {}, console: false});
  const old = await startTestDaemon({env: {AUX_DAEMON_VERSION: '1.0.0.5'}}), port = old.port;
  stops.push(() => old.close());
  const oldKeys = staticKeys([createPublicKey(old.privateKey).export({type: 'spki', format: 'pem'})]);
  const base = {host: '127.0.0.1', port, logger: quiet, pace: 0.02, keys: oldKeys};
  // The same version, and a newer one already running: it stays.
  assert.equal(await takeOver({...base, version: '1.0.0.5'}), 'exit');
  assert.equal(await takeOver({...base, version: '1.0.0.4'}), 'exit');
  // Older, but busy: it keeps the port for now.
  const done = old.running.daemon.runs.running('chat-1');
  assert.equal(await takeOver({...base, version: '1.0.0.6', signChallenge: async challenge => signChallenge(old.privateKey, challenge)}), 'exit');
  done();
  // Older, without a key to ask it with: it stays.
  assert.equal(await takeOver({...base, version: '1.0.0.6'}), 'exit');
  // A second daemon on the same port and a newer version asks the old one to stop and takes the port.
  const {home, remove} = tempHome();
  stops.push(remove);
  await assert.rejects(startDaemon(readConfig({AUX_HOME: home, AUX_PORT: String(port), AUX_DAEMON_VERSION: '1.0.0.5'}, () => undefined), {logger: quiet, stageLog() {}, nativeStandIn: true, keys: oldKeys, takeover: {pace: 0.02}}), KeptExistingDaemon);
  const newer = await startDaemon(readConfig({AUX_HOME: home, AUX_PORT: String(port), AUX_DAEMON_VERSION: '1.0.0.6'}, () => undefined), {logger: quiet, stageLog() {}, nativeStandIn: true, keys: oldKeys,
    takeover: {pace: 0.05, signChallenge: async challenge => signChallenge(old.privateKey, challenge)}});
  stops.push(() => newer.daemon.shutdown('test over'));
  await old.running.closed;
  assert.deepEqual([(await request(port, 'GET', '/health')).body.version, newer.daemon.port], ['1.0.0.6', port]);
  // A daemon that cannot be checked against this installation's key is not left the port: start-up fails.
  const proving = await startTestDaemon({env: {AUX_DAEMON_VERSION: '9.0.0.0'}});
  stops.push(() => proving.close());
  const theirs = {...base, port: proving.port, version: '1.0.0.6'};
  assert.equal(await takeOver({...theirs, keys: staticKeys([createPublicKey(proving.privateKey).export({type: 'spki', format: 'pem'})])}), 'exit');
  await assert.rejects(takeOver(theirs), /cannot prove it is this installation's/, 'a daemon of another installation');
  await assert.rejects(takeOver({...theirs, keys: undefined}), /cannot prove it is this installation's/, 'no key to check it against');
  // A newer daemon of this installation that sends no proof (one from before the rule, or one with no key to reach) is not
  // yielded to either, and an older one is not signed for.
  const silent = await startTestDaemon({env: {AUX_DAEMON_VERSION: '9.0.0.0'}, start: {prove: undefined}});
  stops.push(() => silent.close());
  const unproven = {...base, port: silent.port, keys: staticKeys([createPublicKey(silent.privateKey).export({type: 'spki', format: 'pem'})]), signChallenge: async () => assert.fail('a challenge was signed for an unproven daemon')};
  await assert.rejects(takeOver({...unproven, version: '1.0.0.6'}), /cannot prove it is this installation's/, 'a newer daemon with no proof');
  await assert.rejects(takeOver({...unproven, version: '99.0.0.0'}), /cannot prove it is this installation's/, 'an older daemon with no proof');
  assert.equal((await silent.ask('GET', '/health')).body.version, '9.0.0.0', 'it was left running');
  // The same daemon, once the system says the process holding the port is Aux's daemon (one an earlier build left): it is
  // stopped by signal, as a SIGTERM stops a daemon, and the port is taken. Nothing is signed for it. Busy, it stays.
  const signals = [], ours = {...unproven, identify: async () => ({pid: 4242, name: 'aux-daemon', aux: true}),
    signal: (pid, signal) => { signals.push(`${signal} ${pid}`); void silent.running.daemon.shutdown(signal); }};
  const busy = silent.running.daemon.runs.running('chat-1');
  assert.equal(await takeOver({...ours, version: '99.0.0.0'}), 'exit');
  assert.deepEqual(signals, [], 'a daemon with a running chat is not stopped');
  busy();
  const began = performance.now();
  assert.equal(await takeOver({...ours, version: '1.0.0.6', pace: 1}), 'retry');
  assert.ok(performance.now() - began < 3000, `an idle Aux daemon without a proof is replaced in ${Math.round(performance.now() - began)} ms`);
  await silent.running.closed;
  assert.deepEqual(signals, ['SIGTERM 4242']);
  // Something that is not a daemon holds the port: start-up fails and nothing is stopped.
  const http = await import('node:http'), other = http.createServer((_, response) => response.end('hello')).listen(0, '127.0.0.1');
  stops.push(() => other.close());
  await new Promise(resolve => other.once('listening', resolve));
  await assert.rejects(takeOver({...base, port: other.address().port, version: '1.0.0.6'}), /Port is already in use by a non-Aux daemon process/);
  await assert.rejects(takeOver({...base, port: other.address().port, version: '1.0.0.6', identify: async () => ({pid: 77, name: 'python3', aux: true}), signal: () => assert.fail('signalled')}),
    new RegExp(`^Error: Port is already in use by a non-Aux daemon process: port ${other.address().port}, held by python3 \\(pid 77\\)$`), 'what answers as something else is never signalled, whoever holds the port');
  const asked = [], impostor = http.createServer((incoming, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(incoming.url.startsWith('/health') ? {service: 'aux-daemon', ready: true, port: 1, version: '9.0.0.0', pid: 1, runningSessionCount: 0}
      : {challenge: Buffer.alloc(32, 1).toString('base64'), challengeId: 'made-up', proof: Buffer.alloc(70, 2).toString('base64')}));
  }).listen(0, '127.0.0.1');
  stops.push(() => impostor.close());
  await new Promise(resolve => impostor.once('listening', resolve));
  const posing = {...base, port: impostor.address().port, signChallenge: async () => assert.fail('a challenge was signed for an unproven process'),
    fetch: (url, init) => (asked.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`), fetch(url, init))};
  await assert.rejects(takeOver({...posing, version: '1.0.0.6'}), /Port is already in use by a process that answers as the Aux daemon and cannot prove it is this installation's/);
  await assert.rejects(takeOver({...posing, version: '99.0.0.0'}), /cannot prove it is this installation's/, 'an "older" impostor is not asked to stop either');
  assert.deepEqual([...new Set(asked)], ['GET /health', 'GET /auth/daemon/challenge']);
  // The system says the process is not Aux's daemon: it is never signalled, and start-up fails at once, naming it.
  const stranger = {...posing, version: '1.0.0.6', pace: 1, identify: async () => ({pid: 77, name: 'python3', aux: false}), signal: () => assert.fail('a process that is not Aux\'s daemon was signalled')};
  const failedAt = performance.now();
  await assert.rejects(takeOver(stranger), new RegExp(`cannot prove it is this installation's: port ${impostor.address().port}, held by python3 \\(pid 77\\)$`));
  assert.ok(performance.now() - failedAt < 1000, 'no wait for a process that is known not to be Aux\'s');
  const sent = [], stuck = {...posing, version: '1.0.0.6', pace: 1, signal: (pid, signal) => { sent.push(`${signal} ${pid}`); if (signal === 'SIGKILL') impostor.close(), impostor.closeAllConnections(); }};
  let lookups = 0;
  const stuckAt = performance.now();
  assert.equal(await takeOver({...stuck, identify: async () => (lookups++, {pid: 4243, name: 'aux-daemon', aux: true})}), 'retry');
  const stuckFor = performance.now() - stuckAt;
  assert.ok(stuckFor >= 1000 && stuckFor < 2500, `an idle Aux daemon that ignores SIGTERM is replaced in ${Math.round(stuckFor)} ms`);
  assert.deepEqual([sent.splice(0), lookups], [['SIGTERM 4243', 'SIGKILL 4243'], 1]);
  // A holder that gave no usable answer gets the longer wait, and is looked up again before the SIGKILL: if the port has
  // passed to another process by then, that one is left alone.
  let holder = {pid: 4243, name: 'aux-daemon', aux: true};
  await assert.rejects(takeOver({...base, port: other.address().port, version: '1.0.0.6', identify: async () => holder, signal: (pid, signal) => { sent.push(`${signal} ${pid}`); holder = {pid: 78, name: 'python3', aux: false}; }}),
    /non-Aux daemon process: port \d+, held by aux-daemon \(pid 4243\)$/);
  assert.deepEqual(sent.splice(0), ['SIGTERM 4243']);
  holder = {pid: 4243, name: 'aux-daemon', aux: true};
  assert.equal(await takeOver({...base, port: other.address().port, version: '1.0.0.6', identify: async () => holder, signal: (pid, signal) => { sent.push(`${signal} ${pid}`); if (signal === 'SIGKILL') other.close(), other.closeAllConnections(); }}), 'retry');
  assert.deepEqual(sent, ['SIGTERM 4243', 'SIGKILL 4243']);
});

test('right after the switch to the successor key, an older daemon still proving with the P-256 key is asked to stop, signed with that key', async t => {
  // 767 left such a daemon alone; checked against the successor only, it would be unproven and signalled once idle.
  const {takeOver, staticKeys, createLogger} = server.bundle;
  const old = await startTestDaemon({env: {AUX_DAEMON_VERSION: '1.0.0.5'}});
  t.after(() => old.close());
  const pem = key => (key.type === 'public' ? key : createPublicKey(key)).export({type: 'spki', format: 'pem'});
  const successor = generateKeyPairSync('ec', {namedCurve: 'prime256v1'}), foreign = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const signedWith = [];
  const options = {host: '127.0.0.1', port: old.port, logger: createLogger({write() {}, console: false}), pace: 0.02, version: '1.0.0.6',
    signal: () => assert.fail('a proven daemon was signalled'),
    signChallenge: async (challenge, key) => {
      signedWith.push(key.equals(createPublicKey(old.privateKey)));
      return signChallenge(old.privateKey, challenge);
    }};
  await assert.rejects(takeOver({...options, keys: staticKeys([pem(successor.publicKey), pem(foreign.publicKey)])}), /cannot prove it is this installation's/,
    'a daemon of another installation is still refused');
  assert.equal(await takeOver({...options, keys: staticKeys([pem(successor.publicKey), pem(old.privateKey)])}), 'retry');
  await old.running.closed;
  assert.deepEqual(signedWith, [true], 'the stop request was signed with the key the old daemon proved itself with');
});

test('the process that holds a port is named by the system, and is Aux\'s daemon only by its signature', async () => {
  const {parseListeners, portOwner, AUX_DAEMON_REQUIREMENT} = await import(new URL('../src/server/port-owner.ts', import.meta.url).href);
  assert.deepEqual(parseListeners('p41572\ncaux-daemon\nu502\nf59\np7\ncnode\nu0\n'), [{pid: 41572, name: 'aux-daemon', uid: 502}, {pid: 7, name: 'node', uid: 0}]);
  const calls = [], faked = (listing, exitCode) => portOwner(async (file, args) => (calls.push([file, ...args].join(' ')), file.endsWith('lsof') ? {exitCode: 0, stdout: listing, stderr: ''} : {exitCode, stdout: '', stderr: ''}), 502);
  assert.deepEqual(await faked('p41572\ncaux-daemon\nu502\nf59\n', 0)(21520), {pid: 41572, name: 'aux-daemon', aux: true});
  assert.deepEqual(calls, ['/usr/sbin/lsof -nP -iTCP:21520 -sTCP:LISTEN -Fpcu', `/usr/bin/codesign --verify -R=${AUX_DAEMON_REQUIREMENT} 41572`]);
  assert.deepEqual(await faked('p41572\ncaux-daemon\nu502\n', 3)(21520), {pid: 41572, name: 'aux-daemon', aux: false}, 'a name is not an identity');
  calls.length = 0;
  assert.deepEqual([await faked('', 0)(1), await faked('p1\nca\nu502\np2\ncb\nu502\n', 0)(1), await faked('p1\nca\nu0\n', 0)(1)], [undefined, undefined, undefined], 'nobody, two listeners, another user\'s');
  assert.equal(calls.filter(call => call.includes('codesign')).length, 0);
  await assert.rejects(portOwner(async () => ({exitCode: null, stdout: '', stderr: '', error: Error('spawn EPERM')}))(1), /spawn EPERM/);
  // On this Mac, for real: the test's own daemon is held by this process, which is not Aux's daemon.
  if (process.platform === 'darwin') {
    const {execFile} = await import('node:child_process');
    const real = portOwner((file, args) => new Promise(resolve => execFile(file, args, (error, stdout, stderr) => resolve({exitCode: error ? error.code ?? null : 0, stdout, stderr}))));
    assert.deepEqual(await real(server.port), {pid: process.pid, name: 'node', aux: false});
  }
});

test('run as a process, the bundle starts on the home it is given, logs to its file and exits 0 on SIGINT', async () => {
  const {home, remove} = tempHome();
  try {
    const child = spawn(process.execPath, [path.join(DIST, record().entry)], {env: {PATH: process.env.PATH, AUX_HOME: home, AUX_PORT: '0', OPENAI_API_KEY: 'sk-from-a-shell', AUX_NATIVE_STAND_IN: '1'}, stdio: ['ignore', 'ignore', 'pipe']});
    let shown = '';
    child.stderr.on('data', chunk => { shown += chunk; });
    const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({code, signal})));
    const ready = await readyLine(home, child);
    assert.equal((await request(ready.port, 'GET', '/health')).body.pid, child.pid);
    assert.ok(existsSync(path.join(home, 'control/accounts.json')));
    child.kill('SIGINT');
    assert.deepEqual(await exit, {code: 0, signal: null});
    assert.match(shown, /\[Aux shutdown stage\] storage\.settled/);
    // With no home it says why and fails, and writes nothing.
    const refused = spawn(process.execPath, [path.join(DIST, record().entry)], {env: {PATH: process.env.PATH}, stdio: ['ignore', 'ignore', 'pipe']});
    let said = '';
    refused.stderr.on('data', chunk => { said += chunk; });
    assert.equal(await new Promise(resolve => refused.on('exit', resolve)), 1);
    assert.match(said, /^aux-daemon: No storage roots/);
    const unbound = spawn(process.execPath, [path.join(DIST, record().entry)], {env: {PATH: process.env.PATH, AUX_HOME: home, AUX_PORT: '0'}, stdio: ['ignore', 'ignore', 'pipe']});
    let told = '';
    unbound.stderr.on('data', chunk => { told += chunk; });
    assert.equal(await new Promise(resolve => unbound.on('exit', resolve)), 1);
    assert.match(told, /^aux-daemon: AUX_BROKER_NATIVE_UNAVAILABLE/);
  } finally {
    remove();
  }
});
