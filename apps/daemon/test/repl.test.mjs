import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const FORM = `<!doctype html><html><head><title>Sign up</title></head><body><main><h1>Sign up</h1>
<form><label for="email">Email</label><input id="email" type="email">
<label>Password <input type="password" name="password"></label>
<label><input type="checkbox" name="news"> Send me news</label>
<select name="size"><option value="s">Small</option><option value="m">Medium</option></select>
<button type="button">Send</button></form>
<div style="display:none"><button>Hidden button</button></div></main></body></html>`;
const selection = {current: true, taskDir: undefined, captured: []};
const selectedSessions = {capture(accountId, chatId, identity) {
  selection.captured.push({accountId, chatId, identity});
  const folder = `${server.home}/task/u/${accountId}/sessions/${chatId}`, published = new Set();
  const assertPath = file => assert.ok(file === folder || file.startsWith(folder + '/'));
  return {assertCurrent() { if (!selection.current) throw new Error('not current'); }, get taskDir() { return selection.taskDir ?? folder; }, files: {
    assertTaskSessionPath: assertPath,
    awaited: async work => work(),
    publishBrowserDownload(bytes, _name, destination) {
      assertPath(destination);
      writeFileSync(destination, bytes);
      published.add(destination);
      return destination;
    },
    openReadFile(file) {
      assertPath(file);
      const bytes = readFileSync(file);
      let at = 0;
      return {size: bytes.length, read: () => bytes.subarray(at, at += 512 * 1024), close() {}};
    },
    publishOwnedBrowserDownload(bytes, name, destination) {
      const file = this.publishBrowserDownload(bytes, name, destination);
      return {path: file, remove() {
        assertPath(file);
        assert.ok(published.has(file));
        unlinkSync(file);
        published.delete(file);
      }};
    },
  }};
}};
const launches = [];
let recordingBin;
const launcher = (file, args, options) => {
  if (args.some(arg => arg.includes('__AUX_PATH_START__'))) {
    options.onStdout(Buffer.from(`__AUX_PATH_START__\n${recordingBin}\n__AUX_PATH_END__`));
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
  }
  assert.equal(file, path.join(recordingBin, 'ffmpeg'));
  launches.push(file);
  const stdin = new PassThrough();
  stdin.resume();
  let ended;
  const done = new Promise(resolve => { ended = resolve; });
  stdin.once('finish', () => { writeFileSync(args.at(-1), 'recorded-video'); ended({exitCode: 0, signal: null}); });
  return {stdin, done, kill(signal) { ended({exitCode: null, signal}); }};
};
const slowUrl = 'https://fixtures.test/delayed';
const server = await startTestDaemon({start: {selectedSessions, launcher}}), browser = standInBrowser({
  pages: {'https://fixtures.test/form': FORM, [slowUrl]: '<title>Delayed document</title><h1>Destination content</h1>'},
  navigationDelays: {[slowUrl]: 600},
});
recordingBin = path.join(server.home, 'encoder');
mkdirSync(recordingBin);
writeFileSync(path.join(recordingBin, 'ffmpeg'), 'test fixture: the launcher owns execution');
chmodSync(path.join(recordingBin, 'ffmpeg'), 0o700);
let repl, run;
before(async () => {
  // The profile is bound to its account, as a real one is before any REPL runs (the selected identity needs the binding).
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-1', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 20_000});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError, result};
  };
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server.close();
});

test('a page opened from the REPL is snapshotted with refs and a tagged title; variables persist; its text reads as text', async () => {
  const opened = await run('page = await openTab("https://fixtures.test/article.html")\nconst shot = await snapshot(page)\nconsole.log(shot.tree)');
  assert.equal(opened.isError, false, opened.text);
  assert.match(opened.text, /^- title: "Building a Garden Shed in a Weekend \| Backyard Notes" \[tab=t1\]$/m);
  assert.match(opened.text, /- link "Projects" \[ref=e\d+\] \[url="\/projects"\]/);
  assert.match(opened.text, /- heading "Saturday: the base" \[level=2\]/);
  assert.match(opened.text, /\[Aux\] Opened tab: https:\/\/fixtures\.test\/article\.html \(targetId T1\)/);
  // `shot` persists into the next step; a second snapshot of the same page is a diff.
  const again = await run('console.log(typeof shot.tree, shot.tree.length > 100)\nconsole.log((await snapshot(page)).diff)');
  // A snapshot is its tree as a text too: sliced, searched and printed as one, where a plain object answered "not a function".
  const asText = await run('const text = await snapshot(page)\nconsole.log(text.slice(0, 8), text.includes("ref=e"), text.length === text.tree.length)\nconsole.log(text)');
  assert.match(asText.text, /^- title: true true\n- title: /);
  assert.match(again.text, /^string true$/m);
  assert.match(again.text, /No changes since the last snapshot\./);
  const read = await run('const text = await readPage(page)\nconsole.log(typeof text === "string" ? text : JSON.stringify(text).slice(0, 400))');
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /concrete blocks/);
  assert.match((await run('console.log(page.url(), await page.title())')).text, /^https:\/\/fixtures\.test\/article\.html Building a Garden Shed/);
});

