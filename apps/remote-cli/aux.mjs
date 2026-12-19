#!/usr/bin/env node
import nodeCrypto, {createCipheriv, createDecipheriv, createECDH, createHash, createHmac, ECDH, hkdfSync, randomBytes, randomUUID, scrypt, timingSafeEqual} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdir, open, readFile, rename, rm, stat} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import net from 'node:net';
import {hostname, homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {remotePqCliAdmission} from './pq-admission.mjs';
import {openRemotePqCustody, remotePqWorks} from './pq-remote.mjs';
import {MAX_V3_HANDSHAKE_FRAME, startRemotePqV3Client} from './pq-v3-client.mjs';
import {servePortableMcpStdio} from './mcp-server.mjs';

export const VERSION = '1.5.1';
const HOME = process.env.AUX_CLI_HOME || path.join(homedir(), '.aux', 'cli');
const AUTH = path.join(HOME, 'auth.json'), CONFIG = path.join(HOME, 'config.json'), PAIRINGS = path.join(HOME, 'pairings.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const out = text => process.stdout.write(`${text}\n`), note = text => process.stderr.write(`${text}\n`);
// On the global timer, so a test's mocked clock (node:test mock.timers) runs out the waits between retries and polls.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class CliError extends Error {
  constructor(message, {code, status, exitCode = 1} = {}) { super(message); this.code = code; this.status = status; this.exitCode = exitCode; }
}

/** Where the sign-in tokens go: Aux's own service by default. The person who runs aux may point it elsewhere (a staging
 * service, their own relay) with AUX_API_URL or AUX_RELAY_URL: any https address, or plain http on their own Mac, LAN or
 * tailnet; plain http across the internet would carry the tokens in the clear and is refused. An address that is neither
 * Aux's nor this machine (development) is said once on stderr, so a variable set and forgotten is noticed. */
const warned = new Set();
const AUX_DOMAINS = ['withaux.com', 'getaux.co'];
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.lan', '.home.arpa', '.internal', '.ts.net'];
const privateHost = host => host === 'localhost' || PRIVATE_SUFFIXES.some(suffix => host.endsWith(suffix)) || !host.includes('.')
  || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d/.test(host)
  || host === '[::1]' || /^\[f[cd][0-9a-f]{2}:/.test(host);
export function serviceOrigin(name, fallback, value = process.env[name]) {
  if (!value) return fallback;
  let url;
  try { url = new URL(value); } catch { throw new CliError(`${name} is not a URL.`, {exitCode: 64}); }
  const host = url.hostname.toLowerCase();
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && privateHost(host))))
    throw new CliError(`${name} must be an https address, or http on your own network.`, {exitCode: 64});
  if (url.username || url.password) throw new CliError(`${name} must not carry credentials.`, {exitCode: 64});
  const origin = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  const loopback = host === 'localhost' || host === '[::1]' || /^127\./.test(host);
  const auxHost = AUX_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`));
  if (!auxHost && !loopback && !warned.has(name)) {
    warned.add(name);
    note(`aux: using ${name}=${origin}; your Aux sign-in goes there instead of Aux's service.`);
  }
  return origin;
}
/** Where this CLI is installed from (install.sh): it picks the build that works on this machine. */
const INSTALLER = 'https://withaux.com/cli/install.sh';
/** Where install.sh and aux update download releases from; AUX_CLI_BASE_URL as in install.sh. */
const releaseBase = () => (process.env.AUX_CLI_BASE_URL || 'https://withaux.com/cli').replace(/\/+$/, '');
const apiOrigin = () => serviceOrigin('AUX_API_URL', 'https://api.withaux.com'), relayOrigin = () => serviceOrigin('AUX_RELAY_URL', 'https://relay.withaux.com');

const CHANNEL = path.join(HOME, 'service-channel.json');
let transport, channelModule, trust;
/** The service roots in place of the build's, for a test talking to a stand-in service (the CLI always uses the build's);
 * the next call starts a fresh transport. */
export function useServiceTrust(records) {
  trust = records;
  transport = undefined;
}
async function serviceTransport() {
  if (transport) return transport;
  const [{createServiceTransport}, {SERVICE_TRUST}] = await Promise.all([channel(), import('../../packages/service-channel/roots.ts')]);
  if (transport) return transport;
  const records = [...trust ?? SERVICE_TRUST], root = process.env.AUX_SERVICE_ROOT || null;
  for (const base of [apiOrigin(), relayOrigin()]) if (!records.some(record => record.base === base)) records.push({base, root, custom: true});
  const floor = {
    read: async audience => (await readJson(CHANNEL))?.floors?.[audience] ?? 0,
    async raise(audience, epoch) {
      const kept = await readJson(CHANNEL) ?? {};
      if ((kept.floors?.[audience] ?? 0) < epoch) await writePrivate(CHANNEL, {version: 1, floors: {...kept.floors, [audience]: epoch}});
    },
  };
  return transport = createServiceTransport({records, floor, fetch: (input, init) => fetch(input, init), userAgent: `aux-cli/${VERSION}`});
}
const channel = () => channelModule ??= import('../../packages/service-channel/client.ts');
/** A service identity that does not verify, or an address set up without its root, in words; anything else as it was. */
const trustProblem = async error => {
  const {ServiceTrustConfigurationError, ServiceTrustError} = await channel();
  return error instanceof ServiceTrustConfigurationError ? new CliError(error.message, {code: 'SERVICE_TRUST_CONFIGURATION', exitCode: 78})
    : error instanceof ServiceTrustError ? new CliError(`${error.message} Nothing was sent.`, {code: 'SERVICE_IDENTITY'}) : undefined;
};

// ---- files ---------------------------------------------------------------------------------------
async function readJson(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return undefined; } }
/** Written beside the file and renamed over it, so a crash or a second aux never leaves half a file. */
async function writePrivate(file, value) {
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) { await rm(temporary, {force: true}).catch(() => {}); throw error; }
}

// ---- the API -------------------------------------------------------------------------------------
async function api(pathname, {method = 'POST', body, token} = {}) {
  const API = apiOrigin();
  let response;
  try {
    response = await (await serviceTransport()).fetch(`${API}${pathname}`, {method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: {...(body === undefined ? {} : {'content-type': 'application/json'}), ...(token ? {authorization: `Bearer ${token}`} : {})},
      body: body === undefined ? undefined : JSON.stringify(body)});
  } catch (error) { throw await trustProblem(error) ?? new CliError(`Couldn't reach Aux (${API}): ${error.message}`, {code: 'NETWORK'}); }
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new CliError(payload?.error ?? payload?.reason ?? `Aux answered ${response.status}.`, {code: payload?.code, status: response.status});
  return payload;
}

const ATTEMPT_KEY = /^[A-Za-z0-9_-]{43}$/;
const newAttemptKey = () => randomBytes(32).toString('base64url');
export const attemptId = (key, refreshToken) => createHmac('sha256', Buffer.from(key, 'base64url')).update(refreshToken).digest('base64url');
export const LOCK_WAIT_MS = 10_000, LOCK_STALE_MS = 30_000;

/** Runs `work` holding `file`'s lock (`<file>.lock`, made exclusively); a lock left by a run that died is taken over. */
async function locked(file, work, busy) {
  const lock = `${file}.lock`;
  await mkdir(HOME, {recursive: true, mode: 0o700});
  for (const started = Date.now(); ;) {
    try { await (await open(lock, 'wx', 0o600)).close(); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = await stat(lock).then(found => Date.now() - found.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) { await rm(lock, {force: true}); continue; }
      if (Date.now() - started > LOCK_WAIT_MS) throw busy;
      await sleep(50);
    }
  }
  try { return await work(); } finally { await rm(lock, {force: true}); }
}
const lockedAuth = work => locked(AUTH, work, new CliError('Another aux is updating its sign-in. Try again in a moment.', {code: 'AUTH_LOCKED'}));
/** pairings.json's changes, one aux at a time: each reads it again under the lock, so none undoes another's. */
const lockedPairings = work => locked(PAIRINGS, work, new CliError('Another aux is updating its pairings. Try again in a moment.', {code: 'PAIRINGS_LOCKED'}));
/** auth.json with a well-formed attempt key: one from before keys (or a malformed one) gets one, made once under the lock and
 * read again there, so runs at the same time agree on it. */
async function withAttemptKey(auth) {
  if (ATTEMPT_KEY.test(auth.attemptKey ?? '')) return auth;
  return lockedAuth(async () => {
    const current = await readJson(AUTH);
    if (!current?.refreshToken) throw new CliError("Not signed in. Run 'aux login --email <your Aux email>' first.", {code: 'SIGNED_OUT'});
    if (ATTEMPT_KEY.test(current.attemptKey ?? '')) return current;
    const next = {...current, attemptKey: newAttemptKey()};
    await writePrivate(AUTH, next);
    return next;
  });
}
/** Rotates the refresh token, its attempt id on every try; one that gets no answer is asked again a second later. */
async function refreshPair(auth) {
  const attempt = attemptId(auth.attemptKey, auth.refreshToken);
  for (let tries = 1; ; tries++) {
    try { return await api('/auth/token/refresh', {body: {refreshToken: auth.refreshToken, attempt}}); }
    catch (error) {
      if (tries >= REFRESH_TRIES || !(error.code === 'NETWORK' || error.status >= 500)) throw error;
      await sleep(REFRESH_RETRY_MS);
    }
  }
}
export const REFRESH_TRIES = 2, REFRESH_RETRY_MS = 1000;

/** An access token from AUX_API_TOKEN or auth.json, refreshed when it is within a minute of expiring. */
export async function accessToken(force = false) {
  if (process.env.AUX_API_TOKEN) return process.env.AUX_API_TOKEN;
  const stored = await readJson(AUTH);
  if (!stored?.refreshToken) throw new CliError("Not signed in. Run 'aux login --email <your Aux email>' first.", {code: 'SIGNED_OUT'});
  if (!force && stored.expiresAt - Date.now() > 60_000) return stored.accessToken;
  try {
    const auth = await withAttemptKey(stored), pair = await refreshPair(auth);
    await writePrivate(AUTH, {...auth, accessToken: pair.accessToken, refreshToken: pair.refreshToken, expiresAt: Date.now() + pair.expiresIn * 1000});
    return pair.accessToken;
  } catch (error) {
    if (String(error.code ?? '').startsWith('REFRESH_TOKEN')) {
      await rm(AUTH, {force: true});
      throw new CliError("Your Aux sign-in expired or was signed out on the Mac. Run 'aux login' again.", {code: 'SIGNED_OUT'});
    }
    throw error;
  }
}
async function signedIn(pathname, options = {}) {
  try { return await api(pathname, {...options, token: await accessToken()}); }
  catch (error) { if (error.status !== 401) throw error; return api(pathname, {...options, token: await accessToken(true)}); }
}

// ---- login ---------------------------------------------------------------------------------------
// The request is sealed under a code this machine makes and shows, never sent: the person types it on the Mac, which opens
// the request with it and answers with an invitation sealed under it (the Mac's side is apps/daemon/src/remote/
// pairing-sign-in.ts). Neither the service nor the relay can read either, or make one the other end opens.
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
/** What a request sealed under its code starts with, so the Mac's lists can tell it from a phone's. */
const CODE_PREFIX = Buffer.from([0xa0, 0x0c, 0x01]);
/** scrypt's cost for the code's keys, as the Mac's: the code's 45 bits can't be searched in the ten minutes it lasts. */
const CODE_SCRYPT = {N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const stretch = (code, salt) => new Promise((resolve, reject) => scrypt(code, salt, 64, CODE_SCRYPT, (error, key) => error ? reject(error) : resolve(key)));
const sealGcm = (key, aad, plaintext) => {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG_BYTES});
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
};

/** A sign-in request that pairs: the code to show, the request sealed under it for the start, and the key the Mac's answer is
 * sealed under. The code is a zero, which none of the service's codes has, so the Mac never sends it to the service, then
 * nine characters of the service's alphabet (45 bits); shown as 0XXXX-XXXXX. The request is the phone's (`v`, proof `k`,
 * this machine's pairing identity). */
