// Shared by the tests that run the built daemon: a disposable home under the system's temporary
// folder (never an Aux state root), an installation key made for the test, and plain HTTP requests
// whose Host header the test controls.
import {generateKeyPairSync, sign} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const DIST = path.join(import.meta.dirname, '../dist');
export const REPO = path.join(import.meta.dirname, '../../..');
export const record = () => JSON.parse(readFileSync(path.join(DIST, 'bundle.json'), 'utf8'));
export const loadBundle = () => import(path.join(DIST, record().entry));

const PREFIX = Buffer.from('Aux Daemon Auth v1\0', 'utf8');
/** The daemon's `ready` line from its log file under the home, once it is there. */
export async function readyLine(home, child) {
  const {readdirSync} = await import('node:fs');
  for (;;) {
    if (child && child.exitCode !== null) throw Error('the daemon exited before it was ready');
    try {
      const folder = path.join(home, 'control/logs');
      for (const name of readdirSync(folder)) {
        const line = readFileSync(path.join(folder, name), 'utf8').split('\n').find(text => text.includes('"msg":"ready"'));
        if (line) return JSON.parse(line);
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export const signChallenge = (privateKey, challenge) => sign('sha256', Buffer.concat([PREFIX, Buffer.from(challenge, 'base64')]), {key: privateKey, dsaEncoding: 'der'}).toString('base64');

export function tempHome(label = 'aux-daemon-test-') {
  const home = mkdtempSync(path.join(os.tmpdir(), label));
  return {home, remove: () => rmSync(home, {recursive: true, force: true})};
}

/** One request. `host` replaces the Host header; `body` is sent as JSON unless it is a string. */
export function request(port, method, target, {headers = {}, body, host} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const call = http.request({host: '127.0.0.1', port, method, path: target, agent: false,
      headers: {...(payload === undefined ? {} : {'content-type': 'application/json', 'content-length': Buffer.byteLength(payload)}), ...(host ? {host} : {}), ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8'), type = response.headers['content-type']?.split(';')[0] ?? null;
        let json;
        try {
          json = type === 'application/json' ? JSON.parse(text) : undefined;
        } catch {}
        resolve({status: response.statusCode, type, headers: response.headers, text, body: json ?? text});
      });
    });
    call.on('error', reject);
    call.end(payload);
  });
}

/** Starts the built daemon in this process on a new home, or on `options.home` (a restart over it), which closing then
 * leaves for its owner to remove. `options.beforeReady` holds it in start-up. */
/** The agent CLIs a test daemon finds unless its test brings its own stand-ins: none. Detection reads the login shell and
 * starts every CLI it finds, so a test that let it run would scan this Mac, take seconds, and pass or fail by what the
 * machine running it has installed (start.ts: a test never scans this Mac). */
export const noAgentClis = async () => ({directories: [], loginShellPath: false, providers: []});

/** Trust that pins no address: a test daemon talks to its stand-in service in the plain, whatever roots this build pins
 * (a channel test passes its own `serviceTrust` in `options.start`). */
export const PLAIN_SERVICE = [];

/** Points the daemon modules a test imports from source at its stand-in service in the plain, whatever this build pins. */
export async function plainService() {
  (await import('../src/auth/service-fetch.ts')).configureServiceChannel({records: PLAIN_SERVICE});
}

export async function startTestDaemon(options = {}) {
  const bundle = await loadBundle(), {home, remove} = options.home ? {home: options.home, remove: () => {}} : tempHome();
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const lines = [], stages = [];
  const logger = bundle.createLogger({fileLevel: 'debug', console: false, write: line => lines.push(JSON.parse(line))});
  const config = bundle.readConfig({AUX_HOME: home, AUX_PORT: '0', ...options.env}, () => undefined);
  let running;
  const started = bundle.startDaemon(config, {logger, keys: bundle.staticKeys([publicKey.export({type: 'spki', format: 'pem'})]),
    prove: bytes => sign('sha256', bytes, {key: privateKey, dsaEncoding: 'der'}).toString('base64'), stageLog: line => stages.push(line), nativeStandIn: true, serviceTrust: PLAIN_SERVICE, tabReconciliation: false, contextAwarenessPasses: false, httpFetch: globalThis.fetch, detectAgentClis: noAgentClis, ...options.start}).then(value => running = value);
  if (!options.start?.beforeReady) await (await started).lifecycle;
  const port = () => running?.daemon.port ?? options.port?.();
  const ask = (method, target, extra) => request(port(), method, target, extra);
  const token = async (clientKind = 'agent-manager-extension') => {
    const {body: challenge} = await ask('GET', `/auth/daemon/challenge?clientKind=${clientKind}`);
    const {body: session} = await ask('POST', '/auth/daemon/session', {body: {challengeId: challenge.challengeId, signedChallenge: signChallenge(privateKey, challenge.challenge)}});
    return session.access_token;
  };
  let cached;
  const authorized = async (method, target, extra = {}) => ask(method, target, {...extra, headers: {authorization: `AuxDaemonSessionToken ${cached ??= await token()}`, ...extra.headers}});
  return {
    bundle, home, lines, stages, privateKey, publicKey, started, ask, token, authorized,
    get running() { return running; },
    get port() { return port(); },
    async close() {
      await (running ?? await started.catch(() => undefined))?.daemon.shutdown('test over');
      remove();
    },
  };
}
