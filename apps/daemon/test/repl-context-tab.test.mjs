import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';
import {denialReason, normaliseApprovalAnswer} from '../src/agent/approvals.ts';
import {Refusal} from '../src/agent/ask-first/rules.ts';

const HOME = '<!doctype html><html><head><title>Account home</title></head><body><main><h1>Account home</h1><p>Billing is under Manage account.</p></main></body></html>';
const FEED = '<!doctype html><html><head><title>Feed — Sentry</title></head><body><main><h1>Feed</h1></main></body></html>';
const CLOUDFLARE = 'https://dash.cloudflare.test/home', SENTRY = 'https://sentry.test/issues/';
const server = await startTestDaemon(), browser = standInBrowser({pages: {[CLOUDFLARE]: HOME, [SENTRY]: FEED}});
let createBoundCdp, createReplSession, latestContextTab, openChatRepl, caller;
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  ({createBoundCdp} = await server.bundle.loadBrowser());
  ({createReplSession} = await server.bundle.loadRepl());
  ({latestContextTab, openChatRepl} = await import('../src/repl/chat-host.ts'));
  const api = await server.running.api();
  caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
});
after(async () => {
  try {
    await server.close();
  } finally {
    browser.close();
  }
});
const textOf = result => ({text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError});
const session = async (chatId, options = {}) => {
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId, windowId: 7,
    referenceFor: async targetId => browser.chosen.get(targetId), ...options.bound});
  const repl = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false, ...options.repl});
  return {repl, run: async (code, runOptions) => textOf(await repl.run(code, runOptions))};
};
/** The person's messages as a host gives them: the newest one's tab, until a session takes it. */
const messages = () => {
  let named;
  return {
    contextTab: () => named,
    say(targetId) {
      const context = {targetId, taken: () => { if (named === context) named = undefined; }};
      named = context;
    },
  };
};
const firstLine = text => text.split('\n')[0];

test('a URL fallback cannot abort the first read of an attached page', async () => {
  const lent = browser.openUserTab(CLOUDFLARE);
  browser.choose(lent);
  const {repl, run} = await session('chat-url-fallback');
  try {
    const read = await run(`
      await attachBrowserTab(${JSON.stringify(lent.targetId)}).catch(() => null);
      console.log(await page.url().catch(() => 'wrong fallback'));
      console.log(await page.title().catch(() => 'wrong title'));
      const txt = await readPage(page).catch(() => '');
      console.log(txt.slice(0, 256));
    `);
    assert.equal(read.isError, false, read.text);
    assert.equal(firstLine(read.text), CLOUDFLARE);
    assert.match(read.text, /Account home/);
    assert.match(read.text, /Billing is under Manage account/);
    const again = await run(`
      console.log(typeof page.url(), page.url() === ${JSON.stringify(CLOUDFLARE)}, typeof ''.catch);
      console.log(await page.url() /* no re-read */ .then(value => value.length));
      console.log('page.url().catch()');
      const twice = {page: {url: () => ({catch: () => 'custom'})}};
      console.log(twice.page.url().catch());
    `);
    assert.equal(again.isError, false, again.text);
    assert.deepEqual(again.text.split('\n').slice(0, 4),
      ['string true undefined', String(CLOUDFLARE.length), 'page.url().catch()', 'custom']);
  } finally {
    await repl.dispose();
  }
});

test('the tab on the person\'s message is `page` before the first step: readPage(page) reads it, no attach needed', async () => {
  const lent = browser.openUserTab(CLOUDFLARE), said = messages();
  browser.choose(lent);
  said.say(lent.targetId);
  const {repl, run} = await session('chat-context-first', {repl: {contextTab: said.contextTab}});
  try {
    const read = await run('console.log(page.url()); console.log(await readPage(page))');
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, /^https:\/\/dash\.cloudflare\.test\/home$/m);
    assert.match(read.text, /Billing is under Manage account\./);
    assert.doesNotMatch(read.text, /Opened tab|Attached tab/, 'the tab was the page before the step, so the step reports no new tab');
    // The 761 model's first step: attaching the tab it was named answers the same page, and the next step reads it.
    const again = await run(`await attachBrowserTab(${JSON.stringify(lent.targetId)}); console.log(await page.title())`);
    assert.equal(again.isError, false, again.text);
    assert.match(again.text, /^Account home$/m);
  } finally {
    await repl.dispose();
  }
});