export async function pairingRequest(own, name) {
  const code = `0${[...randomBytes(9)].map(byte => CODE_ALPHABET[byte & 31]).join('')}`, salt = randomBytes(16), k = randomBytes(32);
  const keys = await stretch(code, salt);
  const body = JSON.stringify({v: 1, k: b64(k), deviceId: own.deviceId, phonePub: b64(ecdh(Buffer.from(own.privateKey, 'base64url')).getPublicKey()), name});
  return {code: `${code.slice(0, 5)}-${code.slice(5)}`, answerKey: keys.subarray(32),
    pairing: {sealed: b64(Buffer.concat([CODE_PREFIX, salt, sealGcm(keys.subarray(0, 32), 'aux-pairing-code v1', Buffer.from(body))])), proofHash: createHash('sha256').update(k).digest('base64url')}};
}
/** The Mac's answer opened: its invitation link for this machine, or undefined when it doesn't open. */
export function openPairingAnswer(answerKey, answer) {
  const wire = Buffer.from(String(answer ?? ''), 'base64url');
  if (wire.length <= 12 + TAG_BYTES) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', answerKey, wire.subarray(0, 12), {authTagLength: TAG_BYTES});
    decipher.setAAD(Buffer.from('aux-pairing-code v1 answer'));
    decipher.setAuthTag(wire.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(wire.subarray(12, -TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch { return undefined; }
}

/** Signs this machine in and pairs it with the Mac that approves the code, in that one step. `noPair`: sign in only, with the
 * service's code, for a Mac whose Aux is older than this way of pairing. */
async function login({email, name, noPair}) {
  email ??= (await readJson(AUTH))?.email;
  if (!email && process.stdin.isTTY) {
    const rl = createInterface({input: process.stdin, output: process.stderr});
    email = (await rl.question('Aux account email: ')).trim();
    rl.close();
  }
  if (!email) throw new CliError('aux login needs --email <the email your Mac signs in to Aux with>.', {exitCode: 64});
  const deviceName = deviceNameOf(name), request = noPair ? undefined : await pairingRequest(await device(), deviceName);
  const start = await api('/auth/device-code/start', {body: {email, deviceName, ...(request ? {pairing: request.pairing} : {})}});
  out(`To approve, on your Mac open Aux (signed in as ${email}) > Settings > Account.`);
  out(`Under Sign-in requests, find "${deviceName}", select Confirm, and enter this code:`);
  out('');
  out(`    ${request?.code ?? start.userCode}`);
  out('');
  if (request) {
    out('Approving it there signs this machine in and pairs it with that Mac, in one step: nothing else is needed on the Mac.');
    out('The Mac needs an up-to-date Aux: an older one checks codes with Aux\'s service, which this code must not reach, and');
    out('takes eight characters, not ten. If its Aux is older, or it cannot approve this, press Ctrl+C and run');
    out('aux login --no-pair, then aux pair <link from Aux > Settings > Developers > Pair phone>.');
  }
  note(`Waiting for approval. The code expires in ${Math.round(start.expiresIn / 60)} minutes. Press Ctrl+C to cancel.`);
  let redeemed = false;
  const cancel = () => { if (!redeemed) void api('/auth/device-code/cancel', {body: {deviceCode: start.deviceCode}}).catch(() => {}).finally(() => process.exit(130)); };
  process.once('SIGINT', cancel);
  let result;
  try {
    // The service paces the polls (RFC 8628): its interval, or five seconds when it names none. It also refuses a poll that
    // comes too soon (429), which doubles the wait below.
    const deadline = Date.now() + start.expiresIn * 1000, interval = (start.interval > 0 ? start.interval : 5) * 1000;
    for (let wait = interval; Date.now() < deadline;) {
      await sleep(Math.min(wait, Math.max(0, deadline - Date.now())));
      try { result = await api('/auth/device-code/poll', {body: {deviceCode: start.deviceCode}}); }
      catch (error) {
        if (error.status === 429 || error.code === 'NETWORK' || error.status >= 500) { wait = Math.min(wait * 2, 60_000); continue; }
        throw error;
      }
      wait = interval;
      if (result.status === 'pending') continue;
      if (result.status === 'denied') throw new CliError('The sign-in was denied on the Mac.');
      if (result.status === 'expired') break;
      redeemed = true;
      break;
    }
  } finally { process.removeListener('SIGINT', cancel); }
  if (!redeemed) throw new CliError("The code expired. Run 'aux login' again.");
  await signOutKept();
  await writePrivate(AUTH, {email: result.user.email, userId: result.user.id, accessToken: result.accessToken, refreshToken: result.refreshToken,
    expiresAt: Date.now() + result.expiresIn * 1000, attemptKey: newAttemptKey()});
  out(`Signed in as ${result.user.email}.`);
  if (!request) return 0;
  const link = openPairingAnswer(request.answerKey, result.pairing?.answer);
  if (!link) throw new CliError("The Mac approved the sign-in but sent no pairing for this machine. Update Aux on the Mac and run 'aux login' again, or pair with a link: aux pair <link from Aux > Settings > Developers > Pair phone>.", {code: 'PAIRING_REQUIRED'});
  return pairWith(parseInvitation(link), deviceName, {allowed: true});
}
/** The session a new sign-in replaces, signed out on the service so it isn't left among the account's devices. Best effort:
 * one that no longer refreshes is gone already. */
async function signOutKept() {
  const kept = await readJson(AUTH);
  if (!kept?.refreshToken) return;
  try {
    let {accessToken: token, refreshToken} = kept;
    if (!(kept.expiresAt - Date.now() > 60_000)) ({accessToken: token, refreshToken} = await refreshPair(await withAttemptKey(kept)));
    await api('/auth/signout', {body: {refreshToken, revokeScope: 'refresh_token'}, token});
  } catch {}
}
/** The name this machine goes by on the Mac: its sign-in request, the Mac's prompt and its paired devices. */
/** The name a sign-in and a hello carry: whole characters up to 64 UTF-16 units, the name the Mac keeps (its `deviceLabel`),
 * so at most 192 UTF-8 bytes and a hybrid hello stays far under the 4096-byte handshake bound. */
const characters = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
export function deviceNameOf(name) {
  let kept = '';
  for (const {segment} of characters.segment(name || `aux CLI on ${hostname()}`)) {
    if (kept.length + segment.length > 64) break;
    kept += segment;
  }
  return kept;
}

async function logout() {
  const auth = await readJson(AUTH);
  await rm(AUTH, {force: true});
  if (!auth) return out('Not signed in.');
  await api('/auth/signout', {body: {refreshToken: auth.refreshToken, revokeScope: 'refresh_token'}, token: auth.accessToken}).catch(() => undefined);
  out('Signed out.');
}

// ---- hosts ---------------------------------------------------------------------------------------
const listHosts = async () => (await signedIn('/remote/hosts', {method: 'GET'})).hosts;
const hostState = host => host.remoteControlEnabled ? host.online ? 'online' : 'offline' : 'disabled';

/** A host id, remote:<id>, or a unique case-insensitive prefix of its device name. */
export function matchHost(spec, hosts) {
  const id = spec.replace(/^remote:/, '');
  if (UUID.test(id)) return id.toLowerCase();
  const matches = hosts.filter(host => host.deviceName?.toLowerCase().startsWith(spec.toLowerCase()));
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) throw new CliError(`Host name "${spec}" is ambiguous: ${matches.map(h => `${h.deviceName} (${h.id})`).join(', ')}`);
  throw new CliError(`Host not found: ${spec}\nRun 'aux host list' to see your Macs.`, {code: 'HOST_FORBIDDEN'});
}
async function resolveHost(spec) {
  spec ??= process.env.AUX_HOST ?? (await readJson(CONFIG))?.defaultHost;
  if (!spec) throw new CliError("Name a Mac with --host <name or id>, or set one with 'aux host use <name>'. 'aux host list' shows them.", {exitCode: 64});
  if (UUID.test(spec.replace(/^remote:/, ''))) return matchHost(spec, []);
  const known = pairedHosts(await readJson(PAIRINGS)).filter(mac => mac.deviceName?.toLowerCase().startsWith(spec.toLowerCase()));
  return matchHost(spec, known.length ? known : await listHosts());
}

const pairedHosts = own => Object.entries(own?.macs ?? {}).map(([id, mac]) => ({id, deviceName: mac.name}));

async function doctor(words, {host, json}) {
  if (words.length) throw new CliError('Usage: aux doctor [--host <mac>] [--json]', {exitCode: 64});
  const report = (state, next) => {
    const result = {cliVersion: VERSION, state, next};
    out(json ? JSON.stringify(result, null, 2) : `Aux CLI ${VERSION} · ${state}\n${next}`);
    return state === 'online' ? 0 : 1;
  };
  const selection = host ?? process.env.AUX_HOST ?? (await readJson(CONFIG))?.defaultHost;
  const own = await readJson(PAIRINGS);
  const local = pairedHosts(own);
  let localId;
  if (selection) {
    try { localId = matchHost(selection, local); } catch {}
  } else if (local.length === 1) localId = local[0].id;
  const localMac = localId && own?.macs?.[localId];
  if (localMac?.direct) {
    try {
      const connection = await resumeDirect(resumeIdentity(own, localMac, localId), localMac.direct);
      if (connection) {
        connection.transport.close();
        return report('online', 'The Mac accepted this pairing on its private network. Run aux host profiles to check access.');
      }
    } catch (error) {
      if (error.code === 'PAIRING_REQUIRED') return report('pairing refused', 'Run aux pair, and confirm its code on the Mac in Aux → Settings → Account: that pairs this machine again.');
      if (error.code === 'PAIRING_FAILED') return report('Mac could not be verified', 'Check the Mac’s network and renew its pairing link in Aux → Settings → Developers.');
      throw error;
    }
  }
  if (localMac?.local) return report('Mac not on this network', `${ONLY_ON_ITS_NETWORK} Keep Aux open on the Mac with Remote Control on.`);
  let hosts;
  try { hosts = await listHosts(); } catch (error) {
    if (error instanceof CliError && (error.code === 'SIGNED_OUT' || error.status === 401))
      return report('signed out', 'Run aux login, and confirm its code on the Mac in Aux → Settings → Account: that signs in and pairs.');
    return report('Aux service unavailable', 'Check this machine’s network connection, then run aux doctor again.');
  }
  if (!hosts.length) return report('no registered Mac', 'Open Aux on the Mac and turn on Remote Control in Settings → Developers.');
  if (!selection && hosts.length > 1) return report('choose a Mac', 'Run aux host list, then repeat aux doctor with --host.');
  let target;
  try {
    const targetId = selection ? matchHost(selection, hosts) : hosts[0].id;
    target = hosts.find(({id}) => id === targetId);
  } catch {
    return report('Mac not found or name ambiguous', 'Run aux host list, then repeat aux doctor with the Mac’s exact ID.');
  }
  if (!target) return report('Mac not found', 'Run aux host list to check the Macs registered with this account.');
  if (!target.remoteControlEnabled) return report('Remote Control off', 'Open Aux on the Mac and turn on Remote Control in Settings → Developers.');
  const paired = own?.macs?.[target.id];
  if (!target.online) return report('Mac offline on relay', paired ?
    'Check that Aux is open on the Mac. A fresh pairing link can update this CLI’s private-network addresses.' :
    'Open Aux on the Mac and check its network connection.');
  if (!paired) return report('pairing missing', 'Run aux pair, and confirm its code on the Mac in Aux → Settings → Account.');
  return report('online', 'The Mac is online on the relay and this device has a local pairing. Run aux host profiles to check access.');
}

// ---- calling the Mac ----------------------------------------------------------------------------
const HINTS = {
  HOST_OFFLINE: 'Nothing was sent: the Mac is offline. Make sure Aux is open on it with Remote Control on (Settings > Developers).',
  HOST_RPC_TIMEOUT: "The Mac got the command but no answer came back in time. It may still be running; check before repeating something that mustn't happen twice.",
  HOST_DISCONNECTED: "The Mac disconnected before answering. It may have run; check before repeating something that mustn't happen twice.",
  HOST_DISABLED: 'Remote Control is off on that Mac. Turn it on in Aux > Settings > Developers.',
  HOST_FORBIDDEN: "Host not found. Run 'aux host list' to see your Macs.",
  PAIRING_REQUIRED: "That Mac acts only for devices paired with it. Run 'aux pair' on this machine and confirm the code it shows on the Mac in Aux > Settings > Account: that one step pairs it.",
};
export const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 30_000];
/** How long a call to a Mac may take: a little past the relay's own limit for the Mac's answer (three minutes), so the
 * relay's reason arrives first when it has one. Past it the call may or may not have run, as when the network drops. */
const CALL_MS = 200_000;
const SESSION_STATUS_STREAM = '/ws/event-bus?pattern=session:status-changed&ready=1';
const RELAY_FAILURES = new Set(['HOST_OFFLINE', 'HOST_DISCONNECTED', 'HOST_RPC_TIMEOUT', 'NETWORK', 'RELAY_UNAVAILABLE']);
// The relay refuses these before anything reaches the Mac (its rate limits, the edge's, an API it can't reach).
// SESSION_INTERRUPTED: the connection ended while it was being set up (a post-quantum migration), before any call went out.
const NOT_SENT = new Set(['HOST_OFFLINE', 'RATE_LIMITED', 'RELAY_UNAVAILABLE', 'SESSION_INTERRUPTED']);
const QUERIES = new Set(['sessions.list', 'sessions.listPreviewItems', 'sessions.get', 'sessions.messages', 'sessions.turns.list', 'sessions.turns.messages',
  'sessions.turns.activeMessages', 'sessions.listRuns', 'projects.list', 'models.listSupported', 'models.listAvailable', 'models.listAvailableImages',
  'cli.browserProfiles', 'cli.resolveBrowserBinding', 'cli.replState', 'remoteControl.status', 'settings.get',
  'spaces.list', 'playbooks.list', 'swarm.list', 'swarm.get', 'swarm.board', 'swarm.forSession', 'routines.list', 'routines.get',
  'code.contextConsole', 'code.contextNetwork']);
const REPEATABLE = new Set(['cli.replStart', 'cli.replClose']);

/** The supplied CLI's rule: a refusal before sending (HOST_OFFLINE, a 429) means nothing reached the
 * Mac, so anything retries. Other relay failures may have reached it, so only reads, repeat-safe calls
 * and a replRun or task start the Mac de-duplicates by request ID. */
export function shouldRetry(procedure, input, error, attempt) {
  if (attempt > RETRY_DELAYS_MS.length) return false;
  if (NOT_SENT.has(error.code) || error.status === 429) return true;
  if (!(RELAY_FAILURES.has(error.code) || error.status === 500)) return false;
  return QUERIES.has(procedure) || REPEATABLE.has(procedure) || (procedure === 'cli.replRun' && typeof input?.runId === 'string')
    || (procedure === 'sessions.createAndPrompt' && typeof input?.requestId === 'string');
}

/** How long exec waits before asking again: quick while the task changes, slower while it sits still,
 * so a long task costs a few calls a minute instead of forty (the relay allows 120). */
export const POLL_MS = Object.freeze({first: 1_500, max: 10_000, growth: 1.5});
export const nextPoll = (wait, changed) => changed ? POLL_MS.first : Math.min(POLL_MS.max, Math.round(wait * POLL_MS.growth));

async function send(hostId, procedure, input, attempt, paired) {
  if (paired) return (await sealedLink(hostId)).call(procedure, input);
  const RELAY = relayOrigin(), token = await accessToken();
  let response;
  try {
    response = await (await serviceTransport()).fetch(`${RELAY}/remote/hosts/${hostId}/trpc/${procedure}`, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(CALL_MS),
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'}, body: JSON.stringify(input)});
  } catch (error) { throw await trustProblem(error) ?? new CliError(`Couldn't reach the relay (${RELAY}): ${error.message}`, {code: 'NETWORK'}); }
  const body = await response.json().catch(() => null);
  // A stale access token: refresh once and send again (nothing reached the Mac).
  if (response.status === 401 && attempt === 1 && !process.env.AUX_API_TOKEN) { await accessToken(true); return send(hostId, procedure, input, 2, paired); }
  if (!response.ok) throw new CliError(body?.error ?? `The relay answered ${response.status}.`, {code: unpaired(body?.code, body?.error) ? 'PAIRING_REQUIRED' : body?.code, status: response.status});
  return body?.result;
}

export async function call(hostId, procedure, input = {}) {
  const paired = !!(await readJson(PAIRINGS))?.macs?.[hostId];
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(hostId, procedure, input, attempt, paired);
    } catch (error) {
      if (!(error instanceof CliError) || !shouldRetry(procedure, input, error, attempt)) {
        if (error instanceof CliError && HINTS[error.code]) error.message = `${error.message}\n${HINTS[error.code]}`;
        // The Mac takes this pairing only on post-quantum Remote Control, whose keys this machine keeps in a folder it can't use.
        const unusable = error?.code === 'UPDATE_REQUIRED' && pqUnusable();
        if (unusable) throw new CliError(`This machine keeps the post-quantum keys its pairing with the Mac uses in ${unusable.folder}, but can't use that folder: ${unusable.reason}. `
          + "Nothing was sent. Make it a folder only this user can open, on a disk that keeps permissions and hard links, then run the command again.", {code: 'PQ_CUSTODY_UNUSABLE'});
        throw error;
      }
      note(`Remote Control interrupted (${error.code ?? error.status}); retrying ${procedure}...`);
      await sleep(RETRY_DELAYS_MS[attempt - 1]);
    }
  }
}

// ---- pairing and sealed sessions -----------------------------------------------------------------
// The Mac's protocol, from this side (apps/daemon/src/remote/sealed-session.ts is the other): P-256 static and ephemeral
// ECDH plus, when this Node has it, an ephemeral ML-KEM-768 exchange; HKDF-SHA256 over the exact hello bytes, HMAC
// confirmations, then ChaCha20-Poly1305 frames with counters. In version 2 the static P-256 keys are what authenticates each
// side; a pairing that has moved to version 3 (pq-v3-client.mjs) is authenticated by ML-DSA-65 signatures as well.
const SEALED_VERSION = 2, TAG_BYTES = 16, MAX_HANDSHAKE_FRAME = 4096, MAX_FRAME = 8 * 1024 * 1024;
const ML_KEM_768_CIPHERTEXT = 1088;
/** The Mac's reason for refusing a hello without an ML-KEM key, once it requires one (direct-peer.ts UPDATE_REQUIRED). */
const UPDATE_REQUIRED = 'update required';
/** This machine sent its ML-KEM key whenever it has one (`mlKemWorks`), so a Mac asking for it then never got it: something on
 * the way removed it, and the pairing fails as any altered one does. */
const hybridRequired = () => mlKemWorks
  ? new CliError('The pairing was changed on its way to the Mac: it never got this machine\'s ML-KEM key. Nothing was kept; try again.', {code: 'PAIRING_FAILED'})
  : new CliError(`The Mac requires Aux's hybrid key exchange, which needs Node 24.7 or later here (this is ${process.version}). Signing in or pairing again won't change that. `
    + `Run the installer again (curl -fsSL ${INSTALLER} | sh): on Linux it sets up a CLI that carries its own Node. Or update Node to 24.7 or later.`, {code: 'UPDATE_REQUIRED'});
const PAIR_ANSWER_MS = 130_000, STEP_MS = 15_000, DIRECT_RESUME_MS = 4000;
/** What an unpaired machine is told, by the relay (PAIRING_REQUIRED) or by the Mac itself (FORBIDDEN, in these words). */
const UNSEALED = 'Pair this device with your Mac to use Remote Control.';
const unpaired = (code, message) => code === 'PAIRING_REQUIRED' || (code === 'FORBIDDEN' && message === UNSEALED);
const PRIVATE_ADDRESS = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.)\d{1,3}(?:\.\d{1,3}){1,2}$/;
const privateV6 = host => {
  const bare = host.split('%')[0].toLowerCase();
  return net.isIPv6(bare) && (bare === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(bare) || /^fe[89ab][0-9a-f]?:/.test(bare));
};
const privateHosts = hosts => [...new Set((Array.isArray(hosts) ? hosts : []).filter(host => typeof host === 'string' && ((net.isIPv4(host) && PRIVATE_ADDRESS.test(host)) || privateV6(host))))].slice(0, 8);
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;
const b64 = bytes => Buffer.from(bytes).toString('base64url');

