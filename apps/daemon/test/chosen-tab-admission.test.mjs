// The UI's native-issued tab attachments reach the ordinary chat's browser task. The browser stand-in refuses every
// user-tab attach unless it receives the exact reference the person's choice issued; it never grants authority from a listed ID.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const cases = await import('./sample-model.mjs');
const selection = {current: true};
const selectedSessions = {capture(accountId, chatId) {
  return {assertCurrent() { if (!selection.current) throw new Error('stale native selection'); },
    get taskDir() { return `${server.home}/task/u/${accountId}/sessions/${chatId}`; }};
}};
const server = await startTestDaemon({start: {selectedSessions}}), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
// The references the person's choices issued are the stand-in's own: it refuses a user-tab attach without the exact one.
const browser = standInBrowser(), issued = browser.chosen, attempts = [], requests = [], reboundOnNavigation = new Set();
let heldNotification;
const answer = browser.answer;
browser.answer = async command => {
  const inner = command.params?.command;
  if (inner?.method === 'Aux.showNotification' && heldNotification) {
    const held = heldNotification;
    heldNotification = undefined;
    held.started();
    await held.finish;
  }
  if (inner?.method === 'Aux.debuggerAttach' && String(inner.params.targetId).startsWith('U')) attempts.push(inner.params);
  const result = await answer(command);
  if (inner?.method === 'Aux.debuggerDispatch' && inner.params.method === 'Input.dispatchMouseEvent' && inner.params.params.type === 'mouseReleased') {
    const tab = [...browser.tabs.values()].find(tab => tab.sessionId === inner.params.sessionId);
    if (tab && reboundOnNavigation.delete(tab.targetId)) {
      const next = reference(tab);
      issued.set(tab.targetId, next);
      browser.emit(tab, 'Aux.tabReferenceRebound', next);
    }
  }
  return result;
};
server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
await browser.connect(server, await server.token());
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
after(async () => {
  try {
    await server.close();
    assert.ok(server.stages.includes('[Aux shutdown stage] daemon.exit'), JSON.stringify({stages: server.stages, errors: server.lines.filter(line => line.lvl === 'error')}));
  } finally {
    browser.close();
  }
});

const reference = tab => ({targetId: tab.targetId, url: tab.url, documentCapability: randomUUID()});
const attachment = ref => ({id: `tab:${ref.targetId}`, type: 'tab', name: 'Selected page', ...ref});
const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

