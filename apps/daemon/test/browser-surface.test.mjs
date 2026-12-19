import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const LIST = `<!doctype html><html><head><title>Seeds</title></head><body><main><h1>Seeds</h1>
<label for="name">Name</label><input id="name">
<ul><li class="seed">Basil</li><li class="seed">Chard</li><li class="seed">Leek</li></ul>
<div id="from" role="button">Drag me</div><div id="to" role="button">Drop here</div>
<div style="display:none"><button>Hidden button</button></div></main></body></html>`;
// The Mac's native selected session, for the CLI REPL's chat (as repl.test.mjs gives it).
const selectedSessions = {capture(accountId, chatId) {
  return {assertCurrent() {}, get taskDir() { return `${server.home}/task/u/${accountId}/sessions/${chatId}`; }};
}};
const server = await startTestDaemon({start: {selectedSessions}}), browser = standInBrowser({pages: {'https://fixtures.test/seeds': LIST}});
let repl, run;
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-1', windowId: 7,
    // A tab of the person's is attached only by the reference their choice issued, as a chat finds it on their message.
    referenceFor: async targetId => browser.chosen.get(targetId)});
  // Natural input off: the pointer's events are checked exactly.
  repl = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  const opened = await run('page = await openTab("https://fixtures.test/seeds")');
  assert.equal(opened.isError, false, opened.text);
});
after(async () => {
  try {
    await repl?.dispose();
    await server.close();
    assert.ok(server.stages.includes('[Aux shutdown stage] daemon.exit'), JSON.stringify(server.stages.slice(-3)));
  } finally {
    browser.close();
  }
});
const document = () => browser.tabs.get('T1').window.document;

test('a REPL click waits for an explicitly requested result that arrives after the ordinary quiet period', async () => {
  const button = document().createElement('button');
  button.id = 'make-report';
  document().body.append(button);
  let clicks = 0, timer;
  browser.onMouse = params => {
    if (params.type === 'mouseReleased') {
      clicks++;
      timer = setTimeout(() => button.dataset.ready = 'yes', 320);
    }
  };
  try {
    const result = await run('await page.locator("#make-report").click({waitForSelector: "[data-ready=yes]"})');
    assert.equal(result.isError, false, result.text);
    assert.equal(button.dataset.ready, 'yes');
    assert.equal(clicks, 1);
  } finally {
    clearTimeout(timer);
    browser.onMouse = undefined;
    button.remove();
  }
});

test('annotatedScreenshot draws each ref of the latest snapshot in view, then takes the overlay away', async () => {
  const shot = await run('const tree = (await snapshot(page)).tree\nconst bytes = await annotatedScreenshot()\nconsole.log(new TextDecoder().decode(bytes))\nconsole.log(tree)');
  assert.equal(shot.isError, false, shot.text);
  assert.match(shot.text, /^PNG stand-in$/m);
  const refs = [...shot.text.matchAll(/\[ref=(e\d+)\]/g)].map(match => match[1]);
  assert.ok(refs.length >= 3, shot.text);
  assert.deepEqual(browser.shots.at(-1).labels, refs);
  assert.equal(browser.shots.at(-1).params.clip, undefined, 'the viewport, not a region');
  assert.equal(document().querySelector('aux-annotations'), null, 'the overlay stayed on the page');
});

test('on a tab with no snapshot yet, annotatedScreenshot takes one and prints it, so its refs are known', async () => {
  browser.choose(browser.openUserTab('https://fixtures.test/seeds', {active: true, focusedWindow: true}));
  const borrowed = await run('const mine = await attachActiveBrowserTab()\nconsole.log("attached", mine.targetId)\nawait annotatedScreenshot(mine)');
  assert.equal(borrowed.isError, false, borrowed.text);
  assert.match(borrowed.text, /^attached U\d+$/m);
  const printed = [...borrowed.text.matchAll(/\[ref=(e\d+)\]/g)].map(match => match[1]);
  assert.ok(printed.length >= 3, borrowed.text);
  assert.deepEqual(browser.shots.at(-1).labels, printed);
});

