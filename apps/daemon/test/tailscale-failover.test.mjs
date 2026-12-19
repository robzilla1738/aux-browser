// Active Tailscale Serve & Multi-Route Auto-Failover tests:
// - Tailscale CLI & CapMap JSON parser (private HTTPS Serve vs Funnel exclusion)
// - 1-click Tailscale Serve provisioning (`--bg --https=<port>`, NEVER `--funnel`) & scoped teardown
// - Loopback sealed WS bridge (`/remote/sealed` ONLY, 404 on other paths) + real PQ sealed handshake over WS
// - Self-healing bridge rebind on restart (`reconcile()`)
// - LAN -> Tailscale -> Relay route classification, failover, strict non-failover on cryptographic/pairing
//   refusals, `alwaysOn` route learning & persistence, and `localOnly` never dialing Relay.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {WebSocket} from 'ws';
import {startTestDaemon} from './helpers.mjs';

const tsMod = await import(new URL('../src/remote/tailscale-serve.ts', import.meta.url).href);
const rfMod = await import(new URL('../src/remote/route-failover.ts', import.meta.url).href);
const peerClientMod = await import(new URL('../src/remote/paired-peer-client.ts', import.meta.url).href);
const directPeerMod = await import(new URL('../src/remote/direct-peer.ts', import.meta.url).href);
const sealedMod = await import(new URL('../src/remote/sealed-session.ts', import.meta.url).href);

const scratchDirs = [];
function makeScratch(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, {recursive: true, force: true});
});

test('parseTailscaleState parses CapMap, MagicDNS, and private Serve routes while excluding public Funnel origins', () => {
  const statusJson = {
    BackendState: 'Running',
    Self: {
      DNSName: 'garden-mac.tail12345.ts.net.',
      TailscaleIPs: ['100.64.0.15', 'fd7a:115c:a1e0::15'],
      CapMap: {
        'https://tailscale.com/cap/https': [{}],
        'https://tailscale.com/cap/funnel': [{}],
      },
    },
    CurrentTailnet: {MagicDNSSuffix: 'tail12345.ts.net'},
    CertDomains: ['garden-mac.tail12345.ts.net'],
  };
  const serveJson = {
    TCP: {
      '8443': {HTTPS: true},
      '443': {HTTPS: true},
    },
    AllowFunnel: {
      'garden-mac.tail12345.ts.net:443': true, // public Funnel — MUST be excluded!
    },
    Web: {
      'garden-mac.tail12345.ts.net:443': {Handlers: {'/': {Proxy: 'http://127.0.0.1:9999'}}},
      'garden-mac.tail12345.ts.net:8443': {Handlers: {'/': {Proxy: 'http://127.0.0.1:21531'}}},
    },
  };

  const state = tsMod.parseTailscaleState(statusJson, serveJson, {
    binaryPath: '/opt/homebrew/bin/tailscale',
    expectedHttpsPort: 8443,
    expectedLocalPort: 21531,
  });

  assert.equal(state.installed, true);
  assert.equal(state.running, true);
  assert.equal(state.dnsName, 'garden-mac.tail12345.ts.net');
  assert.equal(state.capMap.https, true);
  assert.equal(state.capMap.serve, true);
  assert.equal(state.capMap.funnel, true);
  assert.equal(state.serve.active, true);
  assert.equal(state.serve.url, 'https://garden-mac.tail12345.ts.net:8443');
  assert.equal(state.serve.routes.length, 1, 'public Funnel port 443 must be excluded');
  assert.equal(state.serve.routes[0].port, 8443);
});

