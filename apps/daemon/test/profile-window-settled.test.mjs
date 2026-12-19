// A profile's window (bound-actions.ts profileWindows) with two data groups bound to one account, as a second Space with
// its own sign-ins makes: the browser's refusal is a known outcome, so the caller hears it and the quit still drains.
// The 790 guest's unclean quit was the fallback's refusal ("Authenticated Vault status is unavailable") remembered as
// unknown work for the rest of the daemon's life.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createWriteBoundary, standInBroker} from '../src/boundary.ts';
import {profileWindows} from '../src/browser/bound-actions.ts';
import {CdpError} from '../src/browser/browser-cdp.ts';

const twoGroups = {
  getAccount: accountId => accountId === 0 ? {id: 0, userId: ''} : undefined,
  getAll: () => ({profileAccountBindings: {main: {profileId: 'main', accountId: 0, profileIndex: 0}, work: {profileId: 'work', accountId: 0, profileIndex: 1}}}),
};

/** A browser without `Browser.ensureChromiumProfile` that answers `Browser.ensureProfile` with `answer`. */
const browser = answer => {
  const sent = [];
  return {sent, cdp: () => ({async send(method, params) {
    sent.push([method, params]);
    if (method === 'Browser.ensureChromiumProfile') throw new CdpError(-32601, `'${method}' wasn't found`);
    return answer();
  }})};
};

test('the fallback refusal of a profile window reaches its caller, and the quit still drains', async () => {
  const boundary = createWriteBoundary({native: standInBroker()});
  const {sent, cdp} = browser(() => { throw new CdpError(-32000, 'Authenticated Vault status is unavailable'); });
  const ensure = profileWindows({cdp, registry: twoGroups});
  await assert.rejects(boundary.awaited(() => ensure(0, 'work', 'chrome-extension://aux/main.html', true)), /Authenticated Vault status is unavailable/);
  assert.deepEqual(sent.map(([method]) => method), ['Browser.ensureChromiumProfile', 'Browser.ensureProfile']);
  assert.equal(sent[1][1].profileIndex, 1, 'the named group, not the first');
  await boundary.beginShutdown();
});

test('a profile window in the second data group opens by its own index', async () => {
  const boundary = createWriteBoundary({native: standInBroker()});
  const {sent, cdp} = browser(() => ({}));
  await boundary.awaited(() => profileWindows({cdp, registry: twoGroups})(0, 'work'));
  assert.deepEqual(sent[1], ['Browser.ensureProfile', {profileIndex: 1}]);
  await boundary.beginShutdown();
});

test('a call the browser never answered is still unknown work at the quit', async () => {
  const boundary = createWriteBoundary({native: standInBroker()});
  const {cdp} = browser(() => { throw new Error('socket closed'); });
  await assert.rejects(boundary.awaited(() => profileWindows({cdp, registry: twoGroups})(0, 'work')), /socket closed/);
  await assert.rejects(boundary.beginShutdown(), /socket closed/);
});