function ecdh(privateKey) {
  const pair = createECDH('prime256v1');
  if (privateKey) pair.setPrivateKey(privateKey);
  else pair.generateKeys();
  return pair;
}
/** A P-256 public key as the Mac sends it: 65 bytes, uncompressed, on the curve. */
function publicKey(text, what) {
  const bytes = Buffer.from(String(text ?? ''), 'base64url');
  try {
    if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('shape');
    // Decoding the point checks it is on the curve, without computing a secret to throw away.
    ECDH.convertKey(bytes, 'prime256v1');
  } catch { throw new CliError(`${what} is not a valid key.`, {code: 'PAIRING_FAILED'}); }
  return bytes;
}

/** This machine's own device key and the Macs that admitted it, in pairings.json (private to this user, as auth.json is). */
async function device() {
  const kept = await readJson(PAIRINGS);
  if (kept?.deviceId && kept.privateKey) return kept;
  return lockedPairings(async () => {
    const current = await readJson(PAIRINGS);
    if (current?.deviceId && current.privateKey) return current;
    const fresh = {deviceId: randomUUID(), privateKey: b64(ecdh().getPrivateKey()), macs: {}};
    await writePrivate(PAIRINGS, fresh);
    return fresh;
  });
}

/** A pairing link from Aux on the Mac (Settings > Developers > Pair phone), as its fields. */
export function parseInvitation(link) {
  let url;
  try { url = new URL(String(link).trim()); } catch { url = undefined; }
  const q = url?.searchParams, port = Number(q?.get('p')), accountId = Number(q?.get('account'));
  // `h` is the Mac's private addresses; a Mac with none leaves it out, and the pairing goes through the relay (`rh`). A link
  // with no `rh` is from a Mac that isn't signed in to Aux: it pairs with that Mac alone (`local`), on its network only.
  const hosts = privateHosts((q?.get('h') ?? '').split(','));
  const secret = Buffer.from(q?.get('s') ?? '', 'base64url'), local = !q?.has('rh');
  if (url?.protocol !== 'auxremote:' || url.hostname !== 'pair' || q.get('v') !== String(SEALED_VERSION) || !UUID.test(q.get('id') ?? '') || (!local && !UUID.test(q.get('rh') ?? ''))
      || !q.has('account') || !Number.isSafeInteger(accountId) || accountId < 0 || !validPort(port) || (q.has('h') && !hosts.length) || (local && !hosts.length) || secret.length !== 32)
    throw new CliError('That is not a pairing link from Aux. On the Mac, open Aux > Settings > Developers, select Pair phone, and copy the link under the code.', {exitCode: 64});
  return {macId: q.get('id'), relayHostId: local ? undefined : q.get('rh').toLowerCase(), local, name: (q.get('name') || 'Mac').slice(0, 64), accountId, macKey: publicKey(q.get('pk'), 'The link\'s Mac key'), secret, hosts, port};
}
/** Where a pairing is kept and how --host names it: the Mac's relay host, or for a pairing with that Mac alone, the Mac's id. */
const pairingKey = invitation => invitation.relayHostId ?? invitation.macId.toLowerCase();
const ONLY_ON_ITS_NETWORK = 'This machine is paired with that Mac alone (its Aux is not signed in), so it reaches it only on the Mac\'s private network: the same Wi-Fi, LAN or tailnet.';

/** One sealed session's two directions, this machine's side. A frame out of order, replayed or moved to another call fails. */
export class SealedSession {
  #sent = 0n; #received = 0n; #route; #sendKey; #receiveKey; #version;
  constructor(route, sendKey, receiveKey, version = SEALED_VERSION) {
    if (version !== 2 && version !== 3) throw new Error('Invalid sealed-session version');
    this.#route = route; this.#sendKey = sendKey; this.#receiveKey = receiveKey; this.#version = version;
  }
  #nonce(counter) { const nonce = Buffer.alloc(12); nonce.writeBigUInt64BE(counter, 4); return nonce; }
  #aad(header, from) {
    return Buffer.from(JSON.stringify([this.#version, this.#route.hostId, this.#route.deviceId, this.#route.accountId, from, header.ch, header.id, header.dir, header.path]));
  }
  seal(header, payload) {
    const cipher = createCipheriv('chacha20-poly1305', this.#sendKey, this.#nonce(this.#sent), {authTagLength: TAG_BYTES});
    cipher.setAAD(this.#aad(header, 'client'));
    const frame = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload))), cipher.final(), cipher.getAuthTag()]);
    this.#sent++;
    return frame.toString('base64url');
  }
  open(header, frame) {
    const bytes = Buffer.from(frame, 'base64url');
    if (!/^[A-Za-z0-9_-]+$/.test(frame) || bytes.length < TAG_BYTES) throw new Error('Malformed sealed frame');
    const decipher = createDecipheriv('chacha20-poly1305', this.#receiveKey, this.#nonce(this.#received), {authTagLength: TAG_BYTES});
    decipher.setAAD(this.#aad(header, 'host'));
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    const opened = Buffer.concat([decipher.update(bytes.subarray(0, -TAG_BYTES)), decipher.final()]);
    this.#received++;
    return JSON.parse(opened.toString('utf8'));
  }
}

/** An ML-KEM-768 public key as every Node with ML-KEM exports it: SPKI DER, this 22-byte header and then the 1184-byte
 * key. (`raw-public` export, which would skip the header, came later: Node 24.15 and 26.0.) */
const ML_KEM_768_SPKI = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex'), ML_KEM_768_PUBLIC_KEY = 1184;
function mlKemPair() {
  const {publicKey, privateKey} = nodeCrypto.generateKeyPairSync('ml-kem-768'), der = publicKey.export({format: 'der', type: 'spki'});
  if (der.length !== ML_KEM_768_SPKI.length + ML_KEM_768_PUBLIC_KEY || !der.subarray(0, ML_KEM_768_SPKI.length).equals(ML_KEM_768_SPKI))
    throw new Error('Unexpected ML-KEM-768 key encoding');
  return {publicKey, privateKey, raw: der.subarray(ML_KEM_768_SPKI.length)};
}
let mlKemWorks;
/** A one-time ML-KEM-768 key pair and its 1184 raw bytes, from a Node on which all the hybrid exchange uses works: key
 * generation, the SPKI export and a decapsulation, tried once per process on a throwaway key (Node 24.7 and later, with
 * OpenSSL 3.5 or later). On any other Node there is none, and this machine's hellos are P-256 only, as before. */
function kemKeyPair() {
  mlKemWorks ??= (() => {
    if (typeof nodeCrypto.encapsulate !== 'function' || typeof nodeCrypto.decapsulate !== 'function') return false;
    try {
      const probe = mlKemPair(), {sharedKey, ciphertext} = nodeCrypto.encapsulate(probe.publicKey), opened = nodeCrypto.decapsulate(probe.privateKey, ciphertext);
      const works = ciphertext.length === ML_KEM_768_CIPHERTEXT && opened.equals(sharedKey);
      sharedKey.fill(0); opened.fill(0);
      return works;
    } catch { return false; }
  })();
  if (!mlKemWorks) return undefined;
  try { return mlKemPair(); } catch { return undefined; }
}

/** The key schedule, the same as the Mac's (sealed-session.ts `deriveHandshakeKeys`): HKDF-SHA256 over ECDH(ephemeral) ‖
 * ECDH(static) ‖ ML-KEM secret (hybrid) ‖ invitation secret (pairing), salted with SHA-256 of both hellos' exact bytes; a
 * hybrid schedule has its own info label. The joined input is wiped once used. */
export function sessionKeys({ephemeralShared, staticShared, kemShared, secret, hello, hostHello}) {
  const salt = createHash('sha256').update(hello).update(hostHello).digest();
  const input = Buffer.concat([ephemeralShared, staticShared, ...kemShared ? [kemShared] : [], ...secret ? [secret] : []]);
  let material;
  try { material = Buffer.from(hkdfSync('sha256', input, salt, kemShared ? 'aux remote v2 hybrid keys' : 'aux remote v2 keys', 96)); }
  finally { input.fill(0); }
  return {clientToHost: material.subarray(0, 32), hostToClient: material.subarray(32, 64), confirm: material.subarray(64, 96), salt};
}

/** The version 2 handshake over any transport that carries whole frames: hello, the Mac's hello, this machine's proof, the
 * Mac's welcome. With `secret` it pairs (the Mac answers only after the person allows it); without, it resumes a pairing.
 * The Mac is whoever holds the key the invitation named: its proof is checked before anything is trusted.
 * `progress.proved` is set once this machine's proof has gone out, which is when the other end may have acted on it.
 * `admit`, given the confirmed hybrid exchange before its confirmation key is wiped, returns the post-quantum migration
 * this session may carry (pq-admission.mjs); it comes back beside the session. */
async function handshake(transport, {own, mac, accountId, name, secret, local = false, progress = {}, deadline, admit}) {
  const ephemeral = ecdh(), kem = kemKeyPair();
  // A pairing with that Mac alone says so in its hello, which the keys are derived over: the Mac keeps it apart from the account's.
  const hello = Buffer.from(JSON.stringify({type: 'hello', v: SEALED_VERSION, mode: secret ? 'pair' : 'resume', ...local ? {scope: 'local'} : {}, accountId, deviceId: own.deviceId, phoneName: name,
    phonePub: b64(ecdh(Buffer.from(own.privateKey, 'base64url')).getPublicKey()), ephPub: b64(ephemeral.getPublicKey()), nonce: b64(randomBytes(16)),
    ...kem ? {kemPub: b64(kem.raw)} : {}}));
  transport.send(hello);
  const refused = () => new CliError('The Mac sent something other than its pairing answer.', {code: 'PAIRING_FAILED'});
  const read = async wait => {
    const remaining = deadline === undefined ? wait : Math.max(0, deadline - performance.now());
    const frame = Buffer.from(await transport.receive(Math.min(wait, remaining)));
    if (frame.length > MAX_HANDSHAKE_FRAME) throw refused();
    try { return [frame, JSON.parse(frame.toString('utf8'))]; } catch { throw refused(); }
  };
  const [hostHello, theirs] = await read(STEP_MS);
  if (!secret && notPaired(theirs)) throw pairingRequired();
  if (theirs?.type === 'reject' && theirs.v === SEALED_VERSION && theirs.reason === UPDATE_REQUIRED) throw hybridRequired();
  if (theirs?.type !== 'hello' || theirs.v !== SEALED_VERSION || theirs.hostId !== mac.id || theirs.deviceId !== own.deviceId) throw refused();
  // `kemCt` answers this machine's key; a Mac from before ML-KEM sends none, and both hellos are in the salt either way.
  let kemShared;
  if (theirs.kemCt !== undefined) {
    const ciphertext = typeof theirs.kemCt === 'string' && /^[A-Za-z0-9_-]+$/.test(theirs.kemCt) ? Buffer.from(theirs.kemCt, 'base64url') : undefined;
    if (!kem || ciphertext?.length !== ML_KEM_768_CIPHERTEXT || b64(ciphertext) !== theirs.kemCt) throw refused();
    kemShared = nodeCrypto.decapsulate(kem.privateKey, ciphertext);
  }
  const ephemeralShared = ephemeral.computeSecret(publicKey(theirs.ephPub, 'The Mac\'s session key'));
  const staticShared = ecdh(Buffer.from(own.privateKey, 'base64url')).computeSecret(mac.key);
  const staticSharedHash = createHash('sha256').update(staticShared).digest();
  let keys;
  try { keys = sessionKeys({ephemeralShared, staticShared, kemShared, secret, hello, hostHello}); }
  finally { for (const each of [ephemeralShared, staticShared, kemShared]) each?.fill(0); }
  const proof = side => createHmac('sha256', keys.confirm).update(side).update(keys.salt).digest();
  progress.proved = true;
  transport.send(Buffer.from(JSON.stringify({type: 'auth', proof: b64(proof('client'))})));
  const [, welcome] = await read(secret ? PAIR_ANSWER_MS : STEP_MS);
  const theirProof = Buffer.from(String(welcome?.proof ?? ''), 'base64url'), expected = proof('host');
  if (welcome?.type !== 'welcome' || welcome.v !== SEALED_VERSION || welcome.hostId !== mac.id || theirProof.length !== expected.length || !timingSafeEqual(theirProof, expected))
    throw new CliError('The other end could not prove it is your Mac. No command was sent.', {code: 'PAIRING_FAILED'});
  let admission;
  try {
    // Only a Mac that says so in its hello, which the keys were derived over, takes the migration in this session.
    admission = kemShared && theirs.pqUpgrade === true && admit?.({hybrid: true, clientHello: hello, hostHello, confirmationKey: keys.confirm, hostProof: theirProof, staticSharedHash});
  } finally { keys.confirm.fill(0); }
  return {session: new SealedSession({hostId: mac.id, deviceId: own.deviceId, accountId}, keys.clientToHost, keys.hostToClient), admission};
}

/** The version 3 resume of a pairing whose binding is committed (pq-v3-client.mjs): the same four frames, larger, with this
 * machine's and the Mac's ML-DSA signatures over both hellos and the binding. No other resume is tried for that pairing. */
async function handshakeV3(transport, {own, pq, progress = {}, deadline}) {
  const client = startRemotePqV3Client({custody: pq.custody, pairing: pq.pairing, clientPrivateP256: own.privateKey});
  transport.send(client.clientHello);
  const refused = () => new CliError('The Mac sent something other than its pairing answer.', {code: 'PAIRING_FAILED'});
  const read = async () => {
    const remaining = deadline === undefined ? STEP_MS : Math.max(0, deadline - performance.now());
    const frame = Buffer.from(await transport.receive(Math.min(STEP_MS, remaining)));
    if (frame.length > MAX_V3_HANDSHAKE_FRAME) throw refused();
    return frame;
  };
  const hostHello = await read();
  let theirs;
  try { theirs = JSON.parse(hostHello.toString('utf8')); } catch { throw refused(); }
  if (notPaired(theirs)) throw pairingRequired();
  let started;
  try { started = client.acceptHostHello(hostHello); } catch { throw refused(); }
  progress.proved = true;
  transport.send(started.auth);
  const welcome = await read();
  try {
    const {route, clientToHost, hostToClient} = started.acceptWelcome(welcome);
    return {session: new SealedSession(route, clientToHost, hostToClient, 3)};
  } catch { throw new CliError('The other end could not prove it is your Mac. No command was sent.', {code: 'PAIRING_FAILED'}); }
}

/** Frames one way at a time over a socket's events: `push` what arrives, `end` when it closes, `receive` the next. */
function inbox() {
  const ready = [], waiting = [];
  let ended, bytes = 0;
  return {
    push(frame) {
      if (ended || !frame.length || bytes + frame.length > MAX_FRAME + MAX_V3_HANDSHAKE_FRAME || ready.length >= 128) return false;
      const next = waiting.shift();
      if (next) next.resolve(frame);
      else { ready.push(frame); bytes += frame.length; }
      return true;
    },
    end(error) { ended ??= error; for (const next of waiting.splice(0)) next.reject(ended); },
    receive(wait) {
      if (ready.length) {
        const frame = ready.shift();
        bytes -= frame.length;
        return Promise.resolve(frame);
      }
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        const entry = {resolve: frame => { clearTimeout(timer); resolve(frame); }, reject: error => { clearTimeout(timer); reject(error); }};
        const timer = wait === undefined ? undefined : setTimeout(() => {
          waiting.splice(waiting.indexOf(entry), 1);
          reject(new CliError('The Mac did not answer in time.', {code: 'PAIRING_TIMEOUT'}));
        }, wait);
        waiting.push(entry);
      });
    },
  };
}

/** The Mac's answer to a resume of a pairing it doesn't hold (direct-peer.ts NOT_PAIRED), on either version. */
const notPaired = frame => frame?.type === 'reject' && frame.v === SEALED_VERSION && frame.reason === 'not paired';
const PAIRING_CLOSED = 'The Mac closed the pairing connection: the link was already used or has expired, or the request was declined on the Mac.';
const pairingRequired = () => new CliError("The Mac did not accept this machine's pairing. If it was removed on the Mac, pair again; if the Mac only restarted, try again.", {code: 'PAIRING_REQUIRED', status: 403});
const hostDisconnected = message => new CliError(message, {code: 'HOST_DISCONNECTED', status: 502});

