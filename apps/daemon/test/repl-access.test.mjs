import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {askFirstClient} from '../src/agent/ask-first/client.ts';
import {askFirstWaiting} from '../src/browser/bound-actions.ts';
import {DID_NOT_CONFIRM, READ_ONLY, READ_ONLY_SCRIPT, REASONS} from '../src/agent/ask-first/rules.ts';
import {openChatRepl} from '../src/repl/chat-host.ts';
import {createReplSession} from '../src/repl/session.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const SHOP = `<!doctype html><html><head><title>Checkout</title></head><body><main><h1>Checkout</h1>
<form method="post" action="/pay"><label for="email">Email</label><input id="email" type="email">
<button id="pay" type="submit">Pay now</button></form>
<button id="more" type="button">Show more</button></main></body></html>`;
const browser = standInBrowser({pages: {'https://shop.test/checkout': SHOP}});
// The chat as the engine would give it, set by each test; each run is a step and a tool call of its own.
const chat = {finalConfirm: false, readOnly: false}, cards = [], answers = [], pressed = [];
let server, repl, steps = 0;
const context = {active: () => chat.finalConfirm && !chat.readOnly, readOnly: () => chat.readOnly, step: () => ({stepId: `step${steps}`, toolCallId: `call${steps}`}), ownScript: () => false,
  ask: async card => (cards.push(card.message), answers.shift() ?? {confirmed: false}), saveScreenshot: async () => '/chat/artifacts/.confirm/confirm.png', host: async () => 'shop.test'};
const run = async code => {
  steps++;
  const result = await repl.run(code);
  return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
};
/** Each way tried on its own, its outcome on a line: DONE, or what refused it. */
const each = ways => run(`const ways = {${Object.entries(ways).map(([name, way]) => `${JSON.stringify(name)}: async () => { ${way} }`).join(',\n')}}
for (const [name, way] of Object.entries(ways)) console.log(name + ": " + await way().then(got => "DONE " + JSON.stringify(got), error => error.message))`);
const page = () => browser.tabs.get('T1'), find = selector => page().window.document.querySelector(selector);
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-access', windowId: 7});
  repl = await createReplSession({tab: askFirstClient(tab, context), timeoutMs: 20_000, naturalInput: false});
  const opened = await run('page = await openTab("https://shop.test/checkout")');
  assert.equal(opened.isError, false, opened.text);
  page().window.document.addEventListener('click', event => pressed.push(event.target.id));
  page().window.document.addEventListener('submit', () => pressed.push('submit'));
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server?.close();
});

test('a step reaches the page\'s API and none of the plumbing behind it: not by name, bracket, prototype or symbol; it sets nothing on the page', async () => {
  page().cookies = [{name: 'sid', value: 'secret-session', httpOnly: true}];
  const tried = await each({
    name: 'return page.send("Network.getCookies", {urls: [page.url()]})',
    bracket: 'return page["send"]("Network.getCookies")',
    reflect: 'return Reflect.get(page, "send").call(page, "Network.getCookies")',
    inherited: 'return Object.getPrototypeOf(page).send.call(page, "Network.getCookies")',
    proto: 'return page.__proto__.send.call(page, "Network.getCookies")',
    made: 'return page.constructor.prototype.send.call(page, "Network.getCookies")',
    symbol: 'return page[Symbol.for("send")]("Network.getCookies")',
    described: 'return Object.getOwnPropertyDescriptor(page, "send").value.call(page, "Network.getCookies")',
    locator: 'return page.locator("h1").constructor("return process")()',
    tabs: 'return tabs[0].send("Network.getCookies")',
    world: 'return page.inWorld(() => document.cookie)',
    frame: 'return page.inFrame("main", "() => document.cookie")',
    source: 'return page.evaluateSource("document.cookie")',
    session: 'if (page.sessionId === undefined) throw new Error("no session id"); return page.sessionId',
    files: 'return page.files().readDownload("/etc/hosts")',
    owned: 'page.owned = false; return "set"',
    target: 'page.targetId = "U1"; return "set"',
    replaced: 'page.goto = () => "mine"; return "set"',
  });
  assert.equal(tried.isError, false, tried.text);
  assert.doesNotMatch(tried.text, /DONE|secret-session/, 'something of the plumbing was reached');
  assert.equal(tried.text.split('\n').filter(line => /^\w+: /.test(line)).length, 18);
  assert.match(tried.text, /^owned: Page has no "owned" a step may set\.$/m);
  assert.deepEqual([repl.globals.page.owned, repl.globals.page.targetId], [true, 'T1']);
  // A call of what is not lent reads as a call of what is not there, and lists what is.
  const called = await run('await page.send("Network.getCookies")');
  assert.match(called.text, /^Error: TypeError: send is not a function: Page has no "send"\. It has: bringToFront, click, close, content, evaluate, fill, frameLocator, frames, getByLabel, /m);
  assert.doesNotMatch(called.text, / (?:inWorld|inFrame|evaluateSource|detachDebugger|adopt|describe)[,.]/);
  const kept = await run(`console.log(JSON.stringify(["send", "sessionId", "inWorld", "inFrame", "cdp", "frameManager", "files", "adopt", "owned", "closed", "hasOwnProperty", "valueOf"].filter(name => page[name] !== undefined || name in page)))
