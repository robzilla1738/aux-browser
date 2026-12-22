import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {WHATS_NEW_KEY} from '../newtab/page-rules.ts';
import {ENABLED_KEY as DOWNLOAD_NAMES_KEY} from './downloads.ts';
import {ALARMS} from './housekeeping.ts';
import {LEASE_FORMAT} from './lease.ts';
import {LOGIN_HINT_KEY} from './main.ts';
import {GITHUB_TASK_STORAGE} from '../chat/code/github-task.ts';
import {REPRO_PENDING_KEY, REPRO_PORT} from './repro.ts';
import {MENU} from './menus.ts';
import {MAIN_PAGES} from './notifications.ts';
import {createSelectionContext, SELECTION_TEXT_LIMIT, type Selections} from './selection.ts';
import {slotKey} from './state.ts';
import {TASK_TABS_KEY} from './tasks.ts';
import {EXTENSION_ID, fakePort, settle} from './testing/fakes.ts';
import {OWN_PAGE, PAGE, ROUTE, world} from './testing/world.ts';

test('every listener is attached before startWorker returns, the same set in every lifetime', async () => {
  const {boot} = world();
  const first = boot();
  assert.equal(first.listenersAtReturn, 32);
  await first.worker.started;
  assert.equal(first.listenerCount(), first.listenersAtReturn, 'start-up attaches nothing later');
  first.kill();
  const second = boot();
  assert.equal(second.listenersAtReturn, first.listenersAtReturn);
});

test('killed mid-flow and restarted: no duplicate alarms or menus, state recovered, bridge re-registered, orphaned debugger released', async () => {
  const {browser, server, boot, warnings} = world();
  const first = boot();
  await first.worker.started;
  assert.deepEqual(browser.alarmCreations.toSorted(), Object.values(ALARMS).map(alarm => alarm.name).toSorted());
  assert.deepEqual(browser.menuCreations, [MENU.capture, MENU.recordClip, MENU.smartPaste, MENU.translateSelection, MENU.translatePage, MENU.githubTask, MENU.githubProject]);
  const firstConnection = first.socket().connectionId;

  // Three flows are in the air when the worker dies.
  // 1. A page translation the page has not answered yet.
  const pageAnswer = Promise.withResolvers<unknown>();
  browser.answerTab = (_, message) => (message.type === 'translate:page-start' ? pageAnswer.promise : {ok: true});
  first.events.onMenuClicked.fire({menuItemId: MENU.translatePage}, browser.tabs.get(1));
  await settle();
  const started = browser.tabMessages.find(sent => sent.message.type === 'translate:page-start')!;
  assert.equal(started.message.targetLanguage, 'fr');
  // 2. A selection a chat may ask about.
  assert.deepEqual(await first.send({type: 'page-selection-context:update', selection: {text: 'chosen words', selectionKind: 'text', sourceKind: 'document', requestKey: 'k1', unknown: 'dropped'}}, PAGE(2)), {selection: {id: 'selection:2:k1', type: 'selection', text: 'chosen words', name: 'chosen words', selectionKind: 'text', sourceKind: 'document', requestKey: 'k1', tabId: 2}});
  // 3. A chat's browser task attached to a tab through the debugger.
  const context = (await first.command(1, 'Aux.getBrowserActionContext', {}, 1))!.result;
  // The tab is one an earlier turn of the chat opened, so the task takes it back (12d.4).
  browser.session[TASK_TABS_KEY] = {'0:chat-1': {[browser.targetOf(2)]: 2}};
  const attached = await first.command(2, 'Aux.runBoundBrowserAction', {taskId: '11111111-1111-4111-8111-111111111111', context, persistent: true, owner: '0:chat-1', command: {method: 'Aux.debuggerAttach', params: {targetId: browser.targetOf(2)}}}, 1);
  assert.ok(attached, 'the attach was answered');
  assert.match(String((attached.result as {sessionId: string}).sessionId), /^[0-9a-f-]{36}$/);
  assert.deepEqual([...browser.attached], [2]);

  first.kill();
  const second = boot();
  await second.worker.started;

  assert.equal(browser.alarmCreations.length, 3, 'alarms are created only if absent');
  assert.equal(browser.menuCreations.length, 7, 'menus are updated in place');
  assert.notEqual(second.socket().connectionId, firstConnection);
  assert.equal(server.sockets.length, 2);
  assert.deepEqual([...browser.attached], [], 'the debugger the dead worker left attached is released');
  assert.deepEqual(browser.session[slotKey('relay')], {attachments: {}, contexts: {}});
  assert.deepEqual(browser.session[slotKey('tasks')], {}, 'and its task is over');

  // The selection is still there for a chat that asks.
  assert.deepEqual(await second.send({type: 'page-selection-context:get', tabId: 2}, OWN_PAGE), {selection: {id: 'selection:2:k1', type: 'selection', text: 'chosen words', name: 'chosen words', selectionKind: 'text', sourceKind: 'document', requestKey: 'k1', tabId: 2}});
  // The tab's translation is still the same one: changing languages from its pill reuses its token.
  browser.answerTab = (_, message) => (message.type === 'translate:page-start' ? {token: message.token} : {ok: true});
  assert.equal((browser.session[slotKey('translations')] as Record<string, {token: string}>)[1]!.token, started.message.token, 'the run is the same one');
  await second.send({type: 'translate:toast-change-languages', targetLanguage: 'de', sourceLanguage: 'en'}, PAGE(1));
  const again = browser.tabMessages.findLast(sent => sent.message.type === 'translate:page-start')!;
  assert.ok(browser.tabMessages.some(sent => sent.message.type === 'translate:page-dismiss'), 'changing languages dismisses the run and starts again');
  assert.deepEqual([again.message.targetLanguage, again.message.sourceLanguage], ['de', 'en']);
  assert.equal(browser.tabMessages.at(-1)!.message.status, 'translated');
  // Navigating clears it, as it would have before the restart.
  second.events.onUpdated.fire(1, {url: 'https://example.com/elsewhere'}, browser.tabs.get(1)!);
  await settle();
  assert.deepEqual(browser.session[slotKey('translations')], {});

  const settledWrites = {...browser.writes};
  await second.send({type: 'page-selection-context:get', tabId: 2}, OWN_PAGE);
  await second.send({type: 'page-selection-context:get', tabId: 2}, OWN_PAGE);
  await settle();
  assert.deepEqual(browser.writes, settledWrites, 'reading recovered selection does not rewrite settled state');
  assert.deepEqual(warnings, []);
});