/** Length-prefixed frames on the Mac's private-network listener. */
async function dialPrivate(host, port, {mode, wait, signal, handshakeLimit = MAX_HANDSHAKE_FRAME}) {
  const socket = net.connect({host, port, signal});
  const frames = inbox();
  let admitted = false, buffered = Buffer.alloc(0);
  const closeError = () => mode === 'pair' ? new CliError(PAIRING_CLOSED, {code: 'PAIRING_FAILED'})
    : admitted ? hostDisconnected('The Mac closed the direct connection.')
    : new CliError('The private address did not open a sealed session.', {code: 'DIRECT_UNAVAILABLE'});
  const closed = () => frames.end(closeError());
  socket.on('error', closed).on('close', closed);
  socket.on('data', chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE(0);
      if (!length || length > (admitted ? MAX_FRAME : handshakeLimit)) return socket.destroy();
      if (buffered.length < 4 + length) break;
      if (!frames.push(buffered.subarray(4, 4 + length))) return socket.destroy();
      buffered = buffered.subarray(4 + length);
    }
  });
  const connected = await new Promise(resolve => {
    const finish = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish(false), wait);
    socket.once('connect', () => finish(true));
    socket.once('close', () => finish(false));
  });
  if (!connected) { socket.destroy(); return undefined; }
  socket.setNoDelay(true);
  return {
    send(frame) {
      if (socket.destroyed || !socket.writable) throw closeError();
      if (frame.length > (admitted ? MAX_FRAME : handshakeLimit)) throw new Error('The direct frame exceeds the transport limit.');
      const header = Buffer.alloc(4);
      header.writeUInt32BE(frame.length);
      socket.write(Buffer.concat([header, frame]));
    },
    receive: frames.receive, admit: () => { admitted = true; }, close: () => socket.destroy(),
  };
}

async function connectPrivate({hosts, port}) {
  for (const host of hosts) {
    const transport = await dialPrivate(host, port, {mode: 'pair', wait: 4000});
    if (transport) return transport;
  }
}

/** The relay's closes during a pairing, in this machine's words. `host disconnected` is the Mac ending it. */
const RELAY_PAIRING_CLOSED = {
  'host disconnected': [PAIRING_CLOSED, 'PAIRING_FAILED'],
  'pairing limited': ['The relay is not taking another pairing for that Mac right now: one is already in progress, or there were too many in the last ten minutes. Wait, open a new pairing link on the Mac, and run aux pair again.', 'RATE_LIMITED'],
  'pairing timed out': ['Nobody answered the pairing request on the Mac in time. Open a new pairing link there and run aux pair again.', 'PAIRING_TIMEOUT'],
  'invalid payload': ['This relay does not carry pairing. Pair on the Mac\'s private network instead (the same Wi-Fi, LAN, or tailnet).', 'PAIRING_UNREACHABLE'],
};

/** The same pairing for a machine that is not on the Mac's network: a channel through the relay (`/remote/hosts/<id>/v2`)
 * that carries the handshake's frames as they are. The relay wants this machine signed in before it asks the Mac; it holds
 * neither the link's secret nor a key, so it can't read the pairing, change it, or pair anything of its own. */
async function connectRelay(hostId, mode = 'pair') {
  const authorization = `Bearer ${await accessToken()}`;
  let sealed;
  try {
    sealed = await (await serviceTransport()).socket(`${relayOrigin().replace(/^http/, 'ws')}/remote/hosts/${hostId}/v2`, {authorization});
  } catch (error) { throw await trustProblem(error) ?? new CliError(`Couldn't reach the relay (${relayOrigin()}): ${error.message}`, {code: 'NETWORK'}); }
  const socket = new WebSocket(sealed.url, {headers: sealed.headers});
  // Sealed, the relay's first message is its answer to the upgrade, which must authenticate before anything is sent.
  const answer = sealed.accept && relayAnswer(socket, sealed.accept);
  answer?.catch(() => {});
  const frames = inbox();
  let admitted = false, opened = false, first = !!answer;
  socket.addEventListener('message', event => {
    if (first) { first = false; return; }
    if (!frames.push(Buffer.from(event.data))) socket.close(1008, 'sealed frame refused');
  });
  socket.addEventListener('error', () => {});
  socket.addEventListener('close', event => {
    // Only a relay that passes the Mac's reason on says this; one that doesn't closes it as `host disconnected`.
    if (!admitted && event.reason === UPDATE_REQUIRED) return frames.end(hybridRequired());
    if (mode === 'resume') {
      if (admitted) frames.end(hostDisconnected(`The sealed session closed${event.reason ? ` (${event.reason})` : ''}.`));
      else if (opened && event.code === 1012) frames.end(pairingRequired());
      else frames.end(new CliError('The relay closed the session before the Mac admitted this machine.', {code: 'RELAY_UNAVAILABLE', status: 503}));
      return;
    }
    const [message, code] = RELAY_PAIRING_CLOSED[event.reason] ?? [`The relay closed the pairing connection${event.reason ? ` (${event.reason})` : ''}.`, 'RELAY_UNAVAILABLE'];
    frames.end(new CliError(message, {code}));
  });
  socket.addEventListener('open', () => { opened = true; }, {once: true});
  if (!(await socketOpened(socket))) throw await whyClosed(hostId);
  if (answer && (await answer.catch(async error => { socket.close(); throw await trustProblem(error) ?? new CliError(error.message, {code: 'RELAY_UNAVAILABLE', status: 503}); })).status !== 101) {
    socket.close();
    throw await whyClosed(hostId);
  }
  return {
    send(frame) {
      if (socket.readyState !== WebSocket.OPEN) throw hostDisconnected('The relay connection closed before answering.');
      socket.send(frame.toString('utf8'));
    },
    receive: frames.receive, admit: () => { admitted = true; }, close: () => socket.close(1000),
  };
}

/** How long a pairing waits for a Mac that isn't on the relay yet, asking every RELAY_RETRY_MS. */
const RELAY_WAIT_MS = 120_000, RELAY_RETRY_MS = 5_000;
/** The relay channel a pairing goes through. A Mac not on the relay yet (it has just turned Remote Control on, or its link is
 * reconnecting) is waited for: nothing reached it, and the invitation it sent outlasts the wait. */
async function relayForPairing(invitation) {
  const deadline = Date.now() + RELAY_WAIT_MS;
  for (let waited = false; ; waited = true) {
    try { return await connectRelay(invitation.relayHostId); }
    catch (error) {
      if (error?.code !== 'HOST_OFFLINE' || Date.now() + RELAY_RETRY_MS > deadline) throw error;
      if (!waited) note(`${invitation.name} isn't connected to the Aux relay yet. Waiting for it to connect…`);
      await sleep(RELAY_RETRY_MS);
    }
  }
}

/** `aux pair <link>` pairs with the Mac's Pair phone link; without one, the sign-in that pairs (`aux login`). */
async function pair(words, options) {
  if (!words[0]) return login(options);
  return pairWith(parseInvitation(words[0]), deviceNameOf(options.name));
}

/** Pairs with an invitation: from a link, kept once the person selects Allow on the Mac, or `allowed`, the one the Mac sent
 * this machine on approving its sign-in, which it admits without asking again. */
async function pairWith(invitation, name, {allowed = false} = {}) {
  const own = await device(), progress = {}, route = pairingKey(invitation), custody = pqCustody();
  const at = invitation.hosts.map(host => `${host}:${invitation.port}`).join(', '), allow = allowed ? '' : ' On the Mac, select Allow for this machine in the pairing window.';
  const mac = {macId: invitation.macId, publicKey: b64(invitation.macKey), accountId: invitation.accountId, name: invitation.name, pairedAt: new Date().toISOString(),
    ...invitation.local ? {local: true} : {}, ...(invitation.hosts.length ? {direct: {hosts: invitation.hosts, port: invitation.port}} : {})};
  // Once the Mac has allowed it, a hybrid pairing binds this machine's post-quantum key in the same session: still one approval.
  // Its custody instance is made before the proof goes out, after which the Mac may approve: if this process ends before
  // pairings.json names the new pairing, the one it still names resumes as a new instance, on version 2, and moves to the
  // approval the Mac holds then (pq-remote.mjs `pairing`), rather than offering version 3 under the approval it replaced.
  const instance = custody?.pairing(route, pqFacts(own, mac, route));
  const admit = instance && (confirmed => admission(own, {custody, pairing: instance}, confirmed));
  let paired;
  const prove = async transport => {
    try {
      paired = {transport, ...await handshake(transport, {own, mac: {id: invitation.macId, key: invitation.macKey}, accountId: invitation.accountId, secret: invitation.secret, local: invitation.local, name, progress, admit})};
    } catch (error) { transport.close(); throw error; }
  };
  // The private network first, when the Mac is there. Until this machine's proof has gone out, whatever answered has
  // learned nothing and the Mac has asked nobody, so the relay can still be tried; after it, the answer is the Mac's.
  const direct = await connectPrivate(invitation);
  let how = 'on its private network', unanswered;
  if (direct) {
    note(`Reached ${invitation.name} on its private network.${allow}`);
    // A Mac that requires the hybrid exchange says so on any route; that answer stands.
    await prove(direct).catch(error => { if (progress.proved || error.code === 'UPDATE_REQUIRED') throw error; unanswered = error; });
  }
  if (invitation.local && (!direct || unanswered)) {
    throw new CliError(`${unanswered ? unanswered.message : `Couldn't reach ${invitation.name} on its private network (${at}).`}\nThat Mac isn't signed in to Aux, so its link pairs on its own network only. Run aux pair on the same Wi-Fi, LAN or tailnet as the Mac.`, {code: 'PAIRING_UNREACHABLE'});
  }
  if (!direct || unanswered) {
    note(direct ? `What answered at ${at} did not carry the pairing through. Pairing through the Aux relay instead.`
      : at ? `Couldn't reach ${invitation.name} on its private network (${at}). Pairing through the Aux relay instead.` : `Pairing with ${invitation.name} through the Aux relay.`);
    let relay;
    try { relay = await relayForPairing(invitation); }
    catch (error) {
      if (!(error instanceof CliError)) throw error;
      // Signed out, the relay was never an option: what the private network said stands.
      if (unanswered && error.code === 'SIGNED_OUT') throw unanswered;
      throw new CliError(error.code === 'SIGNED_OUT'
        ? "This machine is not on the Mac's private network, so it pairs through the relay, and the relay needs it signed in. Run 'aux login --email <your Aux email>' instead: it signs in and pairs in one step."
        : `${error.message}\nThe pairing reached the Mac neither on its private network nor through the relay. Keep Aux open on the Mac with Remote Control on, and run aux pair again.`,
      {code: error.code === 'SIGNED_OUT' ? 'SIGNED_OUT' : 'PAIRING_UNREACHABLE'});
    }
    how = 'through the relay';
    note(`Reached ${invitation.name} through the relay.${allow}`);
    await prove(relay);
  }
  try {
    // The Mac approved this pairing: it is the owner's choice, so an earlier binding on the route no longer pins it.
    instance && custody.paired(instance);
    // Read again under the lock: another aux may have paired a different Mac meanwhile.
    await lockedPairings(async () => {
      const kept = await readJson(PAIRINGS) ?? own;
      await writePrivate(PAIRINGS, {...kept, macs: {...kept.macs, [route]: mac}});
    });
    // The pairing is kept whatever happens to its migration here: one cut short is finished, with the same keys, on the
    // next connection, which is also where an answer that fails to verify is refused.
    if (paired.admission) await migrate(sealedCalls(paired.transport, paired.session, () => {}), paired.admission).catch(() => {});
  } finally { paired.transport.close(); }
  out(`Paired with ${invitation.name} ${how}${invitation.local ? ', with that Mac alone' : ''}. Use it with --host ${route} or its paired name.`);
  return 0;
}

async function unpair(words) {
  if (!words[0]) throw new CliError('Usage: aux unpair <mac>', {exitCode: 64});
  // The pairings kept here name their Macs, so forgetting one needs no sign-in; a name not kept here is the account's.
  const kept = await readJson(PAIRINGS), mine = pairedHosts(kept);
  const known = mine.some(mac => mac.id === words[0].replace(/^remote:/, '').toLowerCase() || mac.deviceName?.toLowerCase().startsWith(words[0].toLowerCase()));
  const hostId = known ? matchHost(words[0], mine) : await resolveHost(words[0]);
  if (!kept?.macs?.[hostId]) throw new CliError('This machine is not paired with that Mac.');
  const gone = kept.macs[hostId];
  await lockedPairings(async () => {
    const current = await readJson(PAIRINGS), {[hostId]: _gone, ...macs} = current?.macs ?? {};
    await writePrivate(PAIRINGS, {...current, macs});
  });
  out(`Forgot the pairing with ${gone.name}. To stop this machine on the Mac too, remove it in Aux > Settings > Developers.`);
  return 0;
}

const links = new Map();
/** Whether a socket to the relay opened. One that neither opens nor closes within a step is given up on: nothing reached the Mac. */
function socketOpened(socket) {
  return new Promise(resolve => {
    const finish = value => { clearTimeout(late); resolve(value); };
    const late = setTimeout(() => { socket.close(); finish(false); }, STEP_MS);
    socket.addEventListener('open', () => finish(true), {once: true});
    socket.addEventListener('close', () => finish(false), {once: true});
  });
}
/** The relay's sealed answer to a socket's upgrade (its first message), authenticated; given up on after a step. */
function relayAnswer(socket, accept) {
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('The relay did not answer the connection.')), STEP_MS);
    socket.addEventListener('message', event => { clearTimeout(late); accept(Buffer.from(event.data).toString('utf8')).then(resolve, reject); }, {once: true});
    socket.addEventListener('close', () => { clearTimeout(late); reject(new Error('The relay closed the connection.')); }, {once: true});
  });
}
/** Why a sealed session could not open, as the plain path would have said it: the relay's upgrade refusal carries no reason. */
async function whyClosed(hostId) {
  const host = (await listHosts()).find(each => each.id === hostId);
  if (!host) return new CliError('That Mac is not on your Aux account.', {code: 'HOST_FORBIDDEN', status: 403});
  if (!host.remoteControlEnabled) return new CliError('Remote Control is off on that Mac.', {code: 'HOST_DISABLED', status: 403});
  if (!host.online) return new CliError('The remote host is offline.', {code: 'HOST_OFFLINE', status: 503});
  return new CliError("Couldn't open a sealed session through the relay.", {code: 'RELAY_UNAVAILABLE', status: 503});
}

/** This process's sealed session with one Mac, reused until the selected transport closes. */
function sealedLink(hostId) {
  let link = links.get(hostId);
  if (!link) {
    const forget = () => { if (links.get(hostId) === link) links.delete(hostId); };
    links.set(hostId, link = openSealed(hostId, forget));
    link.catch(forget);
  }
  return link;
}
let opened;
/** This machine's post-quantum custody (pq-remote.mjs), on a Node that has all post-quantum Remote Control uses and with a
 * folder it can keep it in. Without either there is none: its pairings resume on version 2 as before, and move on once aux
 * has both. */
const pqCustody = () => (opened ??= remotePqWorks() ? openRemotePqCustody(HOME) : {}).custody;
/** Why this machine's custody folder can't be used, when that is why it has none. */
const pqUnusable = () => (pqCustody(), opened.unusable);
/** The facts of the pairing pairings.json keeps under `route`, as custody keys its instances. */
const pqFacts = (own, mac, route) => ({deviceId: own.deviceId, hostId: mac.macId, ...mac.local ? {} : {relayHostId: route},
  accountId: mac.accountId, local: mac.local === true, hostP256: mac.publicKey, pairedAt: mac.pairedAt});
/** The migration a confirmed hybrid version 2 session of this pairing may carry. */
const admission = (own, pq, confirmed) => remotePqCliAdmission({...pq, clientPrivateP256: own.privateKey, confirmed});

/** What resuming the pairing kept under `route` needs. `pq` is where its custody instance is kept: `pairing` is that instance
 * when it exists already, `committed` once it has moved to version 3. A resume only reads custody before it dials; a pairing
 * without an instance gets one once the Mac it reached has proved itself and offers the migration (`resume`). */
