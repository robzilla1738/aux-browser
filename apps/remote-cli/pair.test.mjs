// The portable CLI's admission, against the Mac's own code (apps/daemon/src/remote): `aux pair` over the private-network
// listener, or through the relay when this machine is not on the Mac's network, with a single-use invitation and the
// Mac's approval; then sealed calls on the private listener or a relay that only carries frames. The Mac here is the daemon's
// custody, pairing server and sealed relay peer, wired as direct-runtime.ts wires them; the relay is a stub that passes
// each frame on (untouched, unless a test makes it meddle) and keeps what it saw.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createECDH, randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, stat, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test, {after} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const daemon = file => import(new URL(`../daemon/src/remote/${file}`, import.meta.url).href);
const {WebSocketServer} = createRequire(new URL('../daemon/package.json', import.meta.url))('ws');
const {remoteCustody} = await daemon('custody.ts'), {createDirectRuntime} = await daemon('direct-runtime.ts'), {startDirectServer} = await daemon('direct-server.ts');
const {codeConfirmations} = await daemon('pairing-sign-in.ts');

const ACCOUNT = 3, SCOPE = 'scope', HOST_ID = randomUUID();

// ---- the Mac
const items = new Map(), calls = [];
const custody = remoteCustody({read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)});
let afterCall, fixtureTask;
const answer = async (accountId, procedure, input) => {
  calls.push([accountId, procedure, input]);
  afterCall?.(procedure);
  if (procedure === 'sessions.get' && input.sessionId === 'segmented') return {text: '文🙂'.repeat(1024 * 1024)};
  if (fixtureTask) {
    if (procedure === 'remoteControl.status') return {capabilities: {protocolVersion: 1, features: ['task-start-request-id-v1']}};
    if (procedure === 'sessions.createAndPrompt' || procedure === 'sessions.get') return {id: 'scripted-task', status: fixtureTask.status};
    if (procedure === 'sessions.turns.list') return {reply: 'streamed completion', finished: true};
  }
  return procedure === 'cli.browserProfiles' ? [{profileId: 'p1', label: 'Personal', connected: true}] : {ok: true};
};
const deps = {call: answer, openLocal(_account, path) {
  if (!fixtureTask) throw new Error('not used');
  assert.equal(path, '/ws/event-bus?pattern=session:status-changed&ready=1');
  let timer;
  return {send() {}, close() { clearTimeout(timer); }, onClose() {}, onMessage(listener) {
    queueMicrotask(() => listener(JSON.stringify({op: 'ready'})));
    timer = setTimeout(() => {
      fixtureTask.status = 'idle';
      listener(JSON.stringify({op: 'event', name: 'session:status-changed', data: {sessionId: 'scripted-task', to: 'idle'}}));
    }, 25);
  }};
}, log: () => {}};
const runtime = createDirectRuntime({custody, name: 'Studio', pairingScope: () => SCOPE, allowedAccount: () => true, ...deps,
  listen: {address: '127.0.0.1', port: 0, addresses: () => [], advertise: false}});
let invitation, decide = () => true;
const listener = await startDirectServer({host: custody.identity(), ...deps,
  approved: async (accountId, deviceId) => custody.approved(accountId, SCOPE, deviceId),
  invitation: () => invitation,
  approvePairing: async (accountId, deviceId, name, publicKey) => {
    if (!decide(name)) return undefined;
    custody.approve(accountId, SCOPE, deviceId, name, publicKey);
    return custody.approved(accountId, SCOPE, deviceId);
  }}, '127.0.0.1', 0);
/** A fresh invitation, as the Mac's pairing window shows it. */
function invite({secret, port = listener.port, hosts = '127.0.0.1'} = {}) {
  invitation = {accountId: ACCOUNT, secret: randomBytes(32), expiresAt: Date.now() + 60_000, used: false, failures: 0};
  const mac = custody.identity();
  return `auxremote://pair?${new URLSearchParams({v: '2', id: mac.id, name: 'Studio', account: String(ACCOUNT), pk: mac.publicKey.toString('base64url'),
    s: (secret ?? invitation.secret).toString('base64url'), h: hosts, p: String(port), rh: HOST_ID})}`;
}

