// `dist/aux/routes.json` (from src/platform/routes.json): the Aux page serving each of today's `main.html` routes,
// for the release thread's flip. Every route is covered: by a page, or by `notOffered` (the two provider sign-in
// returns Aux does not offer, which the flip sends to the home page). Each page's own router serves what the table gives it.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {isAppAddress, redirectOf, routeOf} from './app/chat-row.ts';
import {auxAddress} from './platform/pages.ts';
import {addressOf} from './settings/routes.ts';
import {stepOf} from './setup/steps.ts';

const {notOffered: NOT_OFFERED = [], ...table} = JSON.parse(readFileSync(new URL('./platform/routes.json', import.meta.url), 'utf8')) as Record<string, string[]>;
/** `$name` is one segment, a last `$` everything after; a trailing slash is optional. */
const matches = (pattern: string, path: string) =>
  new RegExp(`^${pattern.replace(/\/$/, '').split('/').map(part => (part === '$' ? '.+' : part.startsWith('$') ? '[^/]+' : part.replace(/[.*+?^{}()|[\]\\]/g, '\\$&'))).join('/')}/?$`).test(path.replace(/\/$/, '') || '/');
const TERMINAL_ID = 'e463e0df-48a3-4634-9814-26b61214ccb7';
const sample = (pattern: string) => pattern.replace('$terminalId', TERMINAL_ID).replace(/\$userId/g, '4').replace(/\$(\w+)/g, 'x-$1').replace(/\/\$$/, '/general') || '/';

test('each navigation family has an entry point and disabled sign-in returns stay unreachable', () => {
  const patterns = Object.values(table).flat();
  for (const path of ['/', '/u/4/tasks/new', '/u/4/tasks/123', '/profile/4']) {
    assert.ok(patterns.some(pattern => matches(pattern, path)), path);
  }
  assert.deepEqual(NOT_OFFERED, ['/auth/callback/google/', '/auth/callback/openai-codex/']);
  for (const path of NOT_OFFERED) assert.ok(!patterns.some(pattern => matches(pattern, path)), path);
});

test('each page serves the routes the table gives it, and none is claimed twice', () => {
  const owners = Object.values(table).flat();
  assert.equal(new Set(owners).size, owners.length);
  for (const pattern of table['aux-app.html']!) {
    const path = sample(pattern);
    const target = redirectOf(`#${path}`, '4');
    assert.ok(target !== undefined || isAppAddress(path) || routeOf(`#${path}`), `aux-app.html does not serve ${path}`);
  }
  for (const pattern of table['aux-settings.html']!) {
    const address = addressOf(`#${sample(pattern)}`, '4');
    assert.ok('page' in address || address.redirect.includes('/settings/') || address.redirect.includes('/inbox'), `aux-settings.html does not serve ${pattern}`);
  }
  for (const pattern of table['aux-setup.html']!) {
    const path = sample(pattern);
    assert.ok(path.startsWith('/auth') || stepOf(`#${path.replace('/onboarding/general', '/onboarding/glance')}`) || path === '/onboarding', `aux-setup.html does not serve ${path}`);
  }
});

test('the redirects: the root to a new chat, a profile to its account with the rest kept, a channel to its chats', () => {
  assert.deepEqual(
    [redirectOf('#/', '4'), redirectOf('', '4'), redirectOf('#/profile/7/settings/general?focusField=Theme', '4'), redirectOf('#/profile/abc', '4'), redirectOf('#/u/4/experimental/v2/channels/slack/', '4'), redirectOf('#/u/4/tasks/', '4')],
    ['/u/4/tasks/new', '/u/4/tasks/new', '/u/7/settings/general?focusField=Theme', '/u/0', '/u/4/tasks/?filter=channel%3Aslack', undefined],
  );
  assert.deepEqual([isAppAddress('/u/7/settings/general'), isAppAddress('/u/0'), isAppAddress('/u/4/tasks/new')], [false, true, true]);
  assert.deepEqual(
    [addressOf('#/u/4/routines/r1/', '4'), addressOf('#/u/4/settings/memories?panel=history&historyEntryId=h1', '4'), addressOf('#/u/4/settings/memories?file=a.md', '4'), addressOf('#/u/4/settings/memories', '4')],
    [{redirect: '#/u/4/settings/routines/r1'}, {redirect: '#/u/4/settings/memories/histories?historyEntryId=h1'}, {redirect: '#/u/4/settings/memories/files?path=a.md'}, {redirect: '#/u/4/settings/memories/files'}],
  );
});

test('an account terminal opens in the app independently of chats, with one session per UUID', () => {
  const path = '/u/4/terminal/' + TERMINAL_ID;
  assert.equal(auxAddress(path), 'aux-app.html#' + path);
  assert.deepEqual(routeOf('#' + path), {page: 'terminal', accountId: '4', sessionId: '~' + TERMINAL_ID});
  assert.deepEqual(routeOf(path + '/'), routeOf(path));
  assert.notDeepEqual(routeOf(path), routeOf(path.replace('e463', 'b847')));
  for (const suffix of ['', '~', 'chat', TERMINAL_ID + '/other', TERMINAL_ID + '%2Fbad']) {
    assert.equal(routeOf('#/u/4/terminal/' + suffix), undefined);
  }
});
