import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PICKER_KEY} from './picks.ts';
import {createLease} from './lease.ts';
import {createState, slotKey} from './state.ts';
import {NOT_HTTPS} from './fetch-cookies.ts';
import {createTasks, ERRORS, TASK_TABS_KEY, type TaskTabs, type Tasks} from './tasks.ts';
import {startWorker} from './main.ts';
import {counter, EXTENSION_ID, fakeBrowser, fakeClock, fakeDaemon, fakePort, settle} from './testing/fakes.ts';
import {PAGE, world} from './testing/world.ts';

const TASK = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
/** The chat the daemon names with every task command: `<account>:<chat id>`. */
const OWNER = '0:chat-1';
/** Tabs an earlier turn of the chat opened, saved where the next task takes them back (12d.4). */
const earlier = (browser: {session: Record<string, unknown>}, tabs: Record<string, number>, owner = OWNER) => void (browser.session[TASK_TABS_KEY] = {[owner]: tabs});

async function booted(given?: ReturnType<typeof world>) {
  const all = given ?? world();
  const life = all.boot();
  await life.worker.started;
  let id = 100;
  const run = async (method: string, params: object = {}, route: object = {}) => {
    const mine = ++id;
    life.socket().receive({method: 'runCommand', id: mine, route: {accountId: 7, profileId: 'profile-1', browserMode: 'default', ...route}, command: {method, params}});
    let reply: {result?: unknown; error?: string} | undefined;
    for (let turn = 0; !reply && turn < 400; turn++) {
      // The clock moves while it waits, so a retrying read (12d.2) can finish.
      await life.clock.advance(5);
      reply = life.socket().sent.find(frame => frame.id === mine && frame.method === undefined);
    }
    if (reply?.error) throw new Error(reply.error);
    return reply?.result as Record<string, unknown>;
  };
  /** The context the daemon would hold for a window, and a wrapped command with it. */
  const context = (windowId?: number) => run('Aux.getBrowserActionContext', {}, windowId === undefined ? {} : {windowId});
  const bound = async (method: string, params: object = {}, options: {taskId?: string; windowId?: number; persistent?: boolean; owner?: string; context?: object} = {}) =>
    run('Aux.runBoundBrowserAction', {taskId: options.taskId ?? TASK, context: options.context ?? (await context(options.windowId)), command: {method, params}, persistent: options.persistent ?? false, owner: options.owner ?? OWNER}, options.windowId === undefined ? {} : {windowId: options.windowId});
  return {...all, life, run, context, bound};
}

test('a task remains recorded when debugger cleanup fails, and a retry finishes its release', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  const detach = life.chrome.debugger.detach;
  life.chrome.debugger.detach = async () => { throw new Error('unknown debugger cleanup'); };
  await assert.rejects(bound('Aux.debuggerCloseTask', {}, {windowId: 1}), /unknown debugger cleanup/);
  assert.ok((browser.session[slotKey('tasks')] as Record<string, unknown>)[TASK]);
  life.chrome.debugger.detach = detach;
  await bound('Aux.debuggerCloseTask', {}, {windowId: 1});
  assert.equal((browser.session[slotKey('tasks')] as Record<string, unknown>)[TASK], undefined);
});

test('bridge loss keeps task retry state when debugger cleanup is unknown', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  life.chrome.debugger.detach = async () => { throw new Error('unknown debugger cleanup'); };
  life.socket().close();
  await settle();
  assert.ok((browser.session[slotKey('tasks')] as Record<string, unknown>)[TASK]);
});

test('a task being closed refuses new tab creation and debugger attachment', {timeout: 10_000}, async () => {
  const {browser, life, bound} = await booted();
  browser.addTab({id: 3});
  earlier(browser, {'target-2': 2, 'target-3': 3});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  let release, started;
  const waiting = new Promise<void>(resolve => { started = resolve; }), original = life.chrome.debugger.detach;
  const gate = new Promise<void>(resolve => { release = resolve; });
  life.chrome.debugger.detach = async value => { started!(); await gate; return original(value); };
  const closing = bound('Aux.debuggerCloseTask', {}, {windowId: 1});
  await waiting;
  try {
    browser.addTab({id: 44, openerTabId: 2, url: 'https://popup.example/'});
    life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId: 44});
    await settle();
    assert.equal((browser.session[TASK_TABS_KEY] as Record<string, Record<string, number>>)[OWNER]?.['target-44'], undefined);
    await assert.rejects(bound('Aux.createAgentTab', {url: 'https://late.example/'}, {windowId: 1, persistent: true}), /closing/);
    await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-3'}, {windowId: 1, persistent: true}), /closing/);
  } finally {
    release!();
    await closing;
  }
  assert.equal([...browser.tabs.values()].some(tab => tab.url === 'https://late.example/'), false);
  assert.equal(browser.attached.has(3), false);
});

test('close waits for issued creation and preserves its original owner provenance', {timeout: 10_000}, async () => {
  const {browser, life, bound} = await booted();
  let finish!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const original = life.chrome.tabs.create;
  life.chrome.tabs.create = async options => { entered(); await gate; return original(options); };
  const created = bound('Aux.createAgentTab', {url: 'https://issued.example/'}, {windowId: 1, persistent: true}).then(value => ({value}), error => ({error}));
  await started;
  let settled = false;
  const closing = bound('Aux.debuggerCloseTask', {}, {windowId: 1}).then(() => { settled = true; });
  try {
    await settle();
    assert.equal(settled, false);
    assert.equal((browser.session[slotKey('tasks')] as Record<string, {owner: string}>)[TASK]!.owner, OWNER);
  } finally {
    finish();
  }
  const outcome = await created;
  assert.ok('error' in outcome && /closing/.test(String(outcome.error)));
  await closing;
  assert.ok(Object.keys((browser.session[TASK_TABS_KEY] as Record<string, Record<string, number>>)[OWNER]!).length);
});

test('a failed close remains fenced after worker restart and permits only retry-close', async () => {
  const all = world(), {browser, life, bound} = await booted(all);
  earlier(browser, {'target-2': 2});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  life.chrome.debugger.detach = async () => { throw new Error('unknown cleanup before restart'); };
  await assert.rejects(bound('Aux.debuggerCloseTask', {}, {windowId: 1}), /unknown cleanup before restart/);
  life.kill();
  const wake = browser.wake;
  let detach!: typeof life.chrome.debugger.detach;
  browser.wake = () => {
    const resumed = wake();
    detach = resumed.chrome.debugger.detach;
    resumed.chrome.debugger.detach = async () => { throw new Error('cleanup still unknown after restart'); };
    return resumed;
  };
  const {bound: resumed, life: next} = await booted(all);
  // Unknown startup cleanup keeps the initial connection closed; the keepalive may reconnect later.
  await next.worker.bridge.ensure();
  await assert.rejects(resumed('Aux.createAgentTab', {url: 'https://resurrected.example/'}, {windowId: 1, persistent: true}), /closing/);
  assert.equal((browser.session[slotKey('tasks')] as Record<string, {owner: string}>)[TASK]!.owner, OWNER);
  next.chrome.debugger.detach = detach;
  await resumed('Aux.debuggerCloseTask', {}, {windowId: 1});
  assert.equal((browser.session[slotKey('tasks')] as Record<string, unknown>)[TASK], undefined);
  assert.equal(browser.attached.size, 0);
});

test('ordinary tab close releases its captured download lease without another debugger attachment', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  let attaches = 0;
  const attach = life.chrome.debugger.attach, send = life.chrome.debugger.sendCommand;
  const releases: {source: unknown; params: unknown}[] = [];
  life.chrome.debugger.attach = async (source, version) => { attaches++; return attach(source, version); };
  life.chrome.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Aux.beginDownloads') return {lease: 'captured-download-lease'};
    if (method === 'Aux.releaseDownloads') {
      releases.push({source, params});
      assert.equal(browser.attached.has(2), false, 'the original debugger is already gone');
      return {released: true, status: 'released', pendingReads: 0};
    }
    return send(source, method, params);
  };
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  browser.attached.delete(2);
  browser.tabs.delete(2);
  life.events.onDebuggerDetach.fire({tabId: 2}, 'target_closed');
  life.events.onRemoved.fire(2, {windowId: 1, isWindowClosing: false});
  await settle();
  await bound('Aux.debuggerCloseTask', {}, {windowId: 1});
  assert.deepEqual(releases, [{source: {tabId: 2}, params: {lease: 'captured-download-lease', targetId: 'target-2'}}]);
  assert.equal(attaches, 1);
  assert.equal(browser.attached.size, 0);
  assert.deepEqual(browser.session[slotKey('relay')], {attachments: {}, contexts: {}});
  assert.equal((browser.session[slotKey('tasks')] as Record<string, unknown>)[TASK], undefined);
});

test('nonpersistent task cleanup failure is returned rather than reported as command success', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  life.chrome.debugger.detach = async () => { throw new Error('unknown automatic cleanup'); };
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1}), /unknown automatic cleanup/);
  assert.ok((browser.session[slotKey('tasks')] as Record<string, unknown>)[TASK]);
});

