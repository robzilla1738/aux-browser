import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CHANGED, NOT_TOP_PAGE, pendingKey, REMIX_SCRIPT, SITE_SCRIPTS, TABS_STALE} from './remix.ts';
import {EXTENSION_ID, settle} from './testing/fakes.ts';
import {OWN_PAGE, world} from './testing/world.ts';

async function booted() {
  const all = world();
  const life = all.boot();
  await life.worker.started;
  let id = 0;
  /** One command as the daemon sends it; the reply's result, or its error as a thrown message. */
  const run = async (method: string, params: object = {}) => {
    const mine = ++id;
    let reply = (await life.command(mine, method, params)) as {result?: unknown; error?: string} | undefined;
    // A command that waits (for a download, for a page) answers later.
    for (let turn = 0; !reply && turn < 200; turn++) {
      // The clock moves while it waits, so a retrying read (12d.2) can finish.
      await life.clock.advance(5);
      reply = life.socket().sent.find(frame => frame.id === mine && frame.method === undefined);
    }
    if (!reply) throw new Error(`${method} was not answered.`);
    if (reply.error) throw new Error(reply.error);
    return reply.result as Record<string, unknown>;
  };
  return {...all, life, run};
}

test('tabs: listed with their targets; an agent tab is made in the group; the group is cleared except what is kept', async () => {
  const {browser, run} = await booted();
  const listed = (await run('Aux.listTabs')) as {items: Record<string, unknown>[]};
  assert.deepEqual(listed.items[0], {id: 'tab:target-1', targetId: 'target-1', title: 'https://example.com/1', url: 'https://example.com/1', faviconUrl: '', active: true, windowId: 1, focusedWindow: true});
  browser.addTab({id: 8, url: 'chrome://settings'});
  browser.addTab({id: 9, url: 'chrome-extension://otherextensionidotherextensionid/x.html'});
  browser.addTab({id: 10, url: 'https://private.example/', incognito: true});
  assert.equal(((await run('Aux.listTabs')) as {items: unknown[]}).items.length, 2, "the browser's pages, another extension's and the other mode's are left out");
  assert.deepEqual(await run('Aux.listTabs', {accountId: 99}), {items: []}, "another account's");
  for (const id of [8, 9, 10]) browser.tabs.delete(id);

  const made = await run('Aux.createAgentTab', {url: 'https://shop.example/', anchorTargetId: 'target-1'});
  assert.deepEqual(made, {targetId: 'target-3', tabId: 3, windowId: 1});
  const groupId = browser.tabs.get(3)!.groupId!;
  assert.equal(browser.groups.get(groupId)!.title, 'Agent Tabs');
  assert.equal(browser.groups.get(groupId)!.collapsed, true);
  browser.groups.get(groupId)!.collapsed = false;
  assert.deepEqual(await run('Aux.ownsTarget', {targetId: 'target-3'}), {owned: true});
  assert.deepEqual(await run('Aux.ownsTarget', {targetId: 'target-1'}), {owned: true}, 'bare, any tab of this profile');
  assert.deepEqual(await run('Aux.ownsTarget', {targetId: 'target-404'}), {owned: false});
  const grouped = (await run('Aux.listTabs', {groupWindowId: 1})) as {items: {targetId: string; group?: object}[]};
  assert.deepEqual(grouped.items.find(item => item.targetId === 'target-3')!.group, {id: groupId, title: 'Agent Tabs'});
  assert.deepEqual(await run('Aux.ensureTabInAiTabsGroup', {targetId: 'target-2'}), {success: true, groupId, tabId: 2});
  assert.equal(browser.groups.size, 1, 'the same group, not a second');
  assert.equal(browser.groups.get(groupId)!.collapsed, false, 'subsequent tabs respect manual expansion');

  assert.deepEqual(await run('Aux.clearAiTabsGroup', {keepTargetIds: ['target-2']}), {success: true, closedCount: 1});
  assert.deepEqual([...browser.tabs.keys()], [1, 2]);
});

test('the group is cleared without a current window, and with no window at all there is nothing to clear', async () => {
  const {browser, life, run} = await booted();
  await run('Aux.createAgentTab', {url: 'https://shop.example/', anchorTargetId: 'target-1'});
  life.chrome.tabGroups.query = async () => { throw new Error('No current window'); };
  assert.deepEqual(await run('Aux.clearAiTabsGroup', {keepTargetIds: []}), {success: true, closedCount: 1});
  assert.deepEqual([...browser.tabs.keys()], [1, 2]);
  browser.tabs.clear();
  assert.deepEqual(await run('Aux.clearAiTabsGroup', {keepTargetIds: []}), {success: true, closedCount: 0});
});