test('a wake with nothing to recover writes nothing, asks the daemon only for the bridge and the Remix setting, tells it the Live folders switch, and starts the clipboard history watcher', async () => {
  const {browser, server, boot} = world();
  const first = boot();
  await first.worker.started;
  first.kill();
  const before = {...browser.writes};
  const queries = server.queries.length;
  const second = boot();
  await second.worker.started;
  assert.deepEqual(browser.writes, before);
  // Remix's start-up reads the account's setting (12c point 32); nothing else is asked.
  assert.deepEqual(server.queries.slice(queries).map(call => [call.path, call.input]), [['settings.get', {accountId: 7, key: 'remix'}]]);
  assert.deepEqual(new Set(server.mutations.map(call => call.path)), new Set(['liveFolders.setSwitchedOn', 'mini.clipboardWatch']));
});

test('displaced by a newer connection survives a restart: the new lifetime does not take the route back', async () => {
  const {browser, server, boot} = world();
  const first = boot();
  await first.worker.started;
  server.displace();
  const release = server.holdRoute(ROUTE);
  await settle();
  assert.equal(browser.session[slotKey('bridge-displaced')], '7:profile-1:default');
  first.kill();

  const second = boot();
  await second.worker.started;
  assert.equal(server.sockets.length, 1, 'no socket while the daemon holds the newer connection');
  release();
  second.events.onAlarm.fire({name: ALARMS.keepalive.name});
  await second.clock.advance(100);
  assert.equal(server.sockets.length, 2, 'the keepalive alarm reconnects once the daemon reports none');
  assert.equal(browser.session[slotKey('bridge-displaced')], null);
});

test('the daemon being down at start is survived: the keepalive alarm connects when it is back', async () => {
  const {server, boot, warnings} = world();
  server.state.isUp = false;
  const life = boot();
  await life.clock.advance(3_000);
  await life.worker.started;
  assert.equal(server.sockets.length, 0);
  assert.match(warnings.join(), /daemon disconnected/);
  server.state.isUp = true;
  life.events.onAlarm.fire({name: ALARMS.keepalive.name});
  await life.clock.advance(100);
  assert.ok(server.connection());
});

test('what only an Aux page asks is refused to a content script: another tab’s selection, a notification click, the Remix switch, the page ports', async () => {
  const {boot} = world();
  const life = boot();
  await life.worker.started;
  await life.send({type: 'page-selection-context:update', selection: {text: 'private words', requestKey: 'k'}}, PAGE(1));
  // A content script's sender: the extension's id, its web page's address.
  const script = {...PAGE(2), url: 'https://site.example/', origin: 'https://site.example'};
  assert.deepEqual(await life.send({type: 'page-selection-context:get', tabId: 1}, script), {selection: null});
  assert.deepEqual(await life.send({type: 'extension-notification:clicked', clickPath: '/u/7/chat/a', windowId: 1}, script), {success: false, error: 'Only an Aux page may ask.'});
  assert.deepEqual(await life.send({type: 'extension-notification:offscreen-ready'}, script), {ok: false, error: 'Only an Aux page may ask.'});
  assert.deepEqual(await life.send({type: 'remix:sync', enabled: false}, script), {ok: false, error: 'Only an Aux page may ask.'});
  assert.equal(await life.send({type: 'daemon-auth:sign-challenge', challenge: 'abc'}, script), undefined);
  for (const name of ['page-selection-context:subscribe', 'lasso:transform', 'aux.tab-preview.stream', 'aux-dev-preview']) {
    const port = fakePort(name, script);
    let isClosed = false;
    port.disconnect = () => void (isClosed = true);
    life.events.onConnect.fire(port);
    assert.equal(isClosed, true, name);
  }
  await life.send({type: 'page-selection-context:update', selection: {text: 'more', requestKey: 'k2'}}, PAGE(1));
  assert.deepEqual((await life.send({type: 'page-selection-context:get', tabId: 1}, OWN_PAGE) as {selection: {text: string}}).selection.text, 'more');
});

test('messages: ensure, and a type nothing handles is left unanswered', async () => {
  const {boot} = world();
  const life = boot();
  await life.worker.started;
  assert.deepEqual(await life.send({type: 'extension-bridge:ensure'}), {ok: true});
  assert.deepEqual(await life.send({type: 'extension-bridge:ensure'}, {id: 'someone-else'}), {ok: false, skipped: true});
  // Nothing signs for another sender: a page signs for itself (platform/daemon.ts), and no message asks the worker to.
  assert.equal(await life.send({type: 'daemon-auth:sign-challenge', challenge: 'abc'}, OWN_PAGE), undefined);
  assert.equal(await life.send({type: 'remix:unknown'}), undefined);
  assert.equal(await life.send('not an object'), undefined);
});

test('a browser startup that wakes the worker updates each persisted menu just once', async t => {
  const {boot, browser} = world();
  const first = boot();
  await first.worker.started;
  first.kill();
  const life = boot();
  const update = t.mock.method(life.chrome.contextMenus, 'update');
  life.events.onStartup.fire();
  await life.worker.started;
  await settle();
  assert.equal(update.mock.callCount(), Object.keys(MENU).length);
  assert.equal(browser.menus.size, Object.keys(MENU).length);
});

test('install and startup never race to create the same context menu item', async t => {
  const {browser, boot} = world();
  const life = boot();
  const menus = life.chrome.contextMenus;
  const update = t.mock.method(menus, 'update');
  const create = menus.create;
  const duplicates: string[] = [];
  menus.create = (item, done) => {
    if (browser.menus.has(item.id)) duplicates.push(item.id);
    return create(item, done);
  };
  life.events.onInstalled.fire({reason: 'update'});
  life.events.onStartup.fire();
  await life.worker.started;
  await settle();
  assert.deepEqual(duplicates, []);
  assert.equal(update.mock.callCount(), 0, 'install already rebuilt the complete menu');
  assert.equal(browser.menus.size, Object.keys(MENU).length);
});

test("menus: Capture is hidden while capture is off and follows the setting; it starts the browser's own capture, other clicks reach the tab", async () => {
  const {browser, boot} = world();
  browser.local['aux.capture.enabled.v2'] = false;
  const life = boot();
  await life.worker.started;
  assert.equal(browser.menus.get(MENU.capture)!.visible, false);
  assert.equal(browser.menus.get(MENU.recordClip)!.visible, false);
  assert.equal(browser.menus.get(MENU.translateSelection)!.title, 'Translate this in français');
  await life.chrome.storage.local.set({'aux.capture.enabled.v2': true});
  await settle();
  assert.equal(browser.menus.get(MENU.capture)!.visible, true);
  assert.equal(browser.menus.get(MENU.recordClip)!.visible, true);

  life.events.onMenuClicked.fire({menuItemId: MENU.capture}, browser.tabs.get(1));
  life.events.onMenuClicked.fire({menuItemId: MENU.translateSelection, selectionText: '   '}, browser.tabs.get(1));
  life.events.onMenuClicked.fire({menuItemId: MENU.translateSelection, selectionText: 'bonjour'}, browser.tabs.get(1));
  await settle();
  assert.deepEqual(browser.native.filter(call => call.call === 'startPageCapture').map(call => call.request), [{tabId: 1}]);
  assert.deepEqual(browser.tabMessages.map(sent => sent.message), [{type: 'translate:selection', targetLanguage: 'fr', selectionText: 'bonjour'}]);

  life.events.onInstalled.fire();
  await settle();
  assert.equal(browser.menus.size, 7, 'rebuilt on install, still seven');
});

