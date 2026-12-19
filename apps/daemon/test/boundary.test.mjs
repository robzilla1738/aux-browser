import assert from 'node:assert/strict';
import {createSign, generateKeyPairSync, hkdfSync, sign, verify} from 'node:crypto';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {PassThrough} from 'node:stream';
import {createWriteBoundary, markSettledBrokerError, nativeBroker, standInBroker} from '../src/boundary.ts';
import {nativeCdpSigner} from '../src/browser/installation-signer.ts';
import {nativeInstallationKeys, nativeRun, nativeTokenKey, TOKEN_KEY_INFO} from '../src/native-host.ts';

/** A binding whose members are plain data properties, neither writable nor configurable, as the host's are. */
const binding = members => Object.defineProperties({}, Object.fromEntries(Object.entries(members).map(([name, value]) => [name, {value, writable: false, configurable: false, enumerable: true}])));

const recordingBroker = () => {
  const calls = [];
  let closed = false, untracked = false, owner = true;
  const admit = () => {
    if (!owner) throw Object.assign(new Error('Current native broker owner is unavailable'), {code: 'AUX_BROKER_OWNER_UNAVAILABLE'});
    if (closed) throw Object.assign(new Error('Broker write admission is closed'), {code: 'AUX_BROKER_CLOSED'});
  };
  const members = {
    assertBrokerOwner() { calls.push('owner'); admit(); },
    withBrokerSync(fn) { calls.push('sync'); admit(); return fn(); },
    withBrokerAwaited(fn) {
      calls.push('awaited');
      admit();
      return fn().catch(error => { untracked = true; throw error; });
    },
    closeBrokerWriteAdmission() { calls.push('close admission'); closed = true; },
    noteUntrackedBrokerWork() { calls.push('untracked'); untracked = true; },
    captureSelectedBuiltinSession(accountId, sessionId) { calls.push(`capture ${accountId} ${sessionId}`); return {taskSessionPath: '/t'}; },
  };
  return {calls, members, native: nativeBroker(binding(members)), get untracked() { return untracked; }, loseOwner() { owner = false; }};
};
const memoryDatabase = () => new DatabaseSync(':memory:');

test('the six functions are read by descriptor: missing, writable, configurable or a getter refuses the start', () => {
  const {members} = recordingBroker();
  assert.equal(nativeBroker(undefined), undefined, 'no binding at all: the stand-in');
  const refused = /^Error: AUX_BROKER_NATIVE_UNAVAILABLE$/;
  const {captureSelectedBuiltinSession: _, ...five} = members;
  assert.throws(() => nativeBroker(binding(five)), refused);
  assert.throws(() => nativeBroker({...members}), refused, 'writable and configurable');
  assert.throws(() => nativeBroker(Object.defineProperties({}, Object.fromEntries(Object.entries(members).map(([name, value]) => [name, {value, writable: false, configurable: true}])))), refused);
  assert.throws(() => nativeBroker(Object.defineProperties({}, Object.fromEntries(Object.entries(members).map(([name, value]) => [name, {get: () => value, configurable: false}])))), refused);
  const host = binding({...members, assertBrokerOwner() { members.assertBrokerOwner(); return this; }});
  assert.equal(nativeBroker(host).assertBrokerOwner(), host, 'called on the binding');
});

test('a database allows only exec, prepare, close and read-only isOpen; every statement and iterator step runs under withBrokerSync, exec and prepare assert ownership', async () => {
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native});
  const database = boundary.database(memoryDatabase);
  broker.calls.length = 0;
  assert.equal(database.isOpen, true);
  assert.deepEqual(broker.calls, [], 'reading isOpen needs no ownership or sync call');
  assert.throws(() => { database.isOpen = false; }, TypeError);
  database.exec('CREATE TABLE t (v INTEGER)');
  assert.deepEqual(broker.calls, ['owner', 'sync']);
  broker.calls.length = 0;
  const insert = database.prepare('INSERT INTO t VALUES (?)');
  insert.run(1);
  insert.run(2);
  assert.deepEqual(broker.calls, ['owner', 'sync', 'sync', 'sync'], 'statement calls: no ownership assertion each');
  broker.calls.length = 0;
  assert.deepEqual([...database.prepare('SELECT v FROM t ORDER BY v').iterate()].map(row => row.v), [1, 2]);
  assert.deepEqual(broker.calls, ['owner', 'sync', 'sync', 'sync', 'sync', 'sync'], 'prepare, iterate, three steps');
  for (const name of ['function', 'loadExtension', 'open', 'location', 'backup']) assert.throws(() => database[name], /^Error: AUX_BROKER_SQLITE_METHOD_UNREVIEWED$/, name);
  const statement = database.prepare('SELECT 1');
  for (const name of ['sourceSQL', 'expandedSQL', 'finalize']) assert.throws(() => statement[name], /AUX_BROKER_SQLITE_METHOD_UNREVIEWED/, name);
  database.close();
  assert.equal(database.isOpen, false);
  database.close();
  assert.equal(database.isOpen, false);
  const unopened = createWriteBoundary({native: broker.native}).database(() => new DatabaseSync(':memory:', {open: false}));
  assert.equal(unopened.isOpen, false);
  const held = boundary.database(memoryDatabase);
  assert.equal(held.isOpen, true);
  await boundary.beginShutdown();
  assert.equal(held.isOpen, false, 'shutdown closes open databases and leaves isOpen readable');
});

