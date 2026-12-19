import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ERRORS as DOWNLOADS, waitBoundDownload, wanted} from './bound-downloads.ts';
import {ERRORS} from './native.ts';
import {SYSTEM_ASKED_KEY} from './main.ts';
import {EXTENSION_ID, fakeClock} from './testing/fakes.ts';
import {world} from './testing/world.ts';

async function booted() {
  const all = world();
  const life = all.boot();
  await life.worker.started;
  let id = 500;
  const run = async (method: string, params: object = {}, route: object = {accountId: 7, profileId: 'profile-1'}) => {
    const mine = ++id;
    life.socket().receive({method: 'runCommand', id: mine, route: {browserMode: 'default', ...route}, command: {method, params}});
    let reply: {result?: unknown; error?: string} | undefined;
    for (let turn = 0; !reply && turn < 200; turn++) {
      // The clock moves while it waits, so a retrying read (12d.2) can finish.
      await life.clock.advance(5);
      reply = life.socket().sent.find(frame => frame.id === mine && frame.method === undefined);
    }
    if (reply?.error) throw new Error(reply.error);
    return reply?.result as Record<string, unknown>;
  };
  return {...all, life, run};
}

test('the organization, routing and restore-status commands pass through for this regular profile, named by the daemon', async () => {
  const {browser, run} = await booted();
  assert.deepEqual(await run('Aux.getOrganizationSyncState', {spaceIds: ['s1']}), {exportRevision: 3});
  assert.deepEqual(await run('Aux.applyRemoteOrganization', {baseExportRevision: 3, operationId: 'op', ops: []}), {applied: true});
  assert.deepEqual(await run('Aux.setFirstRestoreStatus', {active: true, status: 'syncing'}), {ok: true});
  assert.deepEqual(await run('Aux.routeBrowserLink', {operation: 'open', url: 'https://example.com/'}), {ok: true});
  assert.deepEqual(browser.native.map(call => [call.call, call.request]), [
    ['getOrganizationSyncState', {spaceIds: ['s1']}],
    ['applyRemoteOrganization', {baseExportRevision: 3, operationId: 'op', ops: []}],
    ['setFirstRestoreStatus', {active: true, status: 'syncing'}],
    ['routeBrowserLink', {operation: 'open', url: 'https://example.com/', boundProfileId: 'profile-1'}],
  ]);
  await assert.rejects(run('Aux.getOrganizationSyncState', {}, {}), {message: ERRORS.regular}, 'a route that leaves the profile out');
  browser.profile.isRegularProfile = false;
  await assert.rejects(run('Aux.routeBrowserLink', {operation: 'open', url: 'https://example.com/'}), {message: ERRORS.regular});
});

test('an organization apply waits until this profile shows the route\'s account signed in; reading the state does not', async () => {
  const {browser, run} = await booted();
  const apply = () => run('Aux.applyRemoteOrganization', {baseExportRevision: 3, operationId: 'op', ops: []});
  browser.profile.hasAccountSession = false;
  await assert.rejects(apply(), {message: ERRORS.notSignedIn}, 'bound a moment after the code is accepted');
  assert.deepEqual(await run('Aux.getOrganizationSyncState', {}), {exportRevision: 3}, 'a local account\'s Spaces are still listed');
  browser.profile.hasAccountSession = true;
  browser.profile.boundAccountId = 8;
  await assert.rejects(apply(), {message: ERRORS.notSignedIn}, 'bound to another account since the worker registered');
  browser.profile.boundAccountId = 7;
  browser.profile.accountAuthPaused = true;
  await assert.rejects(apply(), {message: ERRORS.notSignedIn}, 'a paused sign-in');
  assert.deepEqual(browser.native.map(call => call.call), ['getOrganizationSyncState'], 'no apply reached the browser');
  assert.match(ERRORS.notSignedIn, /\bBROWSER_NOT_READY\b/, 'the daemon waits on this code');
});