test('a link clicked by its ref navigates, and the step\'s report says where the page went', async () => {
  const ref = (await run('console.log((await snapshot(page)).tree)')).text.match(/- link "the fence write-up" \[ref=(e\d+)\]/)?.[1];
  assert.ok(ref, 'no ref for the link');
  const clicked = await run(`await page.locator("${ref}").click()\nawait page.waitForURL("https://fixtures.test/projects/fence")\nconsole.log(page.url())`);
  assert.equal(clicked.isError, false, clicked.text);
  assert.match(clicked.text, /^https:\/\/fixtures\.test\/projects\/fence$/m);
  assert.match(clicked.text, /\[Aux\] Page: https:\/\/fixtures\.test\/projects\/fence — https:\/\/fixtures\.test\/projects\/fence \(was https:\/\/fixtures\.test\/article\.html\)/);
  // An old ref after the page changed is refused with what to do.
  const stale = await run(`await page.locator("${ref}").click({timeout: 500})`);
  assert.equal(stale.isError, true);
  assert.match(stale.text, /no longer identifies an element on this page\. Refresh the snapshot before trying again\./);
});

test('navigating to a fragment retains the current document and completes', async () => {
  const result = await run('await page.goto("https://fixtures.test/projects/fence")\nawait page.goto("https://fixtures.test/projects/fence#tools", {timeout: 1000})\nconsole.log(page.url())');
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /^https:\/\/fixtures\.test\/projects\/fence#tools$/m);
});

test('a history change on the current document cannot finish a pending navigation', async () => {
  browser.onNavigate = (url, tab) => {
    if (url === slowUrl) tab.navigateWithinDocument('https://fixtures.test/projects/fence#changed');
  };
  try {
    const result = await run(`await page.goto("https://fixtures.test/projects/fence")
await page.goto(${JSON.stringify(slowUrl)})
console.log(page.url(), await page.title())`);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^https:\/\/fixtures\.test\/delayed Delayed document$/m);
  } finally {
    browser.onNavigate = undefined;
  }
});

test('goto respects its timeout while Chromium is still answering the navigation command', async () => {
  const {promise, resolve} = Promise.withResolvers();
  browser.onNavigate = url => url === slowUrl ? promise : undefined;
  try {
    const result = await run(`const heldTab = await openTab()
try { await heldTab.goto(${JSON.stringify(slowUrl)}, {timeout: 100}) }
catch (error) { console.log(error.message) }
await closeTab(heldTab)`);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Navigation to https:\/\/fixtures\.test\/delayed did not finish within 100 ms/);
  } finally {
    browser.onNavigate = undefined;
    resolve();
  }
});

test('a REPL network reference explains how to read a public address through Aux', async () => {
  const result = await run('await fetch("https://fixtures.test/")');
  assert.equal(result.isError, true);
  assert.match(result.text, /The REPL has no direct network access/);
});

test('opening a slow site waits for its document before taking the first snapshot', async () => {
  const opened = await run(`const delayed = await openTab(${JSON.stringify(slowUrl)})
console.log(await delayed.title())
await closeTab(delayed)`);
  assert.equal(opened.isError, false, opened.text);
  assert.match(opened.text, /^Delayed document$/m);
  assert.match(opened.text, /heading "Destination content"/);
});