// ---- the relay: plain calls to a Mac that seals are refused; a sealed channel is carried frame by frame
const relay = {seen: [], authorizations: [], plain: 0, meddle: undefined};
const server = http.createServer((request, response) => {
  // Only the CLI's own calls count: other software on a development Mac probes new local ports.
  if (request.method !== 'POST' || !request.url.startsWith(`/remote/hosts/${HOST_ID}/trpc/`)) return void response.writeHead(404).end();
  relay.plain++;
  response.writeHead(403, {'content-type': 'application/json'}).end(JSON.stringify({error: 'Pair this device with your Mac to use Remote Control.', code: 'PAIRING_REQUIRED'}));
});
const sockets = new WebSocketServer({server});
sockets.on('connection', (client, request) => {
  assert.equal(request.url, `/remote/hosts/${HOST_ID}/v2`);
  relay.authorizations.push(request.headers.authorization);
  const carried = (text, to) => { relay.seen.push(text); return relay.meddle?.(text, to) ?? text; };
  const peer = runtime.openRelayPeer(ACCOUNT, text => client.send(carried(text, 'device')), reason => (reason === 'not paired' || reason === 'update required'
    // As relay-hub.ts does: the Mac's own reason for these two, anything else as the host going away.
    ? client.close(1008, reason) : client.close(1012, 'host disconnected')));
  client.on('message', data => peer.receive(carried(String(data), 'mac')));
  client.on('close', () => peer.close());
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const home = await mkdtemp(path.join(tmpdir(), 'aux-cli-pair-'));
Object.assign(process.env, {AUX_CLI_HOME: home, AUX_RELAY_URL: `http://127.0.0.1:${server.address().port}`, AUX_API_TOKEN: 'synthetic-test-token'});
const cli = await import('./aux.mjs');
const printed = [];
process.stdout.write = (write => (text, ...rest) => (typeof text === 'string' && !text.startsWith('▶') && !text.startsWith('✔') ? printed.push(text) : 0, write.call(process.stdout, text, ...rest)))(process.stdout.write);
after(async () => {
  await cli.closeSealed();
  await runtime.stop();
  for (const client of sockets.clients) client.terminate();
  await listener.close();
  await new Promise(resolve => server.close(resolve));
});
const pairings = async () => JSON.parse(await readFile(path.join(home, 'pairings.json'), 'utf8'));
const updatePairing = async update => {
  await cli.closeSealed();
  const kept = await pairings();
  update(kept.macs[HOST_ID]);
  await writeFile(path.join(home, 'pairings.json'), JSON.stringify(kept));
};

test('an unpaired machine is refused and told how to pair; nothing reaches the Mac', async () => {
  await assert.rejects(cli.call(HOST_ID, 'sessions.list'), error => error.code === 'PAIRING_REQUIRED' && /aux pair/.test(error.message) && /Settings > Account/.test(error.message));
  assert.deepEqual([relay.plain, calls], [1, []]);
});

test('a pairing link must be Aux\'s and name private addresses only; one that reaches the Mac nowhere says so', async () => {
  // With no link, pairing is the sign-in that pairs; signed out and with no terminal to ask at, it needs the email.
  await assert.rejects(cli.main(['pair']), error => error.exitCode === 64 && /aux login needs --email/.test(error.message));
  for (const link of ['https://example.com/pair', 'auxremote://pair?v=2', invite({hosts: '203.0.113.9'}), invite().replace(`rh=${HOST_ID}`, 'rh='), invite().replace(`&account=${ACCOUNT}`, '')])
    await assert.rejects(cli.main(['pair', link]), /not a pairing link from Aux/, link);
  assert.deepEqual(cli.parseInvitation(invite({hosts: '8.8.8.8,192.168.999.1,192.168.1.20,100.72.0.4,100.72.0.4'})).hosts, ['192.168.1.20', '100.72.0.4']);
  const closed = http.createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => closed.once('listening', resolve));
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  // Nothing answers at the address, so the relay is asked; the Mac has no such invitation open, and ends it.
  await assert.rejects(cli.main(['pair', invite({port})]), error => error.code === 'PAIRING_FAILED' && /already used or has expired/.test(error.message));
  // Signed out, the relay can't be asked at all, and the machine is told what to do about it.
  const token = process.env.AUX_API_TOKEN;
  delete process.env.AUX_API_TOKEN;
  try { await assert.rejects(cli.main(['pair', invite({port})]), error => error.code === 'SIGNED_OUT' && /aux login/.test(error.message) && /through the relay/.test(error.message)); }
  finally { process.env.AUX_API_TOKEN = token; }
  // A Mac with no private address leaves `h` out: the link is good, and pairs through the relay.
  const relayOnly = new URL(invite());
  relayOnly.searchParams.delete('h');
  assert.deepEqual(cli.parseInvitation(relayOnly.href).hosts, []);
});

test('pairing needs the invitation\'s secret and the Mac\'s approval, and a link works once', async () => {
  await assert.rejects(cli.main(['pair', invite({secret: randomBytes(32)})]), error => error.code === 'PAIRING_FAILED');
  decide = () => false;
  await assert.rejects(cli.main(['pair', invite()]), /declined on the Mac/);
  assert.deepEqual([custody.list(ACCOUNT, SCOPE), (await pairings()).macs], [[], {}]);

  decide = () => true;
  const link = invite();
  assert.equal(await cli.main(['pair', link, '--name', 'build box']), 0);
  const kept = await pairings(), mac = custody.identity();
  assert.deepEqual(custody.list(ACCOUNT, SCOPE).map(phone => [phone.id, phone.name]), [[kept.deviceId, 'build box']]);
  assert.deepEqual([Object.keys(kept.macs), kept.macs[HOST_ID].macId, kept.macs[HOST_ID].publicKey, kept.macs[HOST_ID].accountId], [[HOST_ID], mac.id, mac.publicKey.toString('base64url'), ACCOUNT]);
  assert.deepEqual(kept.macs[HOST_ID].direct, {hosts: ['127.0.0.1'], port: listener.port});
  assert.ok(!JSON.stringify(kept).includes(new URL(link).searchParams.get('s')));
  assert.equal((await stat(path.join(home, 'pairings.json'))).mode & 0o777, 0o600);
  assert.match(printed.join(''), /Paired with Studio on its private network/);
  await assert.rejects(cli.main(['pair', link]), /already used or has expired/);
});

test('a paired CLI opens the Mac TCP listener without sign-in and uses the exact paired account', async () => {
  const before = calls.length, relayBefore = relay.authorizations.length;
  const token = process.env.AUX_API_TOKEN, serialized = 'x'.repeat(6000);
  delete process.env.AUX_API_TOKEN;
  try {
    await updatePairing(mac => { mac.direct.hosts = ['127.0.0.2', '127.0.0.1']; });
    assert.deepEqual(await cli.call(HOST_ID, 'sessions.get', {sessionId: serialized, accountId: 0}), {ok: true});
    assert.equal(await cli.main(['host', 'profiles', '--host', 'stu']), 0);
    assert.equal(await cli.main(['doctor', '--host', 'Studio']), 0);
    assert.match(printed.join(''), /accepted this pairing on its private network/);
  } finally { process.env.AUX_API_TOKEN = token; }
  assert.equal(relay.authorizations.length, relayBefore);
  assert.deepEqual(calls.slice(before), [[ACCOUNT, 'sessions.get', {sessionId: serialized, accountId: ACCOUNT}], [ACCOUNT, 'cli.browserProfiles', {accountId: ACCOUNT}]]);
});

test('the Mac can return a seven MiB Unicode reply over TCP and the sealed relay', async () => {
  const {direct} = (await pairings()).macs[HOST_ID];
  try {
    for (const viaRelay of [false, true]) {
      await updatePairing(mac => { mac.direct = viaRelay ? undefined : {...direct, hosts: ['127.0.0.1']}; });
      const prior = relay.authorizations.length;
      const reply = await cli.call(HOST_ID, 'sessions.get', {sessionId: 'segmented'});
      assert.equal(reply.text, '文🙂'.repeat(1024 * 1024));
      assert.deepEqual(await cli.call(HOST_ID, 'sessions.get', {sessionId: 'small'}), {ok: true});
      assert.equal(relay.authorizations.length - prior, viaRelay ? 1 : 0);
    }
  } finally {
    relay.seen.length = 0;
    await updatePairing(mac => { mac.direct = direct; });
  }
});

test('the portable CLI follows the paired completion event and reads only the final reply', async () => {
  await updatePairing(mac => { mac.direct.hosts = ['127.0.0.1']; });
  const before = calls.length;
  fixtureTask = {status: 'running'};
  try {
    const started = performance.now();
    assert.equal(await cli.main(['exec', '--host', HOST_ID, 'Complete the scripted task']), 0);
    assert.ok(performance.now() - started < cli.POLL_MS.first, 'the event wakes the CLI before its first polling interval');
    assert.match(printed.at(-1), /streamed completion/);
    const requests = calls.slice(before).map(([, procedure]) => procedure);
    assert.equal(requests.at(-1), 'sessions.turns.list');
    assert.equal(requests.includes('sessions.messages'), false);
  } finally { fixtureTask = undefined; }
});

test('silent private addresses cannot hide a reachable paired Mac later in the address list', async t => {
  const silent = net.createServer(socket => socket.resume());
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  const addresses = ['10.0.0.2', '10.0.0.3', '10.0.0.4', '127.0.0.1'];
  const connect = net.connect, closed = [];
  t.mock.method(net, 'connect', options => {
    if (!addresses.slice(0, -1).includes(options.host)) return connect(options);
    const socket = connect({...options, host: '127.0.0.1', port: silent.address().port});
    closed.push(new Promise(resolve => socket.once('close', resolve)));
    return socket;
  });
  const relayBefore = relay.authorizations.length, before = calls.length;
  try {
    await updatePairing(mac => { mac.direct.hosts = addresses; });
    assert.deepEqual(await cli.call(HOST_ID, 'sessions.list'), {ok: true});
    assert.equal(closed.length, 3);
    await Promise.all(closed);
    assert.deepEqual([relay.authorizations.length, calls.length], [relayBefore, before + 1]);
  } finally {
    await updatePairing(mac => { mac.direct.hosts = ['127.0.0.1']; });
    await new Promise(resolve => silent.close(resolve));
  }
});

test('a private endpoint refusing the pinned key cannot switch to the relay', async () => {
  const current = (await pairings()).macs[HOST_ID], before = calls.length, relayBefore = relay.authorizations.length;
  await updatePairing(mac => { mac.publicKey = createECDH('prime256v1').generateKeys().toString('base64url'); });
  try { await assert.rejects(cli.call(HOST_ID, 'sessions.get'), error => error.code === 'PAIRING_FAILED'); }
  finally { await updatePairing(mac => { mac.publicKey = current.publicKey; }); }
  assert.deepEqual([calls.length, relay.authorizations.length], [before, relayBefore]);
});

test('a possibly dispatched command is never resubmitted through a different route', async () => {
  const before = calls.length, relayBefore = relay.authorizations.length;
  const {deviceId} = await pairings();
  afterCall = procedure => { if (procedure === 'sessions.update') listener.revoke(deviceId); };
  try { await assert.rejects(cli.call(HOST_ID, 'sessions.update', {id: 's1'}), error => error.code === 'HOST_DISCONNECTED'); }
  finally { afterCall = undefined; await cli.closeSealed(); }
  assert.deepEqual([calls.length, relay.authorizations.length], [before + 1, relayBefore]);
});

test('an unanswered private route falls back to sealed relay, which also accepts older pairing files', async t => {
  let attempted = false;
  const blocked = new Set();
  // The CLI's wait for the Mac's hello runs out on a mocked clock as soon as the hello has gone unanswered.
  t.mock.timers.enable({apis: ['setTimeout']});
  const unavailable = net.createServer(socket => {
    attempted = true;
    blocked.add(socket);
    socket.once('data', () => t.mock.timers.runAll());
    socket.once('close', () => blocked.delete(socket));
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => unavailable.once('listening', resolve));
  const port = unavailable.address().port;
  await updatePairing(mac => { mac.direct = {hosts: ['203.0.113.27', '127.0.0.1'], port}; });
  relay.seen.length = relay.authorizations.length = 0;
  const before = calls.length;
  try { assert.deepEqual(await cli.call(HOST_ID, 'sessions.list', {accountId: 0, archived: 'only-the-secret-word'}), {ok: true}); }
  finally {
    t.mock.timers.reset();
    for (const socket of blocked) socket.destroy();
    await new Promise(resolve => unavailable.close(resolve));
  }
  assert.equal(attempted, true);
  assert.deepEqual(await cli.call(HOST_ID, 'sessions.get', {sessionId: 's1'}), {ok: true});
  assert.deepEqual(calls.slice(before), [[ACCOUNT, 'sessions.list', {accountId: ACCOUNT, archived: 'only-the-secret-word'}], [ACCOUNT, 'sessions.get', {accountId: ACCOUNT, sessionId: 's1'}]]);
  // One session carried both calls; the relay saw the bearer, the handshake and the procedure names, never a payload.
  assert.deepEqual([relay.authorizations, relay.plain], [['Bearer synthetic-test-token'], 1]);
  assert.ok(relay.seen.length >= 8 && !relay.seen.some(frame => frame.includes('only-the-secret-word') || frame.includes('"payload"')));
  assert.deepEqual(relay.seen.slice(4).map(frame => { const {ch, dir, path: procedure, frame: sealed, ...rest} = JSON.parse(frame); return [ch, dir, procedure, typeof sealed, Object.keys(rest)]; }),
    [['rpc', 'req', 'sessions.list', 'string', ['id']], ['rpc', 'res', 'sessions.list', 'string', ['id']], ['rpc', 'req', 'sessions.get', 'string', ['id']], ['rpc', 'res', 'sessions.get', 'string', ['id']]]);
  // Any procedure the daemon serves runs; a name it does not serve is refused by the Mac inside the session.
  assert.deepEqual(await cli.call(HOST_ID, 'accounts.get'), {ok: true});
  await assert.rejects(cli.call(HOST_ID, 'accounts.notServed'), error => error.code === 'FORBIDDEN' && /not allowlisted/.test(error.message));
  await updatePairing(mac => { delete mac.direct; });
  // A command ends its sealed session so the process can exit, and the next one opens another.
  printed.length = 0;
  assert.equal(await cli.main(['host', 'profiles', '--host', HOST_ID]), 0);
  assert.match(printed.join(''), /p1 {2}online {2}Personal/);
  assert.deepEqual(await cli.call(HOST_ID, 'sessions.get', {sessionId: 's2'}), {ok: true});
  assert.equal(relay.authorizations.length, 3);
});

test('removed on the Mac, the machine is refused and told to pair again; unpair forgets the Mac here', async () => {
  const {deviceId} = await pairings();
  await updatePairing(mac => { mac.direct = {hosts: ['127.0.0.1'], port: listener.port}; });
  assert.equal(custody.revoke(ACCOUNT, SCOPE, deviceId), true);
  const before = calls.length, relayBefore = relay.authorizations.length;
  await assert.rejects(cli.call(HOST_ID, 'sessions.get', {sessionId: 's1'}), error => error.code === 'PAIRING_REQUIRED' && /pair again/.test(error.message));
  assert.deepEqual([calls.length, relay.authorizations.length], [before, relayBefore]);
  // The pairing is kept, so the plain path is never tried in its place.
  assert.equal(relay.plain, 1);
  // By the name kept with the pairing ("Studio"), which needs no sign-in: nothing here serves the account's host list.
  assert.equal(await cli.main(['unpair', 'stu']), 0);
  assert.deepEqual((await pairings()).macs, {});
});

test('the sign-in tokens go to Aux by default, or where the person points aux: any https address, or http on their own network', t => {
  const origin = value => cli.serviceOrigin('AUX_API_URL', 'https://api.withaux.com', value);
  const said = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual([origin(undefined), origin('https://staging-api.withaux.com/'), origin('https://api.getaux.co/'), origin('http://127.0.0.1:8787'), origin('http://localhost:8787/base/'), origin('https://[::1]:1'), origin('https://example.com'), origin('http://192.168.1.5:8787'), origin('http://aux.tail1234.ts.net')],
    ['https://api.withaux.com', 'https://staging-api.withaux.com', 'https://api.getaux.co', 'http://127.0.0.1:8787', 'http://localhost:8787/base', 'https://[::1]:1', 'https://example.com', 'http://192.168.1.5:8787', 'http://aux.tail1234.ts.net']);
  assert.equal(said.mock.calls.length, 1, 'a non-Aux address is said once');
  for (const value of ['http://api.withaux.com', 'http://api.getaux.co', 'http://example.com', 'https://user:pw@api.getaux.co', 'ftp://localhost', 'not a url'])
    assert.throws(() => origin(value), cli.CliError, value);
});

// ---- pairing a machine that is not on the Mac's network
/** The Mac's own invitation (direct-runtime.ts), as its pairing window shows it, and the person answering there. It names the
 * account's email (`e`), which a signed-out phone signs in with; this machine pairs past it. */
async function relayInvitation({answer = true, edit} = {}) {
  const {url} = await runtime.invite(ACCOUNT, HOST_ID, 'person@example.com'), link = new URL(url), asked = [];
  edit?.(link.searchParams);
  const watch = setInterval(() => {
    const pending = runtime.pairing(ACCOUNT);
    if (pending) { asked.push(pending.name); runtime.respond(ACCOUNT, pending.deviceId, answer); }
  }, 5);
  return {link: link.href, asked, secret: link.searchParams.get('s'), done: () => clearInterval(watch)};
}

test('a machine that is not on the Mac\'s network pairs through the relay with the link, then calls sealed', async () => {
  relay.seen.length = 0;
  printed.length = 0;
  const before = calls.length, invitation = await relayInvitation();
  try {
    assert.deepEqual([cli.parseInvitation(invitation.link).hosts, new URL(invitation.link).searchParams.get('e')], [[], 'person@example.com']);
    assert.equal(await cli.main(['pair', invitation.link, '--name', 'hosted assistant']), 0);
  } finally { invitation.done(); }
  const kept = await pairings();
  assert.deepEqual([invitation.asked, custody.list(ACCOUNT, SCOPE).map(device => [device.id, device.name])], [['hosted assistant'], [[kept.deviceId, 'hosted assistant']]]);
  assert.deepEqual([Object.keys(kept.macs), kept.macs[HOST_ID].publicKey], [[HOST_ID], custody.identity().publicKey.toString('base64url')]);
  assert.match(printed.join(''), /Paired with Studio through the relay/);
  // The relay carried two hellos, the proof and the welcome; the link's secret was never among them.
  assert.deepEqual(relay.seen.map(frame => JSON.parse(frame).type), ['hello', 'hello', 'auth', 'welcome']);
  assert.ok(!relay.seen.some(frame => frame.includes(invitation.secret)));
  // This Node has ML-KEM, so the hellos carry its key and the Mac's ciphertext: the session is hybrid.
  assert.deepEqual([Buffer.from(JSON.parse(relay.seen[0]).kemPub, 'base64url').length, Buffer.from(JSON.parse(relay.seen[1]).kemCt, 'base64url').length], [1184, 1088]);
  assert.deepEqual(await cli.call(HOST_ID, 'sessions.get', {sessionId: 's9'}), {ok: true});
  assert.deepEqual(calls.slice(before), [[ACCOUNT, 'sessions.get', {accountId: ACCOUNT, sessionId: 's9'}]]);
  await cli.closeSealed();

  // The link worked once. Used again, or with a secret that is not the Mac's, it asks nobody and keeps nothing.
  const used = await relayInvitation();
  try {
    await assert.rejects(cli.main(['pair', invitation.link]), /already used or has expired/);
    await assert.rejects(cli.main(['pair', used.link.replace(used.secret, randomBytes(32).toString('base64url'))]), error => error.code === 'PAIRING_FAILED');
    assert.deepEqual(used.asked, []);
  } finally { used.done(); }
  const declined = await relayInvitation({answer: false});
  try { await assert.rejects(cli.main(['pair', declined.link, '--name', 'someone else']), /declined on the Mac/); }
  finally { declined.done(); }
  assert.deepEqual([declined.asked, custody.list(ACCOUNT, SCOPE).length], [['someone else'], 1]);
});

test('the private network is tried first, and the relay when what answers there is not the Mac', async () => {
  // Reachable privately: the relay is never opened.
  decide = () => true;
  const opened = relay.authorizations.length;
  printed.length = 0;
  assert.equal(await cli.main(['pair', invite()]), 0);
  assert.match(printed.join(''), /Paired with Studio on its private network/);
  assert.equal(relay.authorizations.length, opened);
  // Something else has that address (a sandbox's own network): it takes the connection and says nothing useful.
  const impostor = net.createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
  await new Promise(resolve => impostor.once('listening', resolve));
  const invitation = await relayInvitation({edit: fields => { fields.set('h', '127.0.0.1'); fields.set('p', String(impostor.address().port)); }});
  printed.length = 0;
  try { assert.equal(await cli.main(['pair', invitation.link]), 0); }
  finally { invitation.done(); await new Promise(resolve => impostor.close(resolve)); }
  assert.match(printed.join(''), /Paired with Studio through the relay/);
  assert.equal(relay.authorizations.length, opened + 1);
});

test('a relay that changes the pairing on its way is caught by the Mac or by this machine, and nothing is kept here', async () => {
  const forget = async () => { const kept = await pairings(); await cli.main(['unpair', HOST_ID]); return kept; };
  await forget();
  const edit = (text, change) => JSON.stringify(change(JSON.parse(text)));
  const other = () => createECDH('prime256v1').generateKeys().toString('base64url');
  // The Mac's session key replaced on the way to this machine, or this machine's on the way to the Mac: the proof this
  // machine sends is for a transcript the Mac never saw, and the person is not asked.
  for (const [to, type] of [['device', 'hello'], ['mac', 'hello'], ['mac', 'auth']]) {
    const invitation = await relayInvitation();
    relay.meddle = (text, toward) => toward === to && JSON.parse(text).type === type ? edit(text, frame => type === 'auth' ? {...frame, proof: randomBytes(32).toString('base64url')} : {...frame, ephPub: other()}) : undefined;
    try { await assert.rejects(cli.main(['pair', invitation.link]), error => error.code === 'PAIRING_FAILED', `${type} to the ${to}`); }
    finally { relay.meddle = undefined; invitation.done(); }
    assert.deepEqual([invitation.asked, (await pairings()).macs], [[], {}], `${type} to the ${to}`);
  }
  // The ML-KEM fields are in the transcript too. Taking this machine's key away gets the answer an older Mac gives, which
  // this machine takes, but the two ends hashed different hellos; the Mac's ciphertext taken away or changed fails the same way.
  const flip = text => { const bytes = Buffer.from(text, 'base64url'); bytes[9] ^= 1; return bytes.toString('base64url'); };
  for (const [to, what, change] of [['mac', 'key stripped', ({kemPub: _kemPub, ...hello}) => hello], ['device', 'ciphertext stripped', ({kemCt: _kemCt, ...hello}) => hello],
    ['device', 'ciphertext altered', hello => ({...hello, kemCt: flip(hello.kemCt)})]]) {
    const invitation = await relayInvitation();
    relay.meddle = (text, toward) => toward === to && JSON.parse(text).type === 'hello' ? edit(text, change) : undefined;
    try { await assert.rejects(cli.main(['pair', invitation.link]), error => error.code === 'PAIRING_FAILED', what); }
    finally { relay.meddle = undefined; invitation.done(); }
    assert.deepEqual([invitation.asked, (await pairings()).macs], [[], {}], what);
  }
  // A welcome that is not the Mac's: this machine refuses it and keeps no pairing, whatever the relay says happened.
  const invitation = await relayInvitation();
  relay.meddle = (text, toward) => toward === 'device' && JSON.parse(text).type === 'welcome' ? edit(text, frame => ({...frame, proof: randomBytes(32).toString('base64url')})) : undefined;
  try { await assert.rejects(cli.main(['pair', invitation.link]), /could not prove it is your Mac/); }
  finally { relay.meddle = undefined; invitation.done(); }
  assert.deepEqual((await pairings()).macs, {});
});

/** The service: device-code start, poll and sign-out as the cloud answers them, and what the Mac decides on a request. */
async function deviceCodeService(t) {
  const service = {bodies: [], requests: [], decided: undefined, signedOut: []};
  const api = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    service.bodies.push(text);
    const body = JSON.parse(text || '{}'), reply = value => response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(value));
    if (request.url === '/auth/device-code/start') {
      service.requests.push({requestId: randomUUID(), deviceName: body.deviceName, ...body.pairing ? {sealed: body.pairing.sealed} : {}});
      // Polls every 20 ms, as this service asks: the CLI keeps to the service's interval.
      return reply({deviceCode: 'device-code-'.padEnd(32, 'x'), userCode: 'ZZZZ-ZZZZ', expiresIn: 600, interval: 0.02});
    }
    if (request.url === '/auth/device-code/poll') return reply(!service.decided ? {status: 'pending'} : {status: 'approved', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresIn: 900,
      user: {id: 'u1', email: 'person@example.com'}, ...service.decided.answer ? {pairing: {answer: service.decided.answer}} : {}});
    if (request.url === '/auth/signout') return (service.signedOut.push([request.headers.authorization, body.refreshToken]), reply({success: true}));
    response.writeHead(404).end();
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  process.env.AUX_API_URL = `http://127.0.0.1:${api.address().port}`;
  t.after(() => { delete process.env.AUX_API_URL; });
  return service;
}
const shownCode = () => printed.join('').match(/^ {4}(0[2-9A-Z]{4}-[2-9A-Z]{5}|[2-9A-Z]{4}-[2-9A-Z]{4})$/m)?.[1];

test('one code confirmed on the Mac signs this machine in and pairs it, and nothing between can read or make either part', async t => {
  await cli.main(['unpair', HOST_ID]).catch(() => {});
  relay.seen.length = 0;
  printed.length = 0;
  const service = await deviceCodeService(t);
  // A sign-in from before, which the new one replaces: it is signed out on the service, not left among the devices.
  await writeFile(path.join(home, 'auth.json'), JSON.stringify({email: 'person@example.com', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() + 600_000}));

  // The person reads the code from this machine and types it on the Mac, which looks it up and approves what it found, as
  // Settings does (the Mac's own code-confirmation, with the runtime's invitation for that device).
  const mac = (async () => {
    while (!shownCode() || !service.requests.length) await new Promise(resolve => setTimeout(resolve, 10));
    const [{requestId, sealed}] = service.requests, code = shownCode();
    let secret;
    const confirm = codeConfirmations({pending: async () => service.decided ? [] : service.requests,
      invite: async (accountId, device) => {
        const invitation = await runtime.inviteDevice(accountId, HOST_ID, device);
        secret = new URL(invitation.url).searchParams.get('s');
        return invitation;
      },
      decide: async (accountId, decision) => { service.decided = decision; return {status: 'approved'}; }});
    await assert.rejects(confirm.lookup(ACCOUNT, requestId, '0ABCD-EFGHJ'), error => error.appCode === 'INVALID_CODE');
    assert.match(code, /^0[2-9A-Z]{4}-[2-9A-Z]{5}$/);
    assert.equal((await confirm.lookup(ACCOUNT, requestId, code.toLowerCase())).name, 'Grok Bot');
    await confirm.decide(ACCOUNT, {id: requestId, userCode: code.toLowerCase(), expectedAccountId: 'u1', decision: 'approve'});
    return {code, sealed, secret};
  })();
  assert.equal(await cli.main(['login', '--email', 'person@example.com', '--name', 'Grok Bot']), 0);
  const {code, sealed, secret} = await mac, kept = await pairings();
  // Signed in, and paired through the relay with the one approval: the Mac asked nothing more.
  assert.deepEqual([runtime.pairing(ACCOUNT), custody.list(ACCOUNT, SCOPE).map(device => [device.id, device.name])], [undefined, [[kept.deviceId, 'Grok Bot']]]);
  assert.deepEqual([JSON.parse(await readFile(path.join(home, 'auth.json'), 'utf8')).refreshToken, Object.keys(kept.macs)], ['synthetic-refresh', [HOST_ID]]);
  assert.deepEqual(service.signedOut, [['Bearer old-access', 'old-refresh']]);
  // It tells the person what the Mac needs, and what to do with an older one.
  assert.match(printed.join(''), /up-to-date Aux[\s\S]*aux login --no-pair/);
  assert.match(printed.join(''), /Signed in as person@example\.com\.[\s\S]*Paired with Studio through the relay/);
  // The code never left this machine, the invitation's secret reached neither the service nor the relay in the clear, and
  // an answer opens only under its own request's key.
  assert.ok(![...service.bodies, ...relay.seen].some(text => text.includes(code.replace('-', '')) || text.includes(code) || text.includes(secret)));
  assert.equal(cli.openPairingAnswer(randomBytes(32), service.decided.answer), undefined);
  assert.deepEqual(relay.seen.map(frame => JSON.parse(frame).type), ['hello', 'hello', 'auth', 'welcome']);
  assert.ok(sealed.startsWith('oAwB') && !sealed.includes(kept.deviceId));
  assert.deepEqual(await cli.call(HOST_ID, 'sessions.get', {sessionId: 's10'}), {ok: true});
  await cli.closeSealed();
});

test('login --no-pair signs in only, with the service\'s code, for a Mac whose Aux predates one-step pairing', async t => {
  relay.seen.length = 0;
  printed.length = 0;
  const service = await deviceCodeService(t);
  const approving = (async () => {
    while (!service.requests.length) await new Promise(resolve => setTimeout(resolve, 10));
    service.decided = {};
  })();
  assert.equal(await cli.main(['login', '--email', 'person@example.com', '--name', 'Grok Bot', '--no-pair']), 0);
  await approving;
  assert.deepEqual([JSON.parse(service.bodies[0]).pairing, shownCode(), relay.seen], [undefined, 'ZZZZ-ZZZZ', []]);
  assert.match(printed.join(''), /Signed in as person@example\.com\./);
  assert.doesNotMatch(printed.join(''), /pairs it with that Mac|Paired with/);
});

test('a link from a Mac that is not signed in pairs with that Mac alone, signed out, on its network only, and never asks the relay', async t => {
  const LOCAL = 'local scope', relayBefore = relay.authorizations.length, token = process.env.AUX_API_TOKEN;
  const own = await startDirectServer({host: custody.identity(), ...deps, acceptsLocal: true, invitation: () => invitation,
    approved: async (accountId, deviceId, kind) => custody.approved(accountId, kind === 'local' ? LOCAL : SCOPE, deviceId),
    approvePairing: async (accountId, deviceId, name, publicKey, gone, kind) => {
      assert.equal(kind, 'local');
      custody.approve(accountId, LOCAL, deviceId, name, publicKey);
      return custody.approved(accountId, LOCAL, deviceId);
    }}, '127.0.0.1', 0);
  delete process.env.AUX_API_TOKEN;
  try {
    const link = new URL(invite({port: own.port}));
    link.searchParams.delete('rh');
    const macId = custody.identity().id.toLowerCase();
    assert.equal(await cli.main(['pair', link.href, '--name', 'lan box']), 0);
    const kept = await pairings();
    assert.deepEqual([kept.macs[macId].local, custody.list(ACCOUNT, LOCAL).map(each => each.name)], [true, ['lan box']]);
    assert.deepEqual(await cli.call(macId, 'sessions.list'), {ok: true});
    // With the Mac off its network, the pairing is refused rather than sent through the relay.
    await cli.closeSealed();
    await own.close();
    // The CLI keeps retrying an offline Mac for 93 s, as through the relay: in case it comes back. Its waits run out on a
    // mocked clock; every attempt still goes to the closed private address.
    t.mock.timers.enable({apis: ['setTimeout']});
    let settled = false;
    const offline = assert.rejects(cli.call(macId, 'sessions.list'), error => error.code === 'HOST_OFFLINE' && /private network/.test(error.message))
      .finally(() => { settled = true; });
    try {
      while (!settled) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(1_000);
      }
      await offline;
    } finally { t.mock.timers.reset(); }
  } finally {
    process.env.AUX_API_TOKEN = token;
    await own.close().catch(() => {});
  }
  assert.equal(relay.authorizations.length, relayBefore);
});