function resumeIdentity(own, mac, route) {
  const custody = pqCustody(), facts = custody && pqFacts(own, mac, route), pairing = custody?.current(route, facts);
  return {own, mac: {id: mac.macId, key: publicKey(mac.publicKey, 'The kept Mac key')},
    accountId: mac.accountId, local: mac.local === true, name: 'Aux CLI',
    ...custody ? {pq: {custody, route, facts, pairing, committed: !!pairing && custody.binding(pairing)?.phase === 'committed'}} : {}};
}
/** The resume for this pairing's version: 3 once migrated, else 2, carrying the migration when it can. */
const resume = (transport, identity, options = {}) => identity.pq?.committed ? handshakeV3(transport, {...identity, ...options})
  : handshake(transport, {...identity, ...options, admit: identity.pq && (confirmed => {
    const {custody, route, facts} = identity.pq;
    return admission(identity.own, {custody, pairing: custody.pairing(route, facts)}, confirmed);
  })});
/** Whether this machine holds a post-quantum binding for the pairing, or for an earlier one with the same Mac under its route
 * that no approved pairing session has superseded (pq-remote.mjs `hostKey`): a version 2 session that doesn't migrate it must
 * not carry calls. */
const movedOn = ({custody, route, facts}) => {
  const pairing = custody.current(route, facts);
  return !!(pairing && custody.binding(pairing)) || !!custody.hostKey(route, pairing);
};

const PQ_UPGRADE = 'remoteControl.pqUpgrade';
/** The signed migration over a just-opened hybrid version 2 session whose Mac offered it (pq-admission.mjs): offer, the
 * Mac's accept, this machine's acknowledgement, the Mac's commit; each side keeps its binding before it answers. A Mac whose
 * approval changed since its hello answers the offer as a call it doesn't have (FORBIDDEN): false, still on version 2. */
async function migrate(calls, admission) {
  let accept;
  try { accept = await calls.call(PQ_UPGRADE, admission.offer()); }
  catch (error) { if (error?.code === 'FORBIDDEN') return false; throw error; }
  admission.commit(await calls.call(PQ_UPGRADE, admission.accept(accept)));
  return true;
}

/** The calls on a resumed session. A version 2 session that carries a migration runs it first, then its calls: the Mac takes
 * them on the session that committed the binding, and every later resume of the pairing is version 3. */
async function established(identity, {transport, session, admission}, forget) {
  let release = () => {};
  const calls = sealedCalls(transport, session, () => release());
  let migrated = false;
  if (admission) try { migrated = await migrate(calls, admission); }
  catch (error) {
    calls.close();
    if (!(error instanceof CliError)) throw new CliError("The Mac's post-quantum keys could not be verified. No command was sent.", {code: 'PAIRING_FAILED'});
    // The Mac holds a binding to a key this machine no longer has (its pq-remote folder was lost): only pairing again helps.
    if (error.code === 'PAIRING_REQUIRED') throw new CliError("This machine no longer has the post-quantum keys its pairing with the Mac uses, so it must be paired again. No command was sent.", {code: 'PAIRING_REQUIRED', status: 403});
    throw NOT_SENT.has(error.code) ? error : new CliError(`${error.message} The connection was still being set up: no command was sent.`, {code: 'SESSION_INTERRUPTED'});
  }
  if (!migrated && identity.pq && !identity.pq.committed && movedOn(identity.pq)) {
    calls.close();
    throw new CliError('This pairing moved to post-quantum Remote Control, which the Mac no longer has. Update Aux on the Mac.', {code: 'UPDATE_REQUIRED'});
  }
  release = forget;
  return calls;
}

/** The address is only a routing hint. Neither a TCP connection nor a hello admits the Mac. */
async function resumeDirect(identity, direct) {
  if (!validPort(direct?.port)) return undefined;
  const candidates = privateHosts(direct.hosts).map(host => ({host, stop: new AbortController()}));
  if (!candidates.length) return undefined;
  const deadline = performance.now() + DIRECT_RESUME_MS;
  const attempts = candidates.map(async ({host, stop}) => {
    const transport = await dialPrivate(host, direct.port, {mode: 'resume', wait: Math.max(0, deadline - performance.now()), signal: stop.signal,
      handshakeLimit: identity.pq?.committed ? MAX_V3_HANDSHAKE_FRAME : MAX_HANDSHAKE_FRAME});
    if (!transport) throw new CliError('The private address did not connect.', {code: 'DIRECT_UNAVAILABLE'});
    const progress = {};
    try { return {stop, transport, ...await resume(transport, identity, {deadline, progress})}; }
    catch (error) {
      transport.close();
      if (progress.proved && ['DIRECT_UNAVAILABLE', 'PAIRING_TIMEOUT'].includes(error.code))
        throw new CliError('The private endpoint did not prove it is your Mac. No command was sent.', {code: 'PAIRING_FAILED'});
      throw error;
    }
  });
  let winner;
  try {
    winner = await Promise.any(attempts);
    return winner;
  } catch (error) {
    // An unavailable address can fall back to the relay. A pairing refusal still takes precedence
    // if none of the private addresses proved the expected Mac.
    const refusal = error.errors.find(failure => !['DIRECT_UNAVAILABLE', 'PAIRING_TIMEOUT'].includes(failure.code));
    if (refusal) throw refusal;
  } finally {
    for (const {stop} of candidates) if (stop !== winner?.stop) stop.abort();
  }
}

async function openSealed(hostId, forget) {
  const own = await device(), mac = own.macs?.[hostId];
  if (!mac) throw pairingRequired();
  const identity = resumeIdentity(own, mac, hostId);
  const direct = await resumeDirect(identity, mac.direct);
  if (direct) return established(identity, direct, forget);
  // A pairing with that Mac alone never goes through the relay, which refuses it.
  if (identity.local) throw new CliError(`Couldn't reach ${mac.name} on its private network. ${ONLY_ON_ITS_NETWORK}`, {code: 'HOST_OFFLINE', status: 503});
  const transport = await connectRelay(hostId, 'resume');
  let opened;
  try { opened = await resume(transport, identity); }
  catch (error) { transport.close(); throw error; }
  return established(identity, {transport, ...opened}, forget);
}

// The standalone CLI follows apps/daemon/src/remote/direct-peer.ts. A segment is
// base64 of a byte slice of the original JSON response, including its header.
const RPC_SEGMENT_RAW_BYTES = 512 * 1024;
const MAX_SEGMENTED_RPC_BYTES = 72 * 1024 * 1024;
const MAX_SEGMENTED_RPC_CHUNKS = Math.ceil(MAX_SEGMENTED_RPC_BYTES / RPC_SEGMENT_RAW_BYTES);

function sameHeader(a, b) {
  return a.ch === b.ch && a.id === b.id && a.dir === b.dir && a.path === b.path;
}

/** Keep partial replies on the pending call itself so a timeout or disconnect frees them.
 * Decode UTF-8 only after joining: a character can straddle a segment boundary. */
function rpcReply(waiting, envelope) {
  if (envelope.seg === undefined && !waiting.parts) return envelope;
  const {i, n, data} = envelope.seg ?? {};
  if (!Number.isInteger(n) || n < 2 || n > MAX_SEGMENTED_RPC_CHUNKS || (waiting.parts && n !== waiting.total) ||
      i !== (waiting.parts?.length ?? 0) || typeof data !== 'string' || !data.length ||
      data.length > 4 * Math.ceil(RPC_SEGMENT_RAW_BYTES / 3) || 'payload' in envelope || 'error' in envelope)
    throw new Error('Invalid RPC segment');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > RPC_SEGMENT_RAW_BYTES || bytes.toString('base64') !== data) throw new Error('Invalid RPC segment bytes');
  waiting.total = n;
  (waiting.parts ??= []).push(bytes);
  if (waiting.parts.length < n) return;
  const reply = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(waiting.parts)));
  if (!sameHeader(reply, envelope) || 'seg' in reply || ('payload' in reply) === ('error' in reply))
    throw new Error('Invalid RPC response');
  return reply;
}

/** Once admitted, both routes carry the same authenticated RPCs. A failed call never switches routes here. */
export function sealedCalls(transport, session, forget) {
  transport.admit();
  const pending = new Map(), streams = new Map();
  let disconnected;
  const drop = error => {
    if (disconnected) return;
    disconnected = error;
    forget();
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
    for (const stream of streams.values()) stream.onClose?.(1006);
    streams.clear();
    transport.close();
  };
  const sendFrame = (header, payload) => transport.send(Buffer.from(JSON.stringify({...header, frame: session.seal(header, {...header, ...payload})})));
  const receive = async () => {
    while (!disconnected) {
      const frame = await transport.receive();
      if (frame.length > MAX_FRAME + 1024) throw new Error('Frame too large');
      const wire = JSON.parse(frame.toString('utf8')), envelope = session.open(wire, wire.frame);
      if (!sameHeader(envelope, wire)) throw new Error('Header mismatch');
      if (envelope.ch === 'ws') {
        const stream = streams.get(envelope.id);
        if (!stream || stream.path !== envelope.path) continue;
        if (envelope.dir === 'close') {
          streams.delete(envelope.id);
          stream.onClose?.(envelope.code);
        }
        if (envelope.dir === 'frame') stream.onFrame(envelope.payload);
        continue;
      }
      const waiting = envelope.ch === 'rpc' && envelope.dir === 'res' ? pending.get(envelope.id) : undefined;
      if (!waiting || waiting.path !== envelope.path) continue;
      let reply;
      try { reply = rpcReply(waiting, envelope); }
      catch {
        pending.delete(envelope.id);
        waiting.reject(new CliError('The Mac sent an invalid segmented response.', {code: 'BAD_RESPONSE'}));
        continue;
      }
      if (!reply) continue;
      pending.delete(envelope.id);
      if (reply.error) waiting.reject(new CliError(reply.error.message, {code: reply.error.code, status: reply.error.code === 'INTERNAL_SERVER_ERROR' ? 500 : undefined}));
      else waiting.resolve(reply.payload);
    }
  };
  void receive().catch(error => drop(error instanceof CliError ? error : hostDisconnected('The sealed response could not be verified.')));
  return {
    call(path, payload) {
      if (disconnected) return Promise.reject(disconnected);
      const header = {ch: 'rpc', id: randomUUID(), dir: 'req', path};
      const waitMs = path === 'cli.replRun' ? Math.max(CALL_MS, (Number(payload?.timeout_ms) || 120_000) + 30_000) : CALL_MS;
      return new Promise((resolve, reject) => {
        // A lost reply leaves the call uncertain. The caller's existing retry rules decide whether it is safe.
        const late = setTimeout(() => {
          if (!pending.delete(header.id)) return;
          reject(new CliError('The Mac did not answer in time.', {code: 'HOST_RPC_TIMEOUT'}));
        }, waitMs);
        pending.set(header.id, {path, resolve: value => (clearTimeout(late), resolve(value)), reject: error => (clearTimeout(late), reject(error))});
        // Only the sealed envelope advertises support. Earlier Macs send a single reply as usual.
        try { sendFrame(header, {payload, seg: true}); }
        catch { drop(hostDisconnected("Couldn't send the sealed command to the Mac.")); }
      });
    },
    subscribe(path, onFrame, onClose) {
      return this.open(path, onFrame, onClose).close;
    },
    /** A stream both ways, as a WebSocket to the Mac's daemon: `send` a frame (a chat's command), `close` it. `onClose`
     * gets the daemon's close code (1008 or 1001: the chat is gone), or 1006 when the link itself went. */
    open(path, onFrame, onClose) {
      if (disconnected) throw disconnected;
      const id = randomUUID();
      streams.set(id, {path, onFrame, onClose});
      try { sendFrame({ch: 'ws', id, dir: 'open', path}); }
      catch {
        drop(hostDisconnected("Couldn't open the sealed event stream."));
        throw disconnected;
      }
      return {
        send(payload) {
          if (!streams.has(id)) return;
          try { sendFrame({ch: 'ws', id, dir: 'frame', path}, {payload}); }
          catch { drop(hostDisconnected("Couldn't send on the sealed stream.")); }
        },
        close() {
          if (!streams.delete(id)) return;
          try { sendFrame({ch: 'ws', id, dir: 'close', path}); }
          catch { drop(hostDisconnected("Couldn't close the sealed event stream.")); }
        },
      };
    },
    close: () => drop(hostDisconnected('The CLI closed the sealed session.')),
  };
}
/** Ends this process's sealed sessions, so it can exit. */
export async function closeSealed() {
  for (const link of [...links.values()]) (await link.catch(() => undefined))?.close();
  links.clear();
}