test("a new profile starts on the build it was made in, so New Tab's What's new waits for the next update", async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  life.events.onInstalled.fire({reason: 'update'});
  await settle();
  assert.equal(browser.local[WHATS_NEW_KEY], undefined, 'an update leaves the card due');
  life.events.onInstalled.fire({reason: 'install'});
  await settle();
  assert.equal(browser.local[WHATS_NEW_KEY], 791);
  browser.local[WHATS_NEW_KEY] = 780;
  life.events.onInstalled.fire({reason: 'install'});
  await settle();
  assert.equal(browser.local[WHATS_NEW_KEY], 780, 'a record already there is kept');
});

test('Record clip context menu and worker stream bridge start/forward/stop tab capture cleanly', async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;

  // Clicking Record clip from context menu stores pending intent and opens side panel.
  life.events.onMenuClicked.fire({menuItemId: MENU.recordClip}, browser.tabs.get(1));
  await settle();
  const pending = browser.session[REPRO_PENDING_KEY] as {tabId: number};
  assert.equal(pending.tabId, 1);

  // Extension page starts tab capture via worker and connects event stream port.
  const started = await life.send({type: 'aux-repro:start-tab', tabId: 1}, OWN_PAGE) as {ok: boolean; tabId: number; streamId: string};
  assert.equal(started.ok, true);
  assert.equal(started.tabId, 1);
  assert.equal(started.streamId, 'stream-1');
  assert.ok(browser.tabMessages.some(sent => sent.tabId === 1 && sent.message.type === 'aux-repro:start'));

  const port = fakePort(REPRO_PORT, OWN_PAGE);
  life.events.onConnect.fire(port);
  port.receive({type: 'watch', tabId: 1});

  // Content script top-frame forwards a click event -> delivered over port to the recording page; subframes are ignored.
  const ignored = await life.send({type: 'aux-repro:event', event: {kind: 'click', x: 0.1, y: 0.1, button: 0, target: 'iframe'}}, {...PAGE(1), frameId: 2}) as {ok: boolean};
  assert.equal(ignored.ok, false);
  await life.send({type: 'aux-repro:event', event: {kind: 'click', x: 0.5, y: 0.5, button: 0, target: 'button "Go"'}}, {...PAGE(1), frameId: 0});
  assert.ok(port.posted.some(msg => (msg as {type?: string}).type === 'event'));

  // Stopping cleans up tracker on the tab.
  await life.send({type: 'aux-repro:stop-tab', tabId: 1}, OWN_PAGE);
  assert.ok(browser.tabMessages.some(sent => sent.tabId === 1 && sent.message.type === 'aux-repro:stop'));
});

test('Work in Aux hands off the exact GitHub permalink and selection without starting a chat', async () => {
  const {browser, server, boot} = world();
  const life = boot();
  await life.worker.started;
  assert.deepEqual(browser.menus.get(MENU.githubTask)?.documentUrlPatterns, ['https://github.com/*/*/pull/*', 'https://github.com/*/*/issues/*']);
  const tab = browser.tabs.get(1)!;
  const linkUrl = 'https://github.com/owner/repo/pull/13/files#diff-abcdR19';
  life.events.onMenuClicked.fire({menuItemId: MENU.githubTask, linkUrl, selectionText: 'Check this line.'}, tab);
  await settle();
  const draft = Object.values(browser.session[GITHUB_TASK_STORAGE] as Record<string, {id: string; url: string; selected: string; pullRequest: boolean}>)[0]!;
  assert.equal(draft.url, linkUrl);
  assert.equal(draft.selected, 'Check this line.');
  assert.equal(draft.pullRequest, true);
  const opened = [...browser.tabs.values()].at(-1)!;
  assert.ok(opened.url?.endsWith(`/tasks/new?githubTask=${draft.id}`));
  assert.ok(!opened.url?.includes('Check'));
  assert.ok(!server.mutations.some(call => call.path === 'sessions.createAndPrompt'));

  life.events.onMenuClicked.fire({menuItemId: MENU.githubTask, pageUrl: 'https://github.com/owner/repo/issues/30#issuecomment-123'}, tab);
  await settle();
  const issue = Object.values(browser.session[GITHUB_TASK_STORAGE] as Record<string, {url: string; pullRequest: boolean}>).at(-1)!;
  assert.equal(issue.url, 'https://github.com/owner/repo/issues/30#issuecomment-123');
  assert.equal(issue.pullRequest, false);
  life.events.onMenuClicked.fire({menuItemId: MENU.githubTask, pageUrl: 'https://github.com.example.com/owner/repo/pull/13'}, tab);
  await settle();
  assert.equal(Object.keys(browser.session[GITHUB_TASK_STORAGE] as object).length, 2);
});

test('Clone into Aux opens a repository plan with its file path and no tracking parameters', async () => {
  const {browser, server, boot} = world(), life = boot();
  await life.worker.started;
  const tab = browser.tabs.get(1)!;
  const linkUrl = 'https://github.com/owner/repo/blob/feature/header/src/header.tsx?foo=bar#L18';
  life.events.onMenuClicked.fire({menuItemId: MENU.githubProject, linkUrl}, tab);
  await settle();
  const opened = new URL([...browser.tabs.values()].at(-1)!.url!);
  const query = new URLSearchParams(opened.hash.split('?')[1]);
  assert.equal(query.get('mode'), 'clone');
  assert.equal(query.get('source'), 'https://github.com/owner/repo/blob/feature/header/src/header.tsx');
  assert.ok(!server.mutations.some(call => call.path === 'projects.cloneGitHub'));
});

test('the toolbar button opens the side panel for its window', async () => {
  const {browser, boot} = world();
  const life = boot();
  life.events.onActionClicked.fire({id: 1, windowId: 4});
  await settle();
  assert.deepEqual(browser.sidePanels, [{windowId: 4}]);
});