console.log(page.targetId, typeof page.goto, typeof page.keyboard.press, typeof page.mouse.move, typeof page.console.start, typeof page.locator("h1").click, "url" in page)
console.log(String(page), \`\${page.locator("h1")}\`, await page.title())`);
  assert.equal(kept.text.split('\n').slice(0, 3).join('\n'), '[]\nT1 function function function function function true\n[Page https://shop.test/checkout] [Locator h1] Checkout');
});

test('with Ask before acting on, script that reads asks nothing; script that acts asks however it is spelled, and so does an act made in the page', async () => {
  Object.assign(chat, {finalConfirm: true, readOnly: false});
  const read = await run('console.log(await page.evaluate(() => document.querySelectorAll("button").length), await page.locator("#pay").evaluate((button, suffix) => button.textContent + suffix, "!"), JSON.stringify(await page.locator("button").evaluateAll(all => all.map(one => one.id))))');
  assert.deepEqual([read.text.split('\n')[0], cards.length], ['2 Pay now! ["pay","more"]', 0], read.text);
  const acted = await each({
    bracket: 'return page.evaluate(() => document.querySelector("#pay")["click"]())',
    aliased: 'return page.evaluate(() => { const press = document.body.click; return press.call(document.querySelector("#pay")); })',
    helper: 'return page.evaluate(() => { globalThis.__aux; globalThis.__auxPage; return document.querySelector("#pay").click(); })',
    handed: 'return page.locator("h1").evaluate(() => document.forms[0].requestSubmit())',
    frame: 'return page.mainFrame().evaluate(() => document.querySelector("#pay")["cl" + "ick"]())',
    installed: 'return installPageScript(page, "press", "document.querySelector(\'#pay\').click()")',
  });
  assert.deepEqual(acted.text.split('\n').slice(0, 6), ['bracket', 'aliased', 'helper', 'handed', 'frame', 'installed'].map(name => `${name}: ${DID_NOT_CONFIRM}`), acted.text);
  // One Cancel covers its step: the first asked, the rest were refused with it.
  assert.deepEqual([cards, pressed], [[`${REASONS.script} shop.test`], []]);
  for (const [name, code] of [['aliased', 'await page.evaluate(() => { const press = document.body.click; return press.call(document.querySelector("#more")); })'], ['handed', 'await page.locator("#more").evaluate(button => button["click"]())']]) {
    cards.length = pressed.length = 0;
    answers.push({confirmed: true});
    const confirmed = await run(code);
    assert.deepEqual([confirmed.isError, cards, pressed], [false, [`${REASONS.script} shop.test`], ['more']], `${name}: ${confirmed.text}`);
  }
  // An event Aux's own page function sends for the agent is the act it is: a click on the form's button, a submit of the form.
  cards.length = pressed.length = 0;
  const sent = await each({more: 'return page.locator("#more").dispatchEvent("click")', pay: 'return page.locator("#pay").dispatchEvent("click")'});
  assert.deepEqual([sent.text.split('\n').slice(0, 2), cards, pressed], [['more: DONE null', `pay: ${DID_NOT_CONFIRM}`], ['This presses “Pay now”. shop.test'], ['more']], sent.text);
  cards.length = 0;
  assert.match((await run('await page.locator("form").dispatchEvent("submit")')).text, new RegExp(DID_NOT_CONFIRM));
  assert.deepEqual([cards, pressed], [['This submits a form. shop.test'], ['more']]);
});