test('remote tab folders preserve nesting and match the browser tab identity', async () => {
  const {browser, run} = await booted();
  browser.addTab({id: 9, url: 'https://example.com/1'});
  let queries = 0;
  browser.snapshot = request => {
    queries++;
    assert.deepEqual(request, {remoteTabs: true});
    return {
      folders: [{id: 'outer', title: 'Outer'}, {id: 'inner', title: 'Inner', parentId: 'outer'}],
      memberships: [{tabId: 9, folderId: 'inner'}],
    };
  };
  const ordinary = await run('Aux.listTabs') as {folders?: object[]};
  assert.equal(ordinary.folders, undefined);
  assert.equal(queries, 0);
  const remote = await run('Aux.listTabs', {includeFolders: true}) as {
    folders: {id: string; title: string; parentId?: string}[];
    items: {targetId: string; folderId?: string}[];
  };
  assert.deepEqual(remote.folders, [{id: 'outer', title: 'Outer'}, {id: 'inner', title: 'Inner', parentId: 'outer'}]);
  assert.equal(remote.items.find(item => item.targetId === 'target-9')?.folderId, 'inner');
  assert.equal(remote.items.find(item => item.targetId === 'target-1')?.folderId, undefined);

  browser.snapshot = () => {throw new Error('Older native browser');};
  const older = await run('Aux.listTabs', {includeFolders: true}) as {folders?: object[]; items: object[]};
  assert.equal(older.folders, undefined);
  assert.equal(older.items.length, remote.items.length);
});

test("controlTab's open switches to the named tab, else to one already at the address, and only then opens one; close is by target only", async () => {
  const {browser, run} = await booted();
  const opened = await run('Aux.controlTab', {action: 'open', url: 'https://a.example/'});
  assert.deepEqual([opened.created, opened.tabId], [true, 3]);
  browser.tabs.get(3)!.active = false;
  const switched = await run('Aux.controlTab', {action: 'open', url: 'https://b.example/', targetId: 'target-3'});
  assert.deepEqual([switched.created, switched.tabId, browser.tabs.get(3)!.url, browser.tabs.get(3)!.active], [false, 3, 'https://a.example/', true], 'the named tab is made active, never navigated');
  const found = await run('Aux.controlTab', {action: 'open', url: 'https://example.com/2#section'});
  assert.deepEqual([found.created, found.tabId], [false, 2], 'a tab already at the address, compared without its fragment');
  assert.equal(browser.tabs.size, 3);
  // A tab still loading the address counts by its pending address, not as a second tab to open.
  browser.addTab({id: 4, url: '', pendingUrl: 'https://c.example/'});
  assert.deepEqual((await run('Aux.controlTab', {action: 'open', url: 'https://c.example/'})).tabId, 4);
  browser.tabs.delete(4);
  assert.deepEqual(await run('Aux.controlTab', {action: 'close', targetId: 'target-1', skipIfActive: true}), {action: 'close', closed: false, tabId: 1, targetId: 'target-1'});
  assert.deepEqual(await run('Aux.controlTab', {action: 'close', targetId: 'target-2'}), {action: 'close', closed: true, tabId: 2, targetId: 'target-2'});
  assert.deepEqual(await run('Aux.controlTab', {action: 'close', targetId: 'target-99'}), {action: 'close', closed: false, gone: true, targetId: 'target-99'});
  assert.deepEqual(await run('Aux.controlTab', {action: 'close', url: 'https://a.example/'}), {action: 'close', closed: false}, 'not by address');
});

test('the binding window: the last focused normal window, with its active tab as the anchor', async () => {
  const {browser, run} = await booted();
  assert.deepEqual(await run('Aux.resolveBindingWindow'), {status: 'ok', windowId: 1, via: 'last-focused', anchorTargetId: 'target-1', diagnostics: {windowCount: 1, windowCountByType: {normal: 1}, tabCount: 2}});
  browser.tabs.clear();
  assert.equal((await run('Aux.resolveBindingWindow')).status, 'no-normal-window');
});