test('selection context: the subscription port hears changes; loading or closing a tab clears', async () => {
  const {boot} = world();
  const life = boot();
  const port = fakePort('page-selection-context:subscribe', OWN_PAGE);
  life.events.onConnect.fire(port);
  await life.send({type: 'page-selection-context:update', selection: {text: 'one', requestKey: 'k'}}, PAGE(1));
  assert.deepEqual(await life.send({type: 'page-selection-context:update', selection: {text: 'x'}}, {id: EXTENSION_ID}), {selection: null}, 'a sender without a tab');
  life.events.onUpdated.fire(1, {status: 'loading'}, {id: 1, windowId: 1});
  await settle();
  assert.deepEqual(port.posted, [
    {type: 'page-selection-context:event', tabId: 1, selection: {id: 'selection:1:k', type: 'selection', text: 'one', name: 'one', requestKey: 'k', tabId: 1}},
    {type: 'page-selection-context:event', tabId: 1, selection: null},
  ]);
  assert.deepEqual(await life.send({type: 'page-selection-context:get', tabId: 1}, OWN_PAGE), {selection: null});
  // A select-all of a long page keeps its first 400,000 characters, and every tab keeps its own, as in 709.
  const kept = (await life.send({type: 'page-selection-context:update', selection: {text: 'a'.repeat(SELECTION_TEXT_LIMIT + 10), requestKey: 'k'}}, PAGE(1))) as {selection: {text: string}};
  assert.equal(kept.selection.text.length, SELECTION_TEXT_LIMIT);
  for (const tab of [2, 3, 4, 5, 6]) await life.send({type: 'page-selection-context:update', selection: {text: 'b'.repeat(SELECTION_TEXT_LIMIT), requestKey: 'k'}}, PAGE(tab));
  const held = await Promise.all([1, 2, 3, 4, 5, 6].map(async tab => ((await life.send({type: 'page-selection-context:get', tabId: tab}, OWN_PAGE)) as {selection: unknown}).selection !== null));
  assert.deepEqual(held, [true, true, true, true, true, true]);
});

test('selections go only when storage refuses the write: other tabs\' largest first, the newest kept', async () => {
  let stored: Selections = {};
  const quota = 25;
  const slot = {read: async () => stored, update: async (change: (value: Selections) => Selections) => {
    const next = change(stored);
    if (JSON.stringify(next).length > quota * 40) throw new Error('Session storage quota bytes exceeded.');
    return (stored = next);
  }};
  const context = createSelectionContext(slot);
  await context.update(1, {text: 'a'.repeat(400), requestKey: 'k'});
  await context.update(2, {text: 'b', requestKey: 'k'});
  await context.update(3, {text: 'c'.repeat(500), requestKey: 'k'});
  assert.deepEqual(Object.keys(stored), ['2', '3'], 'tab 1, the largest other, went; tab 2 stayed');
});

test('the active tab of a chat, and Context Awareness: at once, again after 2 s, cancelled on blur', async () => {
  const {browser, server, boot} = world();
  server.state.answerQuery = (path, input) => (path === 'sessions.tabs.resolveByTarget' && (input as {targetId: string}).targetId === 'target-1' ? {sessionId: 's1', sessionTabId: 't1'} : null);
  const life = boot();
  await life.worker.started;
  const reads = browser.targetReads;
  life.events.onActivated.fire({tabId: 1, windowId: 1});
  await settle();
  await life.clock.advance(100);
  // One read populates the target cache for all open tabs; an already-mapped tab needs no 100 ms follow-up scan.
  assert.equal(browser.targetReads - reads, 1);
  const signals = () => server.mutations.filter(call => call.path === 'contextAwareness.reportTabSignal').map(call => (call.input as {dwelled: boolean}).dwelled);
  assert.deepEqual(signals(), [false]);
  assert.deepEqual(server.mutations.find(call => call.path === 'sessions.update')?.input, {accountId: 7, sessionId: 's1', activeTabTargetId: 'target-1'});
  await life.clock.advance(2_000);
  assert.deepEqual(signals(), [false, true]);

  // A tab no chat owns is not asked about again for 5 s, and switching to an already-cached tab does 0 target reads.
  browser.tabs.get(1)!.active = false;
  browser.tabs.get(2)!.active = true;
  const asked = () => server.queries.filter(call => call.path === 'sessions.tabs.resolveByTarget').length;
  const readsBeforeCachedSwitch = browser.targetReads;
  life.events.onActivated.fire({tabId: 2, windowId: 1});
  await settle();
  assert.equal(browser.targetReads, readsBeforeCachedSwitch, 'cached tab switch runs zero getTargets() scans');
  life.events.onFocusChanged.fire(-1);
  await life.clock.advance(2_000);
  assert.deepEqual(signals(), [false, true, false], 'the dwell report is cancelled when the window loses focus');
  const before = asked();
  life.events.onActivated.fire({tabId: 2, windowId: 1});
  await settle();
  assert.equal(asked(), before);
  await life.clock.advance(5_000);
  life.events.onActivated.fire({tabId: 2, windowId: 1});
  await settle();
  assert.equal(asked(), before + 1);

  // A brand-new tab whose target Chromium has not listed yet still triggers a 100 ms follow-up refresh so its target is recorded.
  browser.addTab({id: 3, active: true});
  browser.tabs.get(2)!.active = false;
  browser.lagging.set(3, 1);
  const readsBeforeLag = browser.targetReads;
  life.events.onActivated.fire({tabId: 3, windowId: 1});
  await settle();
  assert.equal(browser.targetReads, readsBeforeLag + 1);
  await life.clock.advance(100);
  await settle();
  assert.equal(browser.targetReads, readsBeforeLag + 2, 'missing target retries once after 100 ms');
  assert.equal((browser.session[slotKey('targets')] as Record<string, string>)[3], 'target-3');

  browser.tabs.delete(1);
  // And with the browser's session storage no longer answering, as it may not while the browser quits.
  life.chrome.storage.session.set = () => new Promise(() => {});
  browser.tabs.get(3)!.active = false;
  browser.tabs.get(2)!.active = true;
  life.events.onActivated.fire({tabId: 2, windowId: 1});
  await life.clock.advance(100);
  await settle();
  life.events.onRemoved.fire(1, {windowId: 1, isWindowClosing: true});
  await settle();
  assert.deepEqual(server.mutations.find(call => call.path === 'sessions.tabs.remove')?.input, {accountId: 7, sessionId: 's1', sessionTabId: 't1'});
});