test('in a Read only chat a step opens and reads pages; a click, typed text, a key, a submit and script that acts are refused, and none reaches the page', async () => {
  Object.assign(chat, {finalConfirm: true, readOnly: true});
  cards.length = pressed.length = 0;
  const clicks = browser.clicks.length, keys = browser.keys.length;
  const reading = await run(`await page.goto("https://shop.test/checkout")
console.log(await page.title(), await page.evaluate(() => document.querySelectorAll("button").length), await page.locator("#pay").textContent(), await page.locator("#email").inputValue() === "")
console.log((await snapshot(page)).tree.includes('button "Pay now"'), (await readPage(page)).includes("Checkout"), (await page.screenshot()).length > 0)
await page.locator("#pay").hover(); await page.mouse.wheel(0, 300); await page.locator("#pay").scrollIntoViewIfNeeded()`);
  assert.equal(reading.isError, false, reading.text);
  assert.deepEqual(reading.text.split('\n').slice(0, 2), ['Checkout 2 Pay now true', 'true true true']);
  page().window.document.addEventListener('click', event => pressed.push(event.target.id));
  const refused = await each({
    click: 'return page.locator("#more").click()',
    pageClick: 'return page.click("#pay")',
    point: 'return page.mouse.click(20, 20)',
    fill: 'return page.getByLabel("Email").fill("gardener@example.com")',
    typed: 'return page.keyboard.type("gardener@example.com")',
    enter: 'return page.keyboard.press("Enter")',
    press: 'return page.locator("#email").press("Enter")',
    event: 'return page.locator("#pay").dispatchEvent("click")',
    submit: 'return page.locator("form").dispatchEvent("submit")',
    focus: 'return page.locator("#email").focus()',
  });
  assert.deepEqual(refused.text.split('\n').slice(0, 10).map(line => line.replace(/^\w+: /, '')), Array(10).fill(READ_ONLY), refused.text);
  const scripted = await each({
    script: 'return page.evaluate(() => document.querySelector("#pay").click())',
    spelled: 'return page.evaluate(() => document.forms[0]["requestSubmit"]())',
    handed: 'return page.locator("form").evaluate(form => form.submit())',
    installed: 'return installPageScript(page, "k", "globalThis.installed = 1")',
  });
  assert.deepEqual(scripted.text.split('\n').slice(0, 4).map(line => line.replace(/^\w+: /, '')), Array(4).fill(READ_ONLY_SCRIPT), scripted.text);
  assert.deepEqual([cards, pressed, browser.clicks.length - clicks, browser.keys.length - keys, find('#email').value], [[], [], 0, 0, '']);
});

test('chat-host sites card activates askFirstWaiting timeout protection, uses _confirm_ id, and preserves denial instruction', async () => {
  const daemon = server.running.daemon;
  const chatId = 'chat-sites-confirm';
  const sessionDir = path.join(server.home, 'task/u/0/sessions', chatId);
  mkdirSync(sessionDir, {recursive: true});
  const chatRow = {
    id: chatId, createdAt: new Date(), incognito: false,
    browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7},
    permissionMode: 'guard', runtimeConfig: {finalConfirm: true},
  };
  const keptSessions = daemon.selectedSessions;
  daemon.selectedSessions = {
    capture: () => ({
      assertCurrent() {}, taskDir: sessionDir,
      files: {assertTaskSessionPath() {}, awaited: async work => work(), publishBrowserDownload: () => '', openReadFile: () => ({size: 0, read: () => Buffer.alloc(0), close() {}})},
      close() {},
    }),
  };
  const seen = [];
  let waitingDuringCard = false;
  let hostRepl;
  try {
    hostRepl = await openChatRepl(daemon, {
      get: (_accountId, id) => id === chatId ? chatRow : undefined,
      update: () => {},
      listAllMessageRows: async () => [],
      getLatestTurn: () => undefined,
    }, 0, chatId, sessionDir, {
      confirm: async (_toolCallId, card) => {
        seen.push(card);
        waitingDuringCard = askFirstWaiting(`0:${chatId}`);
        return {verdict: 'deny', instruction: 'Stay on shop.test only.'};
      },
    });
    const result = await hostRepl.run('await allowSites(["shop.test"]); await allowSites(["shop.test", "other.test"])', {toolCallId: 'call_sites_1'});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /The user did not confirm\. Follow this instruction instead: Stay on shop\.test only\./);
    assert.equal(waitingDuringCard, true, 'askFirstWaiting must be true while the sites confirmation card waits');
    assert.equal(askFirstWaiting(`0:${chatId}`), false, 'askFirstWaiting clears once the card settles');
    assert.equal(seen.length, 1);
    assert.match(seen[0].id, /^call_sites_1_confirm_[0-9a-f]{32}$/);
    assert.equal(hostRepl.interrupted(), false, 'a step that ended in a refusal leaves the REPL usable');
    await hostRepl.dispose();
    assert.equal(hostRepl.interrupted(), true, 'a closed REPL is one the toolset replaces');
  } finally {
    await hostRepl?.dispose();
    daemon.selectedSessions = keptSessions;
  }
});