test('attachActiveBrowserTab borrows the focused window\'s active tab, else the chat\'s window\'s; with none it says what to do', async () => {
  for (const tab of browser.tabs.values()) Object.assign(tab, {active: false, focusedWindow: undefined});
  const other = browser.openUserTab('https://fixtures.test/short.html', {active: true, windowId: 9, focusedWindow: false});
  const here = browser.openUserTab('https://fixtures.test/short.html', {active: true, windowId: 7, focusedWindow: false});
  for (const tab of [other, here]) browser.choose(tab);
  const chosen = await run('console.log((await attachActiveBrowserTab()).targetId)');
  assert.match(chosen.text, new RegExp(`^${here.targetId}$`, 'm'), chosen.text);
  Object.assign(other, {focusedWindow: true});
  assert.match((await run('console.log((await attachActiveBrowserTab()).targetId)')).text, new RegExp(`^${other.targetId}$`, 'm'));
  for (const tab of browser.tabs.values()) tab.active = false;
  const none = await run('await attachActiveBrowserTab()');
  assert.equal(none.isError, true);
  assert.match(none.text, /No active tab to attach: ask the user to bring the tab forward, or choose one with listBrowserTabs\(\) and attachBrowserTab\(id\)\./);
});

test('locator blur, dispatchEvent with the event\'s own kind, and evaluateAll over CSS matches only', async () => {
  const seen = [];
  for (const type of ['click', 'seed-picked', 'keydown']) document().querySelector('#from').addEventListener(type, event => seen.push([event.type, event.constructor.name, event.bubbles, event.detail ?? null]));
  const acted = await run(`await page.getByLabel("Name").focus()
console.log("focused", await page.evaluate(() => document.activeElement.id))
await page.getByLabel("Name").blur()
console.log("after blur", await page.evaluate(() => document.activeElement.tagName))
await page.locator("#from").dispatchEvent("click")
await page.locator("#from").dispatchEvent("seed-picked", {detail: 3})
await page.locator("#from").dispatchEvent("keydown", {key: "a"})
console.log(JSON.stringify(await page.locator("li.seed").evaluateAll((items, mark) => items.map(item => item.textContent + mark), "!")))`);
  assert.equal(acted.isError, false, acted.text);
  assert.match(acted.text, /^focused name\nafter blur BODY$/m);
  assert.deepEqual(seen, [['click', 'MouseEvent', true, 0], ['seed-picked', 'Event', true, null], ['keydown', 'KeyboardEvent', true, 0]]);
  assert.match(acted.text, /^\["Basil!","Chard!","Leek!"\]$/m);
  const role = await run('await page.getByRole("listitem").evaluateAll(items => items.length)');
  assert.equal(role.isError, true);
  assert.match(role.text, /evaluateAll works on CSS selectors only\./);
});