// ---- exec ----------------------------------------------------------------------------------------
const TERMINAL = new Set(['idle', 'errored', 'interrupted', 'aborted']);
/** The text of a message, whatever shape its content takes. */
export const messageText = message => typeof message?.content === 'string' ? message.content
  : (message?.content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('');

/** Emits one compact NDJSON line immediately to stdout for `--stream-json` mode. */
const emitNdjson = event => out(JSON.stringify({ts: Date.now(), ...event}));

/** Maps a live `/agents/chat/:id` WebSocket frame into zero or more normalized NDJSON events for `--stream-json`. */
export function mapAgentChatFrameToNdjson(frame, sessionId) {
  if (!frame || typeof frame !== 'object') return [];
  // Live shell/PTY chunks emitted by CommandOutputHub (`agent-chat.ts`: `{op: 'commandOutput', mode, data, totalBytes, truncated}`).
  if (frame.op === 'commandOutput') {
    const data = typeof frame.data === 'string' ? frame.data : '';
    if (!data && frame.mode !== 'replace') return [];
    return [{
      type: 'command_output',
      sessionId: typeof frame.sessionId === 'string' && frame.sessionId ? frame.sessionId : sessionId,
      ...(frame.toolCallId ? {toolCallId: frame.toolCallId} : {}),
      ...(frame.mode ? {mode: frame.mode} : {}),
      delta: data,
      ...(typeof frame.totalBytes === 'number' ? {totalBytes: frame.totalBytes} : {}),
      ...(typeof frame.truncated === 'boolean' ? {truncated: frame.truncated} : {}),
    }];
  }
  if (frame.op === 'command_output' || frame.type === 'command_output') {
    const delta = typeof frame.delta === 'string' ? frame.delta : typeof frame.data === 'string' ? frame.data : typeof frame.chunk === 'string' ? frame.chunk : '';
    if (!delta) return [];
    return [{type: 'command_output', sessionId, ...(frame.toolCallId ? {toolCallId: frame.toolCallId} : {}), ...(frame.toolName ? {toolName: frame.toolName} : {}), delta}];
  }
  if (frame.op === 'error') {
    return [{type: 'error', sessionId, message: String(frame.message ?? 'Unknown stream error')}];
  }
  if (frame.op !== 'event' || !frame.event || typeof frame.event !== 'object') return [];
  const ev = frame.event;
  const seq = frame.seq !== undefined ? {seq: frame.seq} : {};
  const runId = frame.runId ? {runId: frame.runId} : {};
  switch (ev.type) {
    case 'agent_start':
    case 'auto_compaction_start':
      return [{type: ev.type, sessionId, ...runId, ...seq}];
    case 'agent_end':
      return [{type: ev.type, sessionId, ...runId, ...seq, ...(ev.telemetry !== undefined ? {telemetry: ev.telemetry} : {})}];
    case 'auto_compaction_end':
      return [{type: ev.type, sessionId, ...runId, ...seq, ...(ev.errorMessage ? {error: ev.errorMessage} : {})}];
    case 'auto_retry_start':
      return [{type: ev.type, sessionId, ...runId, ...seq, attempt: ev.attempt, maxAttempts: ev.maxAttempts, delayMs: ev.delayMs, error: ev.errorMessage}];
    case 'auto_retry_end':
      return [{type: ev.type, sessionId, ...runId, ...seq}];
    case 'agent_error':
      return [{type: 'error', sessionId, ...runId, ...seq, message: String(ev.errorMessage ?? 'Agent error')}];
    case 'message_update': {
      const a = ev.assistantMessageEvent;
      if (!a || typeof a !== 'object') return [];
      if (a.type === 'text_delta' && typeof a.delta === 'string' && a.delta) {
        return [{type: 'delta', channel: 'text', delta: a.delta, sessionId, ...runId, ...seq}];
      }
      if (a.type === 'thinking_delta' && typeof a.delta === 'string' && a.delta) {
        return [{type: 'delta', channel: 'thinking', delta: a.delta, sessionId, ...runId, ...seq}];
      }
      if (a.type === 'toolcall_start') {
        return [{type: 'tool_call_start', sessionId, ...runId, ...seq, ...(a.partial ? {partial: a.partial} : {})}];
      }
      return [];
    }
    case 'message_end': {
      const msg = ev.message;
      if (!msg || typeof msg !== 'object') return [];
      const telemetry = msg.auxTelemetry ?? ev.telemetry;
      return [{
        type: 'message',
        sessionId,
        ...runId,
        ...seq,
        role: msg.role,
        text: messageText(msg),
        ...(msg.errorMessage ? {error: msg.errorMessage} : {}),
        ...(telemetry !== undefined ? {telemetry} : {}),
      }];
    }
    case 'tool_execution_start':
      return [{type: 'tool_start', sessionId, ...runId, ...seq, toolCallId: ev.toolCallId, toolName: ev.toolName, ...(ev.args !== undefined ? {args: ev.args} : {})}];
    case 'tool_execution_update': {
      const outputDelta = ev.partialResult?.details?.outputDelta;
      if (typeof outputDelta === 'string' && outputDelta) {
        return [{type: 'command_output', sessionId, ...runId, ...seq, toolCallId: ev.toolCallId, toolName: ev.toolName, delta: outputDelta}];
      }
      return [{type: 'tool_update', sessionId, ...runId, ...seq, toolCallId: ev.toolCallId, toolName: ev.toolName, ...(ev.partialResult !== undefined ? {partialResult: ev.partialResult} : {})}];
    }
    case 'tool_execution_end':
      return [{type: 'tool_end', sessionId, ...runId, ...seq, toolCallId: ev.toolCallId, toolName: ev.toolName, isError: Boolean(ev.isError), ...(ev.result !== undefined ? {result: ev.result} : {})}];
    default:
      return [];
  }
}

/** Opens a live `/agents/chat/:sessionId` event stream either over the local daemon WebSocket or a paired Mac's sealed link. */
async function openAgentChatStream({hostId, sessionId, localUrl, accountId = 0, onFrame, onClose}) {
  const streamPath = `/agents/chat/${encodeURIComponent(sessionId)}?checkpoint=1`;
  if (localUrl && !hostId) {
    try {
      const base = localUrl.replace(/\/+$/, '').replace(/^http/i, 'ws');
      const token = process.env.AUX_DAEMON_TOKEN;
      const wsUrl = `${base}${streamPath}&accountId=${encodeURIComponent(String(accountId))}`;
      const socket = new WebSocket(wsUrl, token ? {headers: {Authorization: `AuxDaemonSessionToken ${token}`}} : undefined);
      socket.addEventListener('message', ev => {
        try { onFrame(JSON.parse(String(ev.data))); } catch {}
      });
      socket.addEventListener('close', ev => onClose?.(ev.code));
      socket.addEventListener('error', () => {});
      return () => { try { socket.close(1000); } catch {} };
    } catch {
      return undefined;
    }
  }
  if (hostId) {
    const paired = !!(await readJson(PAIRINGS))?.macs?.[hostId];
    if (!paired) return undefined;
    try {
      const handle = (await sealedLink(hostId)).open(streamPath, onFrame, onClose);
      return () => handle.close();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function latestReply(hostId, sessionId) {
  try {
    const options = {sessionId, limit: 1};
    const first = await call(hostId, 'sessions.turns.list', {...options, replyOffset: 0});
    if (typeof first.reply === 'string') {
      const chunks = [first.reply];
      for (let offset = first.nextReplyOffset; offset !== undefined;) {
        if (!Number.isSafeInteger(offset) || offset <= 0) throw new CliError('The Mac returned an invalid reply offset.');
        const page = await call(hostId, 'sessions.turns.list', {...options, replyOffset: offset});
        if (page.turnId !== first.turnId || page.revision !== first.revision || typeof page.reply !== 'string' ||
            page.nextReplyOffset !== undefined && (!Number.isSafeInteger(page.nextReplyOffset) || page.nextReplyOffset <= offset))
          throw new CliError('The chat changed while its reply was being read. Reattach to read the latest reply.', {code: 'CONFLICT'});
        chunks.push(page.reply);
        offset = page.nextReplyOffset;
      }
      return {text: chunks.join(''), error: first.error, finished: first.finished};
    }
    // 721 accepts the request and returns its newest turn overview.
    const turn = first.turns.at(-1), reply = turn?.finalMessage?.findLast(message => message.role === 'assistant');
    return {text: messageText(reply), error: reply?.errorMessage ?? turn?.error, finished: !!turn?.finishedAt};
  } catch (error) {
    if (!(error instanceof CliError) || !['FORBIDDEN', 'NOT_FOUND'].includes(error.code) && error.status !== 404) throw error;
  }
  // Older Macs do not offer turn overviews.
  const messages = await call(hostId, 'sessions.messages', {sessionId});
  const reply = messages.findLast(message => message.role === 'assistant');
  return {text: messageText(reply), error: reply?.errorMessage, finished: !!reply};
}

async function watchSession(hostId, session, {json, streamJson = false, alreadyStarted = false} = {}) {
  let current = session, waitingTold = false, seenRunning = alreadyStarted, wait = POLL_MS.first;
  let ready = false, wake, changed = false, statusEvent, finishedReply, unsubscribe, closeChatStream;
  const waitForChange = () => {
    if (changed) { changed = false; return; }
    return new Promise(resolve => {
      const timer = setTimeout(done, ready ? 30_000 : wait);
      function done() {
        clearTimeout(timer);
        changed = false;
        wake = undefined;
        resolve();
      }
      wake = done;
    });
  };
  if (streamJson) {
    emitNdjson({type: 'session_started', sessionId: session.id, host: hostId, status: current.status});
  }
  const paired = !!(await readJson(PAIRINGS))?.macs?.[hostId];
  if (paired && !TERMINAL.has(current.status)) {
    try {
      unsubscribe = (await sealedLink(hostId)).subscribe(SESSION_STATUS_STREAM, frame => {
        if (frame?.op === 'ready') ready = true;
        else {
          if (frame?.name !== 'session:status-changed' || frame.data?.sessionId !== session.id || typeof frame.data.to !== 'string') return;
          statusEvent = frame.data.to;
        }
        changed = true;
        wake?.();
      }, () => { ready = false; wake?.(); });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
    }
  }
  if (streamJson && !TERMINAL.has(current.status)) {
    closeChatStream = await openAgentChatStream({
      hostId,
      sessionId: session.id,
      onFrame: frame => {
        for (const item of mapAgentChatFrameToNdjson(frame, session.id)) {
          emitNdjson(item);
          if (item.type === 'agent_end') {
            changed = true;
            wake?.();
          }
        }
      },
    });
  }
  const started = Date.now();
  try {
    for (;;) {
      if (current.status === 'suspended' && !waitingTold) {
        waitingTold = true;
        if (streamJson) emitNdjson({type: 'suspended', sessionId: session.id, reason: 'approval'});
        else note('Waiting for approval on the Mac (an Aux card is asking).');
      }
      if (current.status === 'running' || current.status === 'suspended') seenRunning = true;
      if (TERMINAL.has(current.status)) {
        if (seenRunning || current.status !== 'idle' || Date.now() - started > 10_000) break;
        finishedReply = await latestReply(hostId, session.id);
        if (finishedReply.finished) break;
        finishedReply = undefined;
      }
      await waitForChange();
      const previous = current;
      if (statusEvent === undefined) current = await call(hostId, 'sessions.get', {sessionId: session.id});
      else {
        current = {...current, status: statusEvent};
        statusEvent = undefined;
      }
      if (streamJson && current.status !== previous.status) {
        emitNdjson({type: 'status', sessionId: session.id, from: previous.status, to: current.status});
      }
      wait = nextPoll(wait, current.status !== previous.status || current.updatedAt !== previous.updatedAt);
    }
  } finally {
    closeChatStream?.();
    unsubscribe?.();
  }
  const {text, error} = finishedReply ?? await latestReply(hostId, session.id);
  const failed = current.status !== 'idle' || error;
  const exitCode = failed ? 1 : 0;
  if (streamJson) {
    emitNdjson({type: 'result', sessionId: session.id, host: hostId, status: current.status, reply: text, error: error ?? null, exitCode});
  } else if (json) {
    out(JSON.stringify({sessionId: session.id, host: hostId, status: current.status, reply: text, error: error ?? null}, null, 2));
  } else {
    if (text) out(text);
    if (error) note(`Error: ${error}`);
    if (current.status !== 'idle') note(`The task ended ${current.status}.`);
  }
  return exitCode;
}

async function exec(words, {host, profile, model, thinking, fast, json, streamJson, save, permission}) {
  const prompt = words.join(' ').trim() || (!process.stdin.isTTY ? (await readStdin()).trim() : '');
  if (!prompt) throw new CliError('Usage: aux exec --host <mac> "<task>"', {exitCode: 64});
  const hostId = await resolveHost(host);
  const browserBinding = profile ? await call(hostId, 'cli.resolveBrowserBinding', {profileId: profile}) : undefined;
  const at = model?.indexOf('/') ?? -1;
  if (model && (at <= 0 || at === model.length - 1)) throw new CliError('-m takes provider/model, such as anthropic/claude-sonnet-5.', {exitCode: 64});
  if (thinking !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(thinking))
    throw new CliError('--thinking takes off, minimal, low, medium, high, xhigh, max or ultra.', {exitCode: 64});
  let modelSelection;
  if (model || thinking !== undefined || fast !== undefined) {
    const defaults = await call(hostId, 'settings.get', {key: 'defaultModel'});
    const selection = model ? {provider: model.slice(0, at), modelId: model.slice(at + 1)} : defaults;
    if (!selection?.provider || !selection.modelId) throw new CliError('Choose a model with -m provider/model or set a default model in Aux.');
    modelSelection = {...selection, thinkingLevel: thinking ?? defaults?.thinkingLevel ?? 'high', fastMode: fast ?? defaults?.fastMode ?? false};
  }
  let requestId;
  try {
    const {capabilities} = await call(hostId, 'remoteControl.status');
    if (capabilities?.protocolVersion >= 1 && capabilities?.features?.includes('task-start-request-id-v1')) requestId = crypto.randomUUID();
  } catch (error) {
    if (!(error instanceof CliError) || !['FORBIDDEN', 'NOT_FOUND'].includes(error.code)) throw error;
  }
  const session = await call(hostId, 'sessions.createAndPrompt', {
    ...(requestId ? {requestId} : {}), message: {role: 'user', content: prompt, timestamp: Date.now()}, trigger: {type: 'user', source: 'cli'}, incognito: false, ephemeral: !save,
    ...(browserBinding ? {browserBinding} : {}),
    ...(modelSelection ? {model: modelSelection, runtimeConfig: {strictModelSelection: true}} : {}), ...(permission ? {permissionMode: permission} : {})});
  if (!streamJson) note(`Started on the Mac: session ${session.id}. Reattach with: aux attach --host ${hostId} ${session.id}`);
  const detach = () => {
    if (streamJson) emitNdjson({type: 'detached', sessionId: session.id, host: hostId});
    else note(`Detached. The Mac task keeps running. Reattach with: aux attach --host ${hostId} ${session.id}`);
    process.exit(130);
  };
  process.once('SIGINT', detach);
  try { return await watchSession(hostId, session, {json, streamJson}); }
  finally { process.removeListener('SIGINT', detach); }
}

async function callLocalOrRemote(options, procedure, input, method = 'POST') {
  const localUrl = process.env.AUX_DAEMON_URL;
  if (localUrl && !options.host) {
    const base = localUrl.replace(/\/+$/, '');
    const token = process.env.AUX_DAEMON_TOKEN;
    const accountId = options.account !== undefined ? Number(options.account) : 0;
    const payload = {accountId: Number.isFinite(accountId) ? accountId : 0, ...input};
    const isQuery = method === 'GET';
    const url = isQuery
      ? `${base}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(payload))}`
      : `${base}/trpc/${procedure}`;
    const res = await fetch(url, {
      method,
      headers: {
        ...(isQuery ? {} : {'Content-Type': 'application/json'}),
        ...(token ? {Authorization: `AuxDaemonSessionToken ${token}`} : {}),
      },
      ...(isQuery ? {} : {body: JSON.stringify(payload)}),
    });
    const body = await res.json().catch(() => undefined);
    if (!res.ok || body?.error) {
      const msg = body?.error?.message ?? `Daemon request failed (${res.status})`;
      throw new CliError(msg, {status: res.status, exitCode: 1});
    }
    return body?.result?.data ?? body;
  }
  const hostId = await resolveHost(options.host);
  return call(hostId, procedure, input);
}

function parseThreadModel(model) {
  if (!model) return undefined;
  const at = model.indexOf('/');
  if (at <= 0 || at === model.length - 1) throw new CliError('-m takes provider/model, such as anthropic/claude-sonnet-4-5.', {exitCode: 64});
  return {provider: model.slice(0, at), modelId: model.slice(at + 1)};
}

function printThreadOutcome(outcome, {json, streamJson} = {}) {
  if (streamJson) {
    emitNdjson({type: 'result', ...outcome});
  } else if (json) {
    out(JSON.stringify(outcome, null, 2));
  } else {
    if (outcome.finalReply) out(outcome.finalReply);
    else out(outcome.sessionId);
    if (outcome.needsInput) {
      const detail = outcome.suspension?.message ? `: ${outcome.suspension.message}` : '';
      note(`Thread ${outcome.sessionId} needs user input (${outcome.suspension?.kind ?? 'approval'}${detail}).`);
    } else if (outcome.error) {
      note(`Error: ${outcome.error}`);
    }
  }
  return typeof outcome.exitCode === 'number' ? outcome.exitCode : 0;
}

/** Streams live NDJSON events for an active `aux thread` run until it settles, needs input, or hits `timeoutMs`. */
async function streamThreadRun(initialOutcome, options, timeoutMs) {
  const sessionId = initialOutcome.sessionId;
  emitNdjson({type: 'session_started', sessionId, status: initialOutcome.status ?? 'running'});
  const localUrl = process.env.AUX_DAEMON_URL;
  const hostId = (!localUrl || options.host) ? await resolveHost(options.host) : undefined;
  const accountId = options.account !== undefined && Number.isFinite(Number(options.account)) ? Number(options.account) : 0;

  let current = initialOutcome;
  let lastStatus = initialOutcome.status;
  let wake;
  let woke = false;
  const nudge = () => { woke = true; wake?.(); };

  const closeChatStream = await openAgentChatStream({
    hostId,
    localUrl,
    accountId,
    sessionId,
    onFrame: frame => {
      for (const item of mapAgentChatFrameToNdjson(frame, sessionId)) {
        emitNdjson(item);
        if (item.type === 'agent_end' || item.type === 'error') nudge();
      }
    },
  });

  const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  let wait = POLL_MS.first;
  try {
    for (;;) {
      const settled = current.needsInput || (TERMINAL.has(current.status) && current.status !== undefined && current !== initialOutcome);
      if (settled) break;
      if (deadline !== undefined && Date.now() >= deadline) {
        const timedOut = {...current, status: current.status ?? 'running', timedOut: true, exitCode: 124};
        emitNdjson({type: 'timeout', sessionId, timeoutMs});
        return printThreadOutcome(timedOut, {streamJson: true});
      }
      const slice = deadline !== undefined ? Math.min(wait, Math.max(50, deadline - Date.now())) : wait;
      if (!woke) {
        await new Promise(resolve => {
          const timer = setTimeout(() => { wake = undefined; resolve(); }, slice);
          wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
      }
      woke = false;
      const next = await callLocalOrRemote(options, 'cli.threadStatus', {sessionId}, 'GET');
      if (next.status !== lastStatus) {
        emitNdjson({type: 'status', sessionId, from: lastStatus ?? null, to: next.status});
        lastStatus = next.status;
        wait = POLL_MS.first;
      } else {
        wait = nextPoll(wait, false);
      }
      current = next;
      if (current.needsInput) {
        emitNdjson({type: 'suspended', sessionId, kind: current.suspension?.kind ?? 'approval', ...(current.suspension?.message ? {message: current.suspension.message} : {})});
        break;
      }
      if (TERMINAL.has(current.status)) break;
    }
  } finally {
    closeChatStream?.();
  }
  return printThreadOutcome(current, {streamJson: true});
}

export async function threadCommand(words, options) {
  const sub = words.shift();
  const timeoutSec = options.timeout !== undefined ? Number(options.timeout) : undefined;
  if (timeoutSec !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec <= 0)) {
    throw new CliError('--timeout must be a positive number of seconds.', {exitCode: 64});
  }
  const timeoutMs = timeoutSec !== undefined ? Math.round(timeoutSec * 1000) : undefined;

  if (sub === 'start') {
    const prompt = words.join(' ').trim() || (!process.stdin.isTTY ? (await readStdin()).trim() : '');
    const model = parseThreadModel(options.model);
    const shouldStream = Boolean(options.streamJson && prompt);
    const outcome = await callLocalOrRemote(options, 'cli.threadStart', {
      ...(prompt ? {prompt} : {}),
      ...(options.title ? {title: options.title} : {}),
      ...(options.project ? {projectId: options.project} : {}),
      ...(options.cwd ? {cwd: options.cwd} : {}),
      ...(model ? {model} : {}),
      ...(options.permission ? {permissionMode: options.permission} : {}),
      ...(options.wait && !shouldStream ? {wait: true} : {}),
      ...(timeoutMs !== undefined && !shouldStream ? {timeoutMs} : {}),
    }, 'POST');
    if (shouldStream && !outcome.needsInput && !TERMINAL.has(outcome.status)) {
      return streamThreadRun(outcome, options, timeoutMs);
    }
    return printThreadOutcome(outcome, options);
  }

  if (sub === 'send') {
    const sessionId = words.shift();
    const message = words.join(' ').trim() || (!process.stdin.isTTY ? (await readStdin()).trim() : '');
    if (!sessionId || !message) {
      throw new CliError('Usage: aux thread send [--wait] [--steer] [--timeout <sec>] [--json | --stream-json] <session-id> "<message>"', {exitCode: 64});
    }
    const shouldStream = Boolean(options.streamJson);
    const outcome = await callLocalOrRemote(options, 'cli.threadSend', {
      sessionId,
      message,
      ...(options.steer ? {steer: true} : {}),
      ...(options.wait && !shouldStream ? {wait: true} : {}),
      ...(timeoutMs !== undefined && !shouldStream ? {timeoutMs} : {}),
    }, 'POST');
    if (shouldStream && !outcome.needsInput && !TERMINAL.has(outcome.status)) {
      return streamThreadRun(outcome, options, timeoutMs);
    }
    return printThreadOutcome(outcome, options);
  }

  if (sub === 'status') {
    const sessionId = words[0];
    if (!sessionId || words.length !== 1) {
      throw new CliError('Usage: aux thread status [--json | --stream-json] <session-id>', {exitCode: 64});
    }
    const outcome = await callLocalOrRemote(options, 'cli.threadStatus', {sessionId}, 'GET');
    return printThreadOutcome(outcome, options);
  }

  throw new CliError('Usage: aux thread start | send | status (run aux --help for options)', {exitCode: 64});
}

async function attach(words, {host, json, streamJson}) {
  const sessionId = words[0];
  if (!sessionId || words.length !== 1) throw new CliError('Usage: aux attach --host <mac> [--json | --stream-json] <session-id>', {exitCode: 64});
  const hostId = await resolveHost(host);
  const session = await call(hostId, 'sessions.get', {sessionId});
  if (!streamJson) note(`Attached to Mac session ${session.id}. Ctrl+C detaches without stopping it.`);
  const detach = () => {
    if (streamJson) emitNdjson({type: 'detached', sessionId: session.id, host: hostId});
    else note(`Detached. Reattach with: aux attach --host ${hostId} ${session.id}`);
    process.exit(130);
  };
  process.once('SIGINT', detach);
  try { return await watchSession(hostId, session, {json, streamJson, alreadyStarted: true}); }
  finally { process.removeListener('SIGINT', detach); }
}

async function stop(words, {host}) {
  const sessionId = words[0];
  if (!sessionId || words.length !== 1) throw new CliError('Usage: aux stop --host <mac> <session-id>', {exitCode: 64});
  const hostId = await resolveHost(host);
  await call(hostId, 'sessions.abort', {sessionId});
  out(`Asked the Mac to stop session ${sessionId}.`);
  return 0;
}
async function readStdin() { let text = ''; for await (const chunk of process.stdin) text += chunk; return text; }

// ---- repl ----------------------------------------------------------------------------------------
/** A step's value (`eval.value`, in Aux's value encoding) as a REPL echoes it: a number or BigInt JSON can't hold as
 * JavaScript writes it, anything else as its JSON. */
const echoed = value => value?.$aux === 'number' ? value.value : value?.$aux === 'bigint' ? `${value.value}n` : JSON.stringify(value, null, 2);
/** A step's printed text and Aux's notes (with its error line when it threw), its images, then its value unless that is
 * undefined; the exit code is 1 when it threw. */
function printReplResult(result) {
  for (const part of result?.content ?? []) {
    if (part.type === 'text' && part.text) process.stdout.write(part.text.endsWith('\n') ? part.text : `${part.text}\n`);
    else if (part.type === 'image') out(`[image: ${part.mimeType ?? 'image/png'}, ${part.data?.length ?? 0} base64 characters]`);
  }
  const answer = result?.eval;
  if (answer?.cut?.includes('value')) note(`[The value is too large to show here (the whole answer is ${answer.fullBytes} bytes): it is in ${answer.fullResultPath} on the Mac.]`);
  else if (answer && 'value' in answer && answer.value?.$aux !== 'undefined') out(echoed(answer.value));
  out(`[${result?.isError ? 'error' : 'ok'} | ${result?.details?.elapsedMs ?? 0}ms]`);
  return result?.isError ? 1 : 0;
}
const CLIENT_ENV_MARKERS = [
  ['GROK_BUILD', 'Grok Build'],
  ['GROK_CLI', 'Grok Build'],
  ['CLAUDECODE', 'Claude Code'],
  ['CLAUDE_CODE_ENTRYPOINT', 'Claude Code'],
  ['CODEX_THREAD_ID', 'Codex'],
  ['CODEX_CI', 'Codex'],
  ['CODEX_SANDBOX', 'Codex'],
  ['CURSOR_AGENT', 'Cursor'],
  ['CURSOR_TRACE_ID', 'Cursor'],
  ['ANTIGRAVITY_AGENT', 'Antigravity'],
  ['AGY_SESSION_ID', 'Antigravity'],
  ['OPENCODE', 'OpenCode'],
  ['OPENCODE_CLIENT', 'OpenCode'],
  ['GEMINI_CLI', 'Gemini CLI'],
  ['DROID_CLI', 'Droid'],
  ['FACTORY_DROID', 'Droid'],
  ['MUSE_CODE', 'Muse Code'],
  ['PI_CODING_AGENT', 'Pi'],
];

/** Infers the calling AI tool controller name from --client, AUX_CLIENT_NAME/AUX_TOOL_NAME, or tool env markers. */
export function detectClientController(explicit, env = process.env) {
  for (const candidate of [explicit, env?.AUX_CLIENT_NAME, env?.AUX_TOOL_NAME]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 64);
  }
  for (const [key, label] of CLIENT_ENV_MARKERS) {
    if (env?.[key]?.trim()) return label;
  }
  return undefined;
}

async function repl(words, {host, profile, timeout, client}) {
  const timeoutMs = timeout === undefined ? undefined : Number(timeout) * 1000;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 86_400_000))
    throw new CliError('--timeout takes seconds, between 1 and 86400.', {exitCode: 64});
  const hostId = await resolveHost(host);
  const controller = detectClientController(client);
  const session = await call(hostId, 'cli.replStart', {
    ...(profile ? {profileId: profile} : {}),
    ...(controller ? {controller} : {}),
  });
  const run = async code => {
    if (timeoutMs !== undefined && !session.configurableTimeout) throw new CliError('Update Aux on the Mac to set a REPL timeout.');
    // A quiet but active step should not lose its paired connection to the 30-minute idle timer.
    const paired = timeoutMs >= 25 * 60_000 && (await readJson(PAIRINGS))?.macs?.[hostId];
    const keepAlive = paired && (await sealedLink(hostId)).subscribe(SESSION_STATUS_STREAM, () => {});
    try {
      return await call(hostId, 'cli.replRun', {id: session.id, code, runId: session.idempotentRuns ? crypto.randomUUID() : undefined, timeout_ms: timeoutMs});
    } finally { if (keepAlive) keepAlive(); }
  };
  let rl;
  let interrupted = false;
  const interrupt = () => {
    if (interrupted) return;
    interrupted = true;
    rl?.close();
    void Promise.race([
      call(hostId, 'cli.replClose', {accountId: 0, id: session.id}).catch(() => undefined),
      sleep(1500),
    ]).finally(() => {
      closeSealed();
      process.exit(130);
    });
  };
  process.once('SIGINT', interrupt);
  try {
    const code = words.join(' ').trim();
    if (code) return printReplResult(await run(code));
    note(`host: remote:${hostId}\ntype JavaScript (Playwright-style: openTab(url), getTabs(); ${timeoutMs === undefined ? 120 : timeoutMs / 1000} s per run), 'state', or 'exit'`);
    rl = createInterface({input: process.stdin, output: process.stdout});
    try {
      for (;;) {
        let line;
        try { line = (await rl.question('repl > ')).trim(); } catch { break; }
        if (!line) continue;
        if (line === 'exit' || line === 'quit') break;
        if (line === 'state') { out(JSON.stringify(await call(hostId, 'cli.replState', {id: session.id}), null, 2)); continue; }
        try { printReplResult(await run(line)); } catch (error) { note(error.message); }
      }
    } finally { rl.close(); }
    return 0;
  } finally {
    process.removeListener('SIGINT', interrupt);
    if (!interrupted) await call(hostId, 'cli.replClose', {accountId: 0, id: session.id}).catch(() => undefined);
  }
}

// ---- arguments -----------------------------------------------------------------------------------
const USAGE = `Aux CLI ${VERSION}, for using Aux on your Mac from another machine (Remote Control).

Usage: aux <command> [options]

  login [--email <email>] [--name <device name>] [--no-pair]
                        Sign this machine in and pair it with your Mac in one step: on the Mac, confirm
                        the code it shows in Aux > Settings > Account (an up-to-date Aux; it turns
                        Remote Control on if it is off). Afterwards this machine reaches the Mac from
                        anywhere, end-to-end encrypted. --no-pair signs in only, for an older Aux.
  logout                Sign this machine out.
  whoami                The Aux account this machine is signed in to.
  pair [<link>] [--email <email>] [--name <device name>]
                        The same one step again, with the email this machine signed in with. With a
                        link from Aux > Settings > Developers > Pair phone, pair with that instead and
                        select Allow on the Mac; on the Mac's private network that needs no sign-in.
  unpair <mac>          Forget this machine's pairing with a Mac.
  host list [--json]    Your Macs with Remote Control, and whether each is online.
  host use <mac>        Use this Mac when --host is left out.
  host profiles [--host <mac>] [--json]
                        Browser data groups on the Mac; use an id with --profile.
  doctor [--host <mac>] [--json]
                        Check a paired Mac’s private connection or relay state.
  exec --host <mac> [--profile <id>] [-m provider/model] [--thinking <level>] [--fast | --no-fast] [--json | --stream-json] [--save] "<task>"
                        Give Aux on that Mac one task and print its reply (--stream-json emits real-time NDJSON events).
                        The task runs in your browser there, with its sign-ins and the access you set. Ctrl+C detaches.
  thread start [--host <mac>] [--project <id>] [--cwd <dir>] [-m provider/model] [--wait] [--timeout <sec>] [--json | --stream-json] ["<prompt>"]
                        Start a thread (optionally running a prompt and waiting or streaming live NDJSON events).
                        Semantic exit codes: 0 completed, 2 needs user input/approval, 1 error, 124 timeout.
  thread send [--host <mac>] [--wait] [--steer] [--timeout <sec>] [--json | --stream-json] <session-id> "<message>"
                        Send a follow-up message to an existing thread (returns semantic exit code with --wait / --stream-json).
  thread status [--host <mac>] [--json | --stream-json] <session-id>
                        Inspect a thread's current state and semantic exit code.
  attach --host <mac> [--json | --stream-json] <session-id>
                        Reattach to a Mac task and print its final reply or stream NDJSON events.
  stop --host <mac> <session-id>
                        Stop a Mac task explicitly.
  repl --host <mac> [--profile <id>] [--timeout <seconds>] [code]
                        Playwright-style JavaScript in Aux's browser on that Mac.
  playbooks list [--host <mac>] [--space <space>] [--json]
                        List compiled Fast Actions / Playbooks saved on that Mac.
  run <playbook> [--param key=val ...] [--host <mac>] [--space <space>] [--no-heal] [--json]
                        Run a compiled Playbook deterministically for $0 LLM tokens.
  mcp [--host <mac>] [--profile <id>] [--client <name>]
                        Run Aux as a stdio MCP server (browser dev tools, tabs, spaces, projects, playbooks, swarm).
  swarm <list|status|start|post|stop> [--host <mac>] [--title <title>] [--session <id>] [--channel <name>] [--archived] [--json]
                        List, inspect, start, post to, or stop multi-agent Aux Swarms.
  routines <list|run|toggle> [--host <mac>] [--json]
                        List, run immediately, or pause/resume scheduled Aux Routines.
  code [<folder>] ["<prompt>"] [--host <mac>] [-m provider/model] [--here] [--plain] [--json]
                        A coding chat in that folder on the Mac (its Project is made if it has none),
                        sending the prompt if given. It opens in Aux on the Mac; with --here it opens
                        in this terminal instead, live with the same chat in Aux and on the phone.
  . [--here]            The same, for the folder this terminal is in.
  continue [<tool>] [<id or words>] [--folder <dir>] [--pick] [--copy] [--here] [--plain] [--json]
                        Continue the newest session another tool (claude, codex, opencode, grok, cursor,
                        droid, ...) left in the folder, or the one named by id or words, as an Aux chat.
                        A session the tool still has open is followed until the tool lets it go;
                        --copy forks it now. --pick lists them to choose from.
  sessions [<tool>] [--folder <dir> | --all] [--query <words>] [--limit <n>]
                        Those sessions, newest first, as JSON.
  update                Install the newest CLI, checked against Aux's release signature built into this one.

<mac> is a paired name, a name from 'aux host list', or its id (a unique name prefix is enough). A <folder> is the Mac's:
code, . and continue use this terminal's folder (or --cwd) as the path on the Mac.
Remote Control must be on for that Mac, and this machine paired with it: aux login does both sign-in and pairing.
Calls try the private network first, then the sealed relay (sign in for relay access).
Environment: AUX_HOST, AUX_API_TOKEN, AUX_CLI_HOME; AUX_API_URL and AUX_RELAY_URL (https under withaux.com or getaux.co, or localhost).`;

// ---- code, continue, sessions ---------------------------------------------------------------------
const terminal = () => import('./terminal/launch.mjs');
/** The terminal client's transport over this machine's sealed link with a Mac: its calls, and its streams both ways. */
export function remoteTransport(hostId) {
  const rpc = (procedure, input) => call(hostId, procedure, input);
  return {
    where: 'remote',
    query: rpc,
    mutate: rpc,
    socket(streamPath, {onOpen, onMessage, onClose}) {
      let stream, closed = false;
      sealedLink(hostId).then(link => {
        if (closed) return;
        stream = link.open(streamPath, onMessage, code => onClose?.(code));
        onOpen?.();
      }, () => onClose?.(1006));
      return {send: frame => stream?.send(frame), close: () => { closed = true; stream?.close(); }};
    },
    close() {},
  };
}

async function terminalCommand(command, words, options) {
  const {codeCommand, continueCommand, sessionsCommand} = await terminal();
  const hostId = await resolveHost(options.host);
  const transport = remoteTransport(hostId), cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const io = {out, input: process.stdin, output: process.stdout, env: process.env};
  const model = parseThreadModel(options.model);
  const shared = {here: options.here, plain: options.plain, json: options.json, cwd};
  if (command === 'code' || command === '.') return codeCommand(transport, {...shared, words: command === '.' ? ['.', ...words] : words, model}, io);
  if (command === 'continue') return continueCommand(transport, {...shared, words, pick: options.pick, copy: options.copy, folder: options.folder}, io);
  return sessionsCommand(transport, {words, folder: options.folder, query: options.query, limit: options.limit, cursor: options.cursor, all: options.all, cwd}, io);
}

export function parse(argv) {
  const options = {}, words = [];
  const takes = {'--email': 'email', '--name': 'name', '--host': 'host', '-m': 'model', '--model': 'model', '--profile': 'profile', '--client': 'client',
    '--permission': 'permission', '--thinking': 'thinking', '--timeout': 'timeout', '--space': 'space', '--project': 'project', '--cwd': 'cwd', '--title': 'title', '--account': 'account',
    '--folder': 'folder', '--query': 'query', '--limit': 'limit', '--cursor': 'cursor', '--channel': 'channel', '--session': 'session'};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { words.push(...argv.slice(i + 1)); break; }
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (takes[flag]) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new CliError(`${flag} needs a value.`, {exitCode: 64});
      options[takes[flag]] = value;
    } else if (flag === '--param' || flag === '-p') {
      const value = inline ?? argv[++i];
      if (value === undefined || !value.includes('=')) throw new CliError(`${flag} needs key=value.`, {exitCode: 64});
      (options.params ??= []).push(value);
    } else if (flag === '--no-heal') options.selfHeal = false;
    else if (flag === '--fast' || flag === '--no-fast') options.fast = flag === '--fast';
    else if (flag === '--json') options.json = true;
    else if (flag === '--stream-json') options.streamJson = true;
    else if (flag === '--save') options.save = true;
    else if (flag === '--wait') options.wait = true;
    else if (flag === '--steer') options.steer = true;
    else if (flag === '--no-pair') options.noPair = true;
    else if (flag === '--here' || flag === '--plain' || flag === '--pick' || flag === '--copy' || flag === '--all' || flag === '--archived') options[flag.slice(2)] = true;
    else if (flag === '-h' || flag === '--help') options.help = true;
    else if (flag === '-v' || flag === '--version') options.version = true;
    else words.push(arg);
  }
  return {command: words.shift(), words, options};
}