test('local organization writes succeed for signed-out profiles without weakening signed-in isolation', async () => {
  const {browser, run} = await booted();
  const payload = {baseExportRevision: 3, operationId: 'op-local', ops: []};
  // Fresh signed-out profile (boundAccountId unset) and bound local profile (boundAccountId === route.accountId).
  browser.profile.hasAccountSession = false;
  browser.profile.accountAuthPaused = false;
  delete browser.profile.boundAccountId;
  assert.deepEqual(await run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {applied: true});
  assert.deepEqual(browser.native.at(-1), {call: 'applyRemoteOrganization', request: payload}, 'scope is stripped before Chromium');

  browser.profile.boundAccountId = 7;
  browser.profile.boundUserId = 'previous-user'; // Signed out after an earlier sign-in keeps boundUserId on the slot.
  assert.deepEqual(await run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {applied: true});

  // Isolation: another account, active cloud session, paused sign-in, non-regular, or implicit route are all refused.
  browser.profile.boundAccountId = 8;
  await assert.rejects(run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {message: ERRORS.notSignedIn});
  browser.profile.boundAccountId = 7;
  browser.profile.hasAccountSession = true;
  await assert.rejects(run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {message: ERRORS.notSignedIn});
  // Explicit sync scope (or omitted scope) works for the matching signed-in account and strips scope too.
  assert.deepEqual(await run('Aux.applyRemoteOrganization', {...payload, scope: 'sync'}), {applied: true});
  assert.deepEqual(browser.native.at(-1), {call: 'applyRemoteOrganization', request: payload});
  browser.profile.hasAccountSession = false;
  browser.profile.accountAuthPaused = true;
  await assert.rejects(run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {message: ERRORS.notSignedIn});
  browser.profile.accountAuthPaused = false;
  await assert.rejects(run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}, {}), {message: ERRORS.regular});
  browser.profile.isRegularProfile = false;
  await assert.rejects(run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {message: ERRORS.regular});
  browser.profile.isRegularProfile = true;
  browser.profile.isOffTheRecord = true;
  await assert.rejects(run('Aux.applyRemoteOrganization', {...payload, scope: 'local'}), {message: ERRORS.regular});
});

test('tab references are validated only for a route naming this profile', async () => {
  const {browser, run} = await booted();
  const references = [{targetId: 'target-1', url: 'https://example.com/1', documentCapability: 'cap'}];
  assert.deepEqual(await run('Aux.validateTabReferences', {references}), {success: true});
  await assert.rejects(run('Aux.validateTabReferences', {references}, {}), {message: ERRORS.otherProfile});
  browser.validateReferences = () => ({success: false, error: 'A referenced tab changed. Select it again.'});
  assert.deepEqual(await run('Aux.validateTabReferences', {references}), {success: false, error: 'A referenced tab changed. Select it again.'});
});

test('notification permission is granted for a tab and revoked for an origin', async () => {
  const {browser, run} = await booted();
  assert.deepEqual(await run('Aux.grantNotificationPermission', {targetId: 'target-2'}), {success: true});
  assert.deepEqual(await run('Aux.revokeNotificationPermission', {origin: 'https://news.example'}), {revoked: true});
  assert.deepEqual(browser.native.map(call => call.request), [{tabId: 2}, {origin: 'https://news.example'}]);
  await assert.rejects(run('Aux.grantNotificationPermission', {targetId: 'target-404'}), /not found/);
});