test('Context Awareness off skips tab signal mutations until enabled and refreshed from Settings; content scripts cannot poke refresh', async () => {
  const {browser, server, boot} = world();
  let caSetting: Record<string, unknown> = {enabled: false, pausedUntil: null};
  server.state.answerQuery = (path, input) => {
    if (path === 'settings.get' && (input as {key?: string})?.key === 'contextAwareness') return caSetting;
    if (path === 'sessions.tabs.resolveByTarget' && (input as {targetId: string}).targetId === 'target-1') return {sessionId: 's1', sessionTabId: 't1'};
    return null;
  };
  const life = boot();
  await life.worker.started;
  assert.equal(browser.targetReads, 0, 'startup does not scan debugger targets eagerly');

  // Opening/updating/connecting ports never scan debugger targets.
  browser.addTab({id: 3, url: 'https://ordinary.example/'});
  life.events.onCreated.fire(browser.tabs.get(3)!);
  life.events.onUpdated.fire(3, {status: 'loading'}, browser.tabs.get(3)!);
  life.events.onUpdated.fire(3, {url: 'https://ordinary.example/2'}, browser.tabs.get(3)!);
  life.events.onUpdated.fire(3, {status: 'complete'}, browser.tabs.get(3)!);
  life.events.onConnect.fire(fakePort('page-selection-context:subscribe', OWN_PAGE));
  await life.clock.advance(500);
  await settle();
  assert.equal(browser.targetReads, 0, 'ordinary tab lifecycle and port connects trigger zero getTargets() scans');

  // Activating tab 1 while Context Awareness is off sends zero reportTabSignal mutations and caches the setting.
  life.events.onActivated.fire({tabId: 1, windowId: 1});
  await life.clock.advance(2_500);
  await settle();
  assert.equal(server.mutations.filter(call => call.path === 'contextAwareness.reportTabSignal').length, 0);
  assert.deepEqual(server.mutations.find(call => call.path === 'sessions.update')?.input, {accountId: 7, sessionId: 's1', activeTabTargetId: 'target-1'});

  // Content scripts are refused context-awareness:refresh.
  const script = {...PAGE(2), url: 'https://site.example/', origin: 'https://site.example'};
  assert.deepEqual(await life.send({type: 'context-awareness:refresh'}, script), {ok: false, error: 'Only an Aux page may ask.'});

  // Enabling Context Awareness and notifying from an Aux Settings page resumes reporting immediately.
  caSetting = {enabled: true, pausedUntil: null};
  assert.deepEqual(await life.send({type: 'context-awareness:refresh'}, OWN_PAGE), {ok: true});
  browser.tabs.get(1)!.active = false;
  browser.tabs.get(2)!.active = true;
  life.events.onActivated.fire({tabId: 2, windowId: 1});
  await settle();
  assert.equal(server.mutations.filter(call => call.path === 'contextAwareness.reportTabSignal').length, 1);
  await life.clock.advance(2_000);
  await settle();
  assert.equal(server.mutations.filter(call => call.path === 'contextAwareness.reportTabSignal').length, 2);
});

test('only the latest activation is recorded, and nothing when its tab is no longer in front', async () => {
  const {browser, server, boot} = world();
  const answers = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
  let asked = 0;
  server.state.answerQuery = path => (path === 'sessions.tabs.resolveByTarget' ? answers[asked++]!.promise : null);
  const life = boot();
  await life.worker.started;
  life.events.onActivated.fire({tabId: 1, windowId: 1});
  await settle();
  browser.tabs.get(1)!.active = false;
  browser.tabs.get(2)!.active = true;
  life.events.onActivated.fire({tabId: 2, windowId: 1});
  await settle();
  answers[0]!.resolve({sessionId: 'old', sessionTabId: 't'});
  await settle();
  assert.equal(server.mutations.filter(call => call.path === 'sessions.update').length, 0, 'the earlier activation was overtaken');
  browser.tabs.get(2)!.active = false;
  answers[1]!.resolve({sessionId: 'new', sessionTabId: 't'});
  await settle();
  assert.equal(server.mutations.filter(call => call.path === 'sessions.update').length, 0, 'its tab is no longer the active one');
});

test('external messages are taken only from the browser, and answer {success}', async () => {
  const {server, boot} = world();
  const life = boot();
  const external = (message: unknown, id?: string) =>
    new Promise<unknown>(resolve => {
      if (!life.events.onMessageExternal.fire(message, id === undefined ? {} : {id}, resolve).includes(true)) resolve('unanswered');
    });
  const permission = {type: 'aux.notificationPermissionChanged', origin: 'https://news.example', permission: 'allow', source: 'native_ui', timestamp: 5};
  assert.equal(await external(permission, 'some-other-extension'), 'unanswered');
  assert.deepEqual(await external(permission), {success: true});
  assert.deepEqual(server.mutations.at(-1), {path: 'inbox.syncNotificationPermission', input: {accountId: 7, origin: 'https://news.example', permission: 'allow', source: 'native_ui', timestamp: 5}});
  const body = 'x'.repeat(140);
  await external({type: 'aux.inboxNotification', title: 'Hi', body, site_url: 'https://news.example/a', context_url: 'https://news.example/b', notification_id: 'n1', inbox_entry_id: 'e1'});
  assert.deepEqual(server.mutations.at(-1)!.input, {
    accountId: 7,
    source: 'web-push-notification',
    title: 'Hi',
    content: body,
    preview: 'x'.repeat(100),
    externalEventId: 'notification:n1:entry:e1',
    threadKey: 'n1',
    from: {name: 'https://news.example/a', type: 'service'},
    metadata: {origin: 'https://news.example/a', contextUrl: 'https://news.example/b', notificationId: 'n1', inboxEntryId: 'e1'},
  });
  server.state.answerMutation = () => Promise.reject(new Error('Inbox is full'));
  assert.deepEqual(await external(permission), {success: false, error: 'Inbox is full'});
});

test('a notification click opens the Aux page that serves its path, reusing a tab already there', async () => {
  const {browser, boot} = world();
  const life = boot();
  assert.deepEqual(await life.send({type: 'extension-notification:clicked', clickPath: 7}, OWN_PAGE), {success: false, error: 'Notification click path is invalid.'});
  assert.deepEqual(await life.send({type: 'extension-notification:clicked', clickPath: '/u/7/tasks/a', windowId: 1}, OWN_PAGE), {success: true});
  const opened = [...browser.tabs.values()].find(tab => tab.url?.includes('aux-app.html'))!;
  assert.equal(opened.url, `chrome-extension://${EXTENSION_ID}/aux-app.html#/u/7/tasks/a`);
  await life.send({type: 'extension-notification:clicked', clickPath: '/u/7/tasks/b', windowId: 1}, OWN_PAGE);
  assert.equal(browser.tabs.size, 3, 'no second tab');
  assert.equal(browser.tabs.get(opened.id!)!.url, `chrome-extension://${EXTENSION_ID}/aux-app.html#/u/7/tasks/b`);
  // A tab on another of main.html's pages is reused too.
  browser.tabs.get(opened.id!)!.url = `chrome-extension://${EXTENSION_ID}/aux-settings.html#/u/7/settings`;
  await life.send({type: 'extension-notification:clicked', clickPath: '/u/7/tasks/c', windowId: 1}, OWN_PAGE);
  assert.equal(browser.tabs.size, 3, 'the tab on the Settings page is reused too');
  assert.equal(browser.tabs.get(opened.id!)!.url, `chrome-extension://${EXTENSION_ID}/aux-app.html#/u/7/tasks/c`);
});