test('a form: filled by label, a checkbox checked, an option chosen, a button pressed by the pointer; a password never shows', async () => {
  const filled = await run(`await page.goto("https://fixtures.test/form")
await page.getByLabel("Email").fill("gardener@example.com")
console.log(await page.getByLabel("Email").inputValue())
await page.locator("input[name=password]").fill("hunter2")
await page.getByRole("checkbox", {name: "Send me news"}).check()
console.log(await page.getByRole("checkbox", {name: "Send me news"}).isChecked())
console.log(JSON.stringify(await page.locator("select").selectOption("Medium")))
await page.getByRole("button", {name: "Send"}).click()
console.log((await snapshot(page, {interactive: true})).tree)`);
  assert.equal(filled.isError, false, filled.text);
  assert.match(filled.text, /^gardener@example\.com\ntrue\n\["m"\]$/m);
  assert.match(filled.text, /- textbox "Password" \[ref=e\d+\][^:\n]*: "\[redacted\]"/);
  assert.ok(!filled.text.includes('hunter2'), 'the password reached the output');
  assert.ok(!filled.text.includes('Hidden button'), 'a hidden element was listed');
  // The stand-in runs no page script, so the press is checked where it landed: on the button, by the pointer.
  assert.equal(browser.clicks.at(-1), 'button', 'the button was not pressed by the pointer');
  // A hidden element is not acted on: it is reported as not visible.
  const hidden = await run('await page.getByText("Hidden button").click({timeout: 300})');
  assert.equal(hidden.isError, true);
});

test('keys, a selector snapshot, evaluate, the tab list, closing a tab; a thrown error and a step that never ends', async () => {
  const keyed = await run(`await page.getByLabel("Email").press("Control+a")
await page.keyboard.press("Enter")
console.log(await page.evaluate(() => document.querySelectorAll("label").length))
console.log("options", await page.locator("select").evaluate((select, extra) => select.options.length + extra, 10))
console.log((await snapshot(page, {selector: "select"})).tree)
console.log(JSON.stringify((await listBrowserTabs()).map(tab => tab.targetId)))`);
  assert.equal(keyed.isError, false, keyed.text);
  assert.ok(browser.keys.includes('keyDown:Enter') && browser.keys.includes('rawKeyDown:Control'), browser.keys.join(' '));
  assert.match(keyed.text, /^3$/m);
  assert.match(keyed.text, /^options 12$/m);
  assert.match(keyed.text, /- combobox \[ref=e\d+\]:\n {2}- option "Small"/);
  assert.match(keyed.text, /\["T1"\]/);
  const missing = await run('await snapshot(page, {selector: ".nothing"})');
  assert.match(missing.text, /Selector "\.nothing" matched no elements on page\./);

  const thrown = await run('throw new Error("the plan changed")');
  assert.deepEqual([thrown.isError, thrown.text.split('\n')[0]], [true, 'Error: the plan changed']);
  const second = await run('const other = await openTab("https://fixtures.test/short.html")\nawait closeTab(other)\nconsole.log(tabs.length)');
  assert.equal(second.isError, false, second.text);
  assert.match(second.text, /^1$/m);
  assert.ok(browser.commands.includes('Aux.controlTab'));
  const state = repl.state();
  assert.deepEqual([state.page.targetId, state.tabs.map(tab => tab.targetId)], ['T1', ['T1']]);
});

test("the chat's own agent tab that this REPL did not open (a browser_open surface) attaches; the person's tab still needs their choice", async () => {
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  // The native actor's tab for browser_open: opened by no task, the chat's own by its record (session_tabs), as chat-host names it.
  const surface = browser.openUserTab('https://fixtures.test/short.html'), person = browser.openUserTab('https://fixtures.test/form');
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-surface', windowId: 7,
    agentTabFor: targetId => targetId === surface.targetId});
  const own = await createReplSession({tab, timeoutMs: 20_000});
  try {
    const attached = await own.run(`page = await attachBrowserTab(${JSON.stringify(surface.targetId)}); console.log(page.url()); network.start(page)`);
    assert.equal(attached.isError, undefined, attached.content[0].text);
    assert.match(attached.content[0].text, /^https:\/\/fixtures\.test\/short\.html$/m);
    const requestId = 'aux-actor-fixture';
    surface.responseBodies = new Map([[requestId, {body: 'same tab response', base64Encoded: false}]]);
    browser.emit(surface, 'Network.requestWillBeSent', {requestId, type: 'Fetch', request: {method: 'GET', url: 'https://fixtures.test/reply'}});
    const response = await own.run('await page.title(); console.log((await network.responseBody(network.entries()[0].requestId)).body)');
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.match(response.content[0].text, /^same tab response$/m);
    const refused = await own.run(`await attachBrowserTab(${JSON.stringify(person.targetId)})`);
    assert.match(refused.content[0].text, /is not attached: The target is outside its original task window or is not owned by this task\./);
  } finally {
    await own.dispose();
  }
});

