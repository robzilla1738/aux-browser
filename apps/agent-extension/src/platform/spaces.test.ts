// A home with several Spaces: four browser profiles bound to one account (account 0), each running its own copy of the
// extension. Nothing may take "the" profile of the account: a page's command reaches its own profile's worker, and a
// chat a page makes is bound to that page's own profile, window and tab.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createWorkerDaemon} from '../worker/daemon.ts';
import {pageBrowserBinding, type Binding, type BindingBrowser, type ProfileContext} from './binding.ts';
import {createBridge} from './bridge.ts';
import type {Daemon} from './daemon.ts';

/** The four profiles of the home. The last is known to the page by its Chromium id only. */
const PROFILES: ProfileContext[] = [
  {profileId: 'P1', chromiumProfileId: 'Default', boundAccountId: 0},
  {profileId: 'P2', chromiumProfileId: 'Profile 1', boundAccountId: 0},
  {profileId: 'P3', chromiumProfileId: 'Profile 2', boundAccountId: 0},
  {chromiumProfileId: 'Profile 3', boundAccountId: 0},
];
const bindingOf = (profile: ProfileContext): Binding => ({accountId: 0, browserProfile: profile});

/** The daemon's bridge (vendor/aux-daemon/bridge/server.mjs, `#connection`): a route naming account and profile reaches that
 * connection; one naming less takes the only match, and refuses when several match. */
function bridgeServer(connections: string[]) {
  const reached: string[] = [];
  const post = async (_path: string, body: unknown) => {
    const {route} = body as {route: {accountId?: number; profileId?: string; browserMode: string}};
    const matches = route.profileId && route.accountId !== undefined
      ? connections.filter(key => key === `${route.accountId}:${route.profileId}:${route.browserMode}`)
      : connections.filter(key => key.startsWith(`${route.accountId}:`) && key.endsWith(`:${route.browserMode}`));
    if (matches.length > 1) return Response.json({error: 'Multiple browser profiles match this extension bridge command'}, {status: 500});
    if (!matches[0]) return Response.json({error: 'not connected'}, {status: 503});
    reached.push(matches[0]);
    return Response.json({ok: true});
  };
  return {post, reached};
}

test('four profiles on one account: each page’s command reaches its own profile’s worker', async () => {
  // Each worker registers under its route, as worker/bridge.ts does.
  const routes = await Promise.all(PROFILES.map(profile => createWorkerDaemon({binding: async () => bindingOf(profile)} as Daemon, {isIncognito: false}).route()));
  const keys = routes.map(route => `${route.accountId}:${route.profileId}:${route.browserMode}`);
  assert.deepEqual(keys, ['0:P1:default', '0:P2:default', '0:P3:default', '0:Profile 3:default']);
  const server = bridgeServer(keys);
  for (const profile of PROFILES) await createBridge({binding: async () => bindingOf(profile), post: server.post}, 'default')('Aux.listTabs', {});
  assert.deepEqual(server.reached, keys);
});

/** One profile's browser as its pages see it: two normal windows and the mini popup's own, the second normal one in front. */
function browserOf(profile: string): BindingBrowser & {asked: unknown[]} {
  const tabs = [
    {id: 11, windowId: 1, active: true},
    {id: 21, windowId: 2, active: false},
    {id: 22, windowId: 2, active: true},
  ];
  const asked: unknown[] = [];
  return {
    asked,
    extension: {inIncognitoContext: false},
    tabs: {
      // This page's own tab: the first window's.
      getCurrent: async () => tabs[0],
      get: async id => tabs.find(tab => tab.id === id)!,
      async query(filter) {
        // The side panel is in the first window.
        const windowId = filter.currentWindow ? 1 : filter.windowId;
        return tabs.filter(tab => tab.active && tab.windowId === windowId);
      },
    },
    windows: {getLastFocused: async filter => (asked.push(filter), {id: 2})},
    debugger: {getTargets: async () => tabs.map(tab => ({id: `${profile}-T${tab.id}`, type: 'page', tabId: tab.id}))},
  };
}

test('four profiles on one account: a new chat is bound to the page’s own profile, window and tab', async () => {
  const [p1, p2, p3] = PROFILES;
  const own = await pageBrowserBinding(browserOf('P1'), bindingOf(p1!), 'own-tab');
  const panel = await pageBrowserBinding(browserOf('P2'), bindingOf(p2!), 'panel-window');
  const recording = await pageBrowserBinding(browserOf('P2'), bindingOf(p2!), {tabId: 21});
  assert.deepEqual(recording, {profileId: 'P2', browserMode: 'default', windowId: 2, anchorTargetId: 'P2-T21'});
  const popupBrowser = browserOf('P3');
  const popup = await pageBrowserBinding(popupBrowser, bindingOf(p3!), 'last-focused-window');
  assert.deepEqual([own, panel, popup], [
    {profileId: 'P1', browserMode: 'default', windowId: 1, anchorTargetId: 'P1-T11'},
    {profileId: 'P2', browserMode: 'default', windowId: 1, anchorTargetId: 'P2-T11'},
    {profileId: 'P3', browserMode: 'default', windowId: 2, anchorTargetId: 'P3-T22'},
  ]);
  // The mini popup's own window is never the one in front.
  assert.deepEqual(popupBrowser.asked, [{windowTypes: ['normal']}]);
  // A page whose profile has no Aux id sends no binding, rather than another profile's.
  assert.equal(await pageBrowserBinding(browserOf('P4'), bindingOf(PROFILES[3]!), 'own-tab'), undefined);
});
