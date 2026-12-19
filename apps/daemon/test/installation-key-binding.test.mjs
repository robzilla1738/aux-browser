// Which installation key a session is bound to (data/accounts.ts `installationKey`): a sign-in binds the installation's primary
// key, as 767 did, and the rebind (the only way the service changes it) then moves the session before it is stored; a refresh
// carries the binding. A rebind is no refresh: a caller waiting for a token never gets its answer. A session bound to a key
// this Mac has not read reads the Keychain again, waits while it cannot answer (never paused for it), and one bound to another
// Mac's key sends this Mac's own, as 767 did.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {createCloudAccount, RefreshUnavailableError} = await import(new URL('../src/auth/cloud-account.ts', import.meta.url).href);
const {ServiceError, createServiceClient} = await import(new URL('../src/auth/service.ts', import.meta.url).href);
const {configureServiceChannel} = await import(new URL('../src/auth/service-fetch.ts', import.meta.url).href);
const {createAccountRegistry, sessionCustody, sessionItem} = await import(new URL('../src/data/accounts.ts', import.meta.url).href);
const {createPaths} = await import(new URL('../src/data/paths.ts', import.meta.url).href);

const fp = name => `sha256:${name.padEnd(64, '0')}`;
const registration = (scheme, name) => ({installationScheme: scheme, ikSigKeyFingerprint: fp(name),
  ikSigPublicKeyJwk: scheme === 'p256_v1' ? {kty: 'EC', crv: 'P-256', x: 'eA', y: 'eQ'} : {kty: 'RAW', alg: 'ML-DSA-65', public_key_b64: Buffer.from(name).toString('base64')}});
const jwt = ['{"alg":"none"}', JSON.stringify({sub: 'user-0', sid: 'session-0'})].map(part => Buffer.from(part).toString('base64url')).join('.') + '.';

/** This Mac's identities: a p256_v1 primary and, once `made`, its successor; `prepare` reads (or makes) it, or throws. While
 * `unreadable`, the Keychain answers nothing. */
function identities({made = false, prepare = 'reads'} = {}) {
  const held = {primary: registration('p256_v1', 'a'), ...made ? {successor: registration('pq_v1', 'b')} : {}};
  return {
    held: true,
    unreadable: false,
    prepared: 0,
    registration(identity) { return this.unreadable ? null : held[identity] ?? null; },
    identityOf(key) {
      if (this.unreadable) return undefined;
      return key === undefined || key === held.primary.ikSigKeyFingerprint ? 'primary' : key === held.successor?.ikSigKeyFingerprint ? 'successor' : undefined;
    },
    prepare() {
      this.prepared++;
      if (prepare === 'throws') throw new Error('Installation authority is unavailable');
      held.successor = registration('pq_v1', 'b');
    },
    sign: () => Buffer.alloc(0),
  };
}

/** A home with account 0 signed in, its session bound to `installationKey`, or signed out when that is null. */
function home(t, installationKey) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-installation-key-')), paths = createPaths({controlHome: path.join(root, 'control'), taskHome: path.join(root, 'task')});
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const signedIn = installationKey !== null;
  const account = {id: 0, name: 'a@example.com', provider: 'email', mode: signedIn ? 'cloud' : 'local', authStatus: 'active', analyticsId: 'analytics-0', createdAt: 1, incarnationId: 'incarnation-0', ...signedIn ? {userId: 'user-0'} : {}};
  mkdirSync(paths.controlHome, {recursive: true});
  writeFileSync(paths.accountsJson, JSON.stringify({version: 1, currentAccountId: 0, installationAccountId: 0, accounts: [account], sessions: signedIn ? {0: {custody: 'keychain', version: 1}} : {}, profileBindings: {}, profileAccountBindings: {}, localBootstraps: {}}), {mode: 0o600});
  const items = new Map(signedIn ? [[sessionItem(0), JSON.stringify({version: 1, incarnationId: 'incarnation-0', accessToken: jwt, refreshToken: 'r1', expiresAt: 0, ...installationKey ? {installationKey} : {}})]] : []);
  const store = {read: key => items.get(key), save: (key, data) => void items.set(key, data), clear: key => void items.delete(key)};
  const registry = createAccountRegistry(paths, {custody: sessionCustody(store), registryLock: fn => fn()});
  registry.ensureInitial();
  const sent = [];
  const make = (mac, service = async (_method, route, {body, sealed}) => (sent.push([route, body, sealed]), {accessToken: jwt, refreshToken: `r${sent.length + 1}`, expiresIn: 900,
    user: {id: 'user-0', email: 'a@example.com'}})) => createCloudAccount({registry, service: {request: service}, identities: mac,
    settings: () => ({get: () => undefined, set() {}, async setAsync() {}}), sleep: async () => {}, logger: {info() {}, warn() {}, error() {}}});
  return {registry, sent, make, session: () => registry.getSession(0)};
}

const signIn = async account => {
  const {signInAttemptId} = await account.startEmailAuth(0, 'a@example.com');
  return account.verifyEmailCode(0, 'a@example.com', '123456', undefined, signInAttemptId);
};