export async function main(argv = process.argv.slice(2)) {
  const {command, words, options} = parse(argv);
  if (options.version) { out(VERSION); return 0; }
  if (!command || options.help || command === 'help') { out(USAGE); return 0; }
  try { return await dispatch(command, words, options); }
  finally { await closeSealed(); }
}

async function dispatch(command, words, options) {
  switch (command) {
    case 'login': return login(options);
    case 'pair': return pair(words, options);
    case 'unpair': return unpair(words);
    case 'logout': await logout(); return 0;
    case 'whoami': { const me = await signedIn('/auth/me', {method: 'GET'}); out(options.json ? JSON.stringify(me, null, 2) : me.email); return 0; }
    case 'doctor': return doctor(words, options);
    case 'host': {
      const sub = words.shift();
      if (sub === 'list') {
        const [hosts, config, paired] = [await listHosts(), await readJson(CONFIG), (await readJson(PAIRINGS))?.macs ?? {}];
        if (options.json) out(JSON.stringify({defaultHost: config?.defaultHost ?? null, hosts: hosts.map(host => ({...host, paired: !!paired[host.id]}))}, null, 2));
        else if (!hosts.length) out('No Macs yet. On your Mac, turn on Aux > Settings > Developers > Remote Control.');
        else for (const host of hosts) out(`${host.id === config?.defaultHost ? '*' : ' '} ${(host.deviceName ?? host.id).padEnd(32)} ${hostState(host).padEnd(9)} ${host.id}  ${paired[host.id] ? 'paired' : 'not paired'}`);
        return 0;
      }
      if (sub === 'use' && words[0]) {
        const id = await resolveHost(words[0]);
        await writePrivate(CONFIG, {...(await readJson(CONFIG)), defaultHost: id});
        out(`Using ${id} when --host is left out.`);
        return 0;
      }
      if (sub === 'profiles') {
        const id = await resolveHost(options.host);
        const profiles = await call(id, 'cli.browserProfiles');
        if (options.json) out(JSON.stringify(profiles, null, 2));
        else for (const profile of profiles) out(`${profile.profileId}  ${profile.connected ? 'online' : 'offline'}  ${profile.label}`);
        return 0;
      }
      throw new CliError('Usage: aux host list [--json] | aux host use <mac> | aux host profiles --host <mac> [--json]', {exitCode: 64});
    }
    case 'exec': return exec(words, options);
    case 'thread': return threadCommand(words, options);
    case 'attach': return attach(words, options);
    case 'stop': return stop(words, options);
    case 'repl': return repl(words, options);
    case 'playbooks': return playbooksCommand(words, options);
    case 'run': return runPlaybookCommand(words, options);
    case 'mcp': return mcpCommand(words, options);
    case 'swarm': return swarmCommand(words, options);
    case 'routines': return routinesCommand(words, options);
    case 'update': return update();
    case 'code': case '.': case 'continue': case 'sessions': return terminalCommand(command, words, options);
    default:
      // A bare task, like the native CLI's shorthand: aux --host my-mac "do this".
      if (options.host) return exec([command, ...words], options);
      throw new CliError(`Unknown command: ${command}. Run aux --help.`, {exitCode: 64});
  }
}