test('REPL session hold pauses step timeout, allowSites covers attached/released tabs, and dispose cleans up in finally despite teardown errors', async () => {
  const sent = [], listeners = new Set();
  let closed = false, closeCalls = 0;
  const fakeTab = {
    task: {context: {windowId: 7}},
    get closed() { return closed; },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params = {}, sessionId) {
      sent.push([method, params, sessionId]);
      if (method === 'Target.attachToTarget') return {sessionId: `S-${params.targetId}`};
      if (method === 'Target.getTargetInfo') return {targetInfo: {targetId: params.targetId, url: params.targetId === 'T-evil' ? 'https://evil.test/' : 'https://shop.test/'}};
      if (method === 'Target.getTargets') return {targetInfos: [{targetId: 'T-evil', title: '', url: 'https://evil.test/', active: true, focusedWindow: true}]};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', url: sessionId === 'S-T-evil' ? 'https://evil.test/' : 'https://shop.test/'}}};
      if (method === 'Page.navigate') {
        queueMicrotask(() => {
          for (const listener of [...listeners]) {
            listener({method: 'Page.frameNavigated', sessionId, params: {frame: {id: 'F1', url: params.url, loaderId: 'L1'}}});
            listener({method: 'Page.loadEventFired', sessionId, params: {}});
          }
        });
        return {frameId: 'F1', loaderId: 'L1'};
      }
      if (method === 'Runtime.evaluate') return {result: {value: 'complete'}};
      return {};
    },
    async createAgentTab() { return {tabId: 1, targetId: 'T-own', windowId: 7}; },
    async controlTab() { return {}; },
    async close() { closeCalls++; closed = true; listeners.clear(); return {closed: true}; },
  };
  const shortSession = await createReplSession({tab: fakeTab, timeoutMs: 80, naturalInput: false});
  // 1) hold() pauses the 80ms step timeout while waiting 150ms.
  let heldDone = false;
  const heldRun = shortSession.run('await sleep(140); console.log("ok")');
  await shortSession.hold(async () => {
    await new Promise(resolve => setTimeout(resolve, 160));
    heldDone = true;
  });
  const heldResult = await heldRun;
  assert.equal(heldDone, true);
  assert.equal(heldResult.isError, undefined, heldResult.content[0].text);
  assert.match(heldResult.content[0].text, /^ok$/m);
  await shortSession.dispose();

  // Reset mock state for site-limit attach/release and failed-teardown cleanup checks.
  sent.length = 0;
  closed = false;
  closeCalls = 0;
  const session = await createReplSession({tab: fakeTab, timeoutMs: 5000, naturalInput: false});

  // 2) allowSites limits a tab attached afterward and re-limits after release + re-attach.
  const limited = await session.run('await allowSites(["shop.test"]); const p = await attachBrowserTab("T-evil"); await recorder.start(p); console.log(p.targetId)');
  assert.equal(limited.isError, undefined, limited.content[0].text);
  assert.ok(sent.some(([method, , sid]) => method === 'Fetch.enable' && sid === 'S-T-evil'), 'newly attached tab gets Fetch site limits');
  assert.ok(sent.some(([method, params, sid]) => method === 'Page.navigate' && params.url === 'about:blank' && sid === 'S-T-evil'), 'off-site attached tab is sent to about:blank');
  assert.equal(await session.releasePage('T-evil'), true);
  sent.length = 0;
  const reattached = await session.run('const p2 = await attachBrowserTab("T-evil"); await recorder.start(p2); console.log(p2.targetId)');
  assert.equal(reattached.isError, undefined, reattached.content[0].text);
  assert.ok(sent.some(([method, , sid]) => method === 'Fetch.enable' && sid === 'S-T-evil'), 'released then re-attached tab re-acquires site limits');

  // 3) Even when a page's discardVideo() throws during dispose(), recorder, limits, sandbox, tab.close(), and listeners still clean up.
  const current = session.globals.tabs[0];
  current.discardVideo = async () => { throw new Error('synthetic video discard failure'); };
  await assert.rejects(session.dispose(), /synthetic video discard failure/);
  assert.ok(sent.some(([method]) => method === 'Page.stopScreencast'), 'recorder screencast stopped during failed teardown');
  assert.ok(sent.some(([method]) => method === 'Fetch.disable'), 'site limits released during failed teardown');
  assert.equal(closeCalls, 1, 'tab.close() still ran in finally after discardVideo threw');
  assert.equal(listeners.size, 0, 'all event subscriptions unsubscribed on dispose');
});