test('a cookie sync reads the eleven fields only for this profile, account and user, signed in and settled; a restore is checked before and after', async () => {
  const {browser, run} = await booted();
  browser.profile.boundUserId = 'u1';
  const who = {profileId: 'profile-1', accountId: 7, userId: 'u1'};
  assert.deepEqual(await run('Aux.getCookieSyncContext', who), {profileId: 'profile-1', boundAccountId: 7, boundUserId: 'u1', isRegularProfile: true, isOffTheRecord: false, hasAccountSession: true, accountAuthPaused: false, cookieRestorePending: false, browserContextId: 'bc-1', cookieBindingEpoch: 'e1', cookieRestoreEpoch: 'r1'});
  await assert.rejects(run('Aux.getCookieSyncContext', {...who, userId: 'someone-else'}), {message: ERRORS.cookies});
  assert.deepEqual(await run('Aux.restoreCookieSnapshot', {...who, cookieBindingEpoch: 'e1', browserContextId: 'bc-1', cookies: 'opaque'}), {complete: true});
  assert.deepEqual(browser.native.at(-1), {call: 'startImport', request: {...who, cookieBindingEpoch: 'e1', browserContextId: 'bc-1', cookies: 'opaque', source: 'aux-cloud-cookies'}});
  await assert.rejects(run('Aux.restoreCookieSnapshot', {...who, cookieBindingEpoch: 'stale', browserContextId: 'bc-1'}), {message: ERRORS.cookies});
  browser.importReply = {complete: false};
  await assert.rejects(run('Aux.restoreCookieSnapshot', {...who, cookieBindingEpoch: 'e1', browserContextId: 'bc-1'}), {message: ERRORS.restore});
  browser.profile.cookieRestorePending = true;
  await assert.rejects(run('Aux.getCookieSyncContext', who), {message: ERRORS.cookies});
});

// ---- Bound downloads (point 28)

function reader(items: object[][], chunks: object[]) {
  const sent: string[] = [];
  let listed = 0;
  let read = 0;
  const clock = fakeClock(0);
  return {
    sent,
    clock,
    deps: {
      async send(method: string) {
        sent.push(method);
        return method === 'Aux.listOwnedDownloads' ? {items: items[Math.min(listed++, items.length - 1)]} : chunks[read++];
      },
      now: clock.now,
      wait: (ms: number) => new Promise<void>(resolve => clock.timer(resolve, ms)),
    },
  };
}
const item = (state: string, extra: object = {}) => ({guid: 'g1', downloadId: 4, filename: '/d/report.pdf', state, startedAt: 2_000, ...extra});
const chunk = (offset: number, nextOffset: number, size = 10, extra: object = {}) => ({offset, nextOffset, data: `bytes ${offset}-${nextOffset}`, snapshot: 's1', size, eof: nextOffset === size, ...extra});

test('a bound download is waited for every 100 ms, then read in chunks that must agree', async () => {
  const {deps, clock, sent} = reader([[item('in_progress')], [item('in_progress')], [item('complete')]], [chunk(0, 6), chunk(6, 10)]);
  const done = waitBoundDownload('lease-1', {startedAfterMs: 1_000, expectedFilename: 'report.pdf'}, new AbortController().signal, deps);
  await clock.advance(200);
  assert.deepEqual(await done, {downloadId: 4, guid: 'g1', filename: '/d/report.pdf', size: 10, chunks: ['bytes 0-6', 'bytes 6-10']});
  assert.deepEqual(sent, ['Aux.listOwnedDownloads', 'Aux.listOwnedDownloads', 'Aux.listOwnedDownloads', 'Aux.readOwnedDownload', 'Aux.readOwnedDownload']);
});