test('a named Space wins over window focus and a stale window from another Space', async () => {
  const {browser, life, run} = await booted();
  browser.addTab({id: 3, windowId: 2, active: true});
  const spaces = new Map([[1, 'personal'], [2, 'office']]);
  life.chrome.auxBrowserPreferences.commitCommand = async ({windowId}) => ({
    profileId: 'shared', firstSpaceId: 'personal', homeSpaceId: 'personal', spaceId: spaces.get(Number(windowId)),
  });
  const select = () => run('Aux.resolveBindingWindow', {spaceId: 'office', preferredWindowId: 1});
  assert.deepEqual(await select(), {status: 'ok', windowId: 2, spaceId: 'office', via: 'single-window', anchorTargetId: 'target-3',
    diagnostics: {windowCount: 2, windowCountByType: {normal: 2}, tabCount: 3}});
  browser.setFocusedWindow(2);
  spaces.set(1, 'office');
  assert.equal((await select()).windowId, 1, 'keep a valid existing window');
  spaces.set(1, 'personal');
  spaces.set(2, 'personal');
  assert.notEqual((await select()).status, 'ok');
});

test('history, third-party cookies, and the browser calls the daemon may make by name', async () => {
  const {browser, run} = await booted();
  browser.historyUrls.push('https://example.com/a');
  assert.deepEqual(await run('Aux.searchHistory', {query: ' a '}), {items: [{id: '', url: 'https://example.com/a', title: '', faviconUrl: '', visitCount: 0, typedCount: 0, lastVisitTime: 0}]});
  assert.deepEqual(await run('Aux.getThirdPartyCookies'), {value: 'allow', levelOfControl: 'controllable_by_this_extension', isAvailable: true});
  assert.deepEqual(await run('Aux.setThirdPartyCookies', {value: 'block'}), {success: true});
  assert.equal(browser.cookies.allowed, false);
  await assert.rejects(run('Aux.setThirdPartyCookies', {value: 'maybe'}));
  assert.equal(((await run('Aux.callExtensionMV3Api', {method: 'chrome.tabs.query', args: [{}]})) as unknown as unknown[]).length, 2);
  assert.deepEqual(await run('Aux.callExtensionMV3Api', {method: 'chrome.tabs.remove', args: [2]}), {});
  assert.equal(browser.tabs.has(2), false, 'a listed write is allowed');
  await assert.rejects(run('Aux.callExtensionMV3Api', {method: 'chrome.debugger.attach', args: [{tabId: 1}, '1.3']}), {message: 'Chrome extension method is outside the allowed API: chrome.debugger.attach'});
  await assert.rejects(run('Aux.callExtensionMV3Api', {method: 'chrome.runtime.reload'}), /outside the allowed API/);
  await assert.rejects(run('Aux.applePasswords.getPasswords'), /Unsupported command/);
});

test('a download is waited for every 200 ms: the newest with the name, by referrer when one matches; interrupted fails at once; else a timeout', async () => {
  const {browser, life, run} = await booted();
  browser.downloads.push({id: 1, filename: '/Users/x/Downloads/report.pdf', state: 'complete', startTime: new Date(1_000).toISOString()});
  const waiting = run('Aux.waitForDownload', {startedAfterMs: 5_000, expectedFilename: 'report.pdf', referrerUrl: 'https://shop.example/', timeoutMs: 4_000});
  await settle();
  browser.downloads.unshift({id: 2, filename: '/Users/x/Downloads/report.pdf', state: 'complete', startTime: new Date(6_000).toISOString(), referrer: 'https://other.example/'});
  await life.clock.advance(200);
  assert.deepEqual(await waiting, {downloadId: 2, absolutePath: '/Users/x/Downloads/report.pdf'}, 'no download from the referrer: the referrer is ignored');

  browser.downloads.unshift({id: 3, filename: '/Users/x/Downloads/broken.zip', state: 'interrupted', error: 'NETWORK_FAILED', startTime: new Date(8_000).toISOString()});
  await assert.rejects(run('Aux.waitForDownload', {startedAfterMs: 7_500, expectedFilename: 'broken.zip'}), {message: 'Download interrupted: NETWORK_FAILED'});
  const never = assert.rejects(run('Aux.waitForDownload', {startedAfterMs: 9e12, expectedFilename: 'x.csv', timeoutMs: 1_000}), {message: 'Timed out waiting for download: x.csv'});
  await life.clock.advance(1_000);
  await never;
});