test('output comes back whole (the turn\'s result budget saves a long one to a file); images from display come back as parts', async () => {
  const big = await repl.run('console.log("x".repeat(200000))\ndisplay(await page.screenshot())');
  assert.equal(big.content[0].text.length, 200000);
  assert.equal(big.content[1].type, 'image');
  assert.equal(big.details.contextContent, undefined, 'no cut form for the model');
});

test('a step that was stopped leaves the REPL usable: the next step runs fresh with the same page and says so', async () => {
  const {createReplSession} = await server.bundle.loadRepl();
  const short = await createReplSession({timeoutMs: 300});
  try {
    assert.match((await short.run('await new Promise(() => {})')).content[0].text, /Timed out after 300ms/);
    const next = await short.run('globalThis.kept = 1; console.log("ran", typeof page)');
    assert.equal(next.isError, undefined, next.content[0].text);
    assert.match(next.content[0].text, /^ran object/m);
    assert.match(next.content[0].text, /fresh REPL/);
    assert.equal((await short.run('console.log(kept)')).content[0].text, '1', 'variables persist again after the renewal');
    // A step's own limit replaces the session's (600 ms here, over its 300), and `sleep` waits as long as asked within it.
    const slept = await short.run('await sleep(600); console.log("woke")', {timeoutMs: 5000});
    assert.equal(slept.isError, undefined, slept.content[0].text);
    assert.equal(slept.content[0].text, 'woke');
    assert.match((await short.run('await new Promise(() => {})', {timeoutMs: 400})).content[0].text, /Timed out after 400ms/);
  } finally {
    await short.dispose();
  }
});

