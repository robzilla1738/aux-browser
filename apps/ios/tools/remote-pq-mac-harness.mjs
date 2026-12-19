// Local two-host integration fixture. One host supports current pairing. The other retains the earlier protocol.
// AUX_PQ_E2E=<out> swift test --package-path Packages/AuxKit --filter RemotePqEndToEndTests
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {createInterface} from 'node:readline';

const [service, out] = process.argv.slice(2);
if (!service || !out) throw new Error('Usage: node tools/remote-pq-mac-harness.mjs <service directory> <output file>');
const root = path.resolve(import.meta.dirname, '../../..');
const load = file => import(path.join(root, 'apps/daemon/src/remote', file));
const {remoteCustody, REMOTE_IDENTITY_KEY} = await load('custody.ts');
const {createDirectRuntime} = await load('direct-runtime.ts');
const {createHostLink} = await load('host-link.ts');
const {remotePqMacCustody} = await load('pq-custody.ts');
const {newIdentity} = await load('sealed-session.ts');
const WebSocket = (await import(path.join(root, 'apps/daemon/node_modules/ws/index.js'))).default;

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const freePort = () => new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)); }); });
const accountId = 42, events = [], children = [];
const record = (...event) => { events.push(event); writeFileSync(`${out}.events`, JSON.stringify(events)); };

/** The relay process, ready to take the Mac's link. */
async function startRelay(relayHostId) {
  const [port, controlPort] = await Promise.all([freePort(), freePort()]);
  const child = spawn(path.resolve(service, 'node_modules/.bin/tsx'),
    [path.join(import.meta.dirname, 'remote-pq-relay.mts'), path.resolve(service), String(port), String(controlPort), relayHostId], {stdio: ['ignore', 'pipe', 'inherit']});
  children.push(child);
  for await (const line of createInterface({input: child.stdout})) if (JSON.parse(line).ev === 'ready') break;
  return {origin: `http://127.0.0.1:${port}`, control: `http://127.0.0.1:${controlPort}`};
}

async function mac(postQuantum, relay) {
  const host = newIdentity(randomUUID()), relayHostId = randomUUID(), name = postQuantum ? 'current' : 'public';
  const scope = JSON.stringify(['incarnation-1', 'user-1', relayHostId]);
  const saved = new Map([[REMOTE_IDENTITY_KEY, JSON.stringify({id: host.id, privateKey: b64(host.privateKey)})]]);
  const pairings = remoteCustody({read: key => saved.get(key), save: (key, value) => saved.set(key, value), clear: key => saved.delete(key)});
  const phones = [newIdentity(randomUUID()), newIdentity(randomUUID()), newIdentity(randomUUID())];
  for (const phone of phones) pairings.approve(accountId, scope, phone.id, 'iPhone', phone.publicKey);
  const values = new Map();
  const custody = remotePqMacCustody({read: key => values.get(key), add(key, value) {
    if (!values.has(key)) { values.set(key, value); record('custody', name, key); return 'added'; }
    return values.get(key) === value ? 'same' : 'changed';
  }});
  let link, features = [], paused = false;
  const runtime = createDirectRuntime({custody: pairings, name: 'Studio', pairingScope: () => paused ? undefined : scope,
    allowedAccount: () => !paused, accountPaused: () => paused,
    // As the daemon does: an account pairing migrates only while its relay carries version 3.
    ...(postQuantum ? {postQuantum: {custody, relayHostId: () => features.includes('sealed-v3') ? relayHostId : undefined}} : {}),
    call: async (_id, procedure) => (record('call', name, procedure), {ok: true, path: procedure}),
    openLocal: () => { throw new Error('no streams'); }, log: () => {}, launcher: undefined,
    listen: {address: '127.0.0.1', port: 0, addresses: () => ['127.0.0.1'], advertise: false}});
  setInterval(() => { const asked = runtime.pairing(accountId); if (asked?.deviceId) runtime.respond(accountId, asked.deviceId, true); }, 20).unref();
  let relayed;
  if (relay) {
    const {origin, control} = await startRelay(relayHostId);
    const token = async () => (await fetch(control)).json();
    let connected;
    const ready = new Promise(resolve => { connected = resolve; });
    link = createHostLink({relayOrigin: origin, token, refresh: token,
      connect: (url, hostToken) => {
        const socket = new WebSocket(url, {headers: {authorization: `Bearer ${hostToken}`}});
        socket.on('upgrade', response => { features = String(response.headers['aux-relay-features'] ?? '').split(','); connected(); });
        return socket;
      },
      openSealedPeer: (send, close) => runtime.openRelayPeer(accountId, send, close), revoked: () => {}, log: () => {}});
    link.start();
    await ready;
    relayed = {relay: origin.replace(/^http/, 'ws'), relayFeatures: features};
  }
  const {url} = await runtime.invite(accountId, relayHostId);
  return {runtime, relayHostId, link, pause: value => { paused = value; },
    revokeProbe: () => runtime.revoke(accountId, phones[2].id),
    details: {hostId: host.id, hostPub: b64(host.publicKey), relayHostId, accountId,
    port: Number(new URL(url).searchParams.get('p')), lanPhone: {id: phones[0].id, key: b64(phones[0].privateKey)},
    relayPhone: {id: phones[1].id, key: b64(phones[1].privateKey)},
    probePhone: {id: phones[2].id, key: b64(phones[2].privateKey)}, ...relayed}};
}

const current = await mac(true, true), publicBuild = await mac(false, false);
const control = http.createServer(async (request, response) => {
  if (request.method === 'POST') {
    // Only this harness's third, disposable device can be unpaired.
    if (request.url === '/pause') current.pause(true);
    else if (request.url === '/resume') current.pause(false);
    else if (request.url !== '/revoke-probe' || !current.revokeProbe()) return response.writeHead(404).end();
    return response.writeHead(204).end();
  }
  const {url} = await current.runtime.invite(accountId, current.relayHostId);
  response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({invite: url}));
}).listen(0, '127.0.0.1');
await new Promise(resolve => control.once('listening', resolve));
writeFileSync(out, JSON.stringify({current: current.details, publicBuild: publicBuild.details,
  control: `http://127.0.0.1:${control.address().port}`}));
record('ready');
const stop = async () => {
  current.link?.stop();
  await Promise.all([current.runtime.stop(), publicBuild.runtime.stop()]);
  for (const child of children) child.kill('SIGINT');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