test('a sign-in binds the primary key, the session moves to the successor before it is stored, and its refresh carries it', async t => {
  const {sent, make, session} = home(t, null), mac = identities(), account = make(mac);
  await signIn(account);
  const routes = sent.map(([route]) => route);
  assert.deepEqual(routes, ['/auth/email/start', '/auth/email/verify-code', '/auth/installation/rebind']);
  assert.equal(sent[1][1].device.ikSigKeyFingerprint, fp('a'), 'signed in under the key the service may already know');
  assert.equal(mac.prepared, 1, 'the successor is made for it when there is none yet');
  assert.deepEqual([sent[2][1].localAccountId, sent[2][1].refreshToken], [0, 'r3'], 'the new session, for its own slot');
  assert.deepEqual(sent.map(([, , sealed]) => sealed === true), [false, false, true], 'the refresh secret only through the post-quantum channel');
  assert.deepEqual([session().refreshToken, session().installationKey, account.identity(0)], ['r4', fp('b'), 'successor']);
  await account.getValidAccessToken(0, {force: true});
  assert.deepEqual([sent.at(-1)[0], sent.at(-1)[1].device.ikSigKeyFingerprint, session().installationKey], ['/auth/token/refresh', fp('b'), fp('b')]);
});

test('a move the service cannot take at sign-in leaves the session signed in on the primary key', async t => {
  const {sent, make, session} = home(t, null), account = make(identities({made: true}), async (_method, route, {body}) => {
    sent.push([route, body]);
    if (route === '/auth/installation/rebind') throw new ServiceError(404, 'Not found', 'NOT_FOUND');
    return {accessToken: jwt, refreshToken: 'r2', expiresIn: 900, user: {id: 'user-0', email: 'a@example.com'}};
  });
  await signIn(account);
  assert.deepEqual([session().refreshToken, session().installationKey, account.identity(0)], ['r2', undefined, 'primary']);
});

test('a pq_v1 home signs in with its own key and has nothing to move', async t => {
  const {sent, make, session} = home(t, null), mac = identities(), account = make({...mac, registration: identity => identity === 'primary' ? registration('pq_v1', 'p') : null});
  await signIn(account);
  assert.deepEqual([sent.map(([route]) => route).at(-1), sent.at(-1)[1].device.ikSigKeyFingerprint, session().installationKey], ['/auth/email/verify-code', fp('p'), undefined]);
});

test('a rebind is no refresh: callers waiting for a token get a refresh, after the rebind, never its error', async t => {
  const {sent, make, session} = home(t, undefined);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const account = make(identities({made: true}), async (_method, route, {body}) => {
    sent.push([route, body]);
    if (route === '/auth/installation/rebind') { await held; throw new ServiceError(404, 'Not found', 'NOT_FOUND'); }
    return {accessToken: jwt, refreshToken: `r${sent.length + 1}`, expiresIn: 900};
  });
  const rebinding = account.rebind(0);
  const token = account.getValidAccessToken(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.map(([route]) => route), ['/auth/installation/rebind'], 'the refresh waits for the rebind');
  release();
  await assert.rejects(rebinding, {code: 'NOT_FOUND'});
  assert.equal(await token, jwt);
  assert.deepEqual([sent.map(([route]) => route), session().refreshToken], [['/auth/installation/rebind', '/auth/token/refresh'], 'r3']);
});

test('a session on a successor not read yet: read again, and while the Keychain cannot answer the refresh waits unpaused', async t => {
  const waiting = home(t, fp('b')), mac = identities({prepare: 'throws'});
  await assert.rejects(waiting.make(mac).getValidAccessToken(0, {force: true}), RefreshUnavailableError);
  assert.deepEqual([waiting.sent.length, mac.prepared, waiting.registry.getAccount(0).authStatus, waiting.session().installationKey], [0, 1, 'active', fp('b')]);
  const read = home(t, fp('b'));
  await read.make(identities()).getValidAccessToken(0, {force: true});
  assert.equal(read.sent[0][1].device.ikSigKeyFingerprint, fp('b'));
});

test('while this Mac\'s key cannot be read a refresh waits unpaused, never sent without a device, and goes once it can', async t => {
  for (const installationKey of [undefined, fp('b')]) {
    const {sent, make, registry, session} = home(t, installationKey), mac = Object.assign(identities({made: true}), {unreadable: true}), account = make(mac);
    await assert.rejects(account.getValidAccessToken(0, {force: true}), RefreshUnavailableError);
    assert.deepEqual([sent.length, registry.getAccount(0).authStatus, session().refreshToken], [0, 'active', 'r1']);
    mac.unreadable = false;
    await account.getValidAccessToken(0, {force: true});
    assert.equal(sent.at(-1)[1].device.ikSigKeyFingerprint, installationKey ?? fp('a'));
  }
});

test('a session on another Mac\'s key refreshes with this Mac\'s own registration, as 767 did, and the service decides', async t => {
  const {sent, make} = home(t, fp('c'));
  await make(identities()).getValidAccessToken(0, {force: true});
  assert.equal(sent[0][1].device.ikSigKeyFingerprint, fp('a'));
});

test('a request only the post-quantum channel may carry is never sent to an address the build pins no root for', async t => {
  const outer = globalThis.fetch, sent = [];
  globalThis.fetch = async input => (sent.push(String(input)), Response.json({}));
  configureServiceChannel({records: [{base: 'https://api.example.test', root: null}]});
  t.after(() => { globalThis.fetch = outer; configureServiceChannel({}); });
  const client = createServiceClient({baseUrl: 'https://api.example.test', sleep: async () => {}});
  await assert.rejects(client.request('POST', '/auth/installation/rebind', {sealed: true, body: {refreshToken: 'r1'}}),
    error => error instanceof ServiceError && error.code === 'AUX_SERVICE_NOT_PINNED');
  assert.deepEqual(sent, [], 'nothing left this Mac');
  await client.request('POST', '/auth/token/refresh', {body: {refreshToken: 'r1'}});
  assert.deepEqual(sent, ['https://api.example.test/auth/token/refresh'], 'every other request goes as it did');
});
