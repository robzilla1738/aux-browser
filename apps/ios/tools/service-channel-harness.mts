// Optional local integration test for an independently supplied Worker implementation.
// Launch from that package with NODE_ENV=test and its tsx runner. See the iOS README.
import { createDecipheriv, createHash, generateKeyPairSync, randomUUID, scryptSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';

const [service, out] = process.argv.slice(2);
if (!service || !out) throw new Error('Usage: tsx service-channel-harness.mts <service directory> <output file>');
const checkout = path.resolve(import.meta.dirname, '../../..');
const cloud = (file: string) => import(path.resolve(service, 'src', file));
const daemon = (file: string) => import(path.join(checkout, 'apps/daemon/src', file));
const loopbackFetch = globalThis.fetch;
const [{ app }, { withMigratedDatabase }, { TEST_RELAY_SECRET }, { startChannelWorker, syntheticRoot }, { memoryFloor }, { SignJWT }] = await Promise.all([
  cloud('app.ts'), cloud('test-database.ts'), cloud('test-relay.ts'), cloud('test-service-channel.ts'),
  import(path.join(checkout, 'packages/service-channel/client.ts')), import(createRequire(path.resolve(service, 'package.json')).resolve('jose')),
]);
const [{ configureServiceChannel, serviceFetch }, { connectRelay }, { createHostLink }, { createDirectRuntime }, { remoteCustody, REMOTE_IDENTITY_KEY }, { remotePqMacCustody }, { newIdentity }] = await Promise.all([
  daemon('auth/service-fetch.ts'), daemon('remote/relay-socket.ts'), daemon('remote/host-link.ts'), daemon('remote/direct-runtime.ts'),
  daemon('remote/custody.ts'), daemon('remote/pq-custody.ts'), daemon('remote/sealed-session.ts'),
]);
const WebSocket = (await import(path.join(checkout, 'apps/daemon/node_modules/ws/index.js'))).default;
const freePort = () => new Promise<number>(resolve => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); }); });
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const EMAIL = 'taylor@example.invalid', ACCOUNT = 42;
const issuer = process.env.AUX_TEST_ISSUER ?? 'https://issuer.example.test';

