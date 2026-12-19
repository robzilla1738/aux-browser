import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const PAGE = '<!doctype html><html><head><title>Shop</title></head><body><main><h1>Shop</h1><button id="buy" type="button">Buy</button></main></body></html>';
const browser = standInBrowser({pages: {'http://localhost:5173/': PAGE}}), picks = new Map();
let server, repl;
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-picked', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 20_000, readPick: async id => picks.get(id) ?? null});
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server?.close();
});
const run = async code => {
  const result = await repl.run(code);
  return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
};

test('a picked element is a live locator with its pick and page, and stale once its page navigates', async () => {
  const opened = await run('page = await openTab("http://localhost:5173/")\nconsole.log(page.targetId)');
  assert.equal(opened.isError, false, opened.text);
  const targetId = opened.text.split('\n')[0], tab = browser.tabs.get(targetId), button = tab.window.document.getElementById('buy');
  const {frameTree} = await tab.cdp('Page.getFrameTree', {});
  picks.set('pick_1', {id: 'pick_1', targetId, frameId: frameTree.frame.id, loaderId: frameTree.frame.loaderId, backendNodeId: tab.backendNodeIdOf(button), url: 'http://localhost:5173/',
    label: 'button "Buy"', role: 'button', name: 'Buy', comment: 'make this blue'});
  const used = await run('const buy = await picked("pick_1")\nconsole.log(JSON.stringify(buy.pick), buy.page.targetId === page.targetId)\nawait buy.click()\nconsole.log(await buy.textContent())');
  assert.equal(used.isError, false, used.text);
  assert.match(used.text, /"comment":"make this blue"/);
  assert.match(used.text, /true\nBuy/);
  assert.equal(browser.clicks.at(-1), 'button');
  await run('await page.goto("http://localhost:5173/")');
  const stale = await run('await buy.click({timeout: 300})');
  assert.equal(stale.isError, true);
  assert.match(stale.text, /is not on the page any more\. Take a fresh snapshot\./);
  const again = await run('await picked("pick_1")');
  assert.match(again.text, /Ref pick_1 is not on the page any more/, 'a pick from an earlier document is stale from the start');
});

test('no such pick, and a pick whose tab is closed', async () => {
  assert.match((await run('await picked("pick_9")')).text, /No picked element "pick_9"\. Ask the user to pick it again\./);
  picks.set('pick_2', {id: 'pick_2', targetId: 'T-gone', backendNodeId: 1});
  assert.match((await run('await picked("pick_2")')).text, /The tab the element was picked in is closed\. Ask the user to pick it again\./);
});
