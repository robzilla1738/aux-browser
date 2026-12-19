// The account's Aux member number (the service's migration 039): kept with the signed-in slot from the sign-in's reply,
// refreshed by `auth.me`, and gone with the user at sign-out.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';
import {createCloudAccount} from '../src/auth/cloud-account.ts';

const jwt = ['{"alg":"none"}', JSON.stringify({sub: 'user-42', sg: 1})].map(part => Buffer.from(part).toString('base64url')).join('.') + '.';

test('the member number comes with the sign-in, follows auth.me, and leaves at sign-out', async t => {
  const {home, remove} = tempHome();
  const bundle = await loadBundle();
  const data = bundle.createDataLayer({controlHome: home + '/control', taskHome: home + '/task'});
  t.after(() => (data.close(), remove()));
  data.accounts.ensureInitial();
  let number = 42;
  const cloud = createCloudAccount({
    registry: data.accounts,
    service: {request: async (_method, path) => {
      if (path === '/auth/email/start') return {email: 'member@example.com'};
      if (path === '/auth/me') return {userId: 'user-42', name: 'Member', email: 'member@example.com', memberNumber: number, createdAt: '2026-11-30T12:00:00.000Z', features: []};
      if (path === '/auth/signout') return {success: true};
      return {user: {id: 'user-42', email: 'member@example.com', memberNumber: number, createdAt: '2026-11-30T12:00:00.000Z'}, accessToken: jwt, refreshToken: 'refresh-42', expiresIn: 3600};
    }},
    settings: () => ({get: () => undefined, set() {}, async setAsync() {}}),
  });
  const {signInAttemptId} = await cloud.startEmailAuth(0, 'member@example.com');
  assert.equal((await cloud.exchangeToken(0, 'one-time', {signInAttemptId})).memberNumber, 42);
  const me = await cloud.fetchCurrentUser(0);
  assert.deepEqual([me.memberNumber, me.memberSince], [42, '2026-11-30T12:00:00.000Z']);
  // The service's answer wins over the slot's copy.
  number = 43;
  assert.equal((await cloud.fetchCurrentUser(0)).memberNumber, 43);
  assert.deepEqual([data.accounts.requireAccount(0).memberNumber, data.accounts.requireAccount(0).memberSince], [43, '2026-11-30T12:00:00.000Z']);
  await cloud.signOut(0);
  assert.deepEqual([data.accounts.requireAccount(0).memberNumber, data.accounts.requireAccount(0).memberSince], [undefined, undefined]);
});