test("the context is the profile's facts for the route and window; a wrapped command must carry the same one", async () => {
  const {browser, context, bound} = await booted();
  assert.deepEqual(await context(1), {accountId: 7, profileId: 'profile-1', browserContextId: 'bc-1', cookieBindingEpoch: 'e1', cookieRestoreEpoch: 'r1', hasAccountSession: true, windowId: 1, userAgent: 'test-agent'});
  assert.equal((await context()).windowId, null);
  assert.equal(((await bound('Aux.listTabs', {}, {windowId: 1})).items as unknown[]).length, 2);
  await assert.rejects(bound('Aux.listTabs', {}, {windowId: 1, context: {...(await context(1)), cookieBindingEpoch: 'older'}}), {message: ERRORS.changed});
  assert.equal(((await bound('Aux.uiLanguage')) as {language: string}).language, 'fr-FR', 'the user agent is not compared');

  browser.profile.accountAuthPaused = true;
  await assert.rejects(context(1), {message: 'Aux sign-in is paused for this Space, so browser tasks are off. Sign in again in Settings › Account. [checks=111011]'});
  browser.profile.accountAuthPaused = false;
  browser.profile.cookieBindingEpoch = '';
  await assert.rejects(context(1), {message: 'The native browser profile binding changed. [checks=111110]'});
});

test('a task reads this profile\'s cookies for the https address it names (or http on the person\'s own network), that address\'s alone; nothing credentialed', async () => {
  const {browser, bound} = await booted();
  browser.cookieJar.push({name: 'NID', value: 'abc', domain: 'google.com'}, {name: 'SID', value: 'secret', domain: 'mail.example'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'https://www.google.com/search?q=frost'}), {cookie: 'NID=abc'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'https://mail.example/inbox'}), {cookie: 'SID=secret'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'https://news.example/'}), {cookie: ''});
  for (const url of ['http://www.google.com/search', 'https://user:pass@mail.example/', 'file:///etc/hosts', 'not a url', 7])
    await assert.rejects(bound('Aux.fetchCookies', {url}), {message: NOT_HTTPS}, String(url));
  browser.cookieJar.push({name: 'DEV', value: 'me', domain: 'localhost'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'http://localhost:3000/dashboard'}), {cookie: 'DEV=me'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'http://nas.local/'}), {cookie: ''});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'http://169.254.169.254/latest/meta-data'}), {cookie: ''}, 'a link-local address is the person\'s network too');
  // Reached by a redirect from another site, the address gets only its SameSite=None cookies, as Chrome sends them then.
  browser.cookieJar.push({name: 'S', value: '1', domain: 'shop.example', sameSite: 'strict'}, {name: 'L', value: '2', domain: 'shop.example', sameSite: 'lax'},
    {name: 'U', value: '3', domain: 'shop.example', sameSite: 'unspecified'}, {name: 'N', value: '4', domain: 'shop.example', sameSite: 'no_restriction'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'https://shop.example/cart'}), {cookie: 'S=1; L=2; U=3; N=4'});
  assert.deepEqual(await bound('Aux.fetchCookies', {url: 'https://shop.example/cart', crossSite: true}), {cookie: 'N=4'});
});

test('closing a tab that is already gone answers that it is gone, not an error: nothing of it is left to close (N1)', async () => {
  const {bound} = await booted();
  assert.deepEqual(await bound('Aux.controlTab', {action: 'close', targetId: 'target-404'}, {windowId: 1}), {action: 'close', closed: false, gone: true, targetId: 'target-404'});
});

test('only the twenty methods run as a task; a task id is a version-4 UUID; incognito has no tasks', async () => {
  const {bound, run, context, warnings} = await booted();
  await assert.rejects(bound('Aux.setThirdPartyCookies', {value: 'allow'}), {message: ERRORS.unavailable});
  assert.match(warnings.join('\n'), /command failed: Aux\.runBoundBrowserAction Aux\.setThirdPartyCookies/, 'a refused command shows in the worker console, not only in the reply');
  await assert.rejects(bound('Aux.getCookieSyncContext', {}, {windowId: 1}), {message: ERRORS.unavailable}, 'a bare command is not a task command');
  await assert.rejects(bound('Aux.listTabs', {}, {taskId: 'not-a-uuid'}), /invalid/);
  await assert.rejects(run('Aux.runBoundBrowserAction', {taskId: TASK, context: await context(), command: {method: 'Aux.listTabs', params: {}}}, {browserMode: 'incognito'}), /does not match this browser profile and browsing mode/);
});

test('a command that acts on tabs needs the task window, and a tab in it at a web address; controlTab only a tab the task opened', async () => {
  const {browser, bound} = await booted();
  browser.addTab({id: 9, windowId: 2});
  browser.addTab({id: 10, url: 'chrome://settings'});
  await assert.rejects(bound('Aux.createAgentTab', {url: 'https://a.example/'}), {message: ERRORS.window});
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-9'}, {windowId: 1}), {owned: false}, 'another window: an answer, not a refusal');
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-10'}, {windowId: 1}), {owned: false}, 'not a web page');
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1}), {message: ERRORS.tab}, 'attaching without a reference: only a tab the task opened');
  await assert.rejects(bound('Aux.controlTab', {action: 'close', targetId: 'target-2'}, {windowId: 1}), {message: ERRORS.tab}, "not the task's own");
  const made = await bound('Aux.createAgentTab', {url: 'https://a.example/'}, {windowId: 1, owner: 'chat-1', persistent: true});
  assert.equal((await bound('Aux.controlTab', {action: 'close', targetId: made.targetId}, {windowId: 1})).closed, true);
  assert.deepEqual(await bound('Aux.openProfileUrl', {url: 'https://b.example/'}, {windowId: 1}), {success: true});
});

test("a tab a task opens is recorded as the task's and the chat's, and the daemon is told; a new task of the chat takes it back", async () => {
  const {browser, life, bound} = await booted();
  const made = await bound('Aux.createAgentTab', {url: 'https://a.example/'}, {windowId: 1, owner: 'chat-1', persistent: true});
  const event = life.socket().sent.find(frame => frame.method === 'aux.browserActionEvent')!;
  assert.deepEqual([event.taskId, event.event], [TASK, {method: 'Target.targetCreated', params: {targetInfo: {targetId: made.targetId, type: 'page', url: 'https://a.example/', title: ''}}}]);
  assert.deepEqual(browser.session[TASK_TABS_KEY], {'chat-1': {[String(made.targetId)]: made.tabId}});
  await bound('Aux.debuggerCloseTask', {}, {windowId: 1});
  assert.deepEqual(browser.session[slotKey('tasks')], {});
  // Another task of the same chat may close the tab the first one opened.
  assert.equal((await bound('Aux.controlTab', {action: 'close', targetId: made.targetId}, {taskId: OTHER, windowId: 1, owner: 'chat-1'})).closed, true);
});

test("the REPL's openTab: a tab the task just opened is attached while it is still loading, and the daemon hears of it as a browser-level event", async () => {
  const {browser, life, bound} = await booted();
  // Chromium answers tabs.create before the page commits: no url yet, the address pending.
  browser.createsLoading = true;
  const made = await bound('Aux.createAgentTab', {url: 'https://example.com/'}, {windowId: 1, owner: '0:chat-1', persistent: true});
  assert.deepEqual([browser.tabs.get(Number(made.tabId))?.url, browser.tabs.get(Number(made.tabId))?.pendingUrl], ['', 'https://example.com/'], 'the fake answers as Chromium does');
  const event = life.socket().sent.find(frame => frame.method === 'aux.browserActionEvent')!.event as {method: string; params: {targetInfo: {url: string}}};
  assert.equal(event.method, 'Target.targetCreated');
  assert.equal('sessionId' in event, false, 'a browser-level event names no session, as the supplied worker sends it (integration.test.mjs: the emitter takes a session only for a session event)');
  assert.equal(event.params.targetInfo.url, 'https://example.com/', 'its pending address');
  assert.equal((await bound('Aux.ownsTarget', {targetId: made.targetId}, {windowId: 1, owner: '0:chat-1', persistent: true})).owned, true);
  const {sessionId} = await bound('Aux.debuggerAttach', {targetId: made.targetId}, {windowId: 1, owner: '0:chat-1', persistent: true});
  assert.ok(sessionId, 'attached while loading, as the supplied worker reads tab.url || tab.pendingUrl || "about:blank"');
  assert.deepEqual([...browser.attached], [made.tabId]);
});