test('a simple notification goes to the offscreen page, which is made when it does not answer; a click opens the chat', async () => {
  const {browser, life, run} = await booted();
  const asked: Record<string, unknown>[] = [];
  browser.answerPage = message => {
    asked.push(message);
    return browser.offscreen.length ? (message.type === 'extension-notification:show' ? {notificationId: message.notificationId} : {ok: true}) : undefined;
  };
  const showing = run('Aux.showNotification', {title: 'Done', message: 'The task finished', contextMessage: 'Shopping', clickPath: '/u/7/tasks/c1', sound: 'success'});
  await life.clock.advance(150);
  assert.deepEqual(browser.offscreen, ['notification.html'], 'no page answered, so one is made');
  await life.send({type: 'extension-notification:offscreen-ready'}, OWN_PAGE);
  await life.clock.advance(0);
  assert.match(String((await showing).notificationId), /^[0-9a-f-]{36}$/);
  assert.deepEqual({...asked.at(-1), notificationId: 0}, {type: 'extension-notification:show', notificationId: 0, title: 'Done', body: 'The task finished\nShopping', clickPath: '/u/7/tasks/c1', windowId: undefined, requireInteraction: undefined, silent: undefined, sound: 'success', customSound: undefined});
  assert.deepEqual(await run('Aux.playNotificationSound', {sound: 'notification'}), {ok: true});
  assert.equal(browser.notices.length, 0);
});

test('a sound the notification page hands over is played by the browser, never as web audio; only an Aux page may ask', async () => {
  const {browser, life} = await booted();
  const sound = {mimeType: 'audio/wav', data: 'UklGRg=='};
  const ask = (given: unknown, sender = OWN_PAGE) => life.send({type: 'extension-notification:play-alert-sound', sound: given}, sender);
  const played = () => browser.native.filter(entry => entry.call === 'playAlertSound').map(entry => entry.request);
  assert.deepEqual(await ask(sound), {ok: true});
  assert.deepEqual(played(), [sound]);
  // What the browser refuses is the page's failure to report, not a throw; a malformed sound never reaches the browser.
  assert.deepEqual(await ask({mimeType: 'audio/ogg', data: 'T2dn'}), {ok: false, error: "The system can't play this kind of sound"});
  assert.deepEqual([await ask({mimeType: 'audio/wav'}), await ask('ding')], Array(2).fill({ok: false, error: 'A sound needs its type and its data.'}));
  assert.deepEqual(await ask(sound, {...OWN_PAGE, url: 'https://news.example/', origin: 'https://news.example'}), {ok: false, error: 'Only an Aux page may ask.'});
  assert.equal(played().length, 2);
});

test("a rich notification, and one the page could not show, is the worker's own; its click opens the chat's page and is forgotten", async () => {
  const {browser, life, run} = await booted();
  browser.offscreen.push('notification.html');
  browser.answerPage = () => ({error: 'Notifications are blocked'});
  const {notificationId} = await run('Aux.showNotification', {title: 'Done', message: 'Finished', clickPath: '/u/7/tasks/c1'});
  await run('Aux.showNotification', {title: 'Pick', message: 'Which one?', buttons: [{title: 'A'}]});
  assert.deepEqual(browser.notices.map(notice => [notice.title, notice.iconUrl, notice.buttons?.length]), [['Done', `chrome-extension://${EXTENSION_ID}/icon.png`, undefined], ['Pick', `chrome-extension://${EXTENSION_ID}/icon.png`, 1]]);
  life.events.onNotificationClicked.fire(String(notificationId));
  await settle();
  assert.ok([...browser.tabs.values()].some(tab => tab.url === `chrome-extension://${EXTENSION_ID}/aux-app.html#/u/7/tasks/c1`));
  const tabs = browser.tabs.size;
  life.events.onNotificationClicked.fire(String(notificationId));
  await settle();
  assert.equal(browser.tabs.size, tabs, 'a second click on a forgotten notification opens nothing');
});

// ---- Remix (section 11)

const TOP = (tabId: number) => ({id: EXTENSION_ID, frameId: 0, url: `https://example.com/${tabId}`, tab: {id: tabId, windowId: 1, url: `https://example.com/${tabId}`}});