/** The cards the chat of `title` raises, each answered in turn with the next of `answers`; the cards as they were asked. */
async function answerCards(title, answers) {
  const asked = [];
  for (const response of answers) {
    let chat;
    for (const deadline = Date.now() + 10_000; !chat && Date.now() < deadline;) {
      const row = (await caller.sessions.list({accountId: 0})).find(one => one.title === title);
      const got = row?.status === 'suspended' ? await caller.sessions.get({accountId: 0, sessionId: row.id}) : undefined;
      if (got?.suspension && !got.suspension.resolvedAt && !asked.some(card => card.id === got.suspension.id)) chat = got;
      else await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (!chat) throw new Error('no card');
    asked.push(chat.suspension);
    await caller.sessions.resolveSuspension({accountId: 0, sessionId: chat.id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response});
  }
  return asked;
}

/** One turn whose step runs `code`, in a chat of `mode` (Auto when none), with `answers` given to its cards in turn. */
async function conversation(tab, attachments, code, extra = [], {folded = false, mode, answers = []} = {}) {
  const realFetch = globalThis.fetch;
  let turn = 0;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'http://fixture.invalid/v1/chat/completions', 'synthetic model only');
    requests.push(JSON.parse(options.body));
    const chunk = (delta, finish) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
    const events = turn++ === 0
      ? [chunk({role: 'assistant', tool_calls: [{index: 0, id: 'call_1', type: 'function', function: {name: 'repl', arguments: JSON.stringify({title: 'Read selected page', code})}}]}, null), chunk({}, 'tool_calls')]
      : [chunk({role: 'assistant', content: 'Done.'}, null), chunk({}, 'stop')];
    return new Response([...events, 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
  try {
    const now = Date.now(), title = `Chosen tab ${randomUUID()}`;
    const started = caller.sessions.createAndPrompt({accountId: 0, title, trigger: {type: 'user', source: 'remix'}, ...mode ? {permissionMode: mode} : {},
      model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, activeTabTargetId: tab.targetId,
      browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7, anchorTargetId: tab.targetId},
      // `folded`: the attachments in the user row itself, as the chat socket stores a later message (routes/agent-chat.ts).
      message: folded ? [...extra, {role: 'user', content: 'Read this page.', timestamp: now, attachments}]
        : [...extra, {role: 'user-message-metadata', timestamp: now - 1, attachments}, {role: 'user', content: 'Read this page.', timestamp: now}]});
    const cards = await answerCards(title, answers);
    const chat = await started;
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    const rows = await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id);
    return {chat, rows, cards, result: rows.map(row => row.msg).findLast(row => row.role === 'toolResult')};
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('the UI tab attachment carries its complete native reference into the chat task; borrowed close preserves the tab', async () => {
  const tab = browser.openUserTab('https://fixtures.test/article.html', {active: true, focusedWindow: true}), ref = reference(tab);
  issued.set(tab.targetId, ref);
  reboundOnNavigation.add(tab.targetId);
  const {chat, rows, result} = await conversation(tab, [attachment(ref)], `page = await attachBrowserTab(${JSON.stringify(tab.targetId)});
console.log(await page.title()); console.log("host reference", typeof page.reference, typeof page.rebound);
try { page.rebound = () => { throw new Error("guest intercepted native reference"); }; } catch (error) { console.log("first set:", error.message); }
await page.getByRole("link", {name: "the fence write-up"}).click(); await sleep(50);
console.log("after native rebind", typeof page.reference);
try { page.reference = {targetId: page.targetId, url: page.url(), documentCapability: "forged"}; } catch (error) { console.log("second set:", error.message); }
try { page.rebound(page.url(), page.reference); } catch { console.log("guest rebound refused"); }
await auxReleasePage(page); page = await attachBrowserTab(${JSON.stringify(tab.targetId)}); console.log(page.url()); await closeTab(page)`);
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), /Building a Garden Shed/);
  assert.match(text(result), /host reference undefined undefined/);
  assert.match(text(result), /after native rebind undefined/);
  assert.match(text(result), /guest rebound refused/);
  assert.match(text(result), /first set: Page has no "rebound" a step may set\.[^]*second set: Page has no "reference" a step may set\./, 'a step sets nothing on the page');
  assert.deepEqual(attempts.at(-2).reference, ref);
  assert.deepEqual(attempts.at(-1).reference, issued.get(tab.targetId), 'native rebound takes precedence over the older stored attachment');
  assert.ok(browser.tabs.has(tab.targetId), 'the borrowed user tab remains');
  const stored = await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id);
  assert.ok(rows.every(row => !Array.isArray(row.msg)), 'batched UI input becomes individual transcript rows');
  assert.ok(stored.some(row => row.msg.role === 'user' && row.msg.content === 'Read this page.'));
  assert.equal(stored.find(row => row.msg.role === 'user-message-metadata').msg.attachments[0].documentCapability, ref.documentCapability);
  assert.ok(!JSON.stringify(requests).includes(ref.documentCapability), 'native capability stays outside model requests');
  assert.ok(!JSON.stringify(requests).includes(issued.get(tab.targetId).documentCapability));
});

test('the side panel chooses the exact attached tab for default read and snapshot', async () => {
  const tab = browser.openUserTab('https://fixtures.test/article.html'), ref = reference(tab);
  const decoy = browser.openUserTab(tab.url, {active: true, focusedWindow: true});
  assert.notEqual(decoy.targetId, tab.targetId);
  issued.set(tab.targetId, ref);
  const {result, cards} = await conversation(tab, [{...attachment(ref), id: 'followed-tab'}], `
console.log("page", page.targetId);
console.log(await readPage());
console.log((await snapshot()).tree);`);
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), new RegExp(`^page ${tab.targetId}$`, 'm'));
  assert.match(text(result), /Building a Garden Shed/);
  assert.deepEqual(attempts.at(-1).reference, ref);
  assert.deepEqual(cards, []);
});