// dev-ui-41 (b): "Tab … belongs to a different browser profile" is the daemon's words for ownsTarget's false
// (vendor/aux-daemon/speed.mjs, the profile check runs only after it). No profile id is compared there.
test("inside a task a tab is owned only when this chat's tasks opened it: a tab opened another way (a browser_open surface) is not, in the same profile and window", async () => {
  const {browser, bound} = await booted();
  // The native actor's background tab for browser_open: in the profile and window, opened by no task.
  browser.addTab({id: 12, url: 'https://example.com/'});
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-12'}, {windowId: 1, owner: '0:chat-1', persistent: true}), {owned: false});
  const made = await bound('Aux.createAgentTab', {url: 'https://example.com/'}, {windowId: 1, owner: '0:chat-1', persistent: true});
  await bound('Aux.debuggerCloseTask', {}, {windowId: 1});
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: made.targetId}, {taskId: OTHER, windowId: 1, owner: '0:chat-1', persistent: true}), {owned: true}, "a later task of the chat takes back the chat's own tab");
});

test("the chat's own agent tab that no task opened (a browser_open surface), named by the daemon, is attached and kept as the task's", async () => {
  const {browser, bound} = await booted();
  browser.addTab({id: 12, url: 'https://example.com/'});
  browser.addTab({id: 13, url: 'https://example.com/', incognito: true});
  const chat = {windowId: 1, owner: '0:chat-1', persistent: true};
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-12'}, chat), {message: ERRORS.tab}, 'unnamed, as before');
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-13', agentTab: true}, chat), /different browser mode/, 'a private tab');
  assert.ok((await bound('Aux.debuggerAttach', {targetId: 'target-12', agentTab: true}, chat)).sessionId);
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-12'}, chat), {owned: true});
  assert.deepEqual(browser.session[TASK_TABS_KEY], {'0:chat-1': {'target-12': 12}}, "kept for the chat's later tasks");
  assert.equal((await bound('Aux.controlTab', {action: 'close', targetId: 'target-12'}, chat)).closed, true);
});

test("a tab the task opened, or one the person chose, is the task's even outside the task window; the agent's tabs of other windows are not", async () => {
  const {browser, bound} = await booted();
  browser.addTab({id: 9, windowId: 2});
  const made = await bound('Aux.createAgentTab', {url: 'https://a.example/'}, {windowId: 1, owner: '0:chat-1', persistent: true});
  // The person moves the agent's tab to another window.
  browser.tabs.get(Number(made.tabId))!.windowId = 2;
  assert.equal((await bound('Aux.ownsTarget', {targetId: made.targetId}, {windowId: 1, owner: '0:chat-1', persistent: true})).owned, true);
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-9'}, {windowId: 1, owner: '0:chat-1', persistent: true}), {owned: false}, 'a tab of another window it did not open');
  await assert.rejects(bound('Aux.controlTab', {action: 'close', targetId: 'target-9'}, {windowId: 1, owner: '0:chat-1', persistent: true}), {message: ERRORS.tab});
});

// ---- 12d: browser control for the agent's tools

test("the daemon's commands with no chat owner run: resolveBindingWindow for the CLI binding, clearAiTabsGroup at start-up", async () => {
  const {run, context, life} = await booted();
  const asDaemon = async (method: string, params: object) =>
    run('Aux.runBoundBrowserAction', {taskId: OTHER, context: await context(), command: {method, params}, persistent: false}, {accountId: 7, profileId: 'profile-1', browserMode: 'default'});
  const binding = (await asDaemon('Aux.resolveBindingWindow', {})) as {status: string; windowId?: number};
  assert.deepEqual([binding.status, binding.windowId], ['ok', 1]);
  const cleared = (await asDaemon('Aux.clearAiTabsGroup', {keepTargetIds: ['target-1']})) as {success: boolean; closedCount: number};
  assert.deepEqual([cleared.success, typeof cleared.closedCount], [true, 'number']);
  assert.equal(life.socket().sent.some(frame => String(frame.error ?? '').includes('owner')), false);
});

// dev-ui-44 (1): the REPL's openTab passes the CLI binding's anchor, the active tab of the window it chose. There that
// tab was an Aux page, which the target check refuses; 12d.5 checks no anchor: the tab opens in the task window.
test("the REPL's openTab with the binding's anchor on an Aux page: the agent's tab opens in the task window and attaches", async () => {
  const {browser, run, bound} = await booted();
  for (const tab of browser.tabs.values()) tab.active = false;
  browser.addTab({id: 50, url: `chrome-extension://${EXTENSION_ID}/main.html`, active: true});
  const binding = (await run('Aux.runBoundBrowserAction', {taskId: OTHER, context: await (async () => (await run('Aux.getBrowserActionContext', {}, {})) as object)(), command: {method: 'Aux.resolveBindingWindow', params: {}}, persistent: false})) as {windowId: number; anchorTargetId?: string};
  assert.equal(binding.anchorTargetId, 'target-50', "the binding's anchor is the window's front tab, an Aux page");
  const made = await bound('Aux.createAgentTab', {url: 'https://example.com/', anchorTargetId: binding.anchorTargetId}, {windowId: binding.windowId, persistent: true});
  assert.equal(browser.tabs.get(Number(made.tabId))?.windowId, binding.windowId, 'in the task window');
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: made.targetId}, {windowId: binding.windowId, persistent: true}), {owned: true});
  assert.ok((await bound('Aux.debuggerAttach', {targetId: made.targetId}, {windowId: binding.windowId, persistent: true})).sessionId);
  browser.addTab({id: 90, windowId: 2});
  const listed = (await bound('Aux.listTabs', {accountId: 7}, {windowId: binding.windowId, persistent: true})).items as {targetId: string; windowId: number}[];
  assert.deepEqual([listed.some(item => item.targetId === 'target-90'), listed.some(item => item.targetId === 'target-50'), listed.some(item => item.targetId === made.targetId)], [true, false, true]);
});

test('the active tab attaches as the person\'s chosen tab, with its captured reference; another of their tabs by id does not', async () => {
  const {browser, bound} = await booted();
  for (const tab of browser.tabs.values()) tab.active = false;
  browser.addTab({id: 60, windowId: 1, active: true, url: 'https://news.example/today'});
  browser.addTab({id: 61, windowId: 1, url: 'https://bank.example/'});
  const attached = await bound('Aux.debuggerAttach', {targetId: 'target-60'}, {windowId: 1, persistent: true});
  assert.ok(attached.sessionId);
  assert.deepEqual(attached.reference, {targetId: 'target-60', url: 'https://news.example/today', documentCapability: 'cap-active-60'});
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-61'}, {windowId: 1, persistent: true}), {message: ERRORS.tab});
});

test("a listed tab of the person's that the daemon allowed (personTab) attaches with a minted reference, from any window", async () => {
  const {browser, bound} = await booted();
  for (const tab of browser.tabs.values()) tab.active = false;
  browser.addTab({id: 80, windowId: 1, active: true, url: 'https://news.example/today'});
  browser.addTab({id: 81, windowId: 2, url: 'https://x.com/i/chat/requests'});
  browser.addTab({id: 82, windowId: 1, url: 'https://bank.example/', incognito: true});
  browser.addTab({id: 83, windowId: 1, url: 'chrome://settings/'});
  const chat = {windowId: 1, owner: OWNER, persistent: true};
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-81'}, chat), {message: ERRORS.tab}, 'without the daemon\'s yes, as before');
  const attached = await bound('Aux.debuggerAttach', {targetId: 'target-81', personTab: true}, chat);
  assert.ok(attached.sessionId);
  assert.deepEqual(attached.reference, {targetId: 'target-81', url: 'https://x.com/i/chat/requests', documentCapability: 'cap-named-81'});
  assert.deepEqual(browser.session[TASK_TABS_KEY] ?? {}, {}, 'lent, not the task\'s own: it is never closed as one');
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-82', personTab: true}, chat), /isn't a web page of this profile/, 'a private tab');
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-83', personTab: true}, chat), /isn't a web page/, 'a page that isn\'t a web page');
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-81', personTab: true}, {...chat, taskId: OTHER, owner: '0:chat-2'}), /Another chat is working in this tab/, 'a tab another chat holds');
});

test('a tab attached in a message whose reference the browser will not follow attaches as the front tab; another is refused in words; the task goes on', async () => {
  const {browser, bound} = await booted();
  for (const tab of browser.tabs.values()) tab.active = false;
  browser.addTab({id: 60, windowId: 1, active: true, url: 'https://dashboard.example/users'});
  browser.addTab({id: 61, windowId: 1, url: 'https://bank.example/'});
  const capture = browser.rebindReference;
  browser.validateReferences = references => (references as {documentCapability?: string}[]).some(reference => reference.documentCapability === 'cap-stale')
    ? {success: false, error: 'A referenced tab changed. Remove or select it again; your draft is preserved.'} : {success: true};
  browser.rebindReference = request => (request.active === true ? capture(request) : {success: false, error: 'The tab is not this session\'s.'});
  const stale = {targetId: 'target-60', url: 'https://dashboard.example/users', documentCapability: 'cap-stale'};
  const attached = await bound('Aux.debuggerAttach', {targetId: 'target-60', reference: stale}, {windowId: 1, persistent: true});
  assert.ok(attached.sessionId);
  assert.deepEqual(attached.reference, {targetId: 'target-60', url: 'https://dashboard.example/users', documentCapability: 'cap-active-60'});
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-61', reference: {...stale, targetId: 'target-61', url: 'https://bank.example/'}}, {windowId: 1, persistent: true}),
    /can no longer follow it.*attachActiveBrowserTab\(\).*attach it again.*openTab\(url\)/);
  // ownsTarget answers for a stale reference, never ends the task.
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-61', reference: {...stale, targetId: 'target-61'}}, {windowId: 1, persistent: true}), {owned: false});
  assert.ok(((await bound('Aux.listTabs', {accountId: 7}, {windowId: 1, persistent: true})).items as unknown[]).length > 0, 'the task goes on');
  assert.deepEqual(await bound('Aux.debuggerDispatch', {sessionId: attached.sessionId, method: 'Page.enable'}, {windowId: 1, persistent: true}), {});
});

