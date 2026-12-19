import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
after(() => server.close());
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const prepare = profileContext => caller.accounts.auth.prepareSignIn({email: 'person@example.com', profileContext});

test('first-run sign-in accepts the regular profile context returned by Aux Chromium', async () => {
  // getProfileContext supplies these flags, not the legacy bindingVersion field.
  const context = {profileId: 'fresh-browser-profile', profilePath: '/Users/test/Aux/Default', profileIndex: 0,
    isRegularProfile: true, isOffTheRecord: false, hasAccountSession: false, accountAuthPaused: false};
  const {accountId} = await prepare(context);
  const account = await caller.accounts.get({accountId});
  assert.equal(account.mode, 'local');
  assert.equal(account.browserSignInRequired, true);
  assert.equal((await caller.accounts.ensureProfileAccount(context)).id, accountId);
});

test('sign-in still rejects unmarked and private profile contexts', async () => {
  for (const context of [{profileId: 'unmarked'}, {profileId: 'private', isRegularProfile: false},
    {profileId: 'private', isRegularProfile: true, isOffTheRecord: true},
    {profileId: 'private', bindingVersion: 1, isRegularProfile: false}]) {
    await assert.rejects(prepare(context), error => error.code === 'BAD_REQUEST');
  }
});

test('the existing versioned profile context remains accepted', async () => {
  const result = await prepare({profileId: 'versioned-profile', bindingVersion: 1});
  assert.equal(typeof result.accountId, 'number');
});