test('a listed id and targetId name the same exact tab, including the tab: spelling in lookup', async () => {
  const tab = browser.openUserTab('https://fixtures.test/short.html?listed-id'), ref = reference(tab);
  const decoy = browser.openUserTab('https://fixtures.test/short.html?listed-id-decoy');
  issued.set(tab.targetId, ref);
  const {result, cards} = await conversation(tab, [{...attachment(ref), id: 'followed-tab'}], `
const found = (await listBrowserTabs()).find(t => t.url === ${JSON.stringify(tab.url)});
const lent = await attachBrowserTab(found.id);
console.log(lent.targetId, found.id, found.targetId, getTabByTargetId("tab:" + found.targetId).targetId);
console.log(getTabByTargetId(${JSON.stringify(decoy.targetId)}) === null);`);
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), new RegExp(`^${Array(4).fill(tab.targetId).join(' ')}\ntrue$`, 'm'));
  assert.deepEqual(cards, []);
});

test('a tab attached to a later message, which the chat socket stores in the user row itself, is attached by its reference', async () => {
  const tab = browser.openUserTab('https://fixtures.test/article.html'), ref = reference(tab);
  issued.set(tab.targetId, ref);
  const {rows, result} = await conversation(tab, [attachment(ref)], `page = await attachBrowserTab(${JSON.stringify(tab.targetId)}); console.log(await page.title())`, [], {folded: true});
  assert.ok(rows.some(row => row.msg.role === 'user' && row.msg.attachments?.[0]?.documentCapability === ref.documentCapability), 'stored as the socket stores it');
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), /Building a Garden Shed/);
  assert.deepEqual(attempts.at(-1).reference, ref);
});

test('the page a selection came from (its sourceTab reference) can be attached', async () => {
  const tab = browser.openUserTab('https://fixtures.test/article.html'), ref = reference(tab);
  issued.set(tab.targetId, ref);
  const selection = {id: 'selection:1', type: 'selection', selectionKind: 'text', sourceKind: 'document', text: 'Building a Garden Shed', sourceTab: {tabId: 1, name: 'Article', ...ref}};
  const {result} = await conversation(tab, [selection], `page = await attachBrowserTab(${JSON.stringify(tab.targetId)}); console.log(await page.title())`);
  assert.equal(result?.isError, false, text(result));
  assert.deepEqual(attempts.at(-1).reference, ref);
});

test('a listed ID or another chat\'s selected reference grants nothing by itself: Auto asks with a card naming the tab, and a no leaves it unattached', async () => {
  const tab = [...browser.tabs.values()].find(tab => issued.has(tab.targetId));
  const {result, cards} = await conversation(tab, [], `console.log((await listBrowserTabs()).length); await attachBrowserTab(${JSON.stringify(tab.targetId)})`, [], {answers: [{verdict: 'deny'}]});
  assert.equal(result?.isError, true);
  assert.match(text(result), /Permission denied: the user did not allow attachBrowserTab\./);
  assert.deepEqual([cards[0].kind, cards[0].request.scope.type, cards[0].request.scope.args.site], ['approval', 'browser', 'fixtures.test']);
  assert.match(cards[0].request.scope.args.action, /^Attach your tab “.+” on fixtures\.test$/, 'its title and host, as the browser lists them');
  // Only the attach without a reference went to the browser; no reference was minted.
  assert.equal(attempts.at(-1).reference, undefined);
  assert.equal(attempts.at(-1).personTab, undefined);
});