test('the front tab of the window the person is in attaches when the chat\'s window has another in front', async () => {
  const {browser, bound} = await booted();
  for (const tab of browser.tabs.values()) tab.active = false;
  browser.addTab({id: 70, windowId: 1, active: true});
  browser.addTab({id: 71, windowId: 2, active: true, url: 'https://docs.example/a'});
  browser.setFocusedWindow(2);
  const attached = await bound('Aux.debuggerAttach', {targetId: 'target-71'}, {windowId: 1, persistent: true});
  assert.equal((attached.reference as {targetId: string}).targetId, 'target-71');
});

// dev-ui-44 (4): "Tab … belongs to a different browser profile" for browser_open's tab. The daemon words ownsTarget's
// false that way (12d.4); no profile is compared: a listed tab carries no profile or context id (12d.3), and the
// daemon gives every tab the task context's one browserContextId. The native actor's tab is not the task's (12d.8).
test("browser_open's tab in the agent group: listed with 12d.3's fields only, and not owned by the REPL's task", async () => {
  const {browser, bound} = await booted();
  browser.addTab({id: 70, url: 'https://example.com/', groupId: 5});
  const item = ((await bound('Aux.listTabs', {accountId: 7}, {windowId: 1, persistent: true})).items as Record<string, unknown>[]).find(listed => listed.targetId === 'target-70')!;
  assert.deepEqual(Object.keys(item).filter(key => !['id', 'targetId', 'title', 'url', 'faviconUrl', 'active', 'windowId', 'focusedWindow', 'group'].includes(key)), []);
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-70'}, {windowId: 1, persistent: true}), {owned: false});
});

test('a click that navigates away: the page events reach the daemon under the root session, in order, then the failed call as an error; the task stays', async () => {
  const {browser, life, bound, warnings} = await booted();
  const made = await bound('Aux.createAgentTab', {url: 'https://example.com/'}, {windowId: 1, persistent: true});
  const {sessionId} = (await bound('Aux.debuggerAttach', {targetId: made.targetId}, {windowId: 1, persistent: true})) as {sessionId: string};
  const tabId = Number(made.tabId);
  const navigation: [string, object][] = [
    ['Page.frameStartedLoading', {frameId: 'main'}],
    ['Runtime.executionContextsCleared', {}],
    ['Page.frameNavigated', {frame: {id: 'main', url: 'https://www.iana.org/help/example-domains'}, type: 'Navigation'}],
    ['Runtime.executionContextCreated', {context: {id: 9, origin: 'https://www.iana.org', auxData: {frameId: 'main', isDefault: true}}}],
    ['Page.loadEventFired', {timestamp: 1}],
  ];
  const sentBefore = life.socket().sent.length;
  browser.answerDebugger = method => {
    if (method !== 'Runtime.callFunctionOn') return {};
    for (const [name, params] of navigation) life.events.onDebuggerEvent.fire({tabId}, name, params);
    return Promise.reject(new Error('{"code":-32000,"message":"Could not find object with given id"}'));
  };
  await assert.rejects(bound('Aux.debuggerDispatch', {sessionId, method: 'Runtime.callFunctionOn', params: {objectId: 'old-1', functionDeclaration: 'function(){this.click()}'}}, {windowId: 1, persistent: true}),
    {message: '{"code":-32000,"message":"Could not find object with given id"}'}, "the browser's own error text, as the daemon's client parses it");
  assert.match(warnings.join('\n'), /command failed: Aux\.runBoundBrowserAction Aux\.debuggerDispatch Runtime\.callFunctionOn/, 'the console names the page command');
  await life.clock.advance(50);
  const after = life.socket().sent.slice(sentBefore);
  const events = after.filter(frame => frame.method === 'aux.browserActionEvent').map(frame => frame.event as {method: string; sessionId: string});
  assert.deepEqual(events.map(event => [event.method, event.sessionId]), navigation.map(([name]) => [name, sessionId]), 'every navigation event, in order, under the root id');
  const replyAt = after.findIndex(frame => frame.method === undefined && typeof frame.error === 'string' && frame.error.includes('-32000'));
  const lastEventAt = after.findLastIndex(frame => frame.method === 'aux.browserActionEvent');
  assert.ok(replyAt > lastEventAt, 'the events are sent before the failed call is answered, as the browser gave them');
  browser.answerDebugger = () => ({frameTree: {frame: {id: 'main', url: 'https://www.iana.org/help/example-domains'}}});
  assert.equal(((await bound('Aux.debuggerDispatch', {sessionId, method: 'Page.getFrameTree'}, {windowId: 1, persistent: true})) as {frameTree: {frame: {url: string}}}).frameTree.frame.url, 'https://www.iana.org/help/example-domains', 'the task and its session stay');
});

