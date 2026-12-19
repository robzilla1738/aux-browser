// The account's photo (settings-account.md, "Uploading the photo"): `auth.me` answers with the service's own link, which the
// service signs afresh for each answer, so a photo uploaded earlier still shows when Settings is opened again.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';
import {createCloudAccount} from '../src/auth/cloud-account.ts';

const jwt = ['{"alg":"none"}', JSON.stringify({sub: 'user-7', sg: 1})].map(part => Buffer.from(part).toString('base64url')).join('.') + '.';

test('auth.me carries the photo the service holds, not the slot’s copy', async t => {
  const {home, remove} = tempHome();
  const bundle = await loadBundle();
  const data = bundle.createDataLayer({controlHome: home + '/control', taskHome: home + '/task'});
  t.after(() => (data.close(), remove()));
  data.accounts.ensureInitial();
  let photo = null;
  const cloud = createCloudAccount({
    registry: data.accounts,
    service: {request: async (_method, path) => {
      if (path === '/auth/email/start') return {email: 'photo@example.com'};
      if (path === '/auth/me') return {userId: 'user-7', name: 'Photo', email: 'photo@example.com', profileUrl: photo, features: []};
      return {user: {id: 'user-7', email: 'photo@example.com'}, accessToken: jwt, refreshToken: 'refresh-7', expiresIn: 3600};
    }},
    settings: () => ({get: () => undefined, set() {}, async setAsync() {}}),
  });
  const {signInAttemptId} = await cloud.startEmailAuth(0, 'photo@example.com');
  await cloud.exchangeToken(0, 'one-time', {signInAttemptId});
  assert.equal((await cloud.fetchCurrentUser(0)).profileUrl, null);
  // After an upload the service answers with a link to the new photo, signed again on every answer.
  photo = 'https://api.example.com/auth/avatar/user-7?cap=first';
  assert.equal((await cloud.fetchCurrentUser(0)).profileUrl, photo);
  photo = 'https://api.example.com/auth/avatar/user-7?cap=second';
  assert.equal((await cloud.fetchCurrentUser(0)).profileUrl, photo);
  // The expiring link is never kept with the slot.
  assert.equal(data.accounts.requireAccount(0).profileUrl, undefined);
});