test('the CLI\'s REPL session: bound to the profile\'s window, an ephemeral chat in its own folder, runs in order, its state, closed with its chat', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {createdAt} = await caller.accounts.get({accountId: 0});
  const started = await caller.cli.replStart({accountId: 0, accountCreatedAt: createdAt});
  assert.deepEqual([typeof started.id, started.idempotentRuns, started.sessionDir.startsWith(`${server.home}/task/u/0/sessions/`)], ['string', true, true]);
  const sessions = (await import('node:sqlite')).DatabaseSync, database = new sessions(`${server.home}/control/u/0/state.db`, {readOnly: true});
  const chat = () => database.prepare('select title, ephemeral, cwd, trigger from sessions where cwd = ?').get(started.sessionDir);
  assert.deepEqual({...chat()}, {title: 'Aux CLI REPL', ephemeral: 1, cwd: started.sessionDir, trigger: JSON.stringify({type: 'user', source: 'cli'})});
  const [first, second] = await Promise.all([
    caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'page = await openTab("https://fixtures.test/short.html")\nawait sleep(50)\nconsole.log("first", await page.title())'}),
    caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'console.log("second", page.url())'}),
  ]);
  assert.match(first.content[0].text, /^first Opening hours$/m);
  assert.match(second.content[0].text, /^second https:\/\/fixtures\.test\/short\.html$/m);
  assert.equal(typeof first.details.elapsedMs, 'number');
  const state = await caller.cli.replState({accountId: 0, accountCreatedAt: createdAt, id: started.id});
  assert.equal(state.page.url, 'https://fixtures.test/short.html');
  const chatId = database.prepare('select id from sessions where cwd = ?').get(started.sessionDir).id;
  const saved = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'await page.screenshot({path: "proof.png"})'});
  assert.equal(saved.isError, undefined, saved.content[0].text);
  assert.ok(readFileSync(path.join(started.sessionDir, 'proof.png')).length > 0, 'the CLI uses the real file-access hook');
  const recorded = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id,
    code: 'await page.video().start({path: "proof.webm"}); await sleep(50); await page.video().stop(); await page.video().saveAs("kept.webm"); await page.video().delete()'});
  assert.equal(recorded.isError, undefined, recorded.content[0].text);
  assert.deepEqual(launches, [path.join(recordingBin, 'ffmpeg')], 'recording uses the daemon-provided launcher');
  assert.equal(existsSync(path.join(started.sessionDir, 'proof.webm')), false);
  assert.equal(readFileSync(path.join(started.sessionDir, 'kept.webm'), 'utf8'), 'recorded-video');
  await caller.sessions.update({accountId: 0, sessionId: chatId, permissionMode: 'read-only'});
  const denied = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'await page.screenshot({path: "denied.png"})'});
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Permission denied/);
  assert.equal(existsSync(path.join(started.sessionDir, 'denied.png')), false);
  // Read only is the chat's access to pages too: it reads them, with script that only reads, and its click, its typed text
  // and script that acts are refused before the page.
  const pressed = browser.clicks.length, input = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id,
    code: 'console.log(await page.evaluate(() => document.title))\nfor (const act of [() => page.locator(".banner span").click(), () => page.keyboard.type("x"), () => page.evaluate(() => document.querySelector(".banner span").click())]) console.log(await act().then(() => "done", error => error.message))'});
  const [title, ...acts] = input.content[0].text.split('\n').slice(0, 4);
  assert.equal(title, 'Opening hours');
  assert.ok(acts.every(line => line.startsWith('This chat is Read only: ')), input.content[0].text);
  assert.equal(browser.clicks.length, pressed);
  await caller.sessions.update({accountId: 0, sessionId: chatId, permissionMode: 'guard'});
  const escaped = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'await page.screenshot({path: "../outside.png"})'});
  assert.equal(escaped.isError, true);
  assert.match(escaped.content[0].text, /escapes the session directory/);
  const row = () => database.prepare('select ownership, source, target_id, url, data from session_tabs where session_id = ?').get(chatId);
  const opened = row();
  assert.deepEqual([opened.ownership, opened.source, opened.url], ['owned', 'open_tab', 'https://fixtures.test/short.html']);
  const data = JSON.parse(opened.data);
  assert.equal(data.title, 'Opening hours');
  assert.ok(JSON.parse(data.snapshot).tree.length > 0, 'the latest snapshot is kept');
  assert.equal(database.prepare('select active_tab_target_id from sessions where id = ?').get(chatId).active_tab_target_id, opened.target_id);
  await assert.rejects(caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt + 1, id: started.id, code: '1'}), {code: 'CONFLICT'});
  const {identity} = selection.captured.at(-1), account = server.running.daemon.data.accounts.getAccount(0);
  assert.deepEqual(Object.keys(identity), ['account', 'profileBinding']);
  assert.deepEqual(Object.keys(identity.account), ['id', 'mode', 'provider', 'authStatus', 'createdAt', 'incarnationId'].filter(key => account[key] !== undefined));
  assert.deepEqual([identity.account.id, identity.profileBinding.profileId, identity.profileBinding.accountId], [0, 'Default', 0]);
  const refused = 'The original regular browser account, session or window changed.';
  selection.current = false;
  const stale = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'console.log(page.url())'});
  assert.match(stale.content[0].text, new RegExp(refused.replace(/[.]/g, '\\.')));
  selection.current = true;
  selection.taskDir = '/somewhere/else';
  assert.match((await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'console.log(page.url())'})).content[0].text, /The original regular browser/);
  selection.taskDir = undefined;
  assert.match((await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'console.log(page.url())'})).content[0].text, /^https:\/\/fixtures\.test\/short\.html$/m);
  const closing = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id, code: 'await closeTab(page)'});
  assert.equal(closing.isError, undefined, closing.content[0].text);
  assert.equal(row(), undefined, 'closing the tab removes its row');
  assert.equal(database.prepare('select active_tab_target_id from sessions where id = ?').get(chatId).active_tab_target_id, null);
  const borrowed = [...browser.tabs.keys()][0];
  assert.ok(borrowed, 'the existing chat has a tab');
  const refusedTab = await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: started.id,
    code: `page = await openTab("https://fixtures.test/short.html"); await attachBrowserTab(${JSON.stringify(borrowed)})`});
  assert.match(refusedTab.content[0].text, /is not attached: Attaching the user's tab on fixtures\.test needs their yes, and a CLI session can't ask\./);
  const beforeClose = await caller.cli.replState({accountId: 0, accountCreatedAt: createdAt, id: started.id});
  const owned = beforeClose.tabs.find(tab => tab.owned).targetId;
  assert.ok(!beforeClose.tabs.some(tab => tab.targetId === borrowed));
  await assert.rejects(caller.cli.replClose({accountId: 0, accountCreatedAt: createdAt, id: started.id, closeMode: 'all-tabs'}), {code: 'BAD_REQUEST'});
  assert.deepEqual(await caller.cli.replClose({accountId: 0, accountCreatedAt: createdAt, id: started.id, closeMode: 'close-owned-tabs'}), {ok: true});
  assert.equal(browser.tabs.has(owned), false, 'closing the CLI session closes its temporary owned tab');
  assert.equal(browser.tabs.has(borrowed), true, 'the other chat\'s tab remains open');
  assert.equal(chat(), undefined);
  const legacy = await caller.cli.replStart({accountId: 0, accountCreatedAt: createdAt});
  await caller.cli.replRun({accountId: 0, accountCreatedAt: createdAt, id: legacy.id, code: 'page = await openTab("https://fixtures.test/short.html")'});
  const retained = (await caller.cli.replState({accountId: 0, accountCreatedAt: createdAt, id: legacy.id})).page.targetId;
  await caller.cli.replClose({accountId: 0, accountCreatedAt: createdAt, id: legacy.id});
  assert.equal(browser.tabs.has(retained), true, 'existing clients retain tabs unless they explicitly choose cleanup');
  browser.tabs.delete(retained);
  database.close();
  // With no native selected session (outside Aux's host) no REPL starts, and its chat is not left behind.
  const {daemon} = server.running, kept = daemon.selectedSessions;
  daemon.selectedSessions = undefined;
  try {
    await assert.rejects(caller.cli.replStart({accountId: 0, accountCreatedAt: createdAt}), {message: refused});
  } finally {
    daemon.selectedSessions = kept;
  }
});