// The opt-in trace (dev-ui-47): one line per bound command and per forwarded or dropped event.
test('the trace: off by default; on, every bound command with its time and outcome, a command with no reply, and each event forwarded or dropped', async () => {
  const {browser, life, bound, infos} = await booted();
  const made = await bound('Aux.createAgentTab', {url: 'https://example.com/'}, {windowId: 1, persistent: true});
  assert.equal(infos.some(line => line.startsWith('trace ')), false, 'off unless asked for');
  await life.chrome.storage.session.set({'aux.worker.trace.v1': true});
  await settle();
  assert.ok(infos.includes("trace on"));
  const {sessionId} = (await bound('Aux.debuggerAttach', {targetId: made.targetId}, {windowId: 1, persistent: true})) as {sessionId: string};
  assert.ok(infos.some(line => /^trace → #\d+ Aux\.runBoundBrowserAction Aux\.debuggerAttach$/.test(line)));
  assert.ok(infos.some(line => /^trace ← #\d+ Aux\.runBoundBrowserAction Aux\.debuggerAttach \d+ ms ok$/.test(line)));
  // An event forwarded, and one dropped.
  life.events.onDebuggerEvent.fire({tabId: Number(made.tabId)}, 'Page.frameNavigated', {frame: {id: 'main-frame-1', url: 'https://www.iana.org/'}});
  life.events.onDebuggerEvent.fire({tabId: Number(made.tabId), sessionId: 'stranger'}, 'Runtime.consoleAPICalled', {});
  await settle();
  assert.ok(infos.includes(`trace event Page.frameNavigated session=${sessionId.slice(0, 8)} frame=main-fra (main)`));
  assert.ok(infos.includes('trace event dropped Runtime.consoleAPICalled tab=' + made.tabId + ' session=stranger (unknown child session)'));
  // A command the browser never answers: reported while it waits.
  browser.answerDebugger = method => (method === 'Runtime.callFunctionOn' ? new Promise(() => {}) : {});
  void bound('Aux.debuggerDispatch', {sessionId, method: 'Runtime.callFunctionOn', params: {objectId: 'o-1', functionDeclaration: 'function(){this.click()}'}}, {windowId: 1, persistent: true}).catch(() => {});
  for (let turn = 0; turn < 50 && !infos.some(line => /^trace → .*Runtime\.callFunctionOn/.test(line)); turn++) await settle(1);
  await life.clock.advance(5_100);
  assert.ok(infos.some(line => new RegExp(`^trace … #\\d+ Aux\\.runBoundBrowserAction Aux\\.debuggerDispatch Runtime\\.callFunctionOn session=${sessionId.slice(0, 8)} no reply after 5 s$`).test(line)), infos.filter(line => line.includes('…')).join('\n'));
  await life.chrome.storage.session.set({'aux.worker.trace.v1': false});
  await settle();
  assert.ok(infos.includes('trace off'));
});

test("the trace's switch in an address: an Aux page opened with aux-worker-trace=1 turns it on, =0 off; nothing else does", async () => {
  const {browser, life, infos} = await booted();
  const open = (id: number, url: string) => {
    browser.addTab({id, url});
    life.events.onCreated.fire(browser.tabs.get(id)!);
  };
  open(80, 'https://example.com/?aux-worker-trace=1');
  open(81, `chrome-extension://${EXTENSION_ID}/aux-app.html`);
  await settle();
  assert.equal(browser.session['aux.worker.trace.v1'], undefined, 'a web page, or an Aux page without the switch, changes nothing');
  open(82, `chrome-extension://${EXTENSION_ID}/aux-app.html?aux-worker-trace=1`);
  await settle();
  assert.deepEqual([browser.session['aux.worker.trace.v1'], infos.at(-1)], [true, 'trace on']);
  // The same address loaded again in a tab: a URL change.
  life.events.onUpdated.fire(82, {url: `chrome-extension://${EXTENSION_ID}/aux-settings.html?aux-worker-trace=0`}, browser.tabs.get(82)!);
  await settle();
  assert.deepEqual([browser.session['aux.worker.trace.v1'], infos.at(-1)], [false, 'trace off']);
});

test('12d.2: a new tab with no target on its first reads is found by the retrying read; one that never has one is closed, with the error today gives', async () => {
  const {browser, bound} = await booted();
  browser.targetLag = 3;
  const made = await bound('Aux.createAgentTab', {url: 'https://a.example/'}, {windowId: 1, persistent: true});
  assert.equal(made.targetId, `target-${made.tabId}`, 'the fourth read has it');
  browser.targetLag = 5;
  await assert.rejects(bound('Aux.createAgentTab', {url: 'https://b.example/'}, {windowId: 1, persistent: true}), {message: /^No debugger target found for 1 Chrome tab\(s\) after 5 attempts \(\d+ debugger targets\)$/});
  assert.equal([...browser.tabs.values()].some(tab => tab.url === 'https://b.example/'), false, 'the tab with no target is closed again');
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-404'}, {windowId: 1, persistent: true}), {owned: false});
  // A target that never resolves is a tab already gone: its close says so (N1).
  assert.deepEqual(await bound('Aux.controlTab', {action: 'close', targetId: 'target-404'}, {windowId: 1, persistent: true}), {action: 'close', closed: false, gone: true, targetId: 'target-404'});
});

test('12d.4 and 12d.5: a task needs its owner; an agent tab is a web page or about:blank, in the task window; listTabs in a task is the owner\'s tabs', async () => {
  const {browser, run, bound} = await booted();
  await assert.rejects(run('Aux.runBoundBrowserAction', {taskId: TASK, context: null, command: {method: 'Aux.listTabs', params: {}}}, {windowId: 1}), {message: ERRORS.owner}, 'no context to own the task');
  await assert.rejects(bound('Aux.createAgentTab', {url: 'chrome://settings'}, {windowId: 1}), {message: 'The task can open only web pages or about:blank.'});
  assert.ok((await bound('Aux.createAgentTab', {url: 'about:blank'}, {windowId: 1})).targetId);
  browser.addTab({id: 9, windowId: 2, title: '  Spaced  '});
  const listed = (await bound('Aux.listTabs', {}, {windowId: 1})).items as {windowId: number}[];
  assert.ok(listed.some(item => item.windowId === 1) && listed.some(item => item.windowId === 2), 'every window of the owner\'s');
  assert.equal(((await run('Aux.listTabs', {})).items as {targetId: string; title: string}[]).find(item => item.targetId === 'target-9')?.title, 'Spaced', 'bare, every window; titles trimmed');
});

test('12d.5: a tab a link opens is adopted even when its target comes late, so the daemon hears of the click', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  browser.addTab({id: 40, url: 'https://iana.example/', openerTabId: 2});
  browser.lagging.set(40, 2);
  life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId: 40});
  await life.clock.advance(800);
  const created = life.socket().sent.filter(frame => frame.method === 'aux.browserActionEvent').map(frame => frame.event as {method: string; params: {targetInfo?: {targetId: string; openerId?: string}}}).find(event => event.method === 'Target.targetCreated' && event.params.targetInfo?.targetId === 'target-40');
  assert.equal(created?.params.targetInfo?.openerId, 'target-2');
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-40'}, {windowId: 1, persistent: true}), {owned: true});
});

test("12d.7: a chosen tab's reference names its target, and its download lease its document; the browser detaching tells the daemon", async () => {
  const {browser, life, bound} = await booted();
  const reference = {targetId: 'target-2', url: 'https://example.com/2', documentCapability: 'cap-2'};
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-2', reference: {...reference, targetId: 'target-1'}}, {windowId: 1, persistent: true}), {message: 'The selected document target changed.'});
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-2', reference}, {windowId: 1, persistent: true}), {owned: true});
  const {sessionId} = await bound('Aux.debuggerAttach', {targetId: 'target-2', reference}, {windowId: 1, persistent: true});
  assert.deepEqual(browser.debuggerCommands.find(command => command.method === 'Aux.beginDownloads')?.params, {__auxDocumentCapability: 'cap-2'});
  browser.tabs.delete(2);
  life.events.onDebuggerDetach.fire({tabId: 2}, 'target_closed');
  await settle();
  const detached = life.socket().sent.filter(frame => frame.method === 'aux.browserActionEvent').map(frame => frame.event as {method: string; params: object; sessionId?: string}).at(-1);
  assert.deepEqual(detached, {method: 'Target.detachedFromTarget', params: {sessionId, targetId: 'target-2', targetClosed: true}, sessionId});
});

test('a task ends with its command unless persistent; a profile change closes every task and its debugger', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: false});
  assert.deepEqual([...browser.attached], [], 'not persistent: closed, and the debugger with it');
  const {sessionId} = await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  assert.deepEqual(await bound('Aux.debuggerDispatch', {sessionId, method: 'Page.enable'}, {windowId: 1, persistent: true}), {});
  assert.deepEqual([...browser.attached], [2]);
  browser.profile.cookieRestoreEpoch = 'r2';
  await assert.rejects(bound('Aux.debuggerDispatch', {sessionId, method: 'Page.enable'}, {windowId: 1, context: {accountId: 7, profileId: 'profile-1', browserContextId: 'bc-1', cookieBindingEpoch: 'e1', cookieRestoreEpoch: 'r1', hasAccountSession: true, windowId: 1}}), {message: ERRORS.changed});
  const again = await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, taskId: OTHER, persistent: true}).catch(failure => failure.message);
  assert.equal(typeof again === 'string' ? again : 'attached', 'attached', 'the tab was freed when the changed task closed');
  life.events.onProfileContextChanged.fire();
  await settle();
  assert.deepEqual([[...browser.attached], browser.session[slotKey('tasks')]], [[], {}]);
});

// ---- Picks (point 5)