test('a tab attached with no page becomes `page`, and the report says it was attached, not opened', async () => {
  const lent = browser.openUserTab(SENTRY);
  browser.choose(lent);
  const {repl, run} = await session('chat-context-attach');
  try {
    const step = await run(`await attachBrowserTab(${JSON.stringify(lent.targetId)});\nconsole.log(await page.title());\nconsole.log(page.url())`);
    assert.equal(step.isError, false, step.text);
    assert.match(step.text, /^Feed — Sentry\nhttps:\/\/sentry\.test\/issues\/$/m);
    assert.match(step.text, new RegExp(`^\\[Aux\\] Attached tab: https://sentry\\.test/issues/ \\(targetId ${lent.targetId}\\)$`, 'm'));
    assert.doesNotMatch(step.text, /Opened tab/);
  } finally {
    await repl.dispose();
  }
});

test('a new message\'s tab replaces a page the person lent, once per message, a steer\'s too', async () => {
  const first = browser.openUserTab(CLOUDFLARE), second = browser.openUserTab(SENTRY), said = messages();
  browser.choose(first);
  browser.choose(second);
  said.say(first.targetId);
  const {repl, run} = await session('chat-context-moves', {repl: {contextTab: said.contextTab}});
  try {
    assert.equal(firstLine((await run('console.log(page.targetId)')).text), first.targetId);
    // A steer mid-turn names the other tab: the next step starts there.
    said.say(second.targetId);
    assert.equal(firstLine((await run('console.log(page.targetId)')).text), second.targetId);
    // The agent chose another page in this message: the message's tab is not forced back on it.
    await run(`page = await attachBrowserTab(${JSON.stringify(first.targetId)})`);
    assert.equal(firstLine((await run('console.log(page.targetId)')).text), first.targetId);
  } finally {
    await repl.dispose();
  }
});

