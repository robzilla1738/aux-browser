import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {createCloudAccount} = await import(new URL('../src/auth/cloud-account.ts', import.meta.url).href);
const {createAccountRegistry, sessionCustody, sessionItem} = await import(new URL('../src/data/accounts.ts', import.meta.url).href);
const {createPaths} = await import(new URL('../src/data/paths.ts', import.meta.url).href);

const KEY = /^[A-Za-z0-9_-]{43}$/;
const idFor = (key, refreshToken) => createHmac('sha256', Buffer.from(key, 'base64url')).update(refreshToken).digest('base64url');

/** A home signed in as account 0 whose session is in the Keychain stand-in without an attempt key (stored before 702). */
function home(t, clock) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-refresh-attempt-')), paths = createPaths({controlHome: path.join(root, 'control'), taskHome: path.join(root, 'task')});
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const account = {id: 0, name: 'a@example.com', provider: 'email', mode: 'cloud', authStatus: 'active', analyticsId: 'analytics-0', createdAt: 1, incarnationId: 'incarnation-0', userId: 'user-0'};
  mkdirSync(paths.controlHome, {recursive: true});
  writeFileSync(paths.accountsJson, JSON.stringify({version: 1, currentAccountId: 0, installationAccountId: 0, accounts: [account], sessions: {0: {custody: 'keychain', version: 1}}, profileBindings: {}, profileAccountBindings: {}, localBootstraps: {}}), {mode: 0o600});
  const items = new Map([[sessionItem(0), JSON.stringify({version: 1, incarnationId: 'incarnation-0', accessToken: 'a1', refreshToken: 'r1', expiresAt: 0})]]);
  /** One daemon: its own registry lock and native host, the home's file and Keychain. */
  const daemon = service => {
    let locked = 0;
    const native = () => {
      if (locked) throw Object.assign(new Error('Native dispatcher operation failed'), {name: 'AuxSecureStoreError'});
    };
    const store = {read: key => (native(), items.get(key)), save: (key, data) => void (native(), items.set(key, data)), clear: key => void (native(), items.delete(key))};
    const registryLock = fn => {
      locked++;
      try {
        return fn();
      } finally {
        locked--;
      }
    };
    const registry = createAccountRegistry(paths, {custody: sessionCustody(store), registryLock, now: () => clock.at});
    registry.ensureInitial();
    return createCloudAccount({registry, service, settings: () => ({get: () => undefined}), now: () => clock.at, sleep: async () => {}, logger: {info() {}, warn() {}, error() {}}});
  };
  const item = () => JSON.parse(items.get(sessionItem(0)));
  return {daemon, item};
}

test('a session from before 702 refreshes at start without an attempt id, stores a key, and the renewal later is named by it', async t => {
  const clock = {at: 1_000_000}, sent = [], {daemon, item} = home(t, clock);
  const service = {request: async (_method, route, {body}) => {
    assert.equal(route, '/auth/token/refresh');
    sent.push(body);
    return {accessToken: `a${sent.length + 1}`, refreshToken: `r${sent.length + 1}`, expiresIn: 900};
  }};
  const account = daemon(service);
  // Expired at start: the refresh sends no attempt, as 701 did, and the stored session has a key.
  assert.equal(await account.getValidAccessToken(0), 'a2');
  assert.deepEqual(sent[0], {refreshToken: 'r1'});
  const key = item().attemptKey;
  assert.match(key, KEY);
  // Later, near expiry: named by that key, which goes on with the next tokens.
  clock.at += 900_000;
  assert.equal(await account.getValidAccessToken(0), 'a3');
  assert.deepEqual(sent[1], {refreshToken: 'r2', attempt: idFor(key, 'r2')});
  assert.deepEqual([item().refreshToken, item().attemptKey], ['r3', key]);
});

test('every try of rotating one token carries the same attempt id, from a relaunched daemon too, and the next token a new one', async t => {
  const clock = {at: 1_000_000}, sent = [], {daemon, item} = home(t, clock);
  let failures = 0;
  const service = {request: async (_method, _route, {body}) => {
    sent.push(body);
    if (failures-- > 0) throw new TypeError('fetch failed');
    return {accessToken: `a${sent.length + 1}`, refreshToken: `r${sent.length + 1}`, expiresIn: 900};
  }};
  await daemon(service).getValidAccessToken(0);
  const key = item().attemptKey, before = sent.length;
  // Three tries get no answer; the daemon is relaunched, and its refresh of the same token is answered at its third try.
  clock.at += 900_000;
  failures = 5;
  await assert.rejects(daemon(service).getValidAccessToken(0, {force: true}));
  assert.equal(await daemon(service).getValidAccessToken(0, {force: true}), `a${sent.length + 1}`);
  const tries = sent.slice(before);
  assert.equal(tries.length, 6);
  assert.deepEqual(new Set(tries.map(body => `${body.refreshToken} ${body.attempt}`)), new Set([`r2 ${idFor(key, 'r2')}`]));
  clock.at += 900_000;
  const stored = item().refreshToken;
  await daemon(service).getValidAccessToken(0);
  assert.deepEqual(sent.at(-1), {refreshToken: stored, attempt: idFor(key, stored)});
  assert.notEqual(sent.at(-1).attempt, tries[0].attempt);
  assert.equal(item().attemptKey, key);
});

test('two daemons of one home that rotate the same token keep the first one\'s stored session, key and all', async t => {
  const clock = {at: 1_000_000}, {daemon, item} = home(t, clock);
  // The service answers both tries of one token with the same reply (the replay window); each answer is let go here.
  const answers = [];
  const service = {request: () => new Promise(resolve => answers.push(() => resolve({accessToken: 'a2', refreshToken: 'r2', expiresIn: 900})))};
  const first = daemon(service).getValidAccessToken(0), second = daemon(service).getValidAccessToken(0);
  for (let turn = 0; turn < 100 && answers.length < 2; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(answers.length, 2, 'both daemons asked the service');
  answers[0]();
  assert.equal(await first, 'a2');
  const key = item().attemptKey;
  assert.match(key, KEY);
  answers[1]();
  assert.equal(await second, 'a2');
  assert.equal(item().attemptKey, key, 'the second daemon did not store its own key over the first one\'s');
  // Every daemon names the next rotation alike.
  clock.at += 900_000;
  const next = [];
  await daemon({request: async (_method, _route, {body}) => (next.push(body), {accessToken: 'a3', refreshToken: 'r3', expiresIn: 900})}).getValidAccessToken(0);
  assert.deepEqual(next, [{refreshToken: 'r2', attempt: idFor(key, 'r2')}]);
});
