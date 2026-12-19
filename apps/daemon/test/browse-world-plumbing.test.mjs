import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const browser = standInBrowser(), attaches = [], released = [];
const answer = browser.answer;
browser.answer = command => {
  if (command.params?.command?.method === 'Aux.debuggerAttach') attaches.push(command.params.command.params);
  return answer(command);
};
let server, world, tab, TabNotAttachedError;
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const loaded = await server.bundle.loadBrowser();
  ({TabNotAttachedError} = loaded);
  tab = await loaded.createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-world', windowId: 7,
    // A tab of the person's is attached only by the reference their choice issued, as a chat finds it on their message.
    referenceFor: async targetId => browser.chosen.get(targetId)});
  world = loaded.createWorld(tab, {releaseIdle: async targetId => void released.push(targetId)});
});
after(async () => {
  await world?.close();
  browser.close();
  await server?.close();
});

test('openTab returns at interactive; a rebound tab takes the new address and capability, sent when it attaches again', async () => {
  const page = await world.openTab('https://fixtures.test/article.html');
  const tab = browser.tabs.get(page.targetId);
  const moved = browser.rebind(tab, 'https://fixtures.test/moved.html');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(page.url(), moved.url);
  assert.equal(await world.releasePage(page.targetId), true);
  assert.ok(page.closed && browser.tabs.has(page.targetId), 'released, never closed');
  // Rebound while let go: attaching again (by the listing's `tab:` id) sends the latest capability.
  const next = browser.rebind(tab, 'https://fixtures.test/next.html');
  await new Promise(resolve => setTimeout(resolve, 50));
  const again = await world.attachBrowserTab(`tab:${page.targetId}`);
  assert.deepEqual([again.targetId, attaches.at(-1).reference], [page.targetId, next]);
  assert.ok(released.includes(page.targetId), 'idle chats were asked to release the tab before attaching');
});

test('releaseAllPages lets every tab go; a tab that will not attach says why', async () => {
  await world.openTab('https://fixtures.test/article.html');
  await world.releaseAllPages();
  assert.equal(world.tabs().length, 0);
  await assert.rejects(world.attachBrowserTab('T-missing'), error => error instanceof TabNotAttachedError && error.message === 'tab T-missing is not attached: The task tab is unavailable.');
});

test('a tab whose debugger attached but whose page would not open is let go at once, so a retry attaches it', async () => {
  const lent = browser.openUserTab('https://fixtures.test/article.html'), send = tab.send.bind(tab), detached = [];
  browser.choose(lent);
  tab.send = async (method, params, ...rest) => {
    if (method === 'Page.getFrameTree') throw new Error('The renderer is gone.');
    if (method === 'Target.detachFromTarget') detached.push(params.sessionId);
    return send(method, params, ...rest);
  };
  try {
    await assert.rejects(world.attachBrowserTab(lent.targetId), {message: `tab ${lent.targetId} is not attached: The renderer is gone.`});
  } finally {
    tab.send = send;
  }
  assert.deepEqual(detached, [lent.sessionId]);
  assert.equal((await world.attachBrowserTab(lent.targetId)).targetId, lent.targetId);
  await world.releasePage(lent.targetId);
});

test('a chat\'s REPL closes a tab its tab list removes (browser-control.md 5): the owned tab is closed, page cleared', async () => {
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-close', windowId: 7});
  const repl = await createReplSession({tab, timeoutMs: 20_000});
  await repl.run('page = await openTab("https://fixtures.test/article.html")');
  const targetId = [...browser.tabs.keys()].at(-1);
  assert.deepEqual([await repl.closeTab(targetId), browser.tabs.has(targetId), repl.state().page], [true, false, null]);
  assert.equal(await repl.closeTab('T-none'), false);
  await repl.dispose();
});