test('a synchronous writer that answers a Promise is refused, and the work counts as untracked', () => {
  const stand = standInBroker(), boundary = createWriteBoundary({native: stand});
  assert.throws(() => boundary.sync(async () => 1), /^Error: AUX_BROKER_UNTRACKED_ASYNC$/);
  assert.equal(stand.untracked, true);
  assert.throws(() => stand.withBrokerAwaited(() => 1), /AUX_BROKER_EXPECTED_PROMISE/);
});

test('stopping refuses new resources but not writes; closing refuses writes; after shutdown the native side refuses too', async () => {
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native});
  let releaseStop, wrote = [];
  boundary.registerProducerStop(() => new Promise(resolve => { releaseStop = resolve; }));
  const shutdown = boundary.beginShutdown();
  assert.equal(boundary.beginShutdown(), shutdown);
  await new Promise(resolve => setImmediate(resolve));
  const closed = /^Error: AUX_BROKER_CLOSED$/;
  assert.throws(() => boundary.database(memoryDatabase), closed);
  assert.throws(() => boundary.registerProducerStop(() => {}), closed);
  assert.throws(() => boundary.watcher(() => ({close() {}})), closed);
  wrote.push(boundary.sync(() => 'sync while stopping'), await boundary.awaited(async () => 'awaited while stopping'));
  boundary.assertOwner();
  releaseStop();
  await shutdown;
  assert.deepEqual(wrote, ['sync while stopping', 'awaited while stopping']);
  assert.throws(() => boundary.sync(() => 1), closed);
  assert.throws(() => boundary.awaited(async () => 1), closed);
  assert.throws(() => boundary.assertOwner(), closed);
  assert.throws(() => broker.native.withBrokerSync(() => 1), /admission is closed/);
});

test('the close sequence, in order, with its diagnostic labels', async () => {
  const broker = recordingBroker(), labels = [], order = [];
  const boundary = createWriteBoundary({native: broker.native, diagnostic: (label, counts) => labels.push([label, counts.databases, counts.lifetimes])});
  boundary.registerProducerStop(() => order.push('producer stopped'));
  const watcher = boundary.watcher(() => ({close: async () => order.push('watcher closed')}));
  void watcher;
  let finishWrite;
  void boundary.awaited(() => new Promise(resolve => { finishWrite = () => (order.push('write finished'), resolve()); }));
  boundary.database(() => {
    const raw = memoryDatabase(), close = raw.close.bind(raw);
    return Object.assign(raw, {close: () => (order.push('database closed'), close())});
  });
  const log = new PassThrough();
  log.on('finish', () => order.push('log ended'));
  boundary.logStream(() => log);
  log.resume();
  const output = new PassThrough();
  boundary.outputStream(() => output);
  setTimeout(() => finishWrite(), 5);
  setTimeout(() => (order.push('output ended by its writer'), output.end(), output.resume()), 10);
  await boundary.beginShutdown();
  assert.deepEqual(order, ['producer stopped', 'watcher closed', 'write finished', 'database closed', 'log ended', 'output ended by its writer']);
  assert.deepEqual(labels.map(([label]) => label), ['producers', 'watchers', 'operations', 'databases', 'streams', 'lifetimes', 'admission'].flatMap(stage => [`broker.${stage}.start`, `broker.${stage}.settled`]));
  assert.deepEqual(labels.find(([label]) => label === 'broker.databases.start').slice(1), [1, 3], 'the watcher closed at stage 2; the database and two streams are still lifetimes');
  assert.deepEqual(labels.at(-1).slice(1), [0, 0]);
  assert.equal(broker.calls.at(-1), 'close admission');
  assert.equal(broker.untracked, false, 'a clean quit leaves nothing untracked');
});