test('a Remix prompt creates the chat, opens the side panel on it and leaves the pending record', async () => {
  const {browser, server, life} = await booted();
  server.state.answerMutation = path => (path === 'sessions.createAndPrompt' ? {id: 'chat-1'} : {});
  assert.deepEqual(await life.send({type: 'remix:prompt', args: {prompt: 'Summarize this thread', title: 'Thread', attachments: [{type: 'text', text: 'quoted'}]}}, TOP(1)), {ok: true, sessionId: 'chat-1'});
  const {input} = server.mutations.find(call => call.path === 'sessions.createAndPrompt')!;
  const timestamp = life.clock.now();
  assert.deepEqual(input, {
    accountId: 7,
    title: 'Thread',
    trigger: {type: 'user', source: 'remix'},
    runtimeConfig: {finalConfirm: true},
    activeTabTargetId: 'target-1',
    browserBinding: {profileId: 'profile-1', browserMode: 'default', windowId: 1, anchorTargetId: 'target-1'},
    message: [{role: 'user-message-metadata', attachments: [{type: 'text', text: 'quoted'}], timestamp: timestamp - 1}, {role: 'user', content: 'Summarize this thread', timestamp}],
  });
  assert.deepEqual(browser.sidePanels, [{tabId: 1}]);
  assert.equal(browser.local[pendingKey(7, 'target-1')], 'chat-1');
  // Settings' default for actions, which the worker reads from the extension's storage.
  browser.local['aux.last-final-confirm.v2'] = 'false';
  await life.send({type: 'remix:prompt', args: {prompt: 'Again'}}, TOP(1));
  assert.deepEqual((server.mutations.findLast(call => call.path === 'sessions.createAndPrompt')!.input as {runtimeConfig: object}).runtimeConfig, {finalConfirm: false});
});

test('Remix is refused from a frame, from a page the tab has left, with an attached tab, and when the page changes meanwhile', async () => {
  const {browser, server, life} = await booted();
  const refused = async (args: object, sender: object) => ((await life.send({type: 'remix:prompt', args}, sender)) as {error: string}).error;
  assert.equal(await refused({prompt: 'x'}, {...TOP(1), frameId: 3}), NOT_TOP_PAGE);
  assert.equal(await refused({prompt: 'x'}, {...TOP(1), url: 'https://example.com/earlier'}), NOT_TOP_PAGE);
  assert.equal(await refused({prompt: 'x', attachments: [{type: 'tab', targetId: 'target-1'}]}, TOP(1)), TABS_STALE, 'no document to reference');
  assert.equal(await refused({prompt: 'x', attachments: [{type: 'tab', targetId: 'target-1'}]}, {...TOP(1), documentId: 'doc-1'}), 'No click.', "the browser's refusal is the answer");
  server.state.answerMutation = () => {
    browser.tabs.get(1)!.url = 'https://example.com/moved';
    return {id: 'chat-2'};
  };
  assert.equal(await refused({prompt: 'x', openSidepanel: false}, TOP(1)), CHANGED);
  assert.equal(browser.sidePanels.length, 0);
});

test("Remix follows the account's remix setting: written per account, the site scripts while on, the person's own sites as user scripts", async () => {
  const {browser, server, life} = await booted();
  let remix: unknown = {enabled: true, scripts: [{host: 'news.example', source: 'aux.prompt({prompt: "Summarize"});'}, {host: '*.bad.example', source: 'x'}, {host: 'http.example', source: 'y', allFrames: true}]};
  server.state.answerQuery = (path, input) => (path === 'settings.get' && (input as {key: string})?.key === 'remix' ? remix : undefined);
  await life.send({type: 'remix:sync', enabled: true}, OWN_PAGE);
  await life.send({type: 'remix:sync', enabled: true}, OWN_PAGE);
  assert.deepEqual(browser.registeredScripts, SITE_SCRIPTS, 'registered once');
  assert.deepEqual(browser.local['aux.remix.v2:7'], {enabled: true});
  const users = browser.userScripts as {id: string; matches: string[]; world: string; allFrames: boolean; js: {code: string}[]}[];
  assert.deepEqual(users.map(script => [script.id, script.matches, script.world, script.allFrames]), [['aux-remix-user-v2-news.example', ['https://news.example/*'], 'USER_SCRIPT', false], ['aux-remix-user-v2-http.example', ['https://http.example/*'], 'USER_SCRIPT', true]], 'a wildcard host is refused; old ones replaced, not doubled');
  assert.match(users[0]!.js[0]!.code, /^const aux = Object\.freeze\(\{prompt: args => chrome\.runtime\.sendMessage\(\{type: 'remix:prompt', args\}\)\}\);\naux\.prompt/);
  assert.ok(browser.native.some(call => call.call === 'configureWorld'), 'messaging on for user scripts');

  // remix:sync uses the enabled it is given, the setting having just been changed.
  await life.send({type: 'remix:sync', enabled: false}, OWN_PAGE);
  assert.deepEqual([browser.registeredScripts, browser.userScripts], [[], []]);
  assert.deepEqual(browser.local['aux.remix.v2:7'], {enabled: false});

  // A missing setting means on (the default), with no sites of the person's own.
  remix = undefined;
  assert.deepEqual(await life.send({type: 'remix:get-enabled'}, TOP(2)), {ok: true, enabled: true, accountId: 7});
});