test('dragTo: to the source, pressed, to the target in steps, released; offsets from each top left; trial only checks', async () => {
  const box = selector => document().querySelector(selector).getBoundingClientRect();
  const from = box('#from'), to = box('#to');
  browser.mouse.length = 0;
  const dragged = await run('await page.locator("#from").dragTo(page.locator("#to"), {steps: 2})');
  assert.equal(dragged.isError, false, dragged.text);
  const [sx, sy, tx, ty] = [from.left + from.width / 2, from.top + from.height / 2, to.left + to.width / 2, to.top + to.height / 2];
  assert.deepEqual(browser.mouse, [{type: 'mouseMoved', x: sx, y: sy}, {type: 'mousePressed', x: sx, y: sy, buttons: 1},
    {type: 'mouseMoved', x: (sx + tx) / 2, y: (sy + ty) / 2, buttons: 1}, {type: 'mouseMoved', x: tx, y: ty, buttons: 1}, {type: 'mouseReleased', x: tx, y: ty, buttons: 0}]);
  browser.mouse.length = 0;
  await run('await page.locator("#from").dragTo(page.locator("#to"), {sourcePosition: {x: 1, y: 2}, targetPosition: {x: 5, y: 6}})');
  assert.deepEqual([browser.mouse[0], browser.mouse.at(-1)], [{type: 'mouseMoved', x: from.left + 1, y: from.top + 2}, {type: 'mouseReleased', x: to.left + 5, y: to.top + 6, buttons: 0}]);
  browser.mouse.length = 0;
  await run('await page.locator("#from").dragTo(page.locator("#to"), {trial: true})');
  assert.deepEqual(browser.mouse, []);
  // A target that isn't ready is refused before the button goes down.
  browser.mouse.length = 0;
  const hidden = await run('await page.locator("#from").dragTo(page.locator("main > div > button"), {timeout: 300})');
  assert.equal(hidden.isError, true);
  assert.match(hidden.text, /not visible/);
  assert.deepEqual(browser.mouse.filter(event => event.type === 'mousePressed'), []);
  // A target gone once the button is down: the drag fails, and the button is still let go.
  browser.onMouse = (params, tab) => params.type === 'mousePressed' && tab.window.document.querySelector('#to')?.remove();
  try {
    browser.mouse.length = 0;
    const gone = await run('await page.locator("#from").dragTo(page.locator("#to"), {timeout: 300})');
    assert.equal(gone.isError, true, gone.text);
    assert.deepEqual(browser.mouse.map(event => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    assert.equal(browser.mouse.at(-1).buttons, 0);
  } finally {
    browser.onMouse = undefined;
  }
});

test('mouse.down and mouse.up press where the pointer is, holding the button through a move', async () => {
  browser.mouse.length = 0;
  const moved = await run('await page.mouse.move(40, 50)\nawait page.mouse.down()\nawait page.mouse.move(80, 50, {steps: 2})\nawait page.mouse.up()');
  assert.equal(moved.isError, false, moved.text);
  assert.deepEqual(browser.mouse.map(({type, x, y, buttons}) => [type, x, y, buttons]), [['mouseMoved', 40, 50, undefined], ['mousePressed', 40, 50, 1],
    ['mouseMoved', 60, 50, 1], ['mouseMoved', 80, 50, 1], ['mouseReleased', 80, 50, 0]]);
});

test('the wheel turns where the pointer is; a modifier keyboard.down holds goes with every later key and pointer event until up', async () => {
  browser.mouse.length = 0;
  browser.keys.length = 0;
  browser.keyModifiers.length = 0;
  const done = await run('await page.mouse.move(40, 60)\nawait page.mouse.wheel(0, 120)\nawait page.keyboard.down("Shift")\nawait page.mouse.wheel(0, 30)\nawait page.keyboard.press("A")\nawait page.keyboard.up("Shift")\nawait page.mouse.wheel(0, 10)');
  assert.equal(done.isError, false, done.text);
  assert.deepEqual(browser.mouse.filter(event => event.type === 'mouseWheel'), [{type: 'mouseWheel', x: 40, y: 60}, {type: 'mouseWheel', x: 40, y: 60, modifiers: 8}, {type: 'mouseWheel', x: 40, y: 60}]);
  assert.deepEqual(browser.keys.map((key, index) => `${key}+${browser.keyModifiers[index]}`), ['rawKeyDown:Shift+8', 'keyDown:A+8', 'keyUp:A+8', 'keyUp:Shift+0']);
});

test('page.pdf: lengths in pixels or units, the background printed by default; a path needs the chat\'s file session, as a screenshot\'s does', async () => {
  const printed = await run('console.log(new TextDecoder().decode(await page.pdf({width: "8.5in", height: 1056, margin: {top: "1cm", left: "12.7mm"}, landscape: true})))');
  assert.equal(printed.isError, false, printed.text);
  assert.match(printed.text, /^%PDF stand-in$/m);
  assert.deepEqual(browser.printed.at(-1), {paperWidth: 8.5, paperHeight: 11, marginTop: 1 / 2.54, marginLeft: 0.5, printBackground: true, landscape: true});
  await run('await page.pdf({format: "A4", printBackground: false})');
  assert.deepEqual(browser.printed.at(-1), {paperWidth: 8.27, paperHeight: 11.7, printBackground: false});
  const path = await run('await page.pdf({path: "out.pdf"})');
  assert.equal(path.isError, true);
  assert.match(path.text, /Original selected browser download session is required/);
  assert.match((await run('await page.pdf({width: "3 furlongs"})')).text, /Unknown length "3 furlongs"/);
});

test('a full-page screenshot is the content size held to 16,384 pixels; a path needs the chat\'s file session', async () => {
  const full = await run('await page.screenshot({fullPage: true})');
  assert.equal(full.isError, false, full.text);
  assert.deepEqual(browser.shots.at(-1).params, {format: 'png', captureBeyondViewport: true, clip: {x: 0, y: 0, width: 1200, height: 16_384, scale: 1}});
  const saved = await run('await page.screenshot({path: "shot.png"})');
  assert.equal(saved.isError, true);
  assert.match(saved.text, /Original selected browser download session is required/);
});

test('installPageScript runs once per page and key; a failure forgets the key', async () => {
  const installed = await run(`await installPageScript(page, "count", "globalThis.__installs = (globalThis.__installs ?? 0) + 1")
await Promise.all([installPageScript(page, "count", "globalThis.__installs += 10"), installPageScript(page, "count", "globalThis.__installs += 10")])
await installPageScript(page, "again", () => { globalThis.__installs += 100 })
console.log(await page.evaluate(() => globalThis.__installs))
const failed = await installPageScript(page, "broken", "missing.call()").then(() => "ran", error => error.message)
console.log(failed)
await installPageScript(page, "broken", "globalThis.__installs += 1000")
console.log(await page.evaluate(() => globalThis.__installs))`);
  assert.equal(installed.isError, false, installed.text);
  assert.match(installed.text, /^101\n.*missing is not defined\n1101$/m);
});

test('page.close closes a tab the chat opened and lets go of a borrowed one; both leave the chat\'s tabs', async () => {
  const closed = await run(`const extra = await openTab("https://fixtures.test/short.html")
const id = extra.targetId
await extra.close()
console.log("closed", id, tabs.some(tab => tab.targetId === id))`);
  assert.equal(closed.isError, false, closed.text);
  const id = closed.text.match(/^closed (T\d+) false$/m)?.[1];
  assert.ok(id, closed.text);
  assert.equal(browser.tabs.has(id), false, 'the owned tab is still open');
  const user = browser.openUserTab('https://fixtures.test/short.html');
  browser.choose(user);
  const released = await run(`const lent = await attachBrowserTab("${user.targetId}")\nawait lent.close()\nconsole.log("lent", tabs.some(tab => tab.targetId === "${user.targetId}"))`);
  assert.equal(released.isError, false, released.text);
  assert.match(released.text, /^lent false$/m);
  assert.equal(browser.tabs.has(user.targetId), true, 'a borrowed tab was closed');
});

test('preview(url) asks the chat page to show the address beside the chat, without waiting; with no chat it says so', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {createdAt} = await caller.accounts.get({accountId: 0}), asked = {accountId: 0, accountCreatedAt: createdAt};
  const started = await caller.cli.replStart(asked);
  const shown = await caller.cli.replRun({...asked, id: started.id, code: 'console.log(JSON.stringify(await preview("http://localhost:5173/app")))'});
  assert.match(JSON.stringify(shown), /\{\\"url\\":\\"http:\/\/localhost:5173\/app\\",\\"shown\\":\\"beside the chat\\"\}/);
  const {DatabaseSync} = await import('node:sqlite'), database = new DatabaseSync(`${server.home}/control/u/0/state.db`, {readOnly: true});
  const sessionId = database.prepare('select id from sessions where cwd = ?').get(started.sessionDir).id;
  database.close();
  const {preview} = await caller.code.status({accountId: 0, sessionId});
  assert.equal(preview.url, 'http://localhost:5173/app');
  assert.deepEqual(await caller.code.previewClaim({accountId: 0, sessionId, id: preview.id}), {claimed: true, url: 'http://localhost:5173/app'});
  const refused = await caller.cli.replRun({...asked, id: started.id, code: 'await preview("file:///etc/hosts")'});
  assert.match(JSON.stringify(refused), /preview\(\) opens an http or https address\./);
  const none = await run('await preview("http://localhost:5173")');
  assert.equal(none.isError, true);
  assert.match(none.text, /preview\(\) needs a chat/);
});

test('a call of what a host object lacks names it, the object and what it has; a feature check still reads undefined; other errors keep their words', async () => {
  const missing = await run('await page.locator("li.seed").innerTexts()');
  assert.equal(missing.isError, true);
  assert.match(missing.text, /^Error: TypeError: innerTexts is not a function: Locator has no "innerTexts"\. It has: all, allInnerTexts, allTextContents, blur, .*, waitFor\.$/m);
  assert.match((await run('await page\n  .keyboard\n  .typeText("x")')).text, /^Error: TypeError: typeText is not a function: Keyboard has no "typeText"\. It has: down, insertText, press, type, up\.$/m);
  assert.match((await run('await network.begin()')).text, /^Error: TypeError: begin is not a function: This object has no "begin"\. It has: \w+(, \w+)*\.$/m);
  assert.match((await run('page.keyboard()')).text, /^Error: TypeError: Keyboard is not a function\. It has: down, /m);
  // Caught and printed, it reads the same, with where it was thrown.
  const caught = await run('try { await page.locator("li").innerTexts() } catch (error) { console.log(error) }');
  assert.equal(caught.isError, false);
  assert.match(caught.text, /^TypeError: innerTexts is not a function: Locator has no "innerTexts"\. .*\n {4}at /);
  // The read itself is undefined, so a check for a method works; an error that is not such a call is QuickJS's own.
  const checked = await run('console.log(typeof page.locator("li").innerTexts, page.nothing ? "yes" : "no", "nothing" in page)\nif (!page.nothing) { const plain = {}; plain.go() }');
  assert.deepEqual(checked.text.split('\n').slice(0, 2), ['Error: TypeError: not a function', 'undefined no false']);
  assert.equal((await run('nowhere()')).text.split('\n')[0], 'Error: ReferenceError: \'nowhere\' is not defined');
});

test('allInnerTexts and allTextContents read every match at once; a locator\'s getByRole, getByText and getByLabel look inside it', async () => {
  const read = await run(`const seeds = page.locator("li.seed")
console.log(JSON.stringify([await seeds.allInnerTexts(), await seeds.allTextContents(), await page.locator(".none").allTextContents()]))
console.log(JSON.stringify(await page.locator("ul").getByRole("listitem").allTextContents()), await page.locator("main").getByText("Chard").count(), await page.locator("main").getByLabel("Name").count(), await page.locator("ul").getByLabel("Name").count())`);
  assert.equal(read.isError, false, read.text);
  assert.deepEqual(read.text.split('\n').slice(0, 2), ['[["Basil","Chard","Leek"],["Basil","Chard","Leek"],[]]', '["Basil","Chard","Leek"] 1 1 0']);
});

test('a RegExp from a step reaches every entry point the prompt names as the RegExp it is', async () => {
  const read = await run(`const found = (await snapshot(page, {find: /^- listitem "ch/i, context: 0})).tree
console.log(found.includes('Chard'), found.includes('Leek'))
const text = await readPage(page, {find: /Le+k/})
console.log(text.includes('Leek'), text.includes('Basil'))
console.log(await page.getByRole('listitem', {name: /^Ch/}).count(), await page.getByRole('listitem', {name: /[ck]$/i}).count(), await page.getByRole('listitem', {name: /^Nothing/}).count())
console.log(await page.getByText(/^Ch.rd$/).count(), await page.getByLabel(/^Na/).count(), await page.locator('main').getByText(/^Le/).count())
console.log(await page.locator('li.seed').filter({hasText: /^[BL]/}).count(), await page.mainFrame().locator('li', {hasText: /ar/}).count())
await page.waitForURL(/test.seeds$/, {timeout: 1000})
console.log('waited')`);
  assert.equal(read.isError, false, read.text);
  assert.deepEqual(read.text.split('\n').slice(0, 6), ['true false', 'true false', '1 1 0', '1 1 1', '2 1', 'waited']);
  // A RegExp the page never matches still times out as a string does.
  const late = await run('await page.waitForURL(/elsewhere/, {timeout: 300})');
  assert.match(late.text, /^Error: The address \/elsewhere\/ did not come within 300 ms\.$/m);
});

test('a popup the page opens is the chat\'s own tab at once, named once by the next report; the sixth tab one step opens warns', async () => {
  const popup = browser.openPopup(browser.tabs.get('T1'), 'https://fixtures.test/seeds');
  // Another page's popup (not the chat's) is left alone.
  const stranger = browser.openUserTab('https://fixtures.test/seeds');
  browser.emit(browser.tabs.get('T1'), 'Target.targetCreated', {targetInfo: {targetId: stranger.targetId, type: 'page', url: stranger.url, openerId: 'U-elsewhere'}}, null);
  for (let wait = 0; !repl.state().tabs.some(tab => tab.targetId === popup.targetId) && wait < 100; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(repl.state().tabs.filter(tab => tab.targetId === popup.targetId || tab.targetId === stranger.targetId), [{targetId: popup.targetId, url: popup.url, owned: true}]);
  const next = await run('console.log("next")');
  assert.match(next.text, new RegExp(`^\\[Aux\\] Opened tab: https://fixtures\\.test/seeds \\(targetId ${popup.targetId}\\)$`, 'm'));
  assert.doesNotMatch((await run('console.log("again")')).text, /Opened tab/, 'named once');
  const many = await run('globalThis.opened = []\nfor (let at = 0; at < 6; at++) opened.push(await openTab())');
  assert.match(many.text, /^\[Aux\] This step opened 6 tabs\. Close the ones you no longer need with closeTab\(page\)\.$/m);
  await run(`for (const one of opened) await closeTab(one)\nawait closeTab(getTabByTargetId("${popup.targetId}"))`);
  browser.tabs.delete(stranger.targetId);
});

test('pressSequentially sends each character as its own key and settles the page once, after the last', async () => {
  browser.keys.length = 0;
  const acts = repl.globals.page.cdp.auxActs, typed = await run('await page.getByLabel("Name").pressSequentially("a +\\nb")');
  assert.equal(typed.isError, false, typed.text);
  assert.equal(repl.globals.page.cdp.auxActs - acts, 1, 'settled once');
  assert.deepEqual(browser.keys, ['keyDown:a', 'keyUp:a', 'keyDown: ', 'keyUp: ', 'keyDown:+', 'keyUp:+', 'keyDown:Enter', 'keyUp:Enter', 'keyDown:b', 'keyUp:b']);
});

test('a ref is its element only while that is the control the model read: a switch its own click renames is checked, and its old ref is then refused', async () => {
  browser.pages['https://fixtures.test/alerts'] = '<!doctype html><html><head><title>Alerts</title></head><body><main><div role="switch" tabindex="0" aria-checked="false">Off</div></main></body></html>';
  browser.onMouse = (params, tab) => {
    const toggle = tab.window.document.querySelector('[role=switch]');
    if (params.type !== 'mouseReleased' || !toggle) return;
    toggle.setAttribute('aria-checked', 'true');
    toggle.textContent = 'On';
  };
  try {
    const checked = await run(`const alerts = await openTab("https://fixtures.test/alerts")
const toggle = (await snapshot(alerts)).tree.match(/switch "Off" \\[ref=(e\\d+)\\]/)[1]
await alerts.locator(toggle).check()
console.log("checked", await alerts.locator("[role=switch]").isChecked())`);
    assert.equal(checked.isError, false, checked.text);
    assert.match(checked.text, /^checked true$/m);
    const stale = await run('await alerts.locator(toggle).isChecked()');
    assert.equal(stale.isError, true);
    assert.match(stale.text, /Ref "e\d+" no longer identifies an element on this page\. Refresh the snapshot before trying again\./);
  } finally {
    browser.onMouse = undefined;
    await run('await closeTab(alerts)');
  }
});

test('refs with accessible names over 100 chars resolve cleanly, read-only facts do not scroll, and FrameTree.detachChild clears locating', async () => {
  const longName = 'A very long interactive button label that clearly exceeds one hundred characters so slicing to one hundred would break ref resolution every time';
  assert.ok(longName.length > 100);
  browser.pages['https://fixtures.test/long-ref'] = `<!doctype html><html><head><title>Long</title></head><body><main><button id="long">${longName}</button><input id="ed" type="text" value="hi"></main></body></html>`;
  let scrolled = 0;
  const open = await run('const longPage = await openTab("https://fixtures.test/long-ref")');
  assert.equal(open.isError, false, open.text);
  const longTab = [...browser.tabs.values()].find(tab => tab.url === 'https://fixtures.test/long-ref');
  const button = longTab.window.document.getElementById('long');
  const input = longTab.window.document.getElementById('ed');
  for (const el of [button, input]) {
    el.scrollIntoView = () => { scrolled++; };
  }
  try {
    const res = await run(`const tree = (await snapshot(longPage)).tree
const ref = tree.match(/\\[ref=(e\\d+)\\]/)[1]
console.log("enabled", await longPage.locator(ref).isEnabled())
console.log("editable", await longPage.locator("#ed").isEditable())
console.log("box", !!(await longPage.locator(ref).boundingBox()))
await longPage.locator(ref).waitFor({state: "visible", timeout: 500})
console.log("text", await longPage.locator(ref).textContent())`);
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, /^enabled true\neditable true\nbox true$/m);
    assert.ok(res.text.includes(longName), 'ref with >100-char accessible name resolved');
    assert.equal(scrolled, 0, 'read-only isEnabled/isEditable/boundingBox/waitFor/textContent never scrollIntoView');
    await run('await longPage.locator("#long").scrollIntoViewIfNeeded()');
    assert.ok(scrolled >= 1, 'scrollIntoViewIfNeeded still scrolls');
  } finally {
    await run('await closeTab(longPage)');
  }
  const {FrameTree} = await import('../src/browser/frames.ts');
  const tree = new FrameTree();
  tree.reset('root');
  tree.attachChild('root', 'child-1', 'f-child', 'https://a.test/', () => new Promise(() => {}));
  tree.attachChild('child-1', 'grand-1', 'f-grand', 'https://b.test/', () => new Promise(() => {}));
  tree.detachChild('child-1');
  assert.equal(tree.hasSession('child-1'), false);
});

test('annotatedScreenshot uses closed shadow root without <aux-annotations>, default dragTo emits >=3 steps with >5px nudge, and contenteditable fill uses Backspace + insertText', async () => {
  // 1) annotatedScreenshot never injects <aux-annotations> or an open shadow root during capture.
  const tab = browser.tabs.get('T1');
  const realCdp = tab.cdp.bind(tab);
  let sawCustomTag = false, sawOpenShadowOverlay = false;
  tab.cdp = async (method, params, host) => {
    if (method === 'Page.captureScreenshot') {
      sawCustomTag = Boolean(document().querySelector('aux-annotations'));
      const overlays = [...document().documentElement.children].filter(el => el !== document().head && el !== document().body);
      sawOpenShadowOverlay = overlays.some(el => el.shadowRoot !== null);
    }
    return realCdp(method, params, host);
  };
  try {
    const shot = await run('await snapshot(page)\nawait annotatedScreenshot()');
    assert.equal(shot.isError, false, shot.text);
    assert.equal(sawCustomTag, false, 'no <aux-annotations> custom tag in light DOM');
    assert.equal(sawOpenShadowOverlay, false, 'annotation overlay uses closed shadow root');
  } finally {
    tab.cdp = realCdp;
  }

  // 2) Default dragTo (steps omitted) emits >= 3 drag moves including an initial >5px nudge before target.
  browser.pages['https://fixtures.test/drag-default'] = '<!doctype html><html><head><title>Drag</title></head><body><div id="from" role="button">From</div><div id="to" role="button">To</div></body></html>';
  const openDrag = await run('const dragPage = await openTab("https://fixtures.test/drag-default")');
  assert.equal(openDrag.isError, false, openDrag.text);
  try {
    browser.mouse.length = 0;
    const defaultDrag = await run('await dragPage.locator("#from").dragTo(dragPage.locator("#to"))');
    assert.equal(defaultDrag.isError, false, defaultDrag.text);
    const dragMoves = browser.mouse.filter(ev => ev.type === 'mouseMoved' && ev.buttons === 1);
    assert.ok(dragMoves.length >= 4, `expected initial nudge + 3 drag steps, got ${dragMoves.length}`);
  } finally {
    await run('await closeTab(dragPage)');
  }

  // 3) contenteditable fill sends Backspace to clear existing text before Input.insertText.
  browser.pages['https://fixtures.test/rich'] = '<!doctype html><html><head><title>Rich</title></head><body><div id="editor" contenteditable="true" role="textbox" aria-label="Body">Old text</div></body></html>';
  const openRich = await run('const rich = await openTab("https://fixtures.test/rich")');
  assert.equal(openRich.isError, false, openRich.text);
  try {
    browser.keys.length = 0;
    const filled = await run('await rich.locator("#editor").fill("Fresh text")\nconsole.log(await rich.locator("#editor").textContent())');
    assert.equal(filled.isError, false, filled.text);
    assert.match(filled.text, /^Fresh text$/m);
    assert.ok(browser.keys.includes('keyDown:Backspace'), `expected Backspace on contenteditable clear, got ${JSON.stringify(browser.keys)}`);
  } finally {
    await run('await closeTab(rich)');
  }
});