test('a failing producer stop still lets shutdown close the databases and admission, notes untracked work, then rethrows', async () => {
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native});
  boundary.registerProducerStop(() => { throw new Error('the poll would not stop'); });
  const database = boundary.database(memoryDatabase);
  database.exec('CREATE TABLE t (v)');
  await assert.rejects(boundary.beginShutdown(), /the poll would not stop/);
  assert.ok(broker.calls.includes('untracked'));
  assert.equal(broker.calls.at(-1), 'close admission');
  assert.throws(() => database.exec('SELECT 1'), /AUX_BROKER_CLOSED/);
});

test('an awaited write: its error comes back; a browser-settled error is a known outcome, any other counts as unknown', async () => {
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native});
  const settled = markSettledBrokerError(new Error('the page went away'));
  await assert.rejects(boundary.awaited(async () => { throw settled; }), /the page went away/);
  assert.equal(broker.untracked, false, 'settled: the native side saw the work complete');
  await assert.rejects(boundary.awaited(async () => { throw new Error('disk full'); }), /disk full/);
  assert.equal(broker.untracked, true);
  await assert.rejects(boundary.beginShutdown(), /disk full/, 'the operation failure is the first failure');
});

test('work the stop itself ended (its "Aux is shutting down" reason) is a known outcome: the quit stays clean', async () => {
  const {shuttingDown} = await import('../src/background.ts');
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native}), reason = shuttingDown();
  // A model call or a browser action the stop aborted: it fails with the abort's reason, inside an awaited write.
  await assert.rejects(boundary.awaited(async () => { throw reason; }), {message: 'Aux is shutting down', code: 'AUX_BACKGROUND_ADMISSION_CLOSED'});
  assert.equal(broker.untracked, false, 'not unknown work');
  // Work refused admission once closing (background.ts assertOpen: an Error whose message is the code), inside a write
  // already running: memory's read of a chat starting its dream pass at quit (the 578 candidate's VM check).
  await assert.rejects(boundary.awaited(async () => { throw new Error('AUX_BACKGROUND_ADMISSION_CLOSED'); }), /AUX_BACKGROUND_ADMISSION_CLOSED/);
  assert.equal(broker.untracked, false, 'a refused admission is not unknown work either');
  await boundary.beginShutdown();
});

test('ownership: a lost owner refuses writes, registrations and the chat lease; the lease goes to the native host when owned', () => {
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native});
  assert.deepEqual(boundary.captureSelectedBuiltinSession(0, 'chat', Buffer.from('{}')), {taskSessionPath: '/t'});
  broker.loseOwner();
  const lost = /Current native broker owner is unavailable/;
  assert.throws(() => boundary.assertOwner(), lost);
  assert.throws(() => boundary.awaited(async () => 1), lost);
  assert.throws(() => boundary.database(memoryDatabase), lost);
  assert.throws(() => boundary.captureSelectedBuiltinSession(0, 'chat', Buffer.from('{}')), lost);
  assert.throws(() => createWriteBoundary().captureSelectedBuiltinSession(0, 'chat', Buffer.from('{}')), /snapshot is required/, 'the stand-in takes no lease');
});

const P256 = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const RAW_POINT = P256.publicKey.export({format: 'jwk'});
const point = Buffer.concat([Buffer.from([4]), Buffer.from(RAW_POINT.x, 'base64url'), Buffer.from(RAW_POINT.y, 'base64url')]);
const DEVICE_KEY = Buffer.alloc(32, 7);
const host = ({installed = true, fail} = {}) => {
  const commands = [];
  const run = (command, json) => {
    commands.push([command, JSON.parse(json)]);
    if (command === fail) return JSON.stringify({error: `${command} failed`});
    return JSON.stringify({
      'get-public-keys': {scheme: 'p256_v1', sig: point.toString('base64'), kem: ''},
      'dk-unwrap': {dk: DEVICE_KEY.toString('base64')},
      'install-status': {installed, scheme: 'p256_v1'},
      'install-init': {scheme: 'p256_v1', sig_pub: '', kem_pub: ''},
      'cdp-sign': {signature: sign('sha256', Buffer.from(JSON.parse(json).challenge ?? '', 'base64'), P256.privateKey).toString('base64')},
    }[command] ?? {error: 'unknown command'});
  };
  return {commands, run: nativeRun(binding({run}))};
};