test('a failed page release retains its page and debugger for retry', async () => {
  const page = await world.openTab('https://fixtures.test/article.html'), send = tab.send.bind(tab);
  tab.send = async (method, ...rest) => {
    if (method === 'Target.detachFromTarget') throw new Error('unknown page detach');
    return send(method, ...rest);
  };
  try {
    await assert.rejects(world.releasePage(page.targetId), /unknown page detach/);
    assert.equal(page.closed, false);
    assert.equal(world.getTabByTargetId(page.targetId), page);
  } finally {
    tab.send = send;
  }
  assert.equal(await world.releasePage(page.targetId), true);
  assert.equal(page.closed, true);
});

test('a redirect is its request going on, not a new one: the settle routine counts distinct requests', async () => {
  const page = await world.openTab('https://fixtures.test/article.html'), standIn = browser.tabs.get(page.targetId);
  const requests = page.probes().trackRequests();
  for (const event of [['Network.requestWillBeSent', 'r1'], ['Network.requestWillBeSent', 'r1'], ['Network.requestWillBeSent', 'r2'], ['Network.loadingFinished', 'r1']])
    browser.emit(standIn, event[0], {requestId: event[1]});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([requests.started(), requests.pending()], [2, 1]);
  browser.emit(standIn, 'Network.loadingFailed', {requestId: 'r2'});
  browser.emit(standIn, 'Network.loadingFinished', {requestId: 'r2'});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([requests.started(), requests.pending()], [2, 0]);
  await world.closeTab(page);
});

test('a popup the chat could not take in is closed, and one that will not attach leaves nothing held', async () => {
  const {createWorld} = await server.bundle.loadBrowser();
  const taken = createWorld(tab, {popup: async () => { throw new Error('no site limits for it'); }});
  const opener = await taken.openTab(), standIn = browser.tabs.get(opener.targetId);
  const popup = browser.openPopup(standIn, 'https://fixtures.test/seeds');
  browser.emit(standIn, 'Target.targetCreated', {targetInfo: {targetId: 'T-gone', type: 'page', url: 'https://x.test/', openerId: opener.targetId}}, null);
  await new Promise(resolve => setTimeout(resolve, 100));
  await taken.adopted();
  assert.deepEqual(taken.tabs().map(page => page.targetId), [opener.targetId]);
  assert.equal(browser.tabs.has(popup.targetId), false, 'the popup it could not take in was closed');
  await taken.closeTab(opener);
});

test('the quiet test reads the visible text again once its length is older than a quiet window, so a page that filled in is measured as it is now', async () => {
  const page = await world.openTab('https://fixtures.test/article.html'), {document} = browser.tabs.get(page.targetId).window;
  document.body.textContent = 'x';
  const share = () => page.probes().mutationShare();
  assert.equal(await share(), 0, 'the first sample installs the watch');
  document.body.append(document.createTextNode('y'.repeat(2000)));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.ok(await share() > 0.5, 'most of the page is new');
  document.body.append(document.createTextNode('z'.repeat(5)));
  assert.ok(await share() < 0.01, 'five characters of two thousand: quiet');
  await world.closeTab(page);
});

test('the requests in flight when the debugger let go and came back are not waited on for networkidle', async () => {
  const page = await world.openTab('https://fixtures.test/article.html'), tab = browser.tabs.get(page.targetId);
  browser.emit(tab, 'Network.requestWillBeSent', {requestId: 'R-gone', frameId: tab.root.id, loaderId: 'L-gone', request: {url: 'https://fixtures.test/slow'}});
  // The browser lets the debugger go on a navigation while the tab stays; the page attaches again.
  browser.emit(tab, 'Target.detachedFromTarget', {sessionId: tab.sessionId, targetId: tab.targetId, targetStillPresent: true});
  assert.equal(await page.resume(), true);
  const started = performance.now();
  await page.waitForLoadState('networkidle', {timeout: 5000});
  assert.ok(performance.now() - started < 3000, 'quiet within a moment, not the whole timeout');
  await world.releasePage(page.targetId);
});