const CHAT = {id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/main.html#/u/7/tasks/chat-1`, tab: {id: 50, windowId: 1, url: `chrome-extension://${EXTENSION_ID}/main.html#/u/7/tasks/chat-1`}};

test('picks are kept sixteen deep; the first chat to claim one has it; the agent reads it without its crop', async () => {
  const {browser, life, bound} = await booted();
  browser.session[PICKER_KEY] = {picks: Array.from({length: 16}, (_, index) => ({id: `pick_${index}`, label: 'button', cropPng: 'data:image/png;base64,AAAA'}))};
  const ask = (request: object, sender: object = CHAT) => life.send({type: 'aux-picker', ...request}, sender) as Promise<Record<string, unknown>>;
  assert.equal(((await ask({op: 'list'})).picks as unknown[]).length, 16);
  assert.deepEqual((await ask({op: 'claim', id: 'pick_3'})).ok, true);
  const rival = {...CHAT, url: CHAT.url.replace('chat-1', 'chat-2'), tab: {...CHAT.tab, url: CHAT.url.replace('chat-1', 'chat-2')}};
  assert.deepEqual(await ask({op: 'claim', id: 'pick_3'}, rival), {ok: false});
  assert.equal(((await ask({op: 'list'}, rival)).picks as unknown[]).length, 15, "a claimed pick is its chat's alone");
  assert.deepEqual(await ask({op: 'comment', id: 'pick_3', comment: 'make this blue'}), {ok: true});
  assert.deepEqual(await bound('Aux.readPick', {id: 'pick_3'}), {pick: {id: 'pick_3', label: 'button', claimedBy: 'chat-1', owner: {accountId: '7', sessionId: 'chat-1'}, comment: 'make this blue'}});
  assert.deepEqual(await bound('Aux.readPick', {id: 'nothing'}), {pick: null});
  await ask({op: 'release', id: 'pick_3'}, rival);
  await ask({op: 'release', id: 'pick_3'});
  assert.equal(((await ask({op: 'list'})).picks as unknown[]).length, 15, "only its own chat may release a claimed pick");
  assert.deepEqual(await ask({op: 'list'}, {id: 'another-extension', url: 'https://example.com/'}), {ok: false, error: 'Only an Aux page may use the picker.'});
});

test('the picker starts only on a local page no agent is working in; a worker killed while it is armed does not leave the tab held', async t => {
  // The picker module keeps real timers (a minute while armed); a killed worker's must not hold this process open.
  t.mock.timers.enable({apis: ['setTimeout']});
  const started = world();
  const {browser, life, bound} = await booted(started);
  const ask = (request: object) => life.send({type: 'aux-picker', ...request}, CHAT) as Promise<Record<string, unknown>>;
  assert.deepEqual(await ask({op: 'start', tabId: 1}), {ok: false, error: 'The picker works on local dev pages only.'});
  browser.addTab({id: 20, url: 'http://localhost:5173/'});
  earlier(browser, {'target-20': 20});
  await bound('Aux.debuggerAttach', {targetId: 'target-20'}, {windowId: 1, persistent: true});
  assert.deepEqual(await ask({op: 'start', tabId: 20}), {ok: false, error: 'An agent is working in this tab, so the picker stays off it.'});
  await bound('Aux.debuggerCloseTask', {}, {windowId: 1});
  assert.deepEqual(await ask({op: 'start', url: 'http://localhost:5173/app'}), {ok: true}, 'found by its origin in the asking page\'s window');
  await settle();
  assert.deepEqual([...browser.attached], [20]);
  assert.ok(browser.debuggerCommands.some(command => command.method === 'Overlay.setInspectMode' && (command.params as {mode: string}).mode === 'searchForNode'));
  await assert.rejects(bound('Aux.debuggerAttach', {targetId: 'target-20'}, {windowId: 1}), /picking an element in this tab/);
  // A worker killed while the picker is armed leaves the debugger attached; the next one releases it.
  life.kill();
  const next = started.boot();
  await next.worker.started;
  assert.deepEqual([...browser.attached], []);
  assert.deepEqual(browser.session[slotKey('own-attachments')], []);
});

// ---- The tab preview stream (point 12)

test('a visible subscriber gets the stream id; a hidden one, a missing tab and a second watcher are told why not; the lease is not closed while one watches', async () => {
  const {browser, life} = await booted();
  const port = fakePort('aux.tab-preview.stream', CHAT);
  life.events.onConnect.fire(port);
  port.receive({type: 'subscribe', targetId: 'target-2'});
  await settle();
  assert.deepEqual(port.posted, [{type: 'stream-id', streamId: 'stream-2'}], 'no viewport when the tab has no size');
  life.events.onUpdated.fire(2, {status: 'loading'}, browser.tabs.get(2)!);
  life.events.onUpdated.fire(2, {status: 'complete'}, browser.tabs.get(2)!);
  await settle();
  assert.equal(port.posted.length, 1, 'navigation does not replace the existing capture');
  const second = fakePort('aux.tab-preview.stream', CHAT);
  life.events.onConnect.fire(second);
  second.receive({type: 'subscribe', targetId: 'target-2'});
  await settle();
  assert.deepEqual(second.posted, [{type: 'fallback', reason: 'capture-failed'}]);

  port.receive({type: 'visibility', visible: false});
  await settle();
  assert.deepEqual(port.posted.at(-1), {type: 'fallback', reason: 'not-visible'});
  second.receive({type: 'retry'});
  await settle();
  assert.deepEqual(second.posted.at(-1), {type: 'stream-id', streamId: 'stream-2'}, 'a finished card holding its picture does not hold the capture');
  second.receive({type: 'subscribe', targetId: 'target-404'});
  // A target that is not there is read five times over about 750 ms before it counts as gone (12d.2).
  await life.clock.advance(800);
  assert.deepEqual(second.posted.at(-1), {type: 'fallback', reason: 'no-tab'});

  const requestId = 'aaaaaaaa-0000-4000-8000-000000000009';
  life.events.onUiMigrationWorkerControl.fire({requestId, operation: 'prepare'});
  await settle();
  assert.equal(JSON.parse(browser.leaseReplies.at(-1)!.resultJson).closed, false);
  second.receive({type: 'retry'});
  await life.clock.advance(800);
  assert.deepEqual(second.posted.at(-1), {type: 'fallback', reason: 'no-tab'});
  second.receive({type: 'retry'});
  await life.clock.advance(800);
  assert.deepEqual(second.posted.at(-1), {type: 'fallback', reason: 'target-unavailable'});
  life.events.onUiMigrationWorkerControl.fire({requestId, operation: 'read'});
  await settle();
  assert.equal(JSON.parse(browser.leaseReplies.at(-1)!.resultJson).closed, true, 'an unavailable target does not keep the lease alive');

  port.close();
  second.close();
  life.events.onUiMigrationWorkerControl.fire({requestId, operation: 'read'});
  await settle();
  assert.equal(JSON.parse(browser.leaseReplies.at(-1)!.resultJson).closed, true);
});

test("capture's ⇧⌘ press on a page goes to the browser's own capture, held to that page's top document", async () => {
  const {browser, life} = await booted();
  const page = {...PAGE(1), frameId: 0, documentId: 'doc-1'};
  const captures = () => browser.native.filter(call => call.call === 'startPageCapture').map(call => call.request);
  assert.deepEqual(await life.send({type: 'capture:press'}, page), {ok: true});
  const refused = {ok: false, error: 'Capture must start from the current page.'};
  assert.deepEqual(await life.send({type: 'capture:press'}, {...page, frameId: 3}), refused, 'a sub-frame may not ask');
  assert.deepEqual(await life.send({type: 'capture:press'}, PAGE(1)), refused, 'nor a sender without its document');
  assert.deepEqual(captures(), [{tabId: 1, documentId: 'doc-1', press: true}], 'the browser follows its own record of the press');
});

// ---- Popup provenance (12c)

test('a background page owns its popup exactly once, even when the tab strip names the foreground tab', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  const route = {windowId: 1, persistent: true};
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, route);
  // The active tab (1) and the agent's inactive tab (2) can open identical URLs.
  // Chromium emits tabs.onCreated first, and reports only that event for a duplicate.
  for (const id of [30, 31, 32]) {
    browser.addTab({id, url: 'about:blank', openerTabId: id === 30 ? 1 : 2});
    life.events.onCreated.fire(browser.tabs.get(id)!);
  }
  life.events.onCreatedNavigationTarget.fire({sourceTabId: 1, tabId: 31});
  life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId: 30});
  life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId: 30});
  await life.clock.advance(200);
  const events = life.socket().sent.filter(frame => frame.method === 'aux.browserActionEvent').map(frame => frame.event);
  assert.deepEqual(events, [{method: 'Target.targetCreated', params: {targetInfo: {
    targetId: 'target-30', openerId: 'target-2', type: 'page', url: 'about:blank', title: '', browserContextId: 'bc-1',
  }}}]);
  assert.deepEqual(browser.session[TASK_TABS_KEY], {[OWNER]: {'target-2': 2, 'target-30': 30}});
});

test('a popup from a chosen tab requires its live reference, including when the opener is in another window', async () => {
  const {browser, life, bound} = await booted();
  const reference = {targetId: 'target-2', url: 'https://example.com/2', documentCapability: 'cap-2'};
  await bound('Aux.debuggerAttach', {targetId: 'target-2', reference}, {windowId: 1, persistent: true});
  for (const tabId of [30, 31]) {
    browser.addTab({id: tabId, windowId: 2});
    if (tabId === 31) browser.validateReferences = () => ({success: false});
    life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId});
    await life.clock.advance(200);
  }
  assert.deepEqual(browser.session[TASK_TABS_KEY], {[OWNER]: {'target-30': 30}});
});

test('a popup awaiting a late debugger target cannot outlive the attachment that opened it', async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2});
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true});
  browser.addTab({id: 30});
  browser.lagging.set(30, 2);
  life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId: 30});
  await settle();
  life.events.onDebuggerDetach.fire({tabId: 2}, 'target_closed');
  await life.clock.advance(800);
  assert.deepEqual(browser.session[TASK_TABS_KEY], {[OWNER]: {'target-2': 2}});
});

test("a tab opened from a task's attached tab becomes the task's, told to the daemon; when it closes the task is told too", async () => {
  const {browser, life, bound} = await booted();
  earlier(browser, {'target-2': 2}, 'chat-1');
  await bound('Aux.debuggerAttach', {targetId: 'target-2'}, {windowId: 1, persistent: true, owner: 'chat-1'});
  browser.addTab({id: 30, url: 'https://popup.example/', title: 'Sign in', openerTabId: 2});
  life.events.onCreatedNavigationTarget.fire({sourceTabId: 2, tabId: 30});
  await life.clock.advance(200);
  const events = () => life.socket().sent.filter(frame => frame.method === 'aux.browserActionEvent').map(frame => (frame.event as {method: string; params: unknown}));
  assert.deepEqual(events().at(-1), {method: 'Target.targetCreated', params: {targetInfo: {targetId: 'target-30', type: 'page', title: 'Sign in', url: 'https://popup.example/', openerId: 'target-2', browserContextId: 'bc-1'}}});
  assert.deepEqual(browser.session[TASK_TABS_KEY], {'chat-1': {'target-2': 2, 'target-30': 30}});

  // A real window.open from the task may land in another window. Unrelated
  // and private tabs still belong to the person.
  browser.addTab({id: 31, openerTabId: 1});
  browser.addTab({id: 32, windowId: 2, openerTabId: 2});
  browser.addTab({id: 33, incognito: true, openerTabId: 2});
  for (const id of [31, 32, 33]) life.events.onCreatedNavigationTarget.fire({sourceTabId: id === 31 ? 1 : 2, tabId: id});
  await life.clock.advance(200);
  assert.deepEqual(events().filter(event => event.method === 'Target.targetCreated')
    .map(event => (event.params as {targetInfo: {targetId: string}}).targetInfo.targetId), ['target-30', 'target-32']);
  const task = {windowId: 1, persistent: true, owner: 'chat-1'};
  assert.deepEqual(await bound('Aux.ownsTarget', {targetId: 'target-32'}, task), {owned: true});
  await bound('Aux.debuggerAttach', {targetId: 'target-32'}, task);
  assert.ok(browser.attached.has(32));

  browser.tabs.delete(30);
  life.events.onRemoved.fire(30, {windowId: 1, isWindowClosing: false});
  await settle();
  assert.deepEqual(events().at(-1), {method: 'Target.targetDestroyed', params: {targetId: 'target-30'}});
});