test('the installation key from get-public-keys verifies a challenge signed with it (5.3)', () => {
  const {run} = host();
  const [key] = nativeInstallationKeys(run).publicKeys();
  const message = Buffer.concat([Buffer.from('Aux Daemon Auth v1'), Buffer.from([0]), Buffer.alloc(32, 9)]);
  const signature = createSign('sha256').update(message).sign(P256.privateKey);
  assert.ok(verify('sha256', message, key, signature));
  const ml = generateKeyPairSync('ml-dsa-65'), raw = Buffer.from(ml.publicKey.export({format: 'jwk'}).pub, 'base64url');
  const [pqKey] = nativeInstallationKeys(nativeRun(binding({run: () => JSON.stringify({scheme: 'pq_v1', sig: raw.toString('base64')})}))).publicKeys();
  assert.ok(verify(null, message, pqKey, sign(null, message, ml.privateKey)));
  assert.throws(() => nativeInstallationKeys(nativeRun(binding({run: () => JSON.stringify({scheme: 'pq_v1', sig: 'AA=='})}))).publicKeys(), /not an ML-DSA-65 public key/);
  assert.throws(() => nativeInstallationKeys(nativeRun(binding({run: () => JSON.stringify({scheme: 'rsa_v9', sig: 'AA=='})}))).publicKeys(), /scheme is not supported: rsa_v9/);
  const short = nativeRun(binding({run: () => JSON.stringify({scheme: 'p256_v1', sig: Buffer.alloc(64).toString('base64')})}));
  assert.throws(() => nativeInstallationKeys(short).publicKeys(), /uncompressed P-256 point/);
});

test('the browser\'s DevTools challenge goes to cdp-sign as it is (base64) and its signature comes back (1.2)', () => {
  const {run, commands} = host(), challenge = Buffer.alloc(32, 5).toString('base64');
  const signature = nativeCdpSigner(run)(challenge);
  assert.deepEqual(commands.at(-1), ['cdp-sign', {challenge}]);
  assert.ok(verify('sha256', Buffer.from(challenge, 'base64'), P256.publicKey, Buffer.from(signature, 'base64')));
  // Each refusal is logged by name and thrown: no signature, the host's error, and a daemon that no longer owns the home
  // (which asks nothing of the host).
  const warned = [], logger = {warn: (message, fields) => warned.push([message, fields.error])};
  assert.throws(() => nativeCdpSigner(nativeRun(binding({run: () => JSON.stringify({signature: ''})})), {logger})(challenge), /gave no signature/);
  assert.throws(() => nativeCdpSigner(host({fail: 'cdp-sign'}).run, {logger})(challenge), /cdp-sign failed/);
  const lost = host();
  assert.throws(() => nativeCdpSigner(lost.run, {logger, assertOwner: () => { throw new Error('AUX_BROKER_OWNER_UNAVAILABLE'); }})(challenge), /AUX_BROKER_OWNER_UNAVAILABLE/);
  assert.deepEqual(lost.commands, []);
  const named = '[Browser] The installation key could not sign the browser\'s DevTools challenge';
  assert.deepEqual(warned, [[named, 'The installation key gave no signature'], [named, 'cdp-sign failed'], [named, 'AUX_BROKER_OWNER_UNAVAILABLE']]);
});

test('the token key is HKDF-SHA-256 of the device key with Aux\'s label, the same on every start (5.4)', () => {
  const {run} = host();
  const key = nativeTokenKey(run)();
  assert.deepEqual(Buffer.from(key), Buffer.from(hkdfSync('sha256', DEVICE_KEY, Buffer.alloc(0), TOKEN_KEY_INFO, 32)));
  assert.deepEqual(nativeTokenKey(run)(), key);
  const broken = nativeRun(binding({run: () => JSON.stringify({dk: Buffer.alloc(16).toString('base64')})}));
  assert.throws(() => nativeTokenKey(broken)(), /not 32 bytes/);
  assert.throws(() => nativeTokenKey(host({fail: 'dk-unwrap'}).run)(), /dk-unwrap failed/);
});

test('a browser action the daemon refused before sending (no window, the task changed or closed) is a known outcome', async () => {
  // The dev-ui-186 host run: a chat with no window asked the REPL for a tab; runOwnedBrowserAction refused it, and that
  // refusal, counted as unknown work, made the quit at the end of the run unclean (broker.failed).
  const broker = recordingBroker(), boundary = createWriteBoundary({native: broker.native});
  const refused = Object.assign(new Error('An explicit regular profile, account and task window are required.'), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});
  await assert.rejects(boundary.awaited(async () => { throw refused; }), /task window are required/);
  assert.equal(broker.untracked, false, 'the refusal is not unknown work');
  await assert.rejects(boundary.awaited(async () => { throw null; }), error => error === null, 'a bare rejection passes through as itself');
  assert.equal(broker.untracked, true, 'the bare one is unknown work');
});