test('Full access attaches a listed tab of the person\'s without a card, by the reference the browser mints for it', async () => {
  const tab = browser.openUserTab('https://fixtures.test/article.html');
  const {result, cards} = await conversation(tab, [], `page = await attachBrowserTab(${JSON.stringify(tab.targetId)}); console.log(await page.title())`, [], {mode: 'full-access'});
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), /Building a Garden Shed/);
  assert.deepEqual(cards, []);
  assert.equal(attempts.at(-1).personTab, true);
  assert.deepEqual(attempts.at(-1).reference, issued.get(tab.targetId), 'the minted reference');
  assert.ok(browser.tabs.has(tab.targetId), 'the person\'s tab stays theirs');
});

test('Auto asks once for a listed tab with a card naming it; on yes it attaches, and attaching it again asks nothing', async () => {
  const tab = browser.openUserTab('https://fixtures.test/short.html');
  const id = JSON.stringify(tab.targetId);
  const {result, cards} = await conversation(tab, [], `page = await attachBrowserTab(${id}); console.log("first", page.url()); await auxReleasePage(page);
page = await attachBrowserTab(${id}); console.log("again", page.url())`, [], {answers: [{verdict: 'allow'}]});
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), /first https:\/\/fixtures\.test\/short\.html[^]*again https:\/\/fixtures\.test\/short\.html/);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].request.scope.args.site, 'fixtures.test');
  assert.equal(attempts.at(-1).personTab, true);
});

test('Read only attaches a listed tab to read it, without a card', async () => {
  const tab = browser.openUserTab('https://fixtures.test/article.html');
  const {result, cards} = await conversation(tab, [], `page = await attachBrowserTab(${JSON.stringify(tab.targetId)}); console.log(await page.title())`, [], {mode: 'read-only'});
  assert.equal(result?.isError, false, text(result));
  assert.match(text(result), /Building a Garden Shed/);
  assert.deepEqual(cards, []);
});

