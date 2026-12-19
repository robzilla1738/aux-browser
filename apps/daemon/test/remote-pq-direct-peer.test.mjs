import assert from 'node:assert/strict';

import {createECDH, createHash, createHmac, decapsulate, generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';

import {mkdtempSync, rmSync} from 'node:fs';

import {tmpdir} from 'node:os';

import {join} from 'node:path';

import {test} from 'node:test';

import net from 'node:net';

import {SealedSession as CliSealedSession, sessionKeys} from '../../remote-cli/aux.mjs';

import {remotePqCliAdmission} from '../../remote-cli/pq-admission.mjs';

import {mlKemRaw, remotePqCustody, remotePqSessionKeys} from '../../remote-cli/pq-remote.mjs';

import {startRemotePqV3Client} from '../../remote-cli/pq-v3-client.mjs';

import {remoteCustody, REMOTE_IDENTITY_KEY} from '../src/remote/custody.ts';

import {createDirectPeer, PhoneNotPaired, ReattachRefused} from '../src/remote/direct-peer.ts';

import {createDirectRuntime} from '../src/remote/direct-runtime.ts';

import {REMOTE_PQ_CONTROL_PATH} from '../src/remote/pq-admission.ts';

import {remotePqMacCustody} from '../src/remote/pq-custody.ts';

import {isAllowedProcedure as macAllowsProcedure} from '../src/remote/protocol.ts';

import {newIdentity, SealedSession} from '../src/remote/sealed-session.ts';

import {createParkedSessions, deriveReattach, reattachProof} from '../src/remote/reattach.ts';

import {signRemotePqV3Client, verifyRemotePqV3Host} from '../../remote-cli/pq-v3-identity.mjs';

const b64 = bytes => Buffer.from(bytes).toString('base64url');

const ecdh = privateKey => {
  const key = createECDH('prime256v1');
  if (privateKey) key.setPrivateKey(privateKey);
  else key.generateKeys();
  return key;
};

function fixture(t, {local = false, route = 'peer', daemons = 1} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aux-pq-direct-peer-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const host = newIdentity(randomUUID()), client = newIdentity(randomUUID());
  const relayHostId = local ? undefined : randomUUID(), accountId = 42, generation = route === 'peer' ? 7 : 1;
  const scope = local
    ? JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(host.publicKey).digest('base64url')])
    : JSON.stringify(['incarnation-1', 'user-1', relayHostId]);
  const values = new Map(), calls = [], relay = {carriesV3: true}, marked = {value: false};
  const relayEnrollment = () => relay.carriesV3 ? relayHostId : undefined;
  const clientPrivateP256 = b64(client.privateKey);
  const custodyIn = directory => {
    const kept = remotePqCustody(directory);
    return [kept, kept.pairing(local ? host.id : relayHostId, {deviceId: client.id, hostId: host.id,
      ...(local ? {} : {relayHostId}), accountId, local, hostP256: b64(host.publicKey), pairedAt: '2026-12-01T00:00:00.000Z'})];
  };
  let [cliCustody, pairing] = custodyIn(home);
  /** The CLI's custody folder is lost: a fresh one, with a new ML-DSA key, for the same pairing. */
  const loseCustody = () => {
    rmSync(join(home, 'pq-remote'), {recursive: true});
    [cliCustody, pairing] = custodyIn(home);
  };
  const cliLegacy = () => cliCustody.binding(pairing) === undefined;
  // The binding items as the Keychain keeps them; `fault.on` makes every read of them fail, and `fault.reads` counts reads.
  const fault = {on: false, reads: 0};
  const v6 = {read: key => {
    fault.reads++;
    if (fault.on) throw new Error('Remote post-quantum secure storage failed');
    return values.get(key);
  }, add(key, value) {
    if (!values.has(key)) { values.set(key, value); return 'added'; }
    return values.get(key) === value ? 'same' : 'changed';
  }};
  const custody = remotePqMacCustody(v6);
  // Each runtime is a daemon of the same home: its own custody objects over the same stored items.
  const runtimes = [];
  if (route !== 'peer') {
    const saved = new Map([[REMOTE_IDENTITY_KEY, JSON.stringify({id: host.id, privateKey: b64(host.privateKey)})]]);
    const store = {read: key => saved.get(key), save: (key, value) => saved.set(key, value), clear: key => saved.delete(key)};
    remoteCustody(store).approve(accountId, scope, client.id, 'CLI', client.publicKey);
    for (let daemon = 0; daemon < daemons; daemon++) {
      const runtime = createDirectRuntime({custody: remoteCustody(store), name: 'Studio', pairingScope: () => scope, allowedAccount: () => true,
        postQuantum: {custody: remotePqMacCustody(v6), relayHostId: relayEnrollment}, call: async (id, path) => (calls.push([id, path]), {ok: true}),
        openLocal: () => assert.fail('No stream opens in this fixture'), log: () => {},
        ...(route === 'lan' ? {listen: {address: '127.0.0.1', port: 0, addresses: () => [], advertise: false}} : {})});
      t.after(() => runtime.stop());
      runtimes.push(runtime);
    }
  }
  const runtime = runtimes[0];
  const port = route === 'lan' ? runtime.invite(accountId, relayHostId).then(({url}) => Number(new URL(url).searchParams.get('p'))) : undefined;

  async function openTransport(daemon = 0) {
    const emitted = [], waiting = [];
    const take = () => emitted.length ? Promise.resolve(emitted.shift()) : new Promise(resolve => waiting.push(resolve));
    const deliver = frame => waiting.length ? waiting.shift()(frame) : emitted.push(frame);
    const directPeer = () => createDirectPeer({host, acceptsLocal: local, approved: async (id, device) => id === accountId && device === client.id
      ? {accountId, scope, generation, publicKey: client.publicKey, pq: marked.value} : undefined,
    postQuantum: {custody, relayHostId: relayEnrollment, mark: () => { marked.value = true; }},
    approvePairing: () => assert.fail('An existing pairing needs no approval'),
    call: async (id, path) => (calls.push([id, path]), {ok: true}),
    openLocal: () => assert.fail('No stream opens in this fixture')}, {
      send: deliver,
      close() {},
    });
    let receive, close;
    if (route === 'lan') {
      const socket = net.connect(await port, '127.0.0.1');
      await new Promise(resolve => socket.once('connect', resolve));
      let buffered = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
          const length = buffered.readUInt32BE(0);
          deliver(buffered.subarray(4, 4 + length));
          buffered = buffered.subarray(4 + length);
        }
      });
      receive = frame => {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(frame.length);
        socket.write(Buffer.concat([header, frame]));
      };
      close = () => socket.destroy();
      // A closed transport reads as `null`, so a refused hello is seen rather than waited on.
      socket.on('close', () => deliver(null));
    } else {
      const peer = runtime ? runtimes[daemon].openRelayPeer(accountId, frame => deliver(Buffer.from(frame)), () => deliver(null)) : directPeer();
      receive = frame => runtime ? peer.receive(frame.toString('utf8')) : peer.receive(frame);
      close = () => peer.close();
    }
    t.after(close);
    return {receive, take, close};
  }

  async function connect(daemon = 0) {
    const {receive, take, close} = await openTransport(daemon);
    const ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
    const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId,
      ...(local ? {scope: 'local'} : {}),
      deviceId: client.id, phoneName: 'CLI', phonePub: b64(client.publicKey), ephPub: b64(ephemeral.getPublicKey()),
      nonce: b64(randomBytes(16)), kemPub: b64(mlKemRaw(kem.publicKey))}));
    await receive(clientHello);
    const hostHello = await take(), answer = JSON.parse(hostHello);
    const staticShared = ecdh(client.privateKey).computeSecret(host.publicKey);
    const keys = sessionKeys({ephemeralShared: ephemeral.computeSecret(Buffer.from(answer.ephPub, 'base64url')),
      staticShared, kemShared: decapsulate(kem.privateKey, Buffer.from(answer.kemCt, 'base64url')),
      hello: clientHello, hostHello});
    const staticSharedHash = createHash('sha256').update(staticShared).digest();
    staticShared.fill(0);
    const proof = createHmac('sha256', keys.confirm).update('client').update(keys.salt).digest();
    await receive(Buffer.from(JSON.stringify({type: 'auth', proof: b64(proof)})));
    const welcome = JSON.parse(await take());
    const cli = answer.pqUpgrade === true ? remotePqCliAdmission({custody: cliCustody, pairing, clientPrivateP256, confirmed: {clientHello, hostHello,
      staticSharedHash, confirmationKey: keys.confirm, hostProof: Buffer.from(welcome.proof, 'base64url'), hybrid: true}}) : undefined;
    const wire = new CliSealedSession({hostId: host.id, deviceId: client.id, accountId}, keys.clientToHost, keys.hostToClient);
    let nextId = 0;
    const request = async (path, payload, dropReply = false) => {
      const header = {ch: 'rpc', id: `request-${++nextId}`, dir: 'req', path};
      await receive(Buffer.from(JSON.stringify({...header, frame: wire.seal(header, {...header, payload})})));
      const reply = JSON.parse(await take());
      return dropReply ? undefined : wire.open(reply, reply.frame);
    };
    return {cli, request, salt: b64(keys.salt), offered: answer.pqUpgrade === true, close};
  }

  async function connectV3(daemon = 0) {
    const {receive, take, close} = await openTransport(daemon);
    const started = startRemotePqV3Client({custody: cliCustody, pairing, clientPrivateP256});
    await receive(started.clientHello);
    const offered = started.acceptHostHello(await take());
    await receive(offered.auth);
    const keys = offered.acceptWelcome(await take());
    const wire = new CliSealedSession(keys.route, keys.clientToHost, keys.hostToClient, 3);
    let nextId = 0;
    const request = async (path, payload) => {
      const header = {ch: 'rpc', id: `v3-request-${++nextId}`, dir: 'req', path};
      await receive(Buffer.from(JSON.stringify({...header, frame: wire.seal(header, {...header, payload})})));
      const reply = JSON.parse(await take());
      return wire.open(reply, reply.frame);
    };
    return {request, close};
  }
  /** A version 3 session as the phone keeps it for a reattach (reattach.ts): its own copy of the CLI's version 3 client
   * that also derives the reattach ID and key before the confirmation key goes, and a sealed session with its counters. */
  async function connectReattachable(daemon = 0) {
    const transport = await openTransport(daemon);
    const binding = cliCustody.binding(pairing);
    const oldStatic = ecdh(Buffer.from(clientPrivateP256, 'base64url')), ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
    const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 3, mode: 'resume', accountId: binding.accountId,
      deviceId: binding.deviceId, phonePub: binding.clientP256, mlDsaPub: binding.clientMlDsa, ephPub: b64(ephemeral.getPublicKey()),
      nonce: b64(randomBytes(16)), kemPub: b64(mlKemRaw(kem.publicKey)), ...(local ? {scope: 'local'} : {})}));
    await transport.receive(clientHello);
    const hostHello = await transport.take(), answer = JSON.parse(hostHello), hellos = {clientHello, hostHello};
    const keys = remotePqSessionKeys({ephemeralShared: ephemeral.computeSecret(Buffer.from(answer.ephPub, 'base64url')),
      staticShared: oldStatic.computeSecret(Buffer.from(binding.hostP256, 'base64url')),
      kemShared: decapsulate(kem.privateKey, Buffer.from(answer.kemCt, 'base64url')), clientHello, hostHello});
    const proof = side => createHmac('sha256', keys.confirm).update(side).update(keys.salt).digest('base64url');
    await transport.receive(Buffer.from(JSON.stringify({type: 'auth', v: 3, proof: proof('client'),
      signature: b64(signRemotePqV3Client(cliCustody, binding, hellos))})));
    const welcome = JSON.parse(await transport.take());
    assert.equal(welcome.proof, proof('host'));
    assert.ok(verifyRemotePqV3Host(binding, hellos, Buffer.from(welcome.signature, 'base64url')));
    const route = {hostId: binding.hostId, deviceId: binding.deviceId, accountId: binding.accountId};
    const state = {route, reattach: deriveReattach(keys.confirm, keys.salt),
      session: new SealedSession(route, keys.clientToHost, keys.hostToClient, 'client', 3)};
    return {...sealedLink(transport, state), state};
  }
  let nextId = 0;
  /** Calls over `transport` with the phone's side of `state`. */
  function sealedLink({receive, take, close}, state) {
    const send = async (path, payload) => {
      const header = {ch: 'rpc', id: `reattach-${++nextId}`, dir: 'req', path};
      await receive(Buffer.from(JSON.stringify({...header, frame: state.session.seal(header, {...header, payload})})));
    };
    return {send, take, close, async request(path, payload) {
      await send(path, payload);
      const reply = await take();
      if (reply === null) return null;
      const parsed = JSON.parse(reply);
      return state.session.open(parsed, parsed.frame);
    }};
  }
  /** A reattach hello for `state` on a new transport; what the Mac answered (null when it closed instead). `claim` changes
   * what the hello states, `key` what proves it. On a welcome the phone checks it and moves its counters as the Mac did. */
  async function reattach(state, {daemon = 0, claim: changed = {}, key = state.reattach.key, check = true} = {}) {
    const transport = await openTransport(daemon);
    const claim = {sid: state.reattach.sid, nonce: b64(randomBytes(16)), sent: Number(state.session.sent),
      received: Number(state.session.received), ...changed};
    const hello = Buffer.from(JSON.stringify({type: 'hello', v: 3, mode: 'reattach', accountId: state.route.accountId,
      deviceId: state.route.deviceId, sid: claim.sid, nonce: claim.nonce, sent: claim.sent, received: claim.received,
      proof: reattachProof(key, 'client', state.route, claim).toString('base64url')}));
    await transport.receive(hello);
    const reply = await transport.take();
    if (reply === null) return {welcome: null, hello, transport};
    const welcome = JSON.parse(reply);
    if (check) {
      const answer = {nonce: welcome.nonce, sent: welcome.sent, received: welcome.received};
      assert.equal(welcome.proof, reattachProof(state.reattach.key, 'host', state.route, claim, answer).toString('base64url'));
      assert.equal(welcome.received, claim.sent + 1);
      assert.ok(welcome.sent >= claim.received);
      state.session.resume(BigInt(claim.sent) + 1n, BigInt(welcome.sent) + 1n);
    }
    return {welcome, hello, transport, ...sealedLink(transport, state)};
  }
  /** Commits the pairing's binding over a version 2 session, as a phone's migration does. */
  async function migrate() {
    const link = await connect();
    const accepted = (await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.offer())).payload;
    link.cli.commit((await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.accept(accepted))).payload);
    link.close();
  }
  return {connect, connectV3, connectReattachable, reattach, migrate, openTransport, runtimes, custody, cliLegacy, relay, calls, client,
    accountId, scope, generation, fault, marked, loseCustody};
}