test('a close is "gone" only when a read of the browser\'s targets succeeded and lacks the tab; a failed read stays an error', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true}), store = createState(fakeBrowser().wake().chrome.storage.session, lease);
  const facts = {profileId: 'profile-1', boundAccountId: 7, isRegular: true, isOffTheRecord: false, isSignInPaused: false, isCookieRestorePending: false,
    browserContextId: 'ctx', cookieBindingEpoch: 'b', cookieRestoreEpoch: 'r', hasAccountSession: false};
  let targets: () => Promise<Record<string, string>> = async () => ({});
  const tasks = createTasks({facts: async () => facts, window: async () => ({type: 'normal'}), userAgent: 'ua', tasks: store.slot<Tasks>('tasks', {}), taskTabs: store.slot<TaskTabs>('taskTabs', {}),
    tabOfTarget: async () => { throw new Error('No Chrome tab found for target target-4 after 5 attempts (0 debugger targets)'); }, targetsNow: () => targets(), targetFor: async () => 'target-4',
    debug: () => undefined, closeDebugger: async () => {}, waitBoundDownload: async () => ({}), validates: async () => true,
    commands: {'Aux.controlTab': async () => assert.fail('a gone tab is not closed again')}, emit: () => true});
  const context = {signal: new AbortController().signal, route: {accountId: 7, profileId: 'profile-1', browserMode: 'default'}, windowId: 1, isExplicit: true, emit: () => true} as never;
  const close = async () => tasks.run({taskId: TASK, context: await tasks.context({}, context), command: {method: 'Aux.controlTab', params: {action: 'close', targetId: 'target-4'}}, persistent: true, owner: OWNER}, context);
  assert.deepEqual(await close(), {action: 'close', closed: false, gone: true, targetId: 'target-4'});
  targets = async () => { throw new Error('chrome.debugger.getTargets failed'); };
  await assert.rejects(close(), {message: 'chrome.debugger.getTargets failed'});
});

test('closing a task stops a download wait that is only waiting for a download to appear (N6)', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true}), store = createState(fakeBrowser().wake().chrome.storage.session, lease);
  const facts = {profileId: 'profile-1', boundAccountId: 7, isRegular: true, isOffTheRecord: false, isSignInPaused: false, isCookieRestorePending: false,
    browserContextId: 'ctx', cookieBindingEpoch: 'b', cookieRestoreEpoch: 'r', hasAccountSession: false};
  const closes: string[] = [];
  // The real wait looks at its signal between polls (bound-downloads.ts): a download that never comes is never read.
  const tasks = createTasks({facts: async () => facts, window: async () => ({type: 'normal'}), userAgent: 'ua', tasks: store.slot<Tasks>('tasks', {}), taskTabs: store.slot<TaskTabs>('taskTabs', {}),
    tabOfTarget: async () => ({id: 4, windowId: 1, url: 'https://example.com/'}), targetsNow: async () => ({}), targetFor: async () => 'target-4',
    debug: () => undefined, closeDebugger: async taskId => void closes.push(taskId),
    waitBoundDownload: (_task, _tab, _params, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true})),
    validates: async () => true, commands: {}, emit: () => true});
  const context = {signal: new AbortController().signal, route: {accountId: 7, profileId: 'profile-1', browserMode: 'default'}, windowId: 1, isExplicit: true, emit: () => true} as never;
  const waiting = tasks.run({taskId: TASK, context: await tasks.context({}, context), command: {method: 'Aux.waitBoundDownload', params: {targetId: 'target-4'}}, persistent: true, owner: OWNER}, context);
  await new Promise(resolve => setTimeout(resolve, 10));
  await tasks.closeAll();
  await assert.rejects(waiting, {message: ERRORS.closing});
  assert.deepEqual(closes, [TASK, TASK]);
});

test('closing a task waits for a download being read, which needs its tab\'s debugger, before it detaches anything', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true}), store = createState(fakeBrowser().wake().chrome.storage.session, lease);
  const facts = {profileId: 'profile-1', boundAccountId: 7, isRegular: true, isOffTheRecord: false, isSignInPaused: false, isCookieRestorePending: false,
    browserContextId: 'ctx', cookieBindingEpoch: 'b', cookieRestoreEpoch: 'r', hasAccountSession: false};
  const closes: string[] = [];
  let finishRead!: (value: unknown) => void;
  const tasks = createTasks({facts: async () => facts, window: async () => ({type: 'normal'}), userAgent: 'ua', tasks: store.slot<Tasks>('tasks', {}), taskTabs: store.slot<TaskTabs>('taskTabs', {}),
    tabOfTarget: async () => ({id: 4, windowId: 1, url: 'https://example.com/'}), targetsNow: async () => ({}), targetFor: async () => 'target-4',
    debug: () => undefined, closeDebugger: async taskId => void closes.push(taskId), waitBoundDownload: () => new Promise(resolve => { finishRead = resolve; }),
    validates: async () => true, commands: {}, emit: () => true});
  const context = {signal: new AbortController().signal, route: {accountId: 7, profileId: 'profile-1', browserMode: 'default'}, windowId: 1, isExplicit: true, emit: () => true} as never;
  const sent = await tasks.context({}, context);
  const reading = tasks.run({taskId: TASK, context: sent, command: {method: 'Aux.waitBoundDownload', params: {targetId: 'target-4'}}, persistent: true, owner: OWNER}, context);
  await new Promise(resolve => setTimeout(resolve, 10));
  const closing = tasks.closeAll();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(closes, [], 'the read still has its debugger');
  finishRead({guid: 'g'});
  // The read ended whole (its lease's pending reads are none), and the task it ended in is closing.
  await assert.rejects(reading, {message: ERRORS.closing});
  await closing;
  assert.deepEqual(closes, [TASK, TASK]);
});

test('closing a task tab prunes both tasks and aux.taskTabs.v1, emits Target.targetDestroyed, and notifies even a frozen preview subscriber', async () => {
  const {browser, life, bound} = await booted();
  const created = (await bound('Aux.createAgentTab', {url: 'https://dash.cloudflare.com/'}, {windowId: 1, persistent: true})) as {tabId: number; targetId: string};
  assert.equal((browser.session[TASK_TABS_KEY] as Record<string, Record<string, number>>)[OWNER]?.[created.targetId], created.tabId);

  // Subscribe a preview port and freeze it (visible=false, like a completed LiveView PiP card).
  const port = fakePort('aux.tab-preview.stream', CHAT);
  life.events.onConnect.fire(port);
  port.receive({type: 'subscribe', targetId: created.targetId});
  await settle();
  port.receive({type: 'visibility', visible: false});
  await settle();

  // User closes the agent tab.
  browser.tabs.delete(created.tabId);
  life.events.onRemoved.fire(created.tabId, {windowId: 1, isWindowClosing: false});
  await settle();

  assert.equal((browser.session[TASK_TABS_KEY] as Record<string, Record<string, number>>)[OWNER]?.[created.targetId], undefined, 'aux.taskTabs.v1 pruned on close');
  assert.equal((browser.session[slotKey('tasks')] as Record<string, {created: Record<string, number>}>)[TASK]?.created[created.targetId], undefined, 'tasks.created pruned on close');
  assert.ok(
    life.socket().sent.some(frame => {
      const event = (frame as {event?: {method?: string; params?: {targetId?: string}}}).event;
      return event?.method === 'Target.targetDestroyed' && event.params?.targetId === created.targetId;
    }),
    'daemon receives Target.targetDestroyed immediately',
  );
  assert.deepEqual(port.posted.at(-1), {type: 'fallback', reason: 'closed'}, 'frozen preview subscriber is notified immediately of tab close');
  port.close();
});