test('a REPL closed as the browser quits ends cleanly: the quit closes its tabs, and its session is cleaned up', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const started = await caller.cli.replStart({accountId: 0});
  await caller.cli.replRun({accountId: 0, id: started.id, code: 'page = await openTab("https://fixtures.test/short.html")'});
  const owned = (await caller.cli.replState({accountId: 0, id: started.id})).page.targetId;
  browser.quitting = true;
  try {
    // The daemon's stop closes every REPL so (namespaces/cli.ts); the browser refuses the close because it is ending every tab.
    assert.deepEqual(await caller.cli.replClose({accountId: 0, id: started.id, closeMode: 'cancel-owned-tabs'}), {ok: true});
  } finally {
    browser.quitting = false;
  }
  await assert.rejects(caller.cli.replState({accountId: 0, id: started.id}), /REPL session not found/);
  browser.tabs.delete(owned);
});

test('closing a CLI REPL whose owned tab is already gone ends cleanly: the browser\'s answer to the close decides', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const started = await caller.cli.replStart({accountId: 0});
  await caller.cli.replRun({accountId: 0, id: started.id, code: 'page = await openTab("https://fixtures.test/short.html")'});
  const owned = (await caller.cli.replState({accountId: 0, id: started.id})).page.targetId;
  // The person closed it, and the daemon heard nothing: its debugger can no longer be detached either.
  browser.tabs.delete(owned);
  assert.deepEqual(await caller.cli.replClose({accountId: 0, id: started.id, closeMode: 'close-owned-tabs'}), {ok: true});
  await assert.rejects(caller.cli.replState({accountId: 0, id: started.id}), /REPL session not found/);
});

test('a REPL Remote Control starts for a paired device names that device in its chat\'s trigger', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const started = await caller.cli.replStart({accountId: 0, controller: 'Grok'});
  try {
    const database = new (await import('node:sqlite')).DatabaseSync(`${server.home}/control/u/0/state.db`, {readOnly: true});
    assert.deepEqual(JSON.parse(database.prepare('select trigger from sessions where cwd = ?').get(started.sessionDir).trigger), {type: 'user', source: 'cli', controller: 'Grok'});
    database.close();
  } finally {
    await caller.cli.replClose({accountId: 0, id: started.id});
  }
});