for (const route of ['relay', 'lan']) test(`configured ${route} runtime recovers a lost PQ commit reply without a new pairing approval`, {timeout: 10_000}, async t => {
  const f = fixture(t, {route}), link = await f.connect();
  assert.deepEqual((await link.request('sessions.list', {})).payload, {ok: true});
  const accepted = (await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.offer())).payload;
  assert.equal(f.custody.binding(f.accountId, f.scope, f.client.id, f.generation)?.phase, 'pending');
  assert.equal((await link.request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.accept(accepted), true);
  assert.equal(f.custody.binding(f.accountId, f.scope, f.client.id, f.generation)?.phase, 'committed');
  link.close();
  const retry = await f.connect();
  assert.equal(f.cliLegacy(), false);
  assert.equal((await retry.request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  const nextAccept = (await retry.request(REMOTE_PQ_CONTROL_PATH, retry.cli.offer())).payload;
  const committed = (await retry.request(REMOTE_PQ_CONTROL_PATH, retry.cli.accept(nextAccept))).payload;
  assert.equal(retry.cli.commit(committed).phase, 'committed');
  retry.close();
  const upgraded = await f.connectV3();
  assert.deepEqual((await upgraded.request('sessions.list', {})).payload, {ok: true});
  assert.deepEqual(f.calls, [[f.accountId, 'sessions.list'], [f.accountId, 'sessions.list']]);
});

for (const local of [false, true]) test(`${local ? 'local' : 'account'} lost final sealed reply resumes on a fresh Mac peer without another approval`, async t => {
  const f = fixture(t, {local}), first = await f.connect();
  const offered = first.cli.offer();
  const accepted = (await first.request(REMOTE_PQ_CONTROL_PATH, offered)).payload;
  const acknowledged = first.cli.accept(accepted);
  await first.request(REMOTE_PQ_CONTROL_PATH, acknowledged, true);
  assert.equal(f.custody.binding(f.accountId, f.scope, f.client.id, f.generation)?.phase, 'committed');
  assert.equal(f.cliLegacy(), false);
  first.close();

  const retry = await f.connect();
  assert.notEqual(retry.salt, first.salt);
  assert.equal(f.cliLegacy(), false);
  assert.equal((await retry.request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  const nextOffer = retry.cli.offer();
  assert.equal(nextOffer.clientMlDsa, offered.clientMlDsa);
  const nextAccept = (await retry.request(REMOTE_PQ_CONTROL_PATH, nextOffer)).payload;
  assert.equal(nextAccept.hostMlDsa, accepted.hostMlDsa);
  const nextAck = retry.cli.accept(nextAccept);
  const nextCommit = (await retry.request(REMOTE_PQ_CONTROL_PATH, nextAck)).payload;
  assert.equal(retry.cli.commit(nextCommit).phase, 'committed');
  assert.equal(f.custody.binding(f.accountId, f.scope, f.client.id, f.generation)?.phase, 'committed');
  retry.close();
  const upgraded = await f.connectV3();
  assert.deepEqual((await upgraded.request('sessions.list', {})).payload, {ok: true});
  assert.deepEqual(f.calls, [[f.accountId, 'sessions.list']]);
});

for (const local of [false, true]) test(`${local ? 'local' : 'account'} pairing: the Mac starts the migration only when the relay can carry it, finishes a begun one regardless, and closes other version 2 sessions to calls`, async t => {
  const f = fixture(t, {local});
  if (!local) {
    // An account whose relay doesn't carry version 3 yet: nothing offered, calls run on version 2, an offer is a call it doesn't have.
    f.relay.carriesV3 = false;
    const waiting = await f.connect();
    assert.equal(waiting.offered, false);
    assert.deepEqual((await waiting.request('sessions.list', {})).payload, {ok: true});
    assert.equal((await waiting.request(REMOTE_PQ_CONTROL_PATH, {stage: 'offer'})).error.code, 'FORBIDDEN');
    waiting.close();
    f.relay.carriesV3 = true;
  }
  const link = await f.connect();
  assert.equal(link.offered, true);
  link.cli.accept((await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.offer())).payload);
  assert.equal(f.custody.binding(f.accountId, f.scope, f.client.id, f.generation)?.phase, 'pending');
  link.close();
  // Begun, the migration goes on even while the relay link can't carry version 3: its binding names the enrollment.
  if (!local) f.relay.carriesV3 = false;
  const retry = await f.connect();
  assert.equal(retry.offered, true);
  const accepted = (await retry.request(REMOTE_PQ_CONTROL_PATH, retry.cli.offer())).payload;
  assert.equal(retry.cli.commit((await retry.request(REMOTE_PQ_CONTROL_PATH, retry.cli.accept(accepted))).payload).phase, 'committed');
  assert.deepEqual((await retry.request('sessions.list', {})).payload, {ok: true});
  retry.close();
  // Migrated, any other version 2 session gets no call through.
  const downgraded = await f.connect();
  assert.equal((await downgraded.request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  downgraded.close();
  const upgraded = await f.connectV3();
  assert.deepEqual((await upgraded.request('sessions.list', {})).payload, {ok: true});
  assert.equal(f.calls.length, local ? 2 : 3);
});

test('a pairing that never migrated never reads the binding items; one that did fails closed on them', async t => {
  const f = fixture(t);
  f.fault.on = true;
  const link = await f.connect();
  assert.equal(link.offered, true);
  assert.deepEqual((await link.request('sessions.list', {})).payload, {ok: true});
  assert.deepEqual((await link.request('sessions.list', {})).payload, {ok: true});
  assert.equal(f.fault.reads, 0, 'neither the hello nor a call read them');
  link.close();
  f.fault.on = false;
  const migrating = await f.connect();
  migrating.cli.commit((await migrating.request(REMOTE_PQ_CONTROL_PATH,
    migrating.cli.accept((await migrating.request(REMOTE_PQ_CONTROL_PATH, migrating.cli.offer())).payload))).payload);
  assert.equal(f.marked.value, true);
  migrating.close();
  f.fault.on = true;
  await assert.rejects(f.connect(), /secure storage failed/);
  await assert.rejects(f.connectV3(), /secure storage failed/);
  assert.equal(f.calls.length, 2);
});

test('a binding one daemon of the home makes shuts the version 2 sessions another daemon has open', {timeout: 10_000}, async t => {
  const f = fixture(t, {route: 'relay', daemons: 2});
  const open = await f.connect(1);
  assert.deepEqual((await open.request('sessions.list', {})).payload, {ok: true});
  const reads = f.fault.reads;
  assert.deepEqual((await open.request('sessions.list', {})).payload, {ok: true});
  assert.equal(f.fault.reads, reads, 'an unmarked pairing reads only its device record');
  const link = await f.connect(0);
  assert.equal(link.cli.commit((await link.request(REMOTE_PQ_CONTROL_PATH,
    link.cli.accept((await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.offer())).payload))).payload).phase, 'committed');
  assert.equal((await open.request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  assert.equal((await (await f.connect(1)).request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  assert.deepEqual((await (await f.connectV3(1)).request('sessions.list', {})).payload, {ok: true});
  assert.equal(f.calls.length, 3);
});

for (const route of ['peer', 'relay']) test(`${route}: a device that lost the key its pairing was bound to is told to pair again, once`, async t => {
  const f = fixture(t, {route});
  const link = await f.connect();
  link.cli.commit((await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.accept((await link.request(REMOTE_PQ_CONTROL_PATH, link.cli.offer())).payload))).payload);
  link.close();
  f.loseCustody();
  const lost = await f.connect();
  assert.equal(lost.offered, true);
  assert.equal((await lost.request(REMOTE_PQ_CONTROL_PATH, lost.cli.offer())).error.code, 'PAIRING_REQUIRED');
  assert.equal((await lost.request('sessions.list', {})).error.code, 'UPDATE_REQUIRED');
  assert.equal(f.custody.binding(f.accountId, f.scope, f.client.id, f.generation).phase, 'committed');
  assert.equal(f.calls.length, 0);
});

for (const route of ['relay', 'lan']) test(`${route}: a version 3 session reattaches on a new transport in one round trip, its counters only moving forward`, {timeout: 20_000}, async t => {
  const f = fixture(t, {route});
  await f.migrate();
  const first = await f.connectReattachable();
  assert.deepEqual((await first.request('sessions.list', {})).payload, {ok: true});
  // A call whose reply the phone never reads, and one frame it sealed that never reached the Mac: both are skipped.
  await first.send('sessions.list', {});
  first.state.session.seal({ch: 'rpc', id: 'lost', dir: 'req', path: 'sessions.list'}, {});
  const before = {sent: first.state.session.sent, received: first.state.session.received};
  const second = await f.reattach(first.state);
  assert.equal(second.welcome.mode, 'reattach');
  // The transport that carried it is closed: nothing more is sealed or opened on it.
  const rest = [];
  for (let frame; (frame = await first.take()) !== null;) rest.push(frame);
  assert.ok(rest.length <= 1);
  assert.equal(first.state.session.sent, before.sent + 1n);
  assert.ok(first.state.session.received >= before.received + 1n);
  assert.deepEqual((await second.request('sessions.list', {n: 2})).payload, {ok: true});
  // Its transport ends; the session waits for the next one.
  second.close();
  const third = await f.reattach(first.state);
  assert.ok(third.welcome);
  assert.deepEqual((await third.request('sessions.list', {})).payload, {ok: true});
});

for (const route of ['relay', 'lan']) test(`${route}: a reattach that doesn't hold is refused and the phone's full handshake still works`, {timeout: 30_000}, async t => {
  const f = fixture(t, {route});
  await f.migrate();
  const link = await f.connectReattachable();
  assert.deepEqual((await link.request('sessions.list', {})).payload, {ok: true});
  const {state} = link;
  const refused = async (options, why) => assert.equal((await f.reattach(state, {...options, check: false})).welcome, null, why);
  await refused({key: Buffer.alloc(32, 7)}, 'a wrong reattach key');
  await refused({claim: {sid: Buffer.alloc(16, 9).toString('base64url')}}, 'an unknown session');
  await refused({claim: {sent: Number(state.session.sent) - 1}}, 'a send counter going backwards');
  await refused({claim: {received: Number(state.session.received) + 5}}, 'more received than the Mac sent');
  // None of those touched the session: the right hello still reattaches it, and that hello can't be replayed.
  const good = await f.reattach(state);
  assert.ok(good.welcome);
  const replay = await f.openTransport();
  await replay.receive(good.hello);
  assert.equal(await replay.take(), null, 'a replayed hello names a counter already spent');
  assert.deepEqual((await good.request('sessions.list', {})).payload, {ok: true});
  // The full version 3 handshake on a fresh transport is always there.
  const fresh = await f.connectReattachable();
  assert.deepEqual((await fresh.request('sessions.list', {})).payload, {ok: true});
  // It replaced the device's parked session: the earlier one no longer reattaches.
  good.close();
  await refused({}, 'a session replaced by a newer one');
});

for (const route of ['relay', 'lan']) test(`${route}: a revoke, a changed approval, another daemon or a version 2 session never reattaches`, {timeout: 30_000}, async t => {
  const f = fixture(t, {route, daemons: 2});
  // A version 2 session is never parked: a hello naming one is refused.
  const legacy = await f.connect();
  assert.deepEqual((await legacy.request('sessions.list', {})).payload, {ok: true});
  legacy.close();
  await f.migrate();
  const link = await f.connectReattachable();
  const v2Claim = {route: link.state.route, reattach: deriveReattach(Buffer.alloc(32, 1), Buffer.alloc(32, 2)), session: link.state.session};
  assert.equal((await f.reattach(v2Claim, {check: false})).welcome, null);
  // Another daemon of the home (or this one restarted) holds no session. (The fixture's listener is the first daemon's.)
  if (route === 'relay') assert.equal((await f.reattach(link.state, {daemon: 1, check: false})).welcome, null);
  assert.ok((await f.reattach(link.state)).welcome);
  // The device removed on the Mac: the session goes with it.
  assert.equal(f.runtimes[0].revoke(f.accountId, f.client.id), true);
  assert.equal((await f.reattach(link.state, {check: false})).welcome, null);
});

test('parked sessions are memory only: one per device, wiped when they expire, and dropped by account or device', async () => {
  const {createParkedSessions} = await import('../src/remote/reattach.ts');
  const parked = createParkedSessions({parkMs: 30});
  const session = () => new SealedSession({hostId: 'h', deviceId: 'd', accountId: 1}, Buffer.alloc(32, 1), Buffer.alloc(32, 2), 'host', 3);
  const entry = (deviceId, accountId = 1) => ({accountId, deviceId, kind: 'account', scope: 's', generation: 1, publicKey: Buffer.alloc(65),
    binding: '{}', sid: Buffer.alloc(16, deviceId.length).toString('base64url'), key: Buffer.alloc(32, 5), session: session(),
    route: {hostId: 'h', deviceId, accountId}, owner: {}, detach: () => {}});
  const a = entry('a'), b = entry('bb'), c = entry('ccc', 2);
  for (const each of [a, b, c]) parked.park(each);
  assert.equal(parked.size, 3);
  // A newer session for a device replaces the older one, whose reattach key is wiped.
  const newer = entry('a');
  parked.park(newer);
  assert.equal(parked.size, 3);
  assert.ok(a.key.every(byte => byte === 0));
  assert.equal(parked.find(1, 'a', a.sid), parked.find(1, 'a', newer.sid));
  parked.dropAccount(2);
  assert.equal(parked.find(2, 'ccc', c.sid), undefined);
  parked.dropDevice(1, 'bb');
  assert.equal(parked.size, 1);
  // Its transport ends: it waits parkMs, then goes, keys and all.
  const held = parked.find(1, 'a', newer.sid);
  parked.detached(held.owner);
  assert.ok(parked.find(1, 'a', newer.sid));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(parked.find(1, 'a', newer.sid), undefined);
  assert.equal(parked.size, 0);
  assert.throws(() => held.session.seal({ch: 'rpc', id: 'x', dir: 'res', path: 'p'}, {}), /exhausted/);
});

test('reattach material and proofs match the phone\'s vectors', async () => {
  const {readFileSync} = await import('node:fs');
  const vectors = JSON.parse(readFileSync(new URL('./remote-reattach-vectors.json', import.meta.url), 'utf8'));
  const {sid, key} = deriveReattach(Buffer.from(vectors.confirmHex, 'hex'), Buffer.from(vectors.saltHex, 'hex'));
  assert.deepEqual([sid, key.toString('hex')], [vectors.sid, vectors.keyHex]);
  assert.equal(reattachProof(key, 'client', vectors.route, vectors.client).toString('base64url'), vectors.clientProof);
  assert.equal(reattachProof(key, 'host', vectors.route, vectors.client, vectors.host).toString('base64url'), vectors.hostProof);
});

test('a session only moves its counters forward', () => {
  const session = new SealedSession({hostId: 'h', deviceId: 'd', accountId: 1}, Buffer.alloc(32, 1), Buffer.alloc(32, 2), 'host', 3);
  session.resume(5n, 3n);
  assert.deepEqual([session.sent, session.received], [5n, 3n]);
  assert.throws(() => session.resume(4n, 3n), /forward/);
  assert.throws(() => session.resume(5n, 2n), /forward/);
});

function parkedForReattach() {
  const route = {hostId: 'host-1', deviceId: 'phone-1', accountId: 42}, publicKey = Buffer.alloc(65, 4), binding = {phase: 'committed', x: 1};
  const parked = createParkedSessions({parkMs: 60_000}), key = randomBytes(32), sid = b64(randomBytes(16)), owner = {};
  parked.park({accountId: 42, deviceId: 'phone-1', kind: 'account', scope: 's', generation: 1, publicKey, binding: JSON.stringify(binding),
    sid, key, session: new SealedSession(route, Buffer.alloc(32, 1), Buffer.alloc(32, 2), 'host', 3), route, owner, detach: () => {}});
  parked.detached(owner);
  const hello = (proofKey = key) => {
    const claim = {sid, nonce: b64(randomBytes(16)), sent: 0, received: 0};
    return Buffer.from(JSON.stringify({type: 'hello', v: 3, mode: 'reattach', accountId: 42, deviceId: 'phone-1', ...claim,
      proof: b64(reattachProof(proofKey, 'client', route, claim))}));
  };
  const record = {accountId: 42, scope: 's', generation: 1, publicKey, name: 'Phone'};
  const peer = (approved, transport = {send: async () => {}, close: () => {}}) => createDirectPeer({host: newIdentity('host-1'), acceptsLocal: true, parked,
    postQuantum: {custody: {binding: () => binding}, relayHostId: () => undefined, mark() {}}, approved, call: async () => ({}),
    openLocal: () => { throw new Error('no local'); }}, transport);
  return {parked, sid, hello, record, peer};
}

test('a reattach hello without the session\'s proof changes nothing, even where the approval reads empty (another account\'s link)', async () => {
  const {parked, sid, hello, record, peer} = parkedForReattach();
  let reads = 0;
  await assert.rejects(peer(async () => { reads++; return undefined; }).receive(hello(Buffer.alloc(32, 9))), ReattachRefused);
  await assert.rejects(peer(async () => { reads++; return {...record, generation: 2}; }).receive(hello(Buffer.alloc(32, 9))), ReattachRefused);
  assert.equal(reads, 0, 'refused before the approval is read');
  assert.ok(parked.find(42, 'phone-1', sid), 'still parked for the phone');
  const welcomes = [];
  await peer(async () => record, {send: async frame => { welcomes.push(JSON.parse(frame.toString())); }, close: () => {}}).receive(hello());
  assert.equal(welcomes[0]?.mode, 'reattach', 'the phone\'s own hello still reattaches it');
  // The holder of the key, with its approval gone, drops it.
  const second = parkedForReattach();
  await assert.rejects(second.peer(async () => undefined).receive(second.hello()), PhoneNotPaired);
  assert.equal(second.parked.size, 0);
});

test('a reattach whose transport closed while its approval was read is refused and leaves the session parked, expiring', async () => {
  const {parked, sid, hello, record, peer} = parkedForReattach();
  let release, closes = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const late = peer(async () => { await gate; return record; }, {send: async () => { throw new Error('closed'); }, close: () => { closes++; }});
  const receiving = late.receive(hello());
  late.close();
  release();
  await assert.rejects(receiving, ReattachRefused);
  const entry = parked.find(42, 'phone-1', sid);
  assert.ok(entry && entry.expiresAt !== undefined && entry.timer, 'still waiting for a reattach, with its expiry');
  assert.equal(entry.detach, undefined, 'no transport carries it');
  assert.equal(closes, 1);
  const welcomes = [];
  await peer(async () => record, {send: async frame => { welcomes.push(JSON.parse(frame.toString())); }, close: () => {}}).receive(hello());
  assert.equal(welcomes[0]?.mode, 'reattach');
  assert.equal(parked.find(42, 'phone-1', sid)?.expiresAt, undefined, 'the next transport carries it');
});