test('cancelling Aux.createAgentTab mid-flight removes the newly created tab instead of leaking an orphan Untitled tab', async () => {
  const {browser, life, context} = await booted();
  const tabsBefore = browser.tabs.size;
  const ctx = await context(1);
  const originalCreate = life.chrome.tabs.create;
  let resumeCreate!: () => void;
  const createdGate = new Promise<void>(resolve => { resumeCreate = resolve; });
  let startedCreate!: () => void;
  const createEntered = new Promise<void>(resolve => { startedCreate = resolve; });
  life.chrome.tabs.create = async options => {
    startedCreate();
    await createdGate;
    return originalCreate(options);
  };
  const cmdId = 9001;
  life.socket().receive({
    method: 'runCommand',
    id: cmdId,
    route: {accountId: 7, profileId: 'profile-1', browserMode: 'default', windowId: 1},
    command: {
      method: 'Aux.runBoundBrowserAction',
      params: {taskId: TASK, context: ctx, command: {method: 'Aux.createAgentTab', params: {url: 'about:blank'}}, persistent: true, owner: OWNER},
    },
  });
  await createEntered;
  life.socket().receive({method: 'cancelCommand', id: cmdId});
  resumeCreate();
  await settle();
  const reply = life.socket().sent.find(frame => frame.id === cmdId && frame.method === undefined) as {error?: string} | undefined;
  assert.ok(reply?.error && /cancel/i.test(reply.error), `expected cancelled reply, got ${JSON.stringify(reply)}`);
  assert.equal(browser.tabs.size, tabsBefore, 'cancelled createAgentTab leaves no orphan about:blank tab behind');
});

test('contextEpoch collapses triple contextFor checks to 1 per command, coalesces concurrent profile reads, and caches windows', async () => {
  const {life, bound, context} = await booted();
  let profileReads = 0, windowReads = 0;
  const origProfile = life.chrome.auxAccount.getProfileContext;
  const origWindows = life.chrome.windows.getAll;
  life.chrome.auxAccount.getProfileContext = async () => { profileReads++; return origProfile(); };
  life.chrome.windows.getAll = async () => { windowReads++; return origWindows(); };
  const ctx = await context(1);
  profileReads = 0;
  windowReads = 0;
  // Two serial bound commands on the same window: 1 getProfileContext each (down from 3x per command) and 0 windows.getAll.
  await bound('Aux.uiLanguage', {}, {windowId: 1, context: ctx, persistent: true});
  await bound('Aux.uiLanguage', {}, {windowId: 1, context: ctx, persistent: true});
  assert.equal(profileReads, 2, 'collapses pre/post contextFor checks to 1 getProfileContext per command');
  assert.equal(windowReads, 0, 'windowCache stays warm without calling windows.getAll on every command');
  // Two concurrent bound commands coalesce into a single in-flight getProfileContext read.
  profileReads = 0;
  await Promise.all([
    bound('Aux.uiLanguage', {}, {windowId: 1, context: ctx, persistent: true}),
    bound('Aux.uiLanguage', {}, {windowId: 1, context: ctx, persistent: true}),
  ]);
  assert.equal(profileReads, 1, 'concurrent commands share one in-flight getProfileContext IPC');
  // onProfileContextChanged invalidates windowCache so the next window check refreshes cleanly.
  life.events.onProfileContextChanged.fire();
  await context(1);
  assert.equal(windowReads, 1, 'onProfileContextChanged invalidates windowCache');
});

test('windows.onRemoved during an in-flight windows.getAll never resurrects the closed window into windowCache', async () => {
  const browser = fakeBrowser();
  const server = fakeDaemon();
  browser.addTab({id: 1, windowId: 1, active: true});
  const clock = fakeClock(1_000_000);
  const life = browser.wake();
  const removedListeners: Array<(windowId: number) => void> = [];
  const createdListeners: Array<(win: {id?: number; type?: string; incognito?: boolean}) => void> = [];
  let liveWindows: Array<{id: number; type: string; focused?: boolean}> = [{id: 1, type: 'normal', focused: true}];
  let releaseFirstGetAll!: () => void;
  let firstGetAllStarted!: () => void;
  const firstGetAllEntered = new Promise<void>(resolve => { firstGetAllStarted = resolve; });
  const firstGetAllGate = new Promise<void>(resolve => { releaseFirstGetAll = resolve; });
  let getAllCalls = 0;

  const chromeWithWindowEvents = {
    ...life.chrome,
    windows: {
      ...life.chrome.windows,
      getAll: async () => {
        const call = ++getAllCalls;
        const snapshot = liveWindows.map(win => ({...win}));
        if (call === 1) {
          firstGetAllStarted();
          await firstGetAllGate;
        }
        return snapshot;
      },
      onRemoved: {addListener: (fn: (windowId: number) => void) => void removedListeners.push(fn)},
      onCreated: {addListener: (fn: (win: {id?: number; type?: string; incognito?: boolean}) => void) => void createdListeners.push(fn)},
    },
  };
  const worker = startWorker({
    chrome: chromeWithWindowEvents as never,
    daemon: server.daemon,
    openSocket: () => server.openSocket(),
    now: clock.now,
    timer: clock.timer,
    uuid: counter(),
    isServiceWorker: true,
    warn: () => {},
    info: () => {},
    config: {lassoErrorMarker: undefined, notificationIcon: 'icon.png', agentGroupTitle: 'Agent Tabs'},
    userAgent: 'test-agent',
  });
  await worker.started;
  const socket = () => server.connection()!;
  let cmdId = 500;
  const startContext = (windowId: number) => {
    const id = ++cmdId;
    socket().receive({
      method: 'runCommand',
      id,
      route: {accountId: 7, profileId: 'profile-1', browserMode: 'default', windowId},
      command: {method: 'Aux.getBrowserActionContext', params: {}},
    });
    return id;
  };
  const awaitReply = async (id: number) => {
    let reply: {result?: unknown; error?: string} | undefined;
    for (let turn = 0; !reply && turn < 100; turn++) {
      await clock.advance(5);
      reply = socket().sent.find(frame => frame.id === id && frame.method === undefined);
    }
    return reply;
  };

  // Start a lookup for window 1 while getAll is held in flight, then close window 1 before getAll resolves.
  const firstId = startContext(1);
  await firstGetAllEntered;
  liveWindows = [];
  for (const fn of removedListeners) fn(1);
  releaseFirstGetAll();

  const firstReply = await awaitReply(firstId);
  assert.equal(firstReply?.error, ERRORS.changed, 'closed window is not resurrected from stale in-flight getAll');

  // Verify windowCache stayed empty for window 1 (a second check still rejects).
  const secondId = startContext(1);
  const secondReply = await awaitReply(secondId);
  assert.equal(secondReply?.error, ERRORS.changed, 'subsequent lookup still sees closed window as gone');

  // Verify windows.onCreated populates cache cleanly and is not wiped by a concurrent stale getAll.
  liveWindows = [{id: 2, type: 'normal', focused: true}];
  for (const fn of createdListeners) fn({id: 2, type: 'normal'});
  const callsBeforeHit = getAllCalls;
  const createdId = startContext(2);
  const createdReply = await awaitReply(createdId);
  assert.equal(createdReply?.error, undefined, 'newly created window is immediately valid');
  assert.equal(getAllCalls, callsBeforeHit, 'onCreated warmed windowCache without extra getAll IPC');
});

test('Slipstream gestures follow the selected strip by ID, including identical pages and New Tab, without claiming user tabs', async () => {
  const {browser, bound, life} = await booted();
  browser.addTab({windowId: 2, id: 30, active: false, index: 2, url: 'chrome://newtab/'});
  browser.addTab({windowId: 2, id: 20, active: false, index: 1, title: 'Twin', url: 'https://example.org'});
  browser.addTab({windowId: 2, id: 10, active: true, index: 0, title: 'Twin', url: 'https://example.org'});
  const update = life.chrome.tabs.update;
  life.chrome.tabs.update = async (id, change) => {
    const tab = await update(id, change);
    for (const other of browser.tabs.values()) if (other.windowId === tab.windowId && other.id !== id) other.active = false;
    return tab;
  };
  browser.setFocusedWindow(2);
  const issue = (action: string, activeTabId: number, windowId = 2) => bound('Aux.liveTab', {action, activeTabId}, {windowId});
  await assert.rejects(bound('Aux.liveTab', {action: 'nextTab', activeTabId: 10}), {message: ERRORS.window});
  assert.deepEqual(await issue('nextTab', 10), {tabId: 20});
  assert.deepEqual(await issue('previousTab', 20), {tabId: 10});
  assert.deepEqual(await issue('previousTab', 10), {tabId: 30});
  const listed = await bound('Aux.listTabs', {liveSelection: true});
  assert.deepEqual(listed.selection, {id: 30, windowId: 2});
  await assert.rejects(issue('closeTab', 10), /selected Aux tab changed/);
  await assert.rejects(issue('closeTab', 1, 1), /selected Aux tab changed/);
  assert.deepEqual(await issue('nextTab', 30), {tabId: 10});
  assert.deepEqual(await issue('previousTab', 10), {tabId: 30});
  assert.equal((await issue('closeTab', 30)).closed, true);
  assert.ok(browser.tabs.has(1) && browser.tabs.has(10) && browser.tabs.has(20));
  assert.ok(!browser.tabs.has(30));
  browser.addTab({windowId: 3, id: 40, active: true});
  browser.setFocusedWindow(3);
  await assert.rejects(issue('nextTab', 40, 3), /only one tab/);
});