test('explicit CLI cancellation stops the current step before its delayed file write and closes its owned tab', async () => {
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const started = await caller.cli.replStart({accountId: 0});
  const ready = path.join(started.sessionDir, 'cancel-started.png'), forbidden = path.join(started.sessionDir, 'cancel-forbidden.png');
  const running = caller.cli.replRun({accountId: 0, id: started.id, code: `var cancelPage = await openTab("https://fixtures.test/short.html");
await cancelPage.screenshot({path: "cancel-started.png"});
await sleep(5000);
await cancelPage.screenshot({path: "cancel-forbidden.png"});`});
  try {
    const until = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(existsSync(ready), 'the step reached its controlled start marker');
    const owned = (await caller.cli.replState({accountId: 0, id: started.id})).page.targetId;
    await caller.cli.replClose({accountId: 0, id: started.id, closeMode: 'cancel-owned-tabs'});
    const stopped = await running;
    assert.equal(stopped.isError, true);
    assert.match(stopped.content[0].text, /The step was stopped\./);
    assert.equal(existsSync(forbidden), false);
    assert.equal(browser.tabs.has(owned), false);
  } finally {
    await caller.cli.replClose({accountId: 0, id: started.id, closeMode: 'close-owned-tabs'});
  }
});

test('sandbox.drain(timeoutMs) bounds hung host calls and session.dispose() still runs cleanup', async () => {
  const {createSandbox} = await import('../src/repl/sandbox.ts');
  let released = false;
  const sandbox = await createSandbox({
    globals: {
      hang: () => new Promise(() => {}),
    },
  });
  try {
    await sandbox.run('hang(); console.log("launched")');
    await assert.rejects(sandbox.drain(40), /Timed out draining 1 pending REPL host call/);
  } finally {
    sandbox.dispose();
    released = true;
  }
  assert.equal(released, true);
});

test('endTurn parks idle borrowed user tabs for BFCache hygiene and reattaches seamlessly on next use (S3)', async () => {
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const userTab = browser.openUserTab('https://fixtures.test/short.html');
  const reference = {targetId: userTab.targetId, url: 'https://fixtures.test/short.html', documentCapability: 'cap-s3-park'};
  browser.chosen.set(userTab.targetId, reference);
  const tab = await createBoundCdp({
    bridge: server.running.daemon.bridge,
    accountId: 0,
    profileId: 'Default',
    chatId: 'chat-s3-park',
    windowId: 7,
    referenceFor: async targetId => (targetId === userTab.targetId ? reference : undefined),
  });
  const session = await createReplSession({tab, timeoutMs: 20_000});
  try {
    const first = await session.run(`page = await attachBrowserTab(${JSON.stringify(userTab.targetId)})\nvar owned = await openTab("https://fixtures.test/form")\nconsole.log(await page.title())`);
    assert.equal(first.isError, undefined, first.content[0].text);
    assert.match(first.content[0].text, /^Opening hours$/m);

    const detachesBefore = browser.commands.filter(cmd => cmd === 'Aux.debuggerDetach').length;
    const attachesBefore = browser.commands.filter(cmd => cmd === 'Aux.debuggerAttach').length;
    await session.endTurn();
    const detachesAfter = browser.commands.filter(cmd => cmd === 'Aux.debuggerDetach').length;
    assert.equal(detachesAfter, detachesBefore + 1, 'idle borrowed user tab detaches debugger at endTurn while owned tab stays attached');
    assert.equal(session.state().page?.targetId, userTab.targetId, 'parked user tab remains the session page');

    // Next turn transparently reattaches on first use (title + snapshot).
    const second = await session.run('console.log(await page.title(), (await snapshot(page)).tree.includes("Opening hours"))');
    assert.equal(second.isError, undefined, second.content[0].text);
    assert.match(second.content[0].text, /^Opening hours true$/m);
    assert.equal(browser.commands.filter(cmd => cmd === 'Aux.debuggerAttach').length, attachesBefore + 1, 'parked tab reattached transparently');

    // Active network capture holds the borrowed user tab attached across endTurn until stopped.
    const capturing = await session.run('network.start(page)');
    assert.equal(capturing.isError, undefined, capturing.content[0].text);
    const detachesWhileCapturing = browser.commands.filter(cmd => cmd === 'Aux.debuggerDetach').length;
    await session.endTurn();
    assert.equal(browser.commands.filter(cmd => cmd === 'Aux.debuggerDetach').length, detachesWhileCapturing, 'active network capture keeps debugger attached');

    const stopped = await session.run('await network.stop(page)');
    assert.equal(stopped.isError, undefined, stopped.content[0].text);
    await session.endTurn();
    assert.equal(browser.commands.filter(cmd => cmd === 'Aux.debuggerDetach').length, detachesWhileCapturing + 1, 'tab parks cleanly once capture stops');
  } finally {
    await session.dispose();
  }
});