test("Remix's site scripts are Aux's (content-scripts.md 8a): Gmail in all frames, Slack in the top one; an older registration is updated; open tabs get the script when Remix turns on", async () => {
  const {browser, server, life} = await booted();
  server.state.answerQuery = (path, input) => (path === 'settings.get' && (input as {key: string})?.key === 'remix' ? {enabled: true} : undefined);
  browser.registeredScripts.splice(0, Infinity, {id: 'aux-remix-gmail-v2', matches: ['https://mail.google.com/*'], js: ['remix.js'], runAt: 'document_idle'});
  browser.addTab({id: 21, url: 'https://mail.google.com/mail/u/0/#inbox'});
  browser.addTab({id: 22, url: 'https://app.slack.com/client/T1/C1'});
  browser.injected.splice(0);
  await life.send({type: 'remix:sync', enabled: true}, OWN_PAGE);
  assert.deepEqual(browser.registeredScripts.map(script => [script.id, script.js, script.allFrames, script.world, script.persistAcrossSessions]), [
    ['aux-remix-gmail-v2', [REMIX_SCRIPT], true, 'ISOLATED', true],
    ['aux-remix-slack-v2', [REMIX_SCRIPT], false, 'ISOLATED', true],
  ]);
  assert.equal(REMIX_SCRIPT, 'aux-content/remix.js');
  assert.deepEqual(browser.injected, [{tabId: 21, files: [REMIX_SCRIPT], allFrames: true}, {tabId: 22, files: [REMIX_SCRIPT]}]);
  browser.injected.splice(0);
  await life.send({type: 'remix:sync', enabled: false}, OWN_PAGE);
  assert.deepEqual([browser.registeredScripts, browser.injected], [[], []], 'off: removed, and nothing injected');
});

test("a person's Remix script may ask for a Remix prompt, and nothing else", async () => {
  const {server, life} = await booted();
  server.state.answerMutation = path => (path === 'sessions.createAndPrompt' ? {id: 'chat-5'} : {});
  const fromScript = (message: object) => new Promise(resolve => {
    if (!life.events.onUserScriptMessage.fire(message, TOP(1), resolve).includes(true)) resolve('unanswered');
  });
  assert.deepEqual(await fromScript({type: 'remix:prompt', args: {prompt: 'Summarize', openSidepanel: false}}), {ok: true, sessionId: 'chat-5'});
  assert.equal(await fromScript({type: 'daemon-auth:sign-challenge', challenge: 'x'}), 'unanswered');
});

test("a region's React components are read in the page's own world, for the sender's top frame only", async () => {
  const {browser, life} = await booted();
  browser.mainWorld = ([selectors]) => ({isReact: true, components: ['Card'], selectors});
  const sender = {id: EXTENSION_ID, frameId: 0, url: 'http://localhost:5173/', tab: {id: 1, windowId: 1, url: 'http://localhost:5173/'}};
  assert.deepEqual(await life.send({type: 'region-code:read', selectors: ['#a', 7, '.b']}, sender), {isReact: true, components: ['Card'], selectors: ['#a', '.b']});
  assert.deepEqual(browser.injected.at(-1), {tabId: 1, files: undefined, world: 'MAIN', args: [['#a', '.b']]});
  assert.deepEqual(await life.send({type: 'region-code:read', selectors: ['#a']}, {...sender, frameId: 2}), {isReact: false, components: []}, 'a sub-frame is not read');
});