/** Parses repeatable `--param key=value` CLI arguments into a record. */
function parseParamEntries(entries = []) {
  const params = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0) throw new CliError(`Invalid --param ${JSON.stringify(entry)}; expected key=value.`, {exitCode: 64});
    const key = entry.slice(0, eq).trim();
    if (!key) throw new CliError(`Invalid --param ${JSON.stringify(entry)}; expected key=value.`, {exitCode: 64});
    params[key] = entry.slice(eq + 1);
  }
  return params;
}

async function playbooksCommand(words, options) {
  const sub = words.shift() ?? 'list';
  if (sub !== 'list') throw new CliError('Usage: aux playbooks list [--host <mac>] [--space <space>] [--json]', {exitCode: 64});
  const id = await resolveHost(options.host);
  const list = await call(id, 'playbooks.list', options.space ? {space: options.space} : {});
  if (options.json) {
    out(JSON.stringify(list, null, 2));
    return 0;
  }
  if (!list.length) {
    out('No compiled Playbooks yet. Compile a chat or run Teach in Aux.');
    return 0;
  }
  for (const item of list) {
    const params = (item.params ?? []).map(p => `${p.name}${p.defaultValue !== undefined ? `=${p.defaultValue}` : ''}`).join(', ');
    const badge = item.repairs?.length ? ' [self-healed]' : '';
    out(`${(item.slug || item.id).padEnd(28)} ${item.name} (${item.steps?.length ?? 0} steps · ${item.target}${params ? ` · params: ${params}` : ''})${badge}`);
  }
  return 0;
}

async function runPlaybookCommand(words, options) {
  const target = words.join(' ').trim();
  if (!target) throw new CliError('Usage: aux run <playbook> [--param key=val ...] [--host <mac>] [--no-heal] [--json]', {exitCode: 64});
  const id = await resolveHost(options.host);
  const params = parseParamEntries(options.params);
  const result = await call(id, 'playbooks.run', {
    id: target,
    ...(Object.keys(params).length ? {params} : {}),
    ...(options.selfHeal === false ? {selfHeal: false} : {}),
    ...(options.space ? {space: options.space} : {}),
  });
  if (options.json) {
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    note(`Playbook "${result.playbookName ?? target}" failed: ${result.error ?? 'Unknown error'}`);
    return 1;
  }
  const healed = result.repaired ? ` · self-healed step ${(result.repairEntry?.stepIndex ?? 0) + 1}` : '';
  out(`Ran "${result.playbookName}" · ${result.steps?.length ?? 0} steps · ${result.durationMs}ms · ${result.llmCalls ?? 0} LLM calls${healed}`);
  return 0;
}

async function mcpCommand(_words, options) {
  return servePortableMcpStdio({
    rpc: (procedure, input = {}, method = 'POST') => callLocalOrRemote(options, procedure, input, method),
    profile: options.profile,
    controller: options.client ?? 'aux-mcp',
    serverVersion: VERSION,
    input: process.stdin,
    output: process.stdout,
  });
}

async function swarmCommand(words, options) {
  const sub = words.shift();
  if (sub === 'list') {
    const res = await callLocalOrRemote(options, 'swarm.list', options.archived ? {archived: true} : {}, 'GET');
    const list = res?.swarms ?? [];
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    if (!list.length) { out(options.archived ? 'No archived swarms.' : 'No active swarms.'); return 0; }
    for (const s of list) {
      const counts = s.counts ? `${s.counts.working} working / ${s.counts.waiting} waiting / ${s.counts.total} total` : '';
      out(`${String(s.swarmId).padEnd(26)} ${String(s.status ?? 'waiting').padEnd(9)} ${s.title || '(untitled)'}${counts ? `  (${counts})` : ''}`);
    }
    return 0;
  }
  if (sub === 'status') {
    const swarmId = words.shift();
    if (!swarmId) throw new CliError('Usage: aux swarm status <swarm-id> [--host <mac>] [--json]', {exitCode: 64});
    const [detail, board] = await Promise.all([
      callLocalOrRemote(options, 'swarm.get', {swarmId}, 'GET'),
      callLocalOrRemote(options, 'swarm.board', {swarmId, limit: 15}, 'GET').catch(() => ({messages: []})),
    ]);
    const combined = {...detail, recentMessages: board?.messages ?? []};
    if (options.json) { out(JSON.stringify(combined, null, 2)); return 0; }
    const sw = detail?.swarm ?? {};
    out(`${sw.title || swarmId} (${sw.status ?? 'unknown'}, head #${sw.head ?? 0})`);
    for (const m of detail?.members ?? []) {
      out(`  ${String(m.name).padEnd(18)} ${String(m.state).padEnd(9)} ${m.model ?? ''}${m.now ? ` — ${m.now}` : ''}`);
    }
    const msgs = board?.messages ?? [];
    if (msgs.length) {
      out('Recent board:');
      for (const msg of msgs.slice(-8)) {
        out(`  #${msg.seq} ${msg.agent}: ${String(msg.text ?? '').replace(/\s+/g, ' ').slice(0, 140)}`);
      }
    }
    return 0;
  }
  if (sub === 'start') {
    const prompt = words.join(' ').trim() || (!process.stdin.isTTY ? (await readStdin()).trim() : '');
    if (!prompt) throw new CliError('Usage: aux swarm start [--title <title>] [--session <id>] "<prompt>"', {exitCode: 64});
    const res = await callLocalOrRemote(options, 'swarm.start', {
      prompt,
      ...(options.title ? {title: options.title} : {}),
      ...(options.session ? {sessionId: options.session} : {}),
    }, 'POST');
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    out(`Started swarm ${res?.swarmId ?? res?.id ?? ''} (coordinator: ${res?.coordinatorId ?? 'unknown'})`.trim());
    return 0;
  }
  if (sub === 'post') {
    const swarmId = words.shift();
    const text = words.join(' ').trim() || (!process.stdin.isTTY ? (await readStdin()).trim() : '');
    if (!swarmId || !text) throw new CliError('Usage: aux swarm post <swarm-id> [--channel <name>] "<message>"', {exitCode: 64});
    const res = await callLocalOrRemote(options, 'swarm.post', {
      swarmId,
      text,
      ...(options.channel ? {channel: options.channel} : {}),
    }, 'POST');
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    out(`Posted #${res?.head ?? res?.message?.seq ?? '?'} to swarm ${swarmId}.`);
    return 0;
  }
  if (sub === 'stop') {
    const swarmId = words.shift();
    if (!swarmId) throw new CliError('Usage: aux swarm stop <swarm-id> [--host <mac>] [--json]', {exitCode: 64});
    const res = await callLocalOrRemote(options, 'swarm.stop', {swarmId}, 'POST');
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    out(`Stopped swarm ${swarmId}.`);
    return 0;
  }
  throw new CliError('Usage: aux swarm <list|status|start|post|stop> [--host <mac>] [--json]', {exitCode: 64});
}

async function routinesCommand(words, options) {
  const sub = words.shift() ?? 'list';
  if (sub === 'list') {
    const res = await callLocalOrRemote(options, 'routines.list', {}, 'GET');
    const list = Array.isArray(res) ? res : (res?.routines ?? []);
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    if (!list.length) { out('No routines configured.'); return 0; }
    for (const r of list) {
      out(`${String(r.id).padEnd(26)} ${String(r.status ?? 'unknown').padEnd(8)} ${r.name}${r.rrule ? `  (${r.rrule})` : ''}`);
    }
    return 0;
  }
  if (sub === 'run') {
    const routineId = words.shift();
    if (!routineId) throw new CliError('Usage: aux routines run <routine-id> [--host <mac>] [--json]', {exitCode: 64});
    const res = await callLocalOrRemote(options, 'routines.runNow', {routineId}, 'POST');
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    out(`Triggered routine ${routineId}${res?.sessionId ? ` (session: ${res.sessionId})` : ''}.`);
    return 0;
  }
  if (sub === 'toggle') {
    const routineId = words.shift();
    const explicit = words.shift();
    if (!routineId) throw new CliError('Usage: aux routines toggle <routine-id> [active|paused] [--host <mac>] [--json]', {exitCode: 64});
    if (explicit && !['active', 'paused'].includes(explicit)) {
      throw new CliError('Routine status must be "active" or "paused".', {exitCode: 64});
    }
    let nextStatus = explicit;
    if (!nextStatus) {
      const current = await callLocalOrRemote(options, 'routines.get', {routineId}, 'GET');
      nextStatus = current?.status === 'active' ? 'paused' : 'active';
    }
    const res = await callLocalOrRemote(options, 'routines.update', {routineId, status: nextStatus}, 'POST');
    if (options.json) { out(JSON.stringify(res, null, 2)); return 0; }
    out(`Routine ${routineId} is now ${res?.status ?? nextStatus}.`);
    return 0;
  }
  throw new CliError('Usage: aux routines <list|run|toggle> [--host <mac>] [--json]', {exitCode: 64});
}

/** The CLI install.sh put in AUX_CLI_HOME (aux.mjs, or the Linux binary, whose bundle has no import.meta.url) replaces itself
 * with the newest signed release (pq-update.mjs). A copy anywhere else came from somewhere install.sh doesn't manage. */
async function update() {
  const {cliFloorStore, ReleaseRefusedError, RELEASE_REFUSED_EXIT, updatePortableCli} = await import('./pq-update.mjs');
  const runtime = import.meta.url ? 'node' : 'sea';
  const target = canonicalPath(runtime === 'node' ? fileURLToPath(import.meta.url) : process.execPath);
  if (path.dirname(target) !== canonicalPath(HOME)) {
    throw new CliError(`This aux (${target}) wasn't installed by ${INSTALLER}; update it where it came from.`, {exitCode: 64});
  }
  const floor = path.join(HOME, 'release-floor.jsonl');
  const run = (file, args) => new Promise((resolve, reject) => execFile(file, args, {timeout: 30_000}, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
  const check = async (file, version) => {
    const reported = await (runtime === 'node' ? run(process.execPath, [file, '--version']) : run(file, ['--version']));
    if (reported !== version) throw new Error(`the new CLI reports ${reported || 'no version'}, not ${version}`);
  };
  try {
    const result = await updatePortableCli({base: releaseBase(), target, version: VERSION, runtime, check,
      floorStore: cliFloorStore(floor, work => locked(floor, work, new Error('another aux is updating')))});
    out(result.updated ? `Updated aux ${result.from} to ${result.to}` : `aux ${VERSION} is up to date`);
    return 0;
  } catch (error) {
    const refused = error instanceof ReleaseRefusedError;
    throw new CliError(`aux update: ${error.message}. The installed aux is unchanged.`,
      {code: refused ? 'UPDATE_REFUSED' : 'UPDATE_FAILED', exitCode: refused ? RELEASE_REFUSED_EXIT : 1});
  }
}

/** Exit with main's code; errors print their message only. */
export const run = argv => main(argv).then(code => { process.exitCode = code; }, error => { note(error.message); process.exitCode = error.exitCode ?? 1; });
const canonicalPath = target => {
  try { return realpathSync(target); } catch { return path.resolve(target); }
};
// Run when this file is the script node was given. The Linux binary bundles it as CommonJS, where import.meta.url is not
// set and its own entry calls run (build-sea.sh), so there it is no module of its own to compare.
const invoked = process.argv[1] ? canonicalPath(process.argv[1]) : undefined;
const own = import.meta.url ? canonicalPath(fileURLToPath(import.meta.url)) : undefined;
if (invoked && own && invoked === own) run();
