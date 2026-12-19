import assert from 'node:assert/strict';
import {test} from 'node:test';

const {externalOwners, selectedAccountIdentity, productivityGuard, EXTERNAL_OWNER_UNAVAILABLE} = await import(new URL('../src/auth/external-owner.ts', import.meta.url).href);

function registry() {
  const listeners = new Set(), state = {accounts: {0: {id: 0, mode: 'cloud', provider: 'aux', userId: 'u1', authStatus: 'active', createdAt: 10, incarnationId: 'i1', name: 'Me'}}, sessions: {0: {}},
    profileAccountBindings: {Default: {profileId: 'Default', accountId: 0, profileIndex: 0, profilePath: '/p/Default', updatedAt: 5}}};
  const changed = () => { for (const listener of listeners) listener([0]); };
  return {state, changed, getAccount: id => state.accounts[id], getSession: id => state.sessions[id], allAccountIds: () => Object.keys(state.accounts).map(Number), getCurrentAccountId: () => 0,
    getAll: () => ({profileAccountBindings: state.profileAccountBindings}), onChange: listener => (listeners.add(listener), () => listeners.delete(listener))};
}

test('the epoch moves on with an auth change or a removed session; sign-out suspends it once', () => {
  const accounts = registry(), owner = externalOwners(accounts);
  assert.equal(owner.epoch(0), 0);
  accounts.state.accounts[0].name = 'Renamed';
  accounts.changed();
  assert.equal(owner.epoch(0), 0, 'a name is not an auth change');
  accounts.state.accounts[0].authStatus = 'paused';
  accounts.changed();
  delete accounts.state.sessions[0];
  accounts.changed();
  assert.equal(owner.epoch(0), 2);
  const resume = owner.suspend(0);
  assert.deepEqual([owner.suspended(0), owner.epoch(0)], [true, 3]);
  assert.throws(() => owner.suspend(0), {code: EXTERNAL_OWNER_UNAVAILABLE});
  resume();
  assert.equal(owner.suspended(0), false);
});

test('the identity: its key order without undefined values, and its refusals', () => {
  const accounts = registry(), owner = externalOwners(accounts);
  const identity = selectedAccountIdentity(accounts, owner, 0, 'Default');
  assert.equal(JSON.stringify(identity), '{"account":{"id":0,"mode":"cloud","provider":"aux","userId":"u1","authStatus":"active","createdAt":10,"incarnationId":"i1"},'
    + '"profileBinding":{"profileId":"Default","accountId":0,"profileIndex":0,"profilePath":"/p/Default","updatedAt":5}}');
  assert.ok(Object.isFrozen(identity) && Object.isFrozen(identity.account));
  assert.throws(() => selectedAccountIdentity(accounts, owner, 0, 'Other'), {message: 'The selected profile binding changed.'});
  assert.throws(() => selectedAccountIdentity(accounts, owner, 0, ''), {message: 'The selected account/profile is unavailable.'});
  const resume = owner.suspend(0);
  assert.throws(() => selectedAccountIdentity(accounts, owner, 0, 'Default'), {message: 'The selected account/profile is unavailable.'});
  resume();
});

test('the guard holds until the account changes, then aborts its controller', () => {
  const accounts = registry(), owner = externalOwners(accounts), controller = new AbortController();
  const guard = productivityGuard({registry: accounts, owner, assertOwner() {}}, 0, 'Default', controller);
  guard.assertCurrent();
  Object.assign(accounts.state.profileAccountBindings.Default, {profileIndex: 1, updatedAt: 20});
  guard.assertCurrent();
  accounts.state.profileAccountBindings.Default.profilePath = '/p/Replaced';
  assert.throws(guard.assertCurrent, /The originating profile account changed/);
  accounts.state.profileAccountBindings.Default.profilePath = '/p/Default';
  accounts.state.accounts[0].userId = 'u2';
  accounts.changed();
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason.message, 'The originating profile account changed. Start the request again.');
  assert.throws(() => productivityGuard({registry: accounts, owner, assertOwner() {}}, 0, '', new AbortController()), {message: 'The originating profile account is unavailable.'});
  guard.dispose();
});
