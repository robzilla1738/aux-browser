import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mayOpenProfiles, onAccount, openOtherProfile, routeAccount, type ProfileRouteHost} from './profile-route.ts';

const HREF = 'chrome-extension://aux/aux-app.html#/u/3/tasks/new';
const host = (more: Partial<ProfileRouteHost> & {opened?: Record<string, string>[]}): ProfileRouteHost & {opened: Record<string, string>[]} => {
  const opened = more.opened ?? [];
  return {context: async () => ({bindingVersion: 1}), profiles: async () => [], summary: async () => ({}), open: async request => void opened.push(request), href: HREF, ...more, opened};
};

test("another account's address names its account, and is the same path on this one", () => {
  assert.deepEqual([routeAccount('#/u/3/tasks/new'), routeAccount('#/u/3'), routeAccount('#/u/3?x=1'), routeAccount('#/u/me/tasks'), routeAccount('#/settings')], ['3', '3', '3', undefined, undefined]);
  assert.equal(onAccount('#/u/3/tasks/new?projectId=p', '7'), '#/u/7/tasks/new?projectId=p');
});

test('a page opens another profile only when shown, not incognito, freshly reached, and serving main.html routes', () => {
  const page = {protocol: 'chrome-extension:', pathname: '/aux-app.html', isVisible: true, isIncognito: false, navigation: 'navigate'};
  assert.equal(mayOpenProfiles(page), true);
  assert.deepEqual([mayOpenProfiles({...page, navigation: 'reload'}), mayOpenProfiles({...page, isVisible: false}), mayOpenProfiles({...page, isIncognito: true}), mayOpenProfiles({...page, pathname: '/aux-setup.html'}), mayOpenProfiles({...page, protocol: 'http:'})], [false, false, false, false, false]);
});

test('a bound profile opens the one unlocked profile of that account at main.html, with 6b’s arguments', async () => {
  const one = host({profiles: async () => [{accountId: 3, chromiumProfileId: 'Profile 2', profilePath: '/p/2'}, {accountId: 3, isLocked: true, chromiumProfileId: 'Profile 9', profilePath: '/p/9'}, {accountId: 5, chromiumProfileId: 'Profile 5', profilePath: '/p/5'}]});
  assert.equal(await openOtherProfile(3, one), undefined);
  assert.deepEqual(one.opened, [{profileId: 'Profile 2', chromiumProfileId: 'Profile 2', profilePath: '/p/2', sourceUrl: HREF, url: 'chrome-extension://aux/main.html#/u/3/tasks/new'}]);
  const two = host({profiles: async () => [{accountId: 3, chromiumProfileId: 'A', profilePath: '/a'}, {accountId: 3, chromiumProfileId: 'B', profilePath: '/b'}]});
  assert.equal(await openOtherProfile(3, two), 'Select the browser profile to open from the profile menu.');
  const none = host({});
  assert.deepEqual([await openOtherProfile(3, none), none.opened], [undefined, []]);
});

test("an older binding finds the account's one profile binding with a path", async () => {
  const older = host({context: async () => ({}), summary: async () => ({accounts: [{id: 3, profileBindings: [{profileId: 'Default'}, {profileId: 'Profile 1', profilePath: '/p/1'}]}]})});
  assert.equal(await openOtherProfile(3, older), undefined);
  assert.deepEqual(older.opened, [{profileId: 'Profile 1', profilePath: '/p/1', sourceUrl: HREF, url: 'chrome-extension://aux/main.html#/u/3/tasks/new'}]);
  const many = host({context: async () => ({}), summary: async () => ({accounts: [{id: 3, profileBindings: [{profileId: 'A', profilePath: '/a'}, {profileId: 'B', profilePath: '/b'}]}]})});
  assert.equal(await openOtherProfile(3, many), 'This account uses several browser profiles. Choose the one you want to open.');
  // Outside Aux there is nothing to open with.
  assert.equal(await openOtherProfile(3, host({open: undefined})), undefined);
});