test('a ranged read answers one segment of the snapshot from its offset, so the daemon streams a large file to disk', async () => {
  const big = 10 * 1024 * 1024 * 1024 / 4; // larger than one whole-file read may be; within the browser's 4 GiB
  const piece = (offset: number) => chunk(offset, offset + 256 * 1024, big, {data: `p${offset}`});
  const pieces = Array.from({length: 8}, (_, index) => piece(index * 256 * 1024));
  const {deps} = reader([[item('complete')]], pieces);
  const segment = await waitBoundDownload('lease-1', {guid: 'g1', range: {offset: 0, maxBytes: 1024 * 1024}}, new AbortController().signal, deps);
  assert.deepEqual({...segment, chunks: segment.chunks.length}, {downloadId: 4, guid: 'g1', filename: '/d/report.pdf', size: big, chunks: 4, snapshot: 's1', offset: 0, nextOffset: 1024 * 1024, eof: false});
  const whole = reader([[item('complete')]], pieces);
  assert.equal(await waitBoundDownload('lease-1', {guid: 'g1'}, new AbortController().signal, whole.deps).then(() => 'read', (failure: Error) => failure.message), DOWNLOADS.tooLarge);
  // A segment smaller than one of the browser's chunks ends inside it.
  const bytes = 'abcdefghij', real = reader([[item('complete')]], [chunk(0, 10, 10, {data: btoa(bytes)})]);
  const small = await waitBoundDownload('lease-1', {guid: 'g1', range: {offset: 0, maxBytes: 4}}, new AbortController().signal, real.deps);
  assert.deepEqual([small.chunks.map(data => atob(data)), small.nextOffset, small.eof], [['abcd'], 4, false]);
  const bad = reader([[item('complete')]], pieces);
  assert.equal(await waitBoundDownload('lease-1', {guid: 'g1', range: {offset: 0, maxBytes: 65 * 1024 * 1024}}, new AbortController().signal, bad.deps).then(() => 'read', (failure: Error) => failure.message), DOWNLOADS.badRange);
});

test('a bound download fails visibly: failed, timed out, a changed file, a timeout over ten minutes, no lease', async () => {
  const run = async (items: object[][], chunks: object[], params: object = {startedAfterMs: 0}, lease: string | undefined = 'lease-1', advance = 0) => {
    const {deps, clock} = reader(items, chunks);
    const done = waitBoundDownload(lease, params, new AbortController().signal, deps).then(() => 'read', (failure: Error) => failure.message);
    await clock.advance(advance);
    return done;
  };
  assert.equal(await run([[item('failed')]], []), DOWNLOADS.failed);
  assert.equal(await run([[item('in_progress')]], [], {startedAfterMs: 0, timeoutMs: 1_000}, 'lease-1', 1_100), DOWNLOADS.timedOut);
  assert.equal(await run([[item('complete')]], [chunk(0, 6), chunk(6, 10, 12)]), DOWNLOADS.badRead, 'the size changed between chunks');
  assert.equal(await run([[item('complete')]], [chunk(0, 6), chunk(6, 10, 10, {snapshot: 's2'})]), DOWNLOADS.badRead, 'the snapshot changed');
  assert.equal(await run([[item('complete')]], [chunk(0, 10, 10, {eof: false})]), DOWNLOADS.badRead, 'eof must come exactly at the size');
  assert.equal(await run([[item('complete')]], [], {timeoutMs: 600_001}), DOWNLOADS.timeoutTooLong);
  assert.equal(await run([[item('complete')]], [], {}, ''), DOWNLOADS.noLease);
});

test('the item waited for is the one named by guid, else the first started after the time with the expected name', () => {
  const items = [item('complete', {guid: 'old', startedAt: 500}), item('complete', {guid: 'g2', filename: '/d/other.txt'}), item('complete', {guid: 'g3'})];
  assert.equal(wanted(items, {guid: 'old'})?.guid, 'old');
  assert.equal(wanted([item('complete', {filename: '/d/report (1).pdf'})], {guid: 'g1', expectedFilename: 'report.pdf'})?.guid, 'g1', 'the browser may rename a repeated download after it reports the suggested name');
  assert.equal(wanted(items, {startedAfterMs: 1_000})?.guid, 'g2');
  assert.equal(wanted(items, {startedAfterMs: 1_000, expectedFilename: 'report.pdf'})?.guid, 'g3');
});

// ---- Remix's attached tab (point 23)

