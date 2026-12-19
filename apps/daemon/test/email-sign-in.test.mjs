import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';
import {createCloudAccount} from '../src/auth/cloud-account.ts';

const jwt = ['{"alg":"none"}', JSON.stringify({sub: 'user-cb', sg: 1})].map(part => Buffer.from(part).toString('base64url')).join('.') + '.';

test('each email send has a fresh delivery ID while an explicit resend keeps the sign-in attempt', async t => {
  const {home, remove} = tempHome();
  const bundle = await loadBundle();
  const data = bundle.createDataLayer({controlHome: home + '/control', taskHome: home + '/task'});
  t.after(() => (data.close(), remove()));
  data.accounts.ensureInitial();
  const bodies = [];
  const cloud = createCloudAccount({
    registry: data.accounts,
    service: {request: async (_method, path, options) => {
      assert.equal(path, '/auth/email/start');
      bodies.push(options.body);
      return {email: 'gardener@example.com'};
    }},
    settings: () => ({get: () => undefined, set() {}, async setAsync() {}}),
  });
  const first = await cloud.startEmailAuth(0, 'gardener@example.com');
  const second = await cloud.startEmailAuth(0, 'gardener@example.com', 'resend', first.signInAttemptId);
  assert.equal(second.signInAttemptId, first.signInAttemptId);
  assert.deepEqual(bodies.map(body => body.intent), ['start', 'resend']);
  assert.deepEqual(bodies.map(body => body.signInAttemptId), [first.signInAttemptId, first.signInAttemptId]);
  assert.equal(new Set(bodies.map(body => body.emailSendAttemptId)).size, 2);
  for (const body of bodies) assert.match(body.emailSendAttemptId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('an exchange takes one attempt id at most, never an OAuth one, and this account\'s pending attempt unless it is a recovery', async t => {
  const {home, remove} = tempHome();
  const bundle = await loadBundle();
  const data = bundle.createDataLayer({controlHome: home + '/control', taskHome: home + '/task'});
  t.after(() => (data.close(), remove()));
  data.accounts.ensureInitial();
  const requests = [];
  const cloud = createCloudAccount({
    registry: data.accounts,
    service: {request: async (_method, path) => {
      requests.push(path);
      return path === '/auth/email/start' ? {email: 'gardener@example.com'}
        : {user: {id: 'user-cb', email: 'gardener@example.com'}, accessToken: jwt, refreshToken: 'refresh-cb', expiresIn: 3600};
    }},
    settings: () => ({get: () => undefined, set() {}, async setAsync() {}}),
  });
  const {signInAttemptId} = await cloud.startEmailAuth(0, 'gardener@example.com');
  const refused = (named, code) => assert.rejects(cloud.exchangeToken(0, 'one-time', named), {code});
  await refused({oauthAttemptId: 'x'}, 'CONFLICT');
  await refused({signInAttemptId, oauthAttemptId: 'x'}, 'BAD_REQUEST');
  await refused({}, 'BAD_REQUEST');
  await refused({signInAttemptId: 'not-it'}, 'CONFLICT');
  await assert.rejects(cloud.exchangeToken(9, 'one-time', {signInAttemptId}));
  assert.deepEqual(requests, ['/auth/email/start'], 'nothing refused reaches the service');
  const account = await cloud.exchangeToken(0, 'one-time', {signInAttemptId});
  assert.deepEqual([account.userId, data.accounts.getSession(0).refreshToken, requests.at(-1)], ['user-cb', 'refresh-cb', '/auth/token/exchange']);
  // The attempt is spent; a recovery needs none and takes the recovery exchange.
  await refused({signInAttemptId}, 'CONFLICT');
  await cloud.exchangeToken(0, 'one-time', {flow: 'recovery'});
  assert.equal(requests.at(-1), '/auth/recovery/token-exchange');
});

test('finishing a verified code while native account tasks drain', async t => {
  for (const mode of ['settled', 'replaced']) await t.test(mode, async t => {
    const {home, remove} = tempHome();
    const bundle = await loadBundle();
    const paths = {controlHome: home + '/control', taskHome: home + '/task'};
    let registryLocked = false;
    let closing = 2;
    const data = bundle.createDataLayer(paths, {
      registryLock: work => {
        registryLocked = true;
        try { return work(); } finally { registryLocked = false; }
      },
      registryPublication: {
        validate(bytes) {
          if (closing > 0 && JSON.parse(bytes).accounts[0]?.mode === 'cloud')
            throw Object.assign(new Error('An account task is still closing'), {code: 'AUX_MEMORY_ACCOUNT_PUBLICATION_BUSY'});
        },
        finish() {},
      },
    });
    const other = mode === 'replaced' ? bundle.createDataLayer(paths) : undefined;
    t.after(() => { other?.close(); data.close(); remove(); });
    data.accounts.ensureInitial();
    const requests = [];
    const signedIn = [];
    const cloud = createCloudAccount({
      registry: data.accounts,
      service: {request: async (_method, path) => {
        requests.push(path);
        return path === '/auth/email/start' ? {email: 'gardener@example.com'}
          : {user: {id: 'user-code'}, accessToken: jwt, refreshToken: 'refresh-code', expiresIn: 3600};
      }},
      settings: () => ({get: () => undefined, set() {}, async setAsync() {}}),
      sleep: async () => {
        assert.equal(registryLocked, false);
        assert.equal(data.accounts.getAccount(0).mode, 'local');
        assert.equal(data.accounts.getSession(0), undefined);
        closing--;
        if (other && closing === 0) {
          other.accounts.editAccount(0, row => { row.incarnationId = '639c27f0-cc1a-45ed-b045-74f7d145acb9'; });
        }
      },
      onSignedIn: id => signedIn.push(id),
    });
    const {signInAttemptId} = await cloud.startEmailAuth(0, 'gardener@example.com');
    const verified = cloud.verifyEmailCode(0, 'gardener@example.com', '123456', undefined, signInAttemptId);
    if (other) {
      await assert.rejects(verified, /Sign-in attempt expired or the account changed/);
      assert.equal(data.accounts.getAccount(0).mode, 'local');
      assert.equal(data.accounts.getSession(0), undefined);
      assert.deepEqual(signedIn, []);
    } else {
      const account = await verified;
      assert.equal(account.userId, 'user-code');
      assert.equal(data.accounts.getSession(0).refreshToken, 'refresh-code');
      assert.deepEqual(signedIn, [0]);
    }
    assert.equal(closing, 0);
    assert.deepEqual(requests, ['/auth/email/start', '/auth/email/verify-code']);
  });
});

test('a sign-in the Keychain does not take says so in its reply, and the account is signed in until Aux quits', async t => {
  const {home, remove} = tempHome();
  const bundle = await loadBundle(), {sessionCustody} = await import('../src/data/accounts.ts');
  // A secure store that refuses every save, as a Keychain that is not available does.
  const refusing = sessionCustody({read: () => undefined, save() { throw new Error('Secure storage operation failed'); }, clear() {}});
  const data = bundle.createDataLayer({controlHome: home + '/control', taskHome: home + '/task'}, {sessionCustody: refusing});
  t.after(() => (data.close(), remove()));
  data.accounts.ensureInitial();
  const cloud = createCloudAccount({
    registry: data.accounts,
    service: {request: async (_method, path) => path === '/auth/email/start' ? {email: 'gardener@example.com'}
      : {user: {id: 'user-cb', email: 'gardener@example.com'}, accessToken: jwt, refreshToken: 'refresh-cb', expiresIn: 3600}},
    settings: () => ({get: () => undefined, set() {}, async setAsync() {}}),
  });
  const {signInAttemptId} = await cloud.startEmailAuth(0, 'gardener@example.com');
  const account = await cloud.exchangeToken(0, 'one-time', {signInAttemptId});
  assert.match(account.sessionWarning, /session was not saved: the Keychain is unavailable/);
  assert.equal(data.accounts.getSession(0).refreshToken, 'refresh-cb', 'held and used');
  assert.deepEqual(data.accounts.getAll().sessions, {0: {}});
});