test('notification clicks can reuse routed tabs except the feedback form', async () => {
  const routes = JSON.parse(await readFile(new URL('../platform/routes.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const dedicatedTabs = Object.keys(routes).filter(page => page.endsWith('.html') && !MAIN_PAGES.includes(page));
  assert.deepEqual(dedicatedTabs, ['aux-feedback.html']);
});

test('the zoom indicator is shown for a change of 0.01 or more on a web page in front', async () => {
  const {browser, boot} = world();
  const life = boot();
  browser.addTab({id: 3, active: true, url: `chrome-extension://${EXTENSION_ID}/main.html`});
  life.events.onZoomChange.fire({tabId: 1, oldZoomFactor: 1, newZoomFactor: 1.005});
  life.events.onZoomChange.fire({tabId: 2, oldZoomFactor: 1, newZoomFactor: 1.25});
  life.events.onZoomChange.fire({tabId: 3, oldZoomFactor: 1, newZoomFactor: 1.25});
  life.events.onZoomChange.fire({tabId: 1, oldZoomFactor: 1, newZoomFactor: 1.25});
  await settle();
  assert.deepEqual(browser.tabMessages, [{tabId: 1, message: {type: 'current-zoom-indicator:show', zoomFactor: 1.25}}]);
});

test('a content script is given a feature by injection, and only one of the known ones', async () => {
  const {browser, boot} = world();
  const life = boot();
  assert.deepEqual(await life.send({type: 'aux-content:load', feature: 'zoom'}, PAGE(2)), {ok: true});
  assert.deepEqual(await life.send({type: 'aux-content:load', feature: '../background'}, PAGE(2)), {ok: false, error: 'Unknown content feature.'});
  assert.deepEqual(browser.injected, [{tabId: 2, files: ['aux-content/zoom.js']}]);
  // A password manager is enabled, so the hint needs no notification (login-hint.test.ts covers that).
  browser.extensions.push({name: '1Password', enabled: true});
  await life.send({type: 'aux-login-form-seen'}, PAGE(2));
  assert.ok(browser.local[LOGIN_HINT_KEY]);
});

test('the lease is driven by the browser, holds every write, and is gone after a restart', async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  const requestId = 'aaaaaaaa-0000-4000-8000-000000000001';
  life.events.onUiMigrationWorkerControl.fire({requestId, operation: 'prepare'});
  await settle();
  const held = JSON.parse(browser.leaseReplies[0]!.resultJson);
  assert.deepEqual([browser.leaseReplies[0]!.operation, held.format, held.phase, held.closed], ['prepare', LEASE_FORMAT, 'held', true]);

  // A write asked for while the lease is held does not reach the browser. (A password manager is enabled, so the hint
  // writes its key and shows nothing.)
  browser.extensions.push({name: '1Password', enabled: true});
  const hinted = life.send({type: 'aux-login-form-seen'}, PAGE(1));
  life.events.onMenuClicked.fire({menuItemId: MENU.capture}, browser.tabs.get(1));
  await settle();
  const captures = () => browser.native.filter(call => call.call === 'startPageCapture').map(call => call.request);
  assert.equal(browser.local[LOGIN_HINT_KEY], undefined);
  assert.deepEqual(captures(), []);

  life.events.onUiMigrationWorkerControl.fire({requestId, operation: 'release', leaseId: held.leaseId});
  await hinted;
  await settle();
  assert.equal(JSON.parse(browser.leaseReplies[1]!.resultJson).resumedCount, 2);
  assert.ok(browser.local[LOGIN_HINT_KEY]);
  assert.deepEqual(captures(), [{tabId: 1}]);

  life.events.onUiMigrationWorkerControl.fire({requestId, operation: 'prepare'});
  await settle();
  life.kill();
  const next = boot();
  next.events.onUiMigrationWorkerControl.fire({requestId, operation: 'read'});
  await settle();
  assert.equal(JSON.parse(browser.leaseReplies.at(-1)!.resultJson).retained, false, 'the lease lives in memory only');
});

test('worker state recovers after a rejected session.get, and selection storeFitting accumulates evicted tabs', async () => {
  const {createLease} = await import('./lease.ts');
  const {createState} = await import('./state.ts');
  let failGet = true;
  let quotaBytes = 500;
  let stored: Record<string, unknown> = {};
  const session = {
    async get(key: string) {
      if (failGet) throw new Error('transient session read failure');
      return key in stored ? {[key]: stored[key]} : {};
    },
    async set(items: Record<string, unknown>) {
      if (JSON.stringify(items).length > quotaBytes) throw new Error('QUOTA_BYTES exceeded');
      Object.assign(stored, items);
    },
    async remove() {},
    getKeys: async () => Object.keys(stored),
  };
  const slot = createState(session, createLease({uuid: () => 'u', isServiceWorker: true})).slot<Selections>('selections', {});
  await assert.rejects(slot.read(), /transient session read failure/);
  failGet = false;
  assert.deepEqual(await slot.read(), {});

  const selections = createSelectionContext(slot);
  quotaBytes = 2000;
  await selections.update(1, {text: 'a'.repeat(400), requestKey: 'k1'});
  await selections.update(2, {text: 'b'.repeat(350), requestKey: 'k2'});
  await selections.update(3, {text: 'c'.repeat(100), requestKey: 'k3'});
  // Force a write that requires evicting BOTH tab 1 and tab 2 while keeping tab 3 and the new tab 4.
  quotaBytes = 900;
  await selections.update(4, {text: 'd'.repeat(350), requestKey: 'k4'});
  assert.deepEqual(Object.keys(await slot.read()).sort(), ['3', '4']);
});

test('since-visit recovers when tabs.onUpdated(complete) races ahead of document_idle core.js, and reports Updated on v1 -> v2 reload', async () => {
  // Minimal in-memory IDBFactory so startWorker constructs the real sinceVisit pipeline with indexedDbBackend.
  const stores: Record<string, Map<string, unknown>> = {entries: new Map(), pages: new Map()};
  const idbRequest = <T>(work: () => T) => {
    const req: {result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void} = {};
    queueMicrotask(() => {
      try { req.result = work(); req.onsuccess?.(); } catch (error) { req.error = error; req.onerror?.(); }
    });
    return req as unknown as IDBRequest<T>;
  };
  const fakeIdb = {
    open() {
      const db = {
        createObjectStore: (name: string) => void (stores[name] ??= new Map()),
        transaction(names: string | string[]) {
          const tx: {oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore(name: string): unknown} = {
            objectStore: (name: string) => ({
              getAll: () => idbRequest(() => [...stores[name]!.values()]),
              get: (key: string) => idbRequest(() => stores[name]!.get(key)),
              put: (value: unknown, key?: string) => void stores[name]!.set(key ?? (value as {key: string}).key, value),
              delete: (key: string) => void stores[name]!.delete(key),
            }),
          };
          void names;
          queueMicrotask(() => tx.oncomplete?.());
          return tx;
        },
      };
      const req: {result: unknown; onupgradeneeded?: () => void; onsuccess?: () => void} = {result: db};
      queueMicrotask(() => { req.onupgradeneeded?.(); req.onsuccess?.(); });
      return req;
    },
  } as unknown as IDBFactory;

  const previousIdb = globalThis.indexedDB;
  Object.defineProperty(globalThis, 'indexedDB', {value: fakeIdb, configurable: true, writable: true});
  try {
    const ARTICLE = 'http://127.0.0.1:8788/article.html';
    const {browser, boot} = world();
    browser.tabs.set(1, {id: 1, windowId: 1, active: true, url: ARTICLE});
    browser.sinceVisitTracked.add(1);
    browser.sinceVisitSites.push('127.0.0.1');
    let coreReady = false;
    browser.answerTab = (_tabId, message) => {
      if (message.type === 'since-visit:track' && !coreReady) throw new Error('Could not establish connection. Receiving end does not exist.');
      return {ok: true};
    };
    const life = boot();
    await life.worker.started;

    // 1. Fast localhost load: tabs.onUpdated(complete) fires BEFORE core.js runs at document_idle.
    life.events.onUpdated.fire(1, {status: 'complete'}, browser.tabs.get(1)!);
    await settle();
    const tracksBeforeCore = browser.tabMessages.filter(sent => sent.message.type === 'since-visit:track').length;

    // 2. core.js attaches its listener at document_idle and sends extension-bridge:ensure from frame 0.
    coreReady = true;
    const pageSender = {id: EXTENSION_ID, frameId: 0, url: ARTICLE, tab: browser.tabs.get(1)!};
    assert.deepEqual(await life.send({type: 'extension-bridge:ensure'}, pageSender), {ok: true});
    await settle();
    assert.equal(browser.tabMessages.filter(sent => sent.message.type === 'since-visit:track').length, tracksBeforeCore + 1, 'core.js ensure delivers since-visit:track once ready');

    // 3. v1 baseline visit & seen, then reload to v2 (+3 blocks) with the same document_idle race.
    const v1 = [
      {kind: 'heading', text: 'Aux Release Notes Feed'},
      {kind: 'text', text: 'Section One: Core Architecture keeps Chromium fast on Apple silicon.'},
    ];
    const v2 = [
      ...v1,
      {kind: 'heading', text: 'Breaking Update: Build 770 Verified'},
      {kind: 'text', text: 'The polish release passed every native test and verification check.'},
      {kind: 'text', text: 'All regression suites now verify reload detection end to end.'},
    ];
    assert.deepEqual(await life.send({type: 'since-visit:visit', url: ARTICLE, blocks: v1}, pageSender), {changes: [], groups: 0, removed: 0, replaced: false});
    assert.deepEqual(await life.send({type: 'since-visit:seen', url: ARTICLE, blocks: v1}, pageSender), {ok: true});

    coreReady = false;
    life.events.onUpdated.fire(1, {status: 'complete'}, browser.tabs.get(1)!);
    await settle();
    coreReady = true;
    assert.deepEqual(await life.send({type: 'extension-bridge:ensure'}, pageSender), {ok: true});
    await settle();
    const diff = (await life.send({type: 'since-visit:visit', url: ARTICLE, blocks: v2}, pageSender)) as {changes: unknown[]; groups: number};
    assert.deepEqual([diff.changes.length, diff.groups], [3, 1]);
    assert.deepEqual(await life.send({type: 'since-visit:state', changes: diff.groups, active: false, current: 0, url: ARTICLE}, pageSender), {ok: true});
    assert.deepEqual(browser.native.filter(call => call.call === 'setSinceVisitState').at(-1), {
      call: 'setSinceVisitState',
      request: {tabId: 1, changes: 1, active: false, current: 0, url: ARTICLE},
    });

    // 4. Extension pages, subframes, and incognito tabs never trigger since-visit consideration on ensure.
    const countBefore = browser.native.filter(call => call.call === 'getSinceVisitTab').length;
    await life.send({type: 'extension-bridge:ensure'}, OWN_PAGE);
    await life.send({type: 'extension-bridge:ensure'}, {...pageSender, frameId: 2});
    await life.send({type: 'extension-bridge:ensure'}, {...pageSender, tab: {...browser.tabs.get(1)!, incognito: true}});
    await settle();
    assert.equal(browser.native.filter(call => call.call === 'getSinceVisitTab').length, countBefore);

    // 5. Switched off in Settings › Experiments: only an Aux page may say so; the page stops reading itself, its pill goes,
    // and a visit reads as untracked. Back on, it starts again.
    browser.experiments.sinceLastVisit = false;
    assert.deepEqual(await life.send({type: 'experiments:changed'}, pageSender), {ok: false, error: 'Only an Aux page may ask.'});
    assert.deepEqual(await life.send({type: 'experiments:changed'}, OWN_PAGE), {ok: true});
    assert.deepEqual(browser.tabMessages.at(-1), {tabId: 1, message: {type: 'since-visit:untrack'}});
    assert.deepEqual(browser.native.filter(call => call.call === 'setSinceVisitState').at(-1), {call: 'setSinceVisitState', request: {tabId: 1, changes: 0, active: false, current: 0, url: ARTICLE}});
    assert.deepEqual(await life.send({type: 'since-visit:visit', url: ARTICLE, blocks: v2}, pageSender), {tracked: false});
    browser.experiments.sinceLastVisit = true;
    assert.deepEqual(await life.send({type: 'experiments:changed'}, OWN_PAGE), {ok: true});
    assert.deepEqual(browser.tabMessages.at(-1), {tabId: 1, message: {type: 'since-visit:track'}});
  } finally {
    Object.defineProperty(globalThis, 'indexedDB', {value: previousIdb, configurable: true, writable: true});
  }
});

test('downloads.onDeterminingFilename returns synchronously when smart naming is off or filename is meaningful, and follows live toggles', async () => {
  const {server, boot} = world();
  server.state.answerMutation = path => (path === 'models.downloadNameProposal' ? {stem: 'Invoice November'} : {});
  const life = boot();
  let storageGets = 0;
  const origGet = life.chrome.storage.local.get.bind(life.chrome.storage.local);
  life.chrome.storage.local.get = async keys => {
    if (keys === DOWNLOAD_NAMES_KEY || (Array.isArray(keys) && keys.includes(DOWNLOAD_NAMES_KEY))) storageGets++;
    return origGet(keys);
  };
  await life.worker.started;
  const getsAfterStart = storageGets;

  // 1. Default off: both meaningful and opaque filenames return false synchronously with 0 storage/daemon calls.
  for (const filename of ['quarterly-report.pdf', 'download.pdf', 'IMG_4821.jpg']) {
    let calledSync = false;
    let value: unknown = 'unset';
    const [ret] = life.events.onDeterminingFilename.fire({id: 1, filename, url: 'https://files.example/a'}, s => {
      calledSync = true;
      value = s;
    });
    assert.equal(ret, false, `${filename} fast-paths when smart naming is off`);
    assert.equal(calledSync, true);
    assert.equal(value, undefined);
  }
  assert.equal(storageGets, getsAfterStart, 'zero storage.local.get IPCs during downloads when off');
  assert.equal(server.mutations.filter(m => m.path === 'models.downloadNameProposal').length, 0);

  // 2. Live toggle on via chrome.storage.local: ordinary filenames still fast-path synchronously; opaque ones rename.
  await life.chrome.storage.local.set({[DOWNLOAD_NAMES_KEY]: true});
  await settle();
  let ordinarySync = false;
  const [ordinaryRet] = life.events.onDeterminingFilename.fire({id: 2, filename: '250mb-release.tar.gz', url: 'https://files.example/r'}, () => {
    ordinarySync = true;
  });
  assert.deepEqual([ordinaryRet, ordinarySync], [false, true], 'meaningful filename stays synchronous even when smart naming is on');

  const renamed = await new Promise<unknown>(resolve => {
    const [ret] = life.events.onDeterminingFilename.fire({id: 3, filename: 'download.pdf', mime: 'application/pdf', url: 'https://files.example/d'}, resolve);
    assert.equal(ret, true, 'qualifying opaque download runs async smart naming');
  });
  assert.deepEqual(renamed, {filename: 'Invoice November.pdf', conflictAction: 'uniquify'});
  assert.equal(storageGets, getsAfterStart, 'cached switch needs zero storage.local.get IPCs during rename');
  assert.equal(server.mutations.filter(m => m.path === 'models.downloadNameProposal').length, 1);

  // 3. Turning off mid-proposal discards the late suggestion and returns to synchronous fast path.
  const proposal = Promise.withResolvers<unknown>();
  server.state.answerMutation = path => (path === 'models.downloadNameProposal' ? proposal.promise : {});
  const pendingRename = new Promise<unknown>(resolve => {
    const [ret] = life.events.onDeterminingFilename.fire({id: 4, filename: 'file.pdf', url: 'https://files.example/f'}, resolve);
    assert.equal(ret, true);
  });
  await settle();
  await life.chrome.storage.local.set({[DOWNLOAD_NAMES_KEY]: false});
  proposal.resolve({stem: 'Late name'});
  assert.equal(await pendingRename, undefined, 'mid-flight disable keeps the browser filename');

  let backToSync = false;
  const [afterOffRet] = life.events.onDeterminingFilename.fire({id: 5, filename: 'download.pdf'}, () => { backToSync = true; });
  assert.deepEqual([afterOffRet, backToSync], [false, true]);
});

test('terminal tabs retain their shells through reload and worker restart, then close each split with the last tab', async () => {
  const {boot, server} = world();
  const first = boot();
  await first.worker.started;
  const id = crypto.randomUUID();
  const url = OWN_PAGE.origin + '/aux-app.html#/u/7/terminal/' + id;
  const slot = crypto.randomUUID();
  server.state.answerQuery = path => path === 'code.terminalSlots' ? {terminals: [{slot: null}, {slot}]} : undefined;
  first.events.onCreated.fire({id: 1, windowId: 1, pendingUrl: url});
  first.events.onUpdated.fire(1, {url}, {id: 1, windowId: 1, url});
  first.events.onUpdated.fire(1, {status: 'loading'}, {id: 1, windowId: 1, url});
  first.events.onUpdated.fire(2, {url}, {id: 2, windowId: 1, url});
  await settle();
  first.kill();
  const second = boot();
  await second.worker.started;
  second.events.onRemoved.fire(1, {windowId: 1, isWindowClosing: false});
  second.events.onReplaced.fire(3, 2);
  await settle();
  const closed = () => server.mutations.filter(call => call.path === 'code.terminalClose').map(call => call.input);
  assert.deepEqual(closed(), []);
  const away = url.replace(OWN_PAGE.origin, 'https://example.test');
  second.events.onUpdated.fire(3, {url: away}, {id: 3, windowId: 1, url: away});
  second.events.onRemoved.fire(3, {windowId: 1, isWindowClosing: false});
  await settle();
  const input = {accountId: 7, sessionId: '~' + id};
  assert.deepEqual(closed(), [input, {...input, slot}]);
});

test('Side Chat belongs to the tab through a prerender swap and ends on close even with the panel shut', async () => {
  const {panelTabKey} = await import('../platform/panel-state.ts');
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  const chat = {chosen: {sessionId: 'manual'}};
  browser.session[panelTabKey(1)] = chat;
  life.events.onReplaced.fire(2, 1);
  await settle();
  assert.deepEqual(browser.session[panelTabKey(2)], chat);
  assert.equal(browser.session[panelTabKey(1)], undefined);
  life.events.onRemoved.fire(2, {windowId: 1, isWindowClosing: false});
  await settle();
  assert.equal(browser.session[panelTabKey(2)], undefined);
});

test('Audio Brain routes explicit and active tabs and preserves unavailable responses for web senders', async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  const seek = {type: 'audio-brain:seek-tab', seconds: '10', play: false};
  assert.deepEqual(await life.send(seek, PAGE(1)), {ok: false});
  assert.deepEqual(await life.send({type: 'audio-brain:set-mic', enabled: true}, PAGE(1)), {ok: false, enabled: false});
  assert.equal(await life.send({type: 'audio-brain:get-tab-context'}, PAGE(1)), null);
  assert.deepEqual(await life.send(seek, OWN_PAGE), {ok: true});
  assert.deepEqual(await life.send({...seek, tabId: 2}, OWN_PAGE), {ok: true});
  assert.deepEqual(browser.tabMessages.filter(sent => sent.message.type === 'audio-brain:seek'), [1, 2].map(tabId => ({
    tabId, message: {type: 'audio-brain:seek', seconds: 10, play: false},
  })));
});