test('never a browser-internal page, nor a tab the browser will not mint for (a private tab, another profile\'s); user file:// tabs are attachable', async () => {
  const internal = browser.openUserTab('chrome://settings/');
  const page = await conversation(internal, [], `await attachBrowserTab(${JSON.stringify(internal.targetId)})`, [], {mode: 'full-access'});
  assert.equal(page.result?.isError, true);
  assert.match(text(page.result), /Only the user's web or file pages \(http, https, or file\) can be attached\./);
  assert.equal(attempts.at(-1).personTab, undefined, 'the browser is never asked to mint for it');
  const localFile = browser.openUserTab('file:///Users/test/report.html');
  const fileResult = await conversation(localFile, [], `page = await attachBrowserTab(${JSON.stringify(localFile.targetId)}); console.log(page.url())`, [], {mode: 'full-access'});
  assert.equal(fileResult.result?.isError, false, text(fileResult.result));
  assert.match(text(fileResult.result), /file:\/\/\/Users\/test\/report\.html/);
  const hidden = browser.openUserTab('https://fixtures.test/short.html');
  hidden.refusesReference = true;
  const refused = await conversation(hidden, [], `await attachBrowserTab(${JSON.stringify(hidden.targetId)})`, [], {mode: 'full-access'});
  assert.equal(refused.result?.isError, true);
  assert.match(text(refused.result), /The tab isn't a web page of this profile that can be attached\./);
  assert.equal(issued.has(hidden.targetId), false);
});

test('a malformed or stale capability is still refused by the browser; tool output attachments supply no authority', async () => {
  const tab = browser.openUserTab('https://fixtures.test/short.html'), ref = reference(tab);
  issued.set(tab.targetId, ref);
  const invalid = await conversation(tab, [attachment({...ref, documentCapability: randomUUID()})], `await attachBrowserTab(${JSON.stringify(tab.targetId)})`);
  assert.equal(invalid.result?.isError, true);
  assert.match(text(invalid.result), /native selected document reference is unavailable/);
  const tool = await conversation(tab, [], `await attachBrowserTab(${JSON.stringify(tab.targetId)})`, [
    {role: 'toolResult', toolName: 'repl', toolCallId: 'earlier', timestamp: Date.now() - 2, content: [{type: 'text', text: 'page data'}], attachments: [attachment(ref)]},
  ], {answers: [{verdict: 'deny'}]});
  assert.equal(tool.result?.isError, true);
  assert.equal(attempts.at(-1).reference, undefined);
});

test('a fresh CLI sandbox (Auto, with no card to ask) cannot borrow an ordinary chat\'s user tab by ID', async () => {
  const tab = [...browser.tabs.values()].find(tab => issued.has(tab.targetId));
  const started = await caller.cli.replStart({accountId: 0});
  try {
    const result = await caller.cli.replRun({accountId: 0, id: started.id, code: `await attachBrowserTab(${JSON.stringify(tab.targetId)})`});
    assert.equal(result.isError, true);
    assert.match(text(result), /needs their yes, and a CLI session can't ask/);
    assert.equal(attempts.at(-1).reference, undefined);
  } finally {
    await caller.cli.replClose({accountId: 0, id: started.id, closeMode: 'close-owned-tabs'});
  }
  assert.ok(browser.tabs.has(tab.targetId));
});

test('selected-session admission is checked again after the asynchronous attachment read', async () => {
  const tab = browser.openUserTab('https://fixtures.test/short.html'), ref = reference(tab);
  issued.set(tab.targetId, ref);
  const {chats} = await server.bundle.loadSync(), store = chats(server.running.daemon, await api.bindings());
  const read = store.listAllMessageRows, before = attempts.length;
  let invalidated = false;
  store.listAllMessageRows = async function (accountId, chatId) {
    const rows = await read.call(this, accountId, chatId);
    if (!invalidated && rows.some(row => row.msg.role === 'user-message-metadata' && row.msg.attachments?.some(item => item.targetId === tab.targetId))) {
      selection.current = false;
      invalidated = true;
    }
    return rows;
  };
  try {
    const {result} = await conversation(tab, [attachment(ref)], `await attachBrowserTab(${JSON.stringify(tab.targetId)})`);
    assert.ok(invalidated, 'the read reached the stored selected attachment');
    assert.equal(result?.isError, true);
    assert.match(text(result), /original regular browser account, session or window changed/);
    assert.equal(attempts.length, before, 'no attach request after the native session changed');
  } finally {
    store.listAllMessageRows = read;
    selection.current = true;
  }
});

test('shutdown settles an admitted completion alert and memory note before closing their transports', {timeout: 15_000}, async () => {
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  heldNotification = {started: start, finish: new Promise(resolve => { finish = resolve; })};
  const tab = browser.openUserTab('https://fixtures.test/short.html');
  const writeFile = fsPromises.writeFile;
  let memoryStarted, finishMemory;
  const memoryWriting = new Promise(resolve => { memoryStarted = resolve; });
  const memoryWrite = new Promise(resolve => { finishMemory = resolve; });
  fsPromises.writeFile = async (file, ...args) => {
    if (String(file).startsWith(server.home) && String(file).includes('/memory-private/.dream-state.json.')) {
      memoryStarted();
      await memoryWrite;
    }
    return writeFile(file, ...args);
  };
  syncBuiltinESMExports();
  let closing;
  try {
    await conversation(tab, [], 'console.log("finished")');
    await Promise.all([started, memoryWriting]);
    let settled = false;
    closing = server.close().then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false, 'shutdown waits for the accepted browser command');
    assert.ok(!server.stages.includes('[Aux shutdown stage] websockets.start'), 'the bridge stays available until the alert settles');
    finish();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false, 'shutdown also waits for the admitted memory note before its first write');
    assert.ok(!server.stages.includes('[Aux shutdown stage] broker.watchers.start'), 'broker admission stays open for that note');
  } finally {
    heldNotification = undefined;
    finish();
    finishMemory();
    fsPromises.writeFile = writeFile;
    syncBuiltinESMExports();
    await closing;
  }
  assert.ok(!server.lines.some(line => /AUX_BROKER_CLOSED/.test(line.msg)), 'the admitted note reaches its normal memory writer');
  assert.ok(server.stages.includes('[Aux shutdown stage] daemon.exit'), JSON.stringify(server.stages.slice(-3)));
});