test("Remix attaches the page itself as the browser's reference, and checks it again before the chat is made", async () => {
  const {browser, server, life} = await booted();
  server.state.answerMutation = path => (path === 'sessions.createAndPrompt' ? {id: 'chat-9'} : {});
  const reference = {targetId: 'target-1', url: 'https://example.com/1', documentCapability: 'cap-9'};
  browser.captureReferences = request => (assert.deepEqual(request, {origin: {tabId: 1, windowId: 1, documentId: 'doc-1'}, references: []}), {success: true, references: [reference], ownerGeneration: 'gen-1', targetId: 'target-1', url: reference.url});
  const sender = {id: EXTENSION_ID, frameId: 0, documentId: 'doc-1', url: 'https://example.com/1', tab: {id: 1, windowId: 1, url: 'https://example.com/1'}};
  assert.deepEqual(await life.send({type: 'remix:prompt', args: {prompt: 'Explain', attachments: [{type: 'tab', name: 'Example', targetId: 'target-1', url: reference.url}]}}, sender), {ok: true, sessionId: 'chat-9'});
  const sent = server.mutations.find(call => call.path === 'sessions.createAndPrompt')!.input as {message: {attachments?: object[]}[]};
  assert.deepEqual(sent.message[0]!.attachments, [{type: 'tab', name: 'Example', ...reference}]);
  browser.validateReferences = () => ({success: false, error: 'The tab moved to another site. Select it again.'});
  assert.deepEqual(await life.send({type: 'remix:prompt', args: {prompt: 'Explain', attachments: [{type: 'tab'}]}}, sender), {ok: false, error: 'The tab moved to another site. Select it again.'});
});

// ---- The macOS notification ask

test('macOS is asked for notification permission once, before the first notification, only when no browser window has focus and macOS has not been answered', async () => {
  const {browser, life, run} = await booted();
  browser.offscreen.push('notification.html');
  browser.answerPage = message => ({notificationId: message.notificationId});
  await run('Aux.showNotification', {title: 'Done', message: 'Finished'});
  assert.equal(browser.native.length, 0, 'a window has focus: not asked');
  life.chrome.windows.getLastFocused = async () => ({id: 1, focused: false});
  await run('Aux.showNotification', {title: 'Done', message: 'Finished'});
  await run('Aux.showNotification', {title: 'Done', message: 'Finished'});
  assert.deepEqual(browser.native.map(call => call.call), ['requestSystemNotifications']);
  assert.equal(typeof browser.local[SYSTEM_ASKED_KEY], 'number', 'the record is the time it asked');
  delete browser.local[SYSTEM_ASKED_KEY];
  browser.systemStatus = 'granted';
  await run('Aux.showNotification', {title: 'Done', message: 'Finished'});
  assert.equal(browser.native.length, 1, 'macOS already answered: not asked');
  browser.systemStatus = 'notDetermined';
  browser.local[SYSTEM_ASKED_KEY] = true;
  await run('Aux.showNotification', {title: 'Done', message: 'Finished'});
  assert.equal(browser.native.length, 1, "an earlier build's `true` counts as asked");
});

test('a prompt nobody answers does not hold the call: it is answered at once, and the notification is shown when macOS has its answer', async () => {
  const {browser, life, run} = await booted();
  browser.offscreen.push('notification.html');
  const shown: unknown[] = [];
  browser.answerPage = message => (shown.push(message.notificationId), {notificationId: message.notificationId});
  life.chrome.windows.getLastFocused = async () => ({id: 1, focused: false});
  let answer = (_status: string) => {};
  life.chrome.auxBrowserPreferences.requestSystemNotifications = () => new Promise<string>(resolve => (answer = resolve));
  const {notificationId} = (await run('Aux.showNotification', {title: 'Done', message: 'Finished'})) as {notificationId: string};
  assert.deepEqual(shown, [], 'nothing is shown while the prompt is open');
  answer('granted');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(shown, [notificationId]);
});