/** The CLI as another process, on this Node with `node:crypto` made to look like an older one by `preload`. */
const olderAux = (home, preload) => (...words) => promisify(execFile)(process.execPath,
  [...preload ? ['--import', `data:text/javascript,${preload}`] : [], fileURLToPath(new URL('./aux.mjs', import.meta.url)), ...words],
  {env: {...process.env, AUX_CLI_HOME: home}, timeout: 30_000});
const OLDER_NODES = {
  // Node 22 has neither function.
  'Node before 24.7 (no ML-KEM)': {hybrid: false, preload: "import c from 'node:crypto'; delete c.encapsulate; delete c.decapsulate;"},
  // Node 24.7 to 24.14 (and 25) has ML-KEM but no `raw-public` export (24.15, 26.0); seen on a real 24.12.0.
  'Node 24.7 to 24.14 (no raw-public export)': {hybrid: true, preload: "import {KeyObject} from 'node:crypto'; const e = KeyObject.prototype.export; "
    + "KeyObject.prototype.export = function (o) { if (o?.format === 'raw-public') throw Object.assign(new TypeError('raw-public'), {code: 'ERR_INVALID_ARG_VALUE'}); return e.call(this, o); };"},
  // A Node with the functions whose OpenSSL lacks ML-KEM (before 3.5) can't make the key.
  'a Node whose OpenSSL has no ML-KEM': {hybrid: false, preload: "import c from 'node:crypto'; const g = c.generateKeyPairSync; "
    + "c.generateKeyPairSync = (type, ...rest) => { if (type === 'ml-kem-768') throw Object.assign(new TypeError('type'), {code: 'ERR_INVALID_ARG_VALUE'}); return g(type, ...rest); };"},
};
for (const [what, {hybrid, preload}] of Object.entries(OLDER_NODES)) {
  test(`on ${what} this machine ${hybrid ? 'pairs and calls, still hybrid' : 'is told by the Mac, which requires the hybrid exchange, to update Node'}`, async () => {
    relay.seen.length = 0;
    const aux = olderAux(await mkdtemp(path.join(tmpdir(), 'aux-cli-older-')), preload), before = calls.length, invitation = await relayInvitation();
    try {
      if (!hybrid) {
        await assert.rejects(aux('pair', invitation.link, '--name', 'older node'),
          error => /requires Aux's hybrid key exchange, which needs Node 24.7 or later/.test(error.stderr));
        assert.deepEqual(calls.slice(before), []);
        return;
      }
      await aux('pair', invitation.link, '--name', 'older node');
    } finally { invitation.done(); }
    const [hello, hostHello] = relay.seen.map(frame => JSON.parse(frame));
    assert.deepEqual([hello.type, 'kemPub' in hello, hostHello.type, 'kemCt' in hostHello], ['hello', hybrid, 'hello', hybrid]);
    if (hybrid) assert.equal(Buffer.from(hello.kemPub, 'base64url').length, 1184);
    assert.match((await aux('host', 'profiles', '--host', HOST_ID)).stdout, /Personal/);
    assert.deepEqual(calls.slice(before).map(([, procedure]) => procedure), ['cli.browserProfiles']);
  });
}

test('a Mac that requires the hybrid exchange tells a CLI without ML-KEM to update Node, and nothing is kept', async () => {
  const strict = await startDirectServer({host: custody.identity(), ...deps, requireHybrid: true, invitation: () => invitation,
    approved: async (accountId, deviceId) => custody.approved(accountId, SCOPE, deviceId), approvePairing: async () => assert.fail('nobody is asked')}, '127.0.0.1', 0);
  const home = await mkdtemp(path.join(tmpdir(), 'aux-cli-update-'));
  try {
    await assert.rejects(olderAux(home, OLDER_NODES['Node before 24.7 (no ML-KEM)'].preload)('pair', invite({port: strict.port})),
      error => /requires Aux's hybrid key exchange, which needs Node 24.7 or later/.test(error.stderr));
    assert.deepEqual(JSON.parse(await readFile(path.join(home, 'pairings.json'), 'utf8')).macs, {});
  } finally { await strict.close(); }
});

test('this machine wipes the agreed secrets once its keys are derived, and so does the Mac', async () => {
  const crypto = (await import('node:crypto')).default, compute = crypto.ECDH.prototype.computeSecret, decapsulate = crypto.decapsulate, secrets = [];
  crypto.ECDH.prototype.computeSecret = function (...args) { const out = compute.apply(this, args); secrets.push(['ECDH', out]); return out; };
  crypto.decapsulate = (...args) => { const out = decapsulate(...args); secrets.push(['ML-KEM', out]); return out; };
  try { assert.equal(await cli.main(['pair', invite()]), 0); }
  finally { crypto.ECDH.prototype.computeSecret = compute; crypto.decapsulate = decapsulate; }
  // The Mac's two agreements, then this machine's decapsulation and two agreements: every one zero now.
  assert.deepEqual(secrets.map(([kind, bytes]) => [kind, bytes.every(byte => byte === 0)]),
    [['ECDH', true], ['ECDH', true], ['ML-KEM', true], ['ECDH', true], ['ECDH', true]]);
});