test('a message\'s tab while `page` is the chat\'s own: attached beside it, `page` stays, and the step is told where it is', async () => {
  const lent = browser.openUserTab(CLOUDFLARE), said = messages();
  browser.choose(lent);
  const {repl, run} = await session('chat-context-beside', {repl: {contextTab: said.contextTab}});
  try {
    const own = firstLine((await run(`page = await openTab(${JSON.stringify(SENTRY)}); console.log(page.targetId)`)).text);
    said.say(lent.targetId);
    const step = await run(`console.log(page.targetId); console.log(getTabByTargetId(${JSON.stringify(lent.targetId)})?.url() ?? "not attached")`);
    assert.equal(step.isError, false, step.text);
    assert.deepEqual(step.text.split('\n').slice(0, 2), [own, CLOUDFLARE], step.text);
    assert.match(step.text, new RegExp(`^\\[Aux\\] The user's tab ${CLOUDFLARE} \\(targetId ${lent.targetId}\\) is attached; page is still your tab ${SENTRY}\\.`, 'm'));
    assert.doesNotMatch((await run('console.log(1)')).text, /The user's tab/, 'told once, with the message');
  } finally {
    await repl.dispose('close-owned-tabs');
  }
});

test('a page closed or let go is no page: the next step takes the chat\'s own tab, else none', async () => {
  let active;
  const {repl, run} = await session('chat-context-own', {repl: {chatTab: () => active}});
  try {
    active = firstLine((await run(`page = await openTab(${JSON.stringify(CLOUDFLARE)}); console.log(page.targetId)`)).text);
    const second = await run(`const other = await openTab(${JSON.stringify(SENTRY)}); page = other; await closeTab(other); console.log(page === null || page.targetId)`);
    assert.equal(second.isError, false, second.text);
    // The closed page was dropped after the step, and the chat's active tab taken back before the next.
    assert.equal(firstLine((await run('console.log(page.targetId)')).text), active);
    active = undefined;
    await run('await closeTab(page)');
    assert.match((await run('console.log(page === null)')).text, /^true$/m);
  } finally {
    await repl.dispose('close-owned-tabs');
  }
});

test('the start of a step never errors at the person: a host that throws names no tab, and a slow one is on the step\'s clock and its Stop', async () => {
  const thrown = await session('chat-context-throws', {repl: {contextTab: () => { throw new Error('unreadable turn'); }, chatTab: () => { throw new Error('unreadable tab row'); }}});
  try {
    const step = await thrown.run('console.log(page === null)');
    assert.deepEqual([step.isError, firstLine(step.text)], [false, 'true'], step.text);
  } finally {
    await thrown.repl.dispose();
  }
  let slow = true;
  const hung = await session('chat-context-hangs', {repl: {contextTab: () => slow ? new Promise(() => {}) : undefined}});
  try {
    const timed = await hung.run('console.log("ran")', {timeoutMs: 300});
    assert.deepEqual([timed.isError, timed.text], [true, 'Error: Timed out after 300ms']);
    const stop = new AbortController();
    const stopped = hung.run('console.log("ran")', {signal: stop.signal});
    setTimeout(() => stop.abort(), 50);
    assert.deepEqual(await stopped, {isError: true, text: 'Error: The step was stopped.'});
    // Nothing ran in the interpreter: the next step runs in it as it was, not a fresh one.
    slow = false;
    const next = await hung.run('console.log("ran")');
    assert.deepEqual([next.isError, next.text], [false, 'ran']);
  } finally {
    await hung.repl.dispose();
  }
});

test('the tab on the person\'s newest message: the turn\'s last steer, else the message that began it', () => {
  const tab = (targetId, extra = {}) => ({type: 'tab', targetId, url: `https://x.test/${targetId}`, documentCapability: `cap-${targetId}`, ...extra});
  // A chat's first message: its attachments are on the metadata row before the user row (the Sentry and Cloudflare chats).
  const began = [{role: 'user-message-metadata', attachments: [{id: 'followed-tab', ...tab('A')}], timestamp: 5}, {role: 'user', content: 'what is my bill?'}];
  assert.deepEqual(latestContextTab({turnId: 't1', userMessage: began, steeringMessages: []}), {targetId: 'A', key: 't1:0:A'});
  // A later message carries its own on its user row; one with no tab names none, whatever an earlier one named.
  assert.deepEqual(latestContextTab({turnId: 't2', userMessage: [{role: 'user', attachments: [tab('B')]}]}), {targetId: 'B', key: 't2:0:B'});
  assert.equal(latestContextTab({turnId: 't3', userMessage: [{role: 'user', attachments: []}]}), undefined);
  // A steer is the newest message: its tab (a selection's page counts), or none.
  const steer = {role: 'steering', attachments: [{type: 'selection', text: 'x', sourceTab: tab('S')}]};
  assert.deepEqual(latestContextTab({turnId: 't1', userMessage: began, steeringMessages: [steer]}), {targetId: 'S', key: 't1:1:S'});
  assert.equal(latestContextTab({turnId: 't1', userMessage: began, steeringMessages: [steer, {role: 'steering', attachments: []}]}), undefined);
  // A tab the browser gave no reference for, or one marked unreachable, does not count; nor does a row that isn't the person's.
  assert.equal(latestContextTab({turnId: 't4', userMessage: [{role: 'user', attachments: [tab('N', {documentCapability: undefined}), tab('U', {unreachable: true})]}]}), undefined);
  assert.equal(latestContextTab({turnId: 't5', userMessage: [{role: 'system-message', attachments: [tab('X')]}]}), undefined);
  assert.equal(latestContextTab(undefined), undefined);
});

/** A chat's REPL as the engine opens it (chat-host.ts), over a chat row the test holds: its turn, its tool state, its active
 * tab. The chat is a real one, so its tab rows are kept in state.db as the app keeps them. */
const chatHost = async (title, message, storeOverrides = {}, options = {}) => {
  const daemon = server.running.daemon, {id} = await caller.sessions.create({accountId: 0, title, ...options});
  const sessionDir = path.join(server.home, 'task/u/0/sessions', id);
  mkdirSync(sessionDir, {recursive: true});
  const row = {id, createdAt: new Date(), incognito: false, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, permissionMode: 'guard', status: 'running', toolState: {}};
  const store = {
    get: (_accountId, chatId) => chatId === id ? row : undefined,
    update: (_accountId, _chatId, fields) => Object.assign(row, fields),
    listAllMessageRows: async () => message.map(msg => ({msg})),
    getLatestTurn: () => ({turnId: 'turn-1', jsonlReadOffset: 0, userMessage: message, steeringMessages: []}),
    ...storeOverrides,
  };
  const database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'), {readOnly: true});
  return {
    row,
    tabRow: targetId => database.prepare('select ownership from session_tabs where session_id = ? and target_id = ?').get(id, targetId),
    async open(options) {
      const kept = daemon.selectedSessions;
      daemon.selectedSessions = {capture: () => ({assertCurrent() {}, taskDir: sessionDir, close() {},
        files: {assertTaskSessionPath() {}, awaited: async work => work(), publishBrowserDownload: () => '', openReadFile: () => ({size: 0, read: () => Buffer.alloc(0), close() {}})}})};
      try {
        const repl = await openChatRepl(daemon, store, 0, id, sessionDir, options);
        return {repl, run: async (code, runOptions) => textOf(await repl.run(code, runOptions))};
      } finally {
        daemon.selectedSessions = kept;
      }
    },
  };
};

test('a Settings widget chat reopens with its stored browser window, and refuses a mid-run window change', async () => {
  const browserBinding = {profileId: 'Default', browserMode: 'default', windowId: 7, anchorTargetId: 'settings'};
  const host = await chatHost('Create a widget', [{role: 'user', content: 'Show my inbox'}], {}, {
    trigger: {type: 'user', source: 'settings'}, browserBinding,
  });
  const reload = async () => {
    const saved = await caller.sessions.get({accountId: 0, sessionId: host.row.id});
    assert.deepEqual(saved.browserBinding, browserBinding);
    Object.assign(host.row, {browserBinding: saved.browserBinding, createdAt: new Date(saved.createdAt), trigger: saved.trigger});
  };
  for (const resumed of [false, true]) {
    await reload();
    const opened = await host.open();
    try {
      const listed = await opened.run('console.log((await listBrowserTabs()).length)');
      assert.equal(listed.isError, false, listed.text);
      if (resumed) {
        host.row.browserBinding = {...browserBinding, windowId: 8};
        const changed = await opened.run('await listBrowserTabs()');
        assert.equal(changed.isError, true);
        assert.match(changed.text, /original regular browser account, session or window changed/);
      }
    } finally {
      await opened.repl.dispose();
    }
  }
});

test('the chat\'s own tab, taken back by a fresh REPL, is its own: closeTab closes it and drops its row, and a task\'s end closes it', async () => {
  const host = await chatHost('Own tab taken back', []);
  let opened = await host.open();
  const own = firstLine((await opened.run(`page = await openTab(${JSON.stringify(SENTRY)}); console.log(page.targetId)`)).text);
  await opened.repl.dispose();
  // A fresh REPL (the daemon restarted, the browser task ended) takes it back as the chat's own, not as a tab the person lent.
  opened = await host.open();
  try {
    assert.equal(firstLine((await opened.run('console.log(page.targetId)')).text), own);
    assert.deepEqual(opened.repl.toolState.tabs, [{targetId: own, url: SENTRY, owned: true}]);
    assert.equal((await opened.run('await closeTab(page)')).isError, false);
    assert.equal(browser.tabs.has(own), false, 'closed, not only let go');
    assert.equal(host.tabRow(own), undefined, 'its row goes with it');
    const next = firstLine((await opened.run(`page = await openTab(${JSON.stringify(CLOUDFLARE)}); console.log(page.targetId)`)).text);
    await opened.repl.dispose();
    opened = await host.open();
    assert.equal(firstLine((await opened.run('console.log(page.targetId)')).text), next);
    await opened.repl.dispose('close-owned-tabs');
    assert.equal(browser.tabs.has(next), false, 'the task\'s end closes the chat\'s tab it took back');
  } finally {
    await opened.repl.dispose();
  }
});

test('a chat reopened mid-turn starts where the agent moved, not back on the message\'s tab', async () => {
  const lent = browser.openUserTab(CLOUDFLARE);
  const host = await chatHost('Reopened mid-turn', [{role: 'user-message-metadata', attachments: [{type: 'tab', ...browser.choose(lent)}], timestamp: 1}, {role: 'user', content: 'check my bill'}]);
  let opened = await host.open();
  let own;
  try {
    assert.equal(firstLine((await opened.run('console.log(page.targetId)')).text), lent.targetId);
    own = firstLine((await opened.run(`page = await openTab(${JSON.stringify(SENTRY)}); console.log(page.targetId)`)).text);
  } finally {
    await opened.repl.dispose();
  }
  assert.equal(host.row.toolState.repl?.contextKey, `turn-1:0:${lent.targetId}`, 'the message taken is kept with the chat');
  opened = await host.open();
  try {
    assert.equal(firstLine((await opened.run('console.log(page.targetId)')).text), own);
  } finally {
    await opened.repl.dispose('close-owned-tabs');
  }
});

test('reopening a task restores the latest user tab when there is no chat-owned page', async () => {
  const lent = browser.openUserTab(CLOUDFLARE);
  const host = await chatHost('Recover the side panel tab', [
    {role: 'user', content: 'Read the page', attachments: [{type: 'tab', ...browser.choose(lent)}]},
  ]);
  let opened = await host.open();
  try {
    assert.equal(firstLine((await opened.run('console.log(page?.targetId)')).text), lent.targetId);
  } finally {
    await opened.repl.dispose();
  }
  opened = await host.open();
  try {
    const result = await opened.run('console.log(page?.targetId); console.log(await readPage())');
    assert.equal(result.isError, false, result.text);
    assert.equal(firstLine(result.text), lent.targetId);
    assert.match(result.text, /Billing is under Manage account/);
  } finally {
    await opened.repl.dispose();
  }
});

test('a follow-up refreshes the retained tab before its first step even when navigation events were missed', async () => {
  const lent = browser.openUserTab(CLOUDFLARE);
  const userMessage = [{role: 'user', content: 'Read the page', attachments: [{type: 'tab', ...browser.choose(lent)}]}];
  let turnId = 'first-turn';
  const host = await chatHost('Follow the same side panel tab', userMessage, {getLatestTurn: () => ({turnId, userMessage})});
  const opened = await host.open();
  const read = () => opened.run('console.log(page.targetId, page.url())');
  const follow = () => {
    turnId = `follow-up-${lent.url}`;
    userMessage[0].attachments = [{type: 'tab', ...browser.choose(lent)}];
  };
  try {
    assert.equal(firstLine((await read()).text), `${lent.targetId} ${CLOUDFLARE}`);
    // Change the native document without delivering navigation or rebind events to the retained debugger.
    lent.load(SENTRY);
    follow();
    const start = browser.commands.length;
    assert.equal(firstLine((await read()).text), `${lent.targetId} ${SENTRY}`);
    assert.equal(firstLine((await read()).text), `${lent.targetId} ${SENTRY}`);
    assert.deepEqual(browser.commands.slice(start), ['Page.getFrameTree']);

    lent.url = lent.root.url = `${SENTRY}#thread`;
    follow();
    assert.equal(firstLine((await read()).text), `${lent.targetId} ${SENTRY}#thread`);
  } finally {
    await opened.repl.dispose();
  }
});

test('stopping during a retained tab refresh leaves the next step free to take the message', async () => {
  const lent = browser.openUserTab(CLOUDFLARE), said = messages();
  browser.choose(lent);
  said.say(lent.targetId);
  const {repl, run} = await session('chat-context-stopped-refresh', {repl: {contextTab: said.contextTab}});
  const sent = Promise.withResolvers(), reply = Promise.withResolvers(), cdp = lent.cdp.bind(lent);
  try {
    assert.equal(firstLine((await run('console.log(page.url())')).text), CLOUDFLARE);
    lent.load(SENTRY);
    said.say(lent.targetId);
    lent.cdp = async (method, ...args) => {
      if (method === 'Page.getFrameTree') {
        sent.resolve();
        await reply.promise;
      }
      return cdp(method, ...args);
    };
    const stop = new AbortController();
    const stopped = run('console.log("should not run")', {signal: stop.signal});
    await sent.promise;
    stop.abort();
    assert.deepEqual(await stopped, {isError: true, text: 'Error: The step was stopped.'});
    assert.equal(repl.currentPage()?.url(), CLOUDFLARE);
    lent.cdp = cdp;
    reply.resolve();
    assert.equal(firstLine((await run('console.log(page.url())')).text), SENTRY);
  } finally {
    reply.resolve();
    await repl.dispose();
  }
});

test('a failed context attachment is retried from the same user message', async () => {
  const lent = browser.openUserTab(CLOUDFLARE);
  const host = await chatHost('Retry the side panel tab', [
    {role: 'user', content: 'Read the page', attachments: [{type: 'tab', ...browser.choose(lent)}]},
  ]);
  const opened = await host.open();
  const chosen = browser.chosen.get(lent.targetId);
  try {
    browser.chosen.delete(lent.targetId);
    const first = await opened.run('console.log(page === null)');
    assert.equal(first.isError, false, first.text);
    assert.match(first.text, /could not be attached/);
    assert.equal(host.row.toolState.repl?.contextKey, undefined);
    browser.chosen.set(lent.targetId, chosen);
    const again = await opened.run('console.log(page?.targetId); console.log((await snapshot()).tree)');
    assert.equal(again.isError, false, again.text);
    assert.equal(firstLine(again.text), lent.targetId);
    assert.match(again.text, /Account home/);
  } finally {
    browser.chosen.set(lent.targetId, chosen);
    await opened.repl.dispose();
  }
});

test('declining a context tab stops automatic asks for that message, including after reopening the task', async () => {
  const lent = browser.openUserTab(CLOUDFLARE);
  const userMessage = [{role: 'user', attachments: [{type: 'tab', ...browser.choose(lent)}]}];
  browser.chosen.delete(lent.targetId);
  let turnId = 'declined-turn', approvals = 0;
  const host = await chatHost('Decline the side panel tab', userMessage, {
    // On recovery the turn can still name a tab whose stored transcript reference is missing.
    listAllMessageRows: async () => [],
    getLatestTurn: () => ({turnId, userMessage}),
  });
  const open = () => host.open({permitTab: async (_toolCallId, {targetId}) => {
    assert.equal(targetId, lent.targetId);
    approvals++;
    const answer = normaliseApprovalAnswer(turnId === 'declined-turn'
      ? {verdict: 'allow', decision: 'decline'} : {verdict: 'allow'});
    if (answer.verdict !== 'allow') throw new Refusal(denialReason('attachBrowserTab', answer));
  }});
  let opened = await open();
  const run = number => opened.run('console.log(page?.targetId ?? null)', {toolCallId: `decline-tab-${number}`});
  try {
    const denied = await run(1);
    assert.match(denied.text, /could not be attached/);
    assert.equal(firstLine(denied.text), 'null');
    assert.equal(approvals, 1);
    assert.equal(browser.tabs.has(lent.targetId), true);
    assert.equal(firstLine((await run(2)).text), 'null');
    assert.equal(approvals, 1);
    await opened.repl.dispose();
    opened = await open();
    assert.equal(firstLine((await run(3)).text), 'null');
    assert.equal(approvals, 1);
    turnId = 'next-turn';
    assert.equal(firstLine((await run(4)).text), lent.targetId);
    assert.equal(approvals, 2);
  } finally {
    await opened.repl.dispose();
  }
});

test('invalid named tab IDs fail before listing, idle handoff or debugger attach', async () => {
  const bound = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'invalid-ids', windowId: 7});
  const original = bound.send;
  const commands = [];
  bound.send = async (method, ...args) => {
    commands.push(method);
    return original(method, ...args);
  };
  const repl = await createReplSession({tab: bound, releaseIdle: async () => { commands.push('releaseIdle'); }});
  try {
    const result = textOf(await repl.run(`
for (const id of [undefined, null, "", " ", "tab:", 7, {}, "tab: "]) {
  try { await attachBrowserTab(id); } catch (error) { console.log(error.message); }
}
console.log(getTabByTargetId("tab:") === null);`));
    assert.equal(result.isError, false, result.text);
    assert.equal((result.text.match(/attachBrowserTab requires a tab ID/g) ?? []).length, 8, result.text);
    assert.match(result.text, /^true$/m);
    assert.deepEqual(commands, []);
  } finally {
    await repl.dispose();
  }
});

test('an explicitly released context tab is not restored by a fresh REPL', async () => {
  for (const release of ['await closeTab(page)', 'await auxReleasePage(page)', 'await auxReleaseAllPages()']) {
    const lent = browser.openUserTab(CLOUDFLARE);
    const host = await chatHost('Release the side panel tab', [
      {role: 'user', content: 'Read the page', attachments: [{type: 'tab', ...browser.choose(lent)}]},
    ]);
    let opened = await host.open();
    try {
      assert.equal(firstLine((await opened.run('console.log(page?.targetId)')).text), lent.targetId);
      const result = await opened.run(release);
      assert.equal(result.isError, false, result.text);
      assert.equal(browser.tabs.has(lent.targetId), true, 'the user still owns the open tab');
    } finally {
      await opened.repl.dispose();
    }
    opened = await host.open();
    try {
      assert.equal(firstLine((await opened.run('console.log(page === null)')).text), 'true', release);
    } finally {
      await opened.repl.dispose();
    }
  }
});