await withMigratedDatabase(async (query: (text: string, values?: unknown[]) => Promise<any[]>) => {
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, root = await syntheticRoot();
  const signer = await root.delegate({ audiences: [origin] });
  const seen: { at: string; path: string; sealed: boolean; agent: string }[] = [];
  // The API as the Worker serves it (remote-channel-e2e.test.ts): <origin>/<path> is /api/v1/<path>.
  const api = (request: Request) => {
    const url = new URL(request.url), target = url.pathname.startsWith('/api/v1/') ? url.pathname : `/api/v1${url.pathname}`;
    seen.push({ at: 'api', path: url.pathname, sealed: request.headers.get('x-aux-pq-sealed') === '1', agent: request.headers.get('user-agent') ?? '' });
    return app.request(target + url.search, { method: request.method, headers: request.headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body, duplex: 'half' } as RequestInit);
  };
  const worker = await startChannelWorker(api, { port, signer });
  process.env.AUX_REMOTE_RELAY_SECRET = TEST_RELAY_SECRET;
  const CONTEXT = Symbol.for('__cloudflare-context__'), scope = globalThis as unknown as Record<symbol, { env: Record<string, unknown> }>;
  scope[CONTEXT] = { env: { ...scope[CONTEXT]?.env, AUX_REMOTE_HOSTS: await worker.mf.getDurableObjectNamespace('AUX_REMOTE_HOSTS') } };
  // The Mac's calls reach the Worker on loopback; Clerk's account check (a refresh asks it hourly) finds the account well.
  const database = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === origin) return loopbackFetch(input, init);
    const user = url.hostname === 'api.clerk.com' ? url.pathname.match(/^\/v1\/users\/([^/]+)$/) : null;
    if (user && (!init?.method || init.method === 'GET')) return Response.json({ id: decodeURIComponent(user[1]!), object: 'user', banned: false, locked: false });
    return database(input, init);
  };
  configureServiceChannel({ floor: memoryFloor(), records: [{ base: origin, root: root.root }] });

  // The Mac: its account, signed in with its installation key, Remote Control on through the channel.
  const user = randomUUID(), sessionId = randomUUID(), jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  const fingerprint = 'sha256:' + createHash('sha256').update(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')])).digest('hex');
  const device = { platform: 'macos', installationScheme: 'p256_v1', ikSigPublicKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, ikSigKeyFingerprint: fingerprint, deviceName: 'Studio' };
  const macToken = await new SignJWT({ sid: sessionId, sg: 0 }).setProtectedHeader({ alg: 'HS256' }).setSubject(user).setIssuer(issuer).setAudience('aux-desktop')
    .setIssuedAt().setExpirationTime('2h').sign(new TextEncoder().encode(process.env.AUX_AUTH_SECRET));
  await query('INSERT INTO aux_users(id,clerk_id,email) VALUES($1,$2,$3)', [user, 'clerk_mac', EMAIL]);
  await query("INSERT INTO aux_sessions(id,user_id,access_hash,access_expires_at,expires_at,platform,device_fingerprint) VALUES($1,$2,$3,now()+interval '2 hours',now()+interval '1 day','macos',$4)",
    [sessionId, user, createHash('sha256').update(macToken).digest('hex'), fingerprint]);
  const asMac = async (pathname: string, body: unknown) => {
    const reply = await serviceFetch(origin + pathname, { method: 'POST', headers: { authorization: `Bearer ${macToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await reply.json() as any;
    if (!reply.ok) throw new Error(`${pathname} ${reply.status} ${JSON.stringify(answer)}`);
    return answer;
  };
  let hostId: string | undefined;
  const token = async () => {
    const answer = hostId ? await asMac('/remote/hosts/refresh', { hostId, localAccountId: ACCOUNT, device }) : await asMac('/remote/hosts/enroll', { localAccountId: ACCOUNT, device });
    hostId = answer.hostId;
    return answer;
  };
  await token();

  // The Mac's own Remote Control: pairing custody, post-quantum custody, a runtime that answers calls, and its relay link.
  const host = newIdentity(randomUUID()), scope_ = JSON.stringify([`incarnation-${sessionId}`, user, hostId]), saved = new Map<string, string>();
  saved.set(REMOTE_IDENTITY_KEY, JSON.stringify({ id: host.id, privateKey: b64(host.privateKey) }));
  const pairings = remoteCustody({ read: (key: string) => saved.get(key), save: (key: string, value: string) => saved.set(key, value), clear: (key: string) => saved.delete(key) });
  const pq = new Map<string, string>();
  const custody = remotePqMacCustody({ read: (key: string) => pq.get(key), add: (key: string, value: string) => (pq.has(key) ? (pq.get(key) === value ? 'same' : 'changed') : (pq.set(key, value), 'added')) });
  let features: string[] = [];
  const runtime = createDirectRuntime({ custody: pairings, name: 'Studio', pairingScope: () => scope_, allowedAccount: () => true,
    postQuantum: { custody, relayHostId: () => (features.includes('sealed-v3') ? hostId : undefined) },
    call: async (_id: string, procedure: string) => (seen.push({ at: 'mac', path: procedure, sealed: true, agent: '' }), { ok: true, path: procedure }),
    openLocal: () => { throw new Error('no streams'); }, log: () => {}, launcher: undefined,
    listen: { address: '127.0.0.1', port: 0, addresses: () => [], advertise: false } });
  setInterval(() => { const asked = runtime.pairing(ACCOUNT); if (asked?.deviceId) runtime.respond(ACCOUNT, asked.deviceId, true); }, 20).unref();
  let linked: () => void;
  const ready = new Promise<void>(resolve => { linked = resolve; });
  const link = createHostLink({ relayOrigin: origin.replace(/^http/, 'ws'), token, refresh: token,
    connect: (url: string, hostToken: string) => {
      const socket = connectRelay(url, hostToken, WebSocket);
      socket.on('upgrade', (response: { headers: Record<string, string> }) => { features = String(response.headers['aux-relay-features'] ?? '').split(','); });
      socket.on('open', () => linked());
      return socket;
    },
    openSealedPeer: (send: (text: string) => void, close: (reason?: string) => void) => runtime.openRelayPeer(ACCOUNT, send, close), revoked: () => {}, log: () => {} });
  link.start();
  await ready;

  /** The Mac allows the sign-in whose code the phone shows: the code itself, or, for a sealed pairing request, the proof it unseals. */
  const approve = async (code: string) => {
    let pending: any;
    for (let n = 0; n < 100 && !pending; n++) { pending = (await asMac('/auth/device-code/pending', {})).requests?.[0]; if (!pending) await new Promise(resolve => setTimeout(resolve, 50)); }
    if (!pending.sealed) return asMac('/auth/device-code/decide', { id: pending.requestId, userCode: code, accountId: user, decision: 'approve' });
    const sealed = Buffer.from(pending.sealed, 'base64url').subarray(3), typed = code.replace(/-/g, '');
    const keys = scryptSync(typed, sealed.subarray(0, 16), 64, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const decipher = createDecipheriv('aes-256-gcm', keys.subarray(0, 32), sealed.subarray(16, 28));
    decipher.setAAD(Buffer.from('aux-pairing-code v1'));
    decipher.setAuthTag(sealed.subarray(-16));
    const { k } = JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28, -16)), decipher.final()]).toString('utf8'));
    return asMac('/auth/device-code/decide', { id: pending.requestId, proof: k, accountId: user, decision: 'approve' });
  };
  const control = http.createServer(async (request, response) => {
    const reply = (body: unknown, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    try {
      const body = await new Promise<string>(resolve => { let text = ''; request.on('data', chunk => { text += chunk; }).on('end', () => resolve(text)); });
      if (request.url === '/approve') return reply(await approve(JSON.parse(body).code));
      if (request.url === '/invite') return reply({ invite: (await runtime.invite(ACCOUNT, hostId)).url });
      if (request.url === '/seen') return reply(seen);
      if (request.url === '/signer/off') return reply(await worker.setSigner(undefined).then(() => ({ ok: true })));
      if (request.url === '/signer/on') return reply(await worker.setSigner(signer).then(() => ({ ok: true })));
      reply({ error: 'unknown' }, 404);
    } catch (error) { reply({ error: String(error) }, 500); }
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => control.once('listening', resolve));
  writeFileSync(out, JSON.stringify({ origin, root: root.root, hostId, control: `http://127.0.0.1:${(control.address() as { port: number }).port}` }));
  process.stdout.write(JSON.stringify({ ev: 'ready', origin }) + '\n');
  await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  link.stop();
  await runtime.stop();
  control.close();
  await worker.dispose();
});
process.exit(0);