test('two first agent tabs opened at once share one group', async () => {
  const {browser, life, run} = await booted();
  // The group lookup answers late, as the browser's can: both opens are in it before either has grouped.
  const query = life.chrome.tabGroups.query;
  life.chrome.tabGroups.query = async filter => {
    const found = await query(filter);
    await new Promise(resolve => setTimeout(resolve, 5));
    return found;
  };
  await Promise.all([run('Aux.createAgentTab', {url: 'https://shop.example/a', anchorTargetId: 'target-1'}), run('Aux.createAgentTab', {url: 'https://shop.example/b', anchorTargetId: 'target-1'})]);
  assert.equal(browser.groups.size, 1);
  assert.equal(browser.tabs.get(3)!.groupId, browser.tabs.get(4)!.groupId);
});

test('listTabs reads each tab group at most once when multiple tabs share a group', async () => {
  const {browser, life, run} = await booted();
  await run('Aux.createAgentTab', {url: 'https://shop.example/a', anchorTargetId: 'target-1'});
  await run('Aux.createAgentTab', {url: 'https://shop.example/b', anchorTargetId: 'target-1'});
  let groupReads = 0;
  const originalGet = life.chrome.tabGroups.get;
  life.chrome.tabGroups.get = async id => {
    groupReads++;
    return originalGet(id);
  };
  const listed = (await run('Aux.listTabs', {groupWindowId: 1})) as {items: {group?: {title: string}}[]};
  assert.equal(listed.items.filter(item => item.group?.title === 'Agent Tabs').length, 2);
  assert.equal(groupReads, 1);
  void browser;
});

test('local AI tools group their tabs into separate labeled folders and reuse each folder within the window', async () => {
  const {browser, run} = await booted();
  const grok1 = (await run('Aux.createAgentTab', {url: 'https://grok.example/1', anchorTargetId: 'target-1', groupTitle: 'Grok Build tabs'})) as {tabId: number; targetId: string};
  const grok2 = (await run('Aux.createAgentTab', {url: 'https://grok.example/2', anchorTargetId: 'target-1', groupTitle: 'Grok Build tabs'})) as {tabId: number; targetId: string};
  const claude1 = (await run('Aux.createAgentTab', {url: 'https://claude.example/1', anchorTargetId: 'target-1', groupTitle: 'Claude Code tabs'})) as {tabId: number; targetId: string};
  const agent1 = (await run('Aux.createAgentTab', {url: 'https://agent.example/1', anchorTargetId: 'target-1'})) as {tabId: number; targetId: string};

  const grokGroupId = browser.tabs.get(grok1.tabId)!.groupId!;
  const claudeGroupId = browser.tabs.get(claude1.tabId)!.groupId!;
  const agentGroupId = browser.tabs.get(agent1.tabId)!.groupId!;
  assert.equal(browser.tabs.get(grok2.tabId)!.groupId, grokGroupId, 'same tool reuses its folder');
  assert.notEqual(grokGroupId, claudeGroupId, 'different tools get separate folders');
  assert.notEqual(grokGroupId, agentGroupId, 'tool folder is distinct from default Agent Tabs');
  assert.equal(browser.groups.get(grokGroupId)?.title, 'Grok Build tabs');
  assert.equal(browser.groups.get(claudeGroupId)?.title, 'Claude Code tabs');
  assert.equal(browser.groups.get(agentGroupId)?.title, 'Agent Tabs');

  // ensureTabInAiTabsGroup respects an explicit groupTitle too.
  const ensured = (await run('Aux.ensureTabInAiTabsGroup', {targetId: 'target-2', groupTitle: 'Claude Code tabs'})) as {groupId: number};
  assert.equal(ensured.groupId, claudeGroupId);

  // Scoped clearAiTabsGroup only closes tabs inside that tool's folder.
  const clearedGrok = (await run('Aux.clearAiTabsGroup', {groupTitle: 'Grok Build tabs', keepTargetIds: [grok1.targetId]})) as {closedCount: number};
  assert.equal(clearedGrok.closedCount, 1);
  assert.ok(browser.tabs.has(grok1.tabId));
  assert.ok(!browser.tabs.has(grok2.tabId));
  assert.ok(browser.tabs.has(claude1.tabId));
  assert.ok(browser.tabs.has(agent1.tabId));

  // Unscoped clearAiTabsGroup sweeps orphaned tabs across Agent Tabs and created tool folders alike.
  const clearedAll = (await run('Aux.clearAiTabsGroup', {keepTargetIds: [agent1.targetId]})) as {closedCount: number};
  assert.equal(clearedAll.closedCount, 3, 'grok1, claude1, and ensured target-2 closed while kept agent1 remains');
  assert.ok(browser.tabs.has(agent1.tabId));
});