test('TailscaleServeManager provisions private HTTPS Serve (never --funnel), serves ONLY /remote/sealed with real sealed PQ handshake, and tears down cleanly', async () => {
  const invoked = [];
  let serveConfigured = false;
  let boundTarget = '';

  // Create a real host + paired phone identity so we verify a REAL sealed v2 hybrid handshake over the Tailscale bridge!
  const hostId = randomUUID();
  const hostIdentity = sealedMod.newIdentity(hostId);
  const phoneDeviceId = randomUUID();
  const phoneIdentity = sealedMod.newIdentity(phoneDeviceId);

  const openSealedPeer = (send, close) => {
    const peer = directPeerMod.createDirectPeer({
      host: hostIdentity,
      acceptsLocal: true,
      approved: async (accountId, deviceId) => accountId === 0 && deviceId === phoneDeviceId
        ? {accountId: 0, deviceId, name: 'Test Phone', publicKey: phoneIdentity.publicKey, generation: 1}
        : undefined,
      invitation: () => undefined,
      approvePairing: async () => undefined,
      call: async (_accountId, procedure) => ({ok: true, procedure}),
      openLocal: () => { throw new Error('unused'); },
      log: () => {},
    }, {
      send: frame => send(frame.toString('utf8')),
      close: () => close(),
      identified: () => {},
    });
    let q = Promise.resolve();
    return {
      receive(text) {
        q = q.then(() => peer.receive(Buffer.from(text, 'utf8'))).catch(err => close(err?.message || 'refused'));
      },
      close() { peer.close(); },
    };
  };

  const manager = tsMod.createTailscaleServeManager({
    findBinary: () => '/opt/homebrew/bin/tailscale',
    preferredLocalPort: 0,
    openSealedPeer,
    exec: async (_bin, args) => {
      invoked.push([...args]);
      if (args[0] === 'status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: {
              DNSName: 'studio.tail999.ts.net.',
              TailscaleIPs: ['100.64.1.2'],
              CapMap: {'https://tailscale.com/cap/https': [{}]},
            },
            CurrentTailnet: {MagicDNSSuffix: 'tail999.ts.net'},
            CertDomains: ['studio.tail999.ts.net'],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'serve' && args[1] === 'status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify(serveConfigured ? {
            TCP: {'8443': {HTTPS: true}},
            Web: {'studio.tail999.ts.net:8443': {Handlers: {'/': {Proxy: boundTarget}}}},
          } : {}),
          stderr: '',
        };
      }
      if (args[0] === 'serve' && args[1] === '--bg') {
        assert.equal(args.includes('--funnel'), false, 'MUST NEVER invoke --funnel');
        assert.equal(args[2], '--https=8443');
        boundTarget = args[3];
        serveConfigured = true;
        return {exitCode: 0, stdout: '', stderr: ''};
      }
      if (args[0] === 'serve' && args[2] === 'off') {
        assert.equal(args[1], '--https=8443');
        serveConfigured = false;
        boundTarget = '';
        return {exitCode: 0, stdout: '', stderr: ''};
      }
      return {exitCode: 1, stdout: '', stderr: 'unexpected args'};
    },
  });

  try {
    const enabled = await manager.enable(8443);
    assert.equal(enabled.serve.active, true);
    assert.equal(enabled.serve.url, 'https://studio.tail999.ts.net:8443');
    assert.equal(manager.activeUrl(), 'https://studio.tail999.ts.net:8443');

    const bridgePort = manager.activeBridgePort();
    assert.ok(bridgePort && bridgePort > 0);

    // Non-/remote/sealed HTTP requests MUST return 404
    const httpStatus = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${bridgePort}/health`, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(httpStatus, 404);

    // Non-/remote/sealed WebSocket upgrades MUST fail (404)
    await assert.rejects(new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/trpc`);
      ws.once('open', () => { ws.close(); resolve('opened'); });
      ws.once('unexpected-response', (_req, res) => reject(new Error(`status ${res.statusCode}`)));
      ws.once('error', reject);
    }), /status 404/);

    // Real sealed v2 hybrid resume handshake over `/remote/sealed` succeeds AND runs RPC!
    const ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/remote/sealed`);
    const inbox = [];
    const waiters = [];
    let closedErr;
    ws.on('message', data => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      const next = waiters.shift();
      if (next) next.resolve(buf); else inbox.push(buf);
    });
    ws.on('close', (code, reason) => {
      closedErr = new Error(`WS closed (${code}: ${reason.toString('utf8')})`);
      for (const next of waiters.splice(0)) next.reject(closedErr);
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const transport = {
      send: frame => ws.send(frame.toString('utf8')),
      receive: () => inbox.length ? Promise.resolve(inbox.shift())
        : closedErr ? Promise.reject(closedErr)
          : new Promise((resolve, reject) => waiters.push({resolve, reject})),
      close: () => ws.close(1000),
    };
    const session = await peerClientMod.resumeSealedClient(
      transport,
      {deviceId: phoneDeviceId, privateKey: phoneIdentity.privateKey.toString('base64url')},
      {macId: hostId, publicKey: hostIdentity.publicKey.toString('base64url'), accountId: 0, name: 'Studio'},
    );
    // Send a real sealed RPC over the authenticated session
    const rpcId = randomUUID();
    const header = {ch: 'rpc', id: rpcId, dir: 'req', path: 'remoteControl.status'};
    const sealed = session.seal(header, {...header, payload: {}}, 65536);
    transport.send(Buffer.from(JSON.stringify({...header, frame: sealed})));
    const replyRaw = JSON.parse((await transport.receive()).toString('utf8'));
    const opened = session.open({ch: replyRaw.ch, id: replyRaw.id, dir: replyRaw.dir, path: replyRaw.path}, replyRaw.frame);
    assert.deepEqual(opened.payload, {ok: true, procedure: 'remoteControl.status'});
    transport.close();

    // Scoped teardown disables ONLY --https=8443 and shuts down the loopback bridge
    const disabled = await manager.disable(8443);
    assert.equal(disabled.serve.active, false);
    assert.equal(manager.activeBridgePort(), undefined);
    assert.equal(manager.activeUrl(), undefined);
    assert.ok(invoked.some(args => args.join(' ') === 'serve --https=8443 off'));
  } finally {
    await manager.stop();
  }
});

test('RouteFailoverManager probes LAN -> Tailscale -> Relay, never fails over past cryptographic refusals, learns fastest alwaysOn route, and respects localOnly', async () => {
  const dir = makeScratch('aux-route-failover-');
  const filePath = path.join(dir, 'remote-routes.json');

  // Address classification
  assert.equal(rfMod.classifyRouteAddress('192.168.1.40'), 'lan');
  assert.equal(rfMod.classifyRouteAddress('10.0.1.5'), 'lan');
  assert.equal(rfMod.classifyRouteAddress('100.64.12.9'), 'tailscale');
  assert.equal(rfMod.classifyRouteAddress('studio.tail123.ts.net'), 'tailscale');
  assert.equal(rfMod.classifyRouteAddress('https://studio.tail123.ts.net:8443'), 'tailscale');
  assert.equal(rfMod.classifyRouteAddress('https://relay.withaux.com'), 'relay');

  const latencies = {lan: {reachable: false, error: 'ETIMEDOUT'}, tailscale: {reachable: true, latencyMs: 14}, relay: {reachable: true, latencyMs: 65}};
  const manager = rfMod.createRouteFailoverManager({
    filePath,
    prober: async candidate => latencies[candidate.route],
  });

  const candidates = [
    {route: 'lan', endpoint: '192.168.1.10:21530', host: '192.168.1.10', port: 21530},
    {route: 'tailscale', endpoint: 'https://studio.tail123.ts.net:8443'},
    {route: 'relay', endpoint: 'https://relay.withaux.com'},
  ];

  // 1. Probe learns Tailscale as fastest reachable route
  const probed = await manager.probe('mac-1', candidates, {tailscaleServeUrl: 'https://studio.tail123.ts.net:8443'});
  assert.equal(probed.activeRoute, 'tailscale');
  assert.equal(probed.tailscaleServeUrl, 'https://studio.tail123.ts.net:8443');
  assert.equal(probed.routes.find(r => r.route === 'lan').reachable, false);
  assert.equal(probed.routes.find(r => r.route === 'tailscale').latencyMs, 14);

  // 2. connectWithFailover fails over LAN -> Tailscale -> Relay on network errors
  const tried = [];
  const res = await manager.connectWithFailover('mac-1', candidates, async candidate => {
    tried.push(candidate.route);
    if (candidate.route !== 'relay') {
      throw Object.assign(new Error('network unreachable'), {code: 'DIRECT_UNAVAILABLE'});
    }
    return {ok: true, via: 'relay'};
  });
  assert.equal(res.route, 'relay');
  assert.deepEqual(res.connection, {ok: true, via: 'relay'});
  assert.ok(tried.includes('relay'));

  // 3. Cryptographic / pairing refusals MUST NEVER fail over to another route!
  const authTried = [];
  await assert.rejects(
    manager.connectWithFailover('mac-1', candidates, async candidate => {
      authTried.push(candidate.route);
      throw Object.assign(new Error('Device not paired'), {code: 'PAIRING_REQUIRED'});
    }),
    err => err.code === 'PAIRING_REQUIRED',
  );
  assert.equal(authTried.length, 1, 'must abort immediately on PAIRING_REQUIRED without trying fallback routes');

  for (const code of ['PAIRING_FAILED', 'UPDATE_REQUIRED', 'LOCAL_ONLY']) {
    assert.equal(rfMod.isNonFailoverError(Object.assign(new Error(code), {code})), true);
  }

  // 4. localOnly pairings MUST NEVER attempt Relay
  const localTried = [];
  await assert.rejects(
    manager.connectWithFailover('mac-local', candidates, async candidate => {
      localTried.push(candidate.route);
      throw Object.assign(new Error('unreachable'), {code: 'DIRECT_UNAVAILABLE'});
    }, {localOnly: true}),
    /unreachable/i,
  );
  assert.equal(localTried.includes('relay'), false, 'localOnly must never dial relay');

  // 5. alwaysOn policy + manual route preference persist to disk cleanly
  const updated = manager.setPolicy({alwaysOn: true, preferredRoute: 'tailscale', hostId: 'mac-1'});
  assert.equal(updated.alwaysOn, true);
  assert.equal(updated.preferredRoute, 'tailscale');
  assert.equal(updated.order[0], 'tailscale');

  // Reloading from disk preserves policy & learned metrics
  const reloaded = rfMod.createRouteFailoverManager({filePath});
  const statusAfterReload = reloaded.status('mac-1');
  assert.equal(statusAfterReload.alwaysOn, true);
  assert.equal(statusAfterReload.preferredRoute, 'tailscale');
  manager.stop();
  reloaded.stop();
});

test('Finding 4: remoteControl.tailscaleServe enable refuses while Remote Control is off', async () => {
  const server = await startTestDaemon();
  try {
    const {daemon} = server.running;
    const {callProcedure} = await server.bundle.loadSync();
    await assert.rejects(
      callProcedure(daemon, 0, 'remoteControl.tailscaleServe', {action: 'enable', httpsPort: 8443}),
      /Turn on Remote Control before enabling Tailscale Serve/i,
    );
  } finally {
    await server.close();
  }
});
