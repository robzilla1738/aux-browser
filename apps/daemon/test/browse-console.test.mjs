import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';
import {createCdpConsole, pageConsole} from '../src/browse/console.ts';
import {Page} from '../src/browser/world.ts';
import {createReplSession} from '../src/repl/session.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

/** A page whose document is a vm context with its own console. */
function fakePage({failFirst = false} = {}) {
  const context = vm.createContext({console: {log() {}, info() {}, warn() {}, error() {}, debug() {}}, Symbol, Date, JSON, Error, Object});
  const sent = [];
  let failing = failFirst;
  return {context, sent,
    async send(method, params) {
      sent.push(method);
      if (failing) {
        failing = false;
        throw new Error('detached');
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return {identifier: '1'};
      return {};
    },
    // Values come back as JSON, as they do over the DevTools protocol.
    evaluate: async (fn, arg) => {
      const value = vm.runInContext(`(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})`, context);
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    }};
}

test('nothing is installed until asked; start installs on new documents and the current one, once', async () => {
  const page = fakePage(), capture = pageConsole(page);
  assert.deepEqual(await capture.clear(), {cleared: false}, 'clear does nothing until started');
  assert.deepEqual(page.sent, []);
  vm.runInContext('console.log("before")', page.context);
  assert.deepEqual(await capture.start(), {capturing: true});
  await capture.start();
  assert.deepEqual(page.sent, ['Page.addScriptToEvaluateOnNewDocument'], 'once per page');
  vm.runInContext('console.log("hello", {a: 1}); console.error(new Error("boom"))', page.context);
  const logs = await capture.logs();
  assert.deepEqual(logs.map(entry => [entry.type, entry.text.split('\n')[0]]), [['log', 'hello {"a":1}'], ['error', 'Error: boom']]);
  assert.deepEqual(await capture.clear(), {cleared: true});
  assert.deepEqual(await capture.logs(), []);
});

test('logs() starts the capture; a failed install is tried again', async () => {
  const page = fakePage({failFirst: true}), capture = pageConsole(page);
  await assert.rejects(capture.logs(), /detached/);
  assert.deepEqual(await capture.logs(), []);
  assert.deepEqual(page.sent, ['Page.addScriptToEvaluateOnNewDocument', 'Page.addScriptToEvaluateOnNewDocument']);
});

test('pageConsole with subscribe prefers browser-side AuxActor.watchConsole without Runtime.enable or main-world monkey-patching', async () => {
  const listeners = new Set();
  const cdpSent = [];
  const actorSent = [];
  const page = {
    targetId: 'T-actor',
    sessionId: 'S-actor',
    url: () => 'https://app.test/',
    hasSession: sid => sid === 'S-actor',
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params) {
      cdpSent.push([method, params]);
      return {};
    },
    async sendActor(method, params) {
      actorSent.push([method, params]);
      if (method === 'AuxActor.watchConsole') return {contract: 'aux.actor.v1', enabled: true};
      if (method === 'AuxActor.getConsoleMessages') {
        if (params?.clear) return {contract: 'aux.actor.v1', messages: []};
        return {contract: 'aux.actor.v1', messages: [{id: 1, level: 'warn', text: 'buffered warn', time: 1700000000000}]};
      }
      return {};
    },
  };
  const capture = pageConsole(page);
  assert.deepEqual(await capture.start(), {capturing: true});
  assert.deepEqual(cdpSent, [], 'never calls Runtime.enable or Page.addScriptToEvaluateOnNewDocument');
  assert.deepEqual(actorSent.map(([m]) => m), ['AuxActor.watchConsole', 'AuxActor.getConsoleMessages']);
  // Live event arrives (duplicate id 1 is deduped, id 2 is recorded).
  for (const fn of listeners) {
    fn({method: 'AuxActor.consoleMessage', params: {targetId: 'T-actor', message: {id: 1, level: 'warn', text: 'buffered warn', time: 1700000000000}}});
    fn({method: 'AuxActor.consoleMessage', params: {targetId: 'T-actor', message: {id: 2, level: 'error', text: 'live boom', time: 1700000001000, url: 'https://app.test/app.js', line: 42}}});
  }
  const entries = await capture.logs();
  assert.deepEqual(entries.map(e => [e.type, e.text, e.line]), [['warn', 'buffered warn', undefined], ['error', 'live boom', 42]]);
  assert.deepEqual(await capture.clear(), {cleared: true});
  assert.deepEqual(await capture.logs(), []);
  capture.dispose?.();
});

test('pageConsole with subscribe falls back to opt-in Runtime.enable when AuxActor.watchConsole returns -32601', async () => {
  const listeners = new Set();
  const cdpSent = [];
  const page = {
    targetId: 'T-old',
    sessionId: 'S-old',
    url: () => 'https://old.test/',
    hasSession: sid => sid === 'S-old',
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method) {
      cdpSent.push(method);
      return {};
    },
    async sendActor() {
      const err = new Error("'AuxActor.watchConsole' wasn't found");
      err.code = -32601;
      throw err;
    },
  };
  const capture = pageConsole(page);
  await capture.start();
  assert.deepEqual(cdpSent, ['Runtime.enable', 'Log.enable'], 'falls back cleanly to CDP domains when AuxActor.watchConsole is unavailable');
  for (const fn of listeners) {
    fn({method: 'Runtime.consoleAPICalled', sessionId: 'S-old', params: {type: 'log', args: [{type: 'string', value: 'cdp log'}], timestamp: 1700000000}});
  }
  assert.deepEqual((await capture.logs()).map(e => e.text), ['cdp log']);
  capture.dispose?.();
});

test('createCdpConsole caches browserConsoleUnsupported on BoundCdp AUX_BROWSER_ACTION_UNAVAILABLE and skips re-probing across pages', async () => {
  const listeners = new Set();
  const actorCalls = [];
  const cdpCalls = [];
  const makePage = (targetId, sessionId) => ({
    targetId,
    sessionId,
    url: () => `https://${targetId}.test/`,
    hasSession: sid => sid === sessionId,
    async send(method) {
      cdpCalls.push([targetId, method]);
      return {};
    },
    async sendActor(method) {
      actorCalls.push([targetId, method]);
      throw Object.assign(new Error(`A task-owned page session is required: ${method}`), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});
    },
  });

  const pageA = makePage('T-bound-1', 'S-bound-1');
  const pageB = makePage('T-bound-2', 'S-bound-2');
  const consoleStore = createCdpConsole({
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    currentPage: () => pageA,
  });

  await consoleStore.start(pageA);
  await consoleStore.start(pageB);

  assert.deepEqual(actorCalls, [['T-bound-1', 'AuxActor.watchConsole']], 'only probes AuxActor.watchConsole once when BoundCdp refuses browser-level sends');
  assert.deepEqual(cdpCalls, [
    ['T-bound-1', 'Runtime.enable'],
    ['T-bound-1', 'Log.enable'],
    ['T-bound-2', 'Runtime.enable'],
    ['T-bound-2', 'Log.enable'],
  ]);
  consoleStore.dispose();
});

test('Page and createReplSession route AuxActor.watchConsole/getConsoleMessages through browser-level actorConsole with zero Runtime.enable', async () => {
  const actorCalls = [];
  const actorListeners = new Set();
  const actorConsole = {
    async send(method, params) {
      actorCalls.push([method, params]);
      if (method === 'AuxActor.watchConsole') return {contract: 'aux.actor.v1', enabled: true};
      if (method === 'AuxActor.getConsoleMessages') {
        if (params?.clear) return {contract: 'aux.actor.v1', messages: []};
        return {
          contract: 'aux.actor.v1',
          messages: [{id: 1, level: 'log', text: 'buffered native log', time: 1700000000000}],
        };
      }
      return {};
    },
    onEvent(listener) {
      actorListeners.add(listener);
      return () => actorListeners.delete(listener);
    },
  };

  // 1. Direct Page with a BoundCdp-like tab that throws AUX_BROWSER_ACTION_UNAVAILABLE on browser-level methods.
  const tabMethods = [];
  const boundLikeTab = {
    onEvent: () => () => {},
    async send(method, _params, sessionId) {
      tabMethods.push(method);
      if (!sessionId) throw Object.assign(new Error(`A task-owned page session is required: ${method}`), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});
      return {};
    },
  };
  const directPage = new Page(boundLikeTab, 'T-native', {owned: true, actorConsole});
  await directPage.console.start();
  for (const fn of actorListeners) {
    fn({method: 'AuxActor.consoleMessage', params: {targetId: 'T-native', message: {id: 2, level: 'error', text: 'native live error', time: 1700000001000}}});
    // Event for a different targetId must be ignored by T-native's page.console.
    fn({method: 'AuxActor.consoleMessage', params: {targetId: 'T-other', message: {id: 3, level: 'warn', text: 'other tab', time: 1700000002000}}});
  }
  const directLogs = await directPage.console.logs();
  assert.deepEqual(directLogs.map(e => [e.type, e.text]), [['log', 'buffered native log'], ['error', 'native live error']]);
  assert.equal(tabMethods.includes('Runtime.enable'), false, 'never falls back to Runtime.enable');
  assert.equal(tabMethods.includes('AuxActor.watchConsole'), false, 'never routes AuxActor.watchConsole through BoundCdp');
  assert.deepEqual(actorCalls.map(([m]) => m), ['AuxActor.watchConsole', 'AuxActor.getConsoleMessages']);
  directPage.stopFollowing();
  assert.equal(actorListeners.size, 0, 'stopFollowing unsubscribes actorConsole listener');

  // 2. Full createReplSession + real BoundCdp: both page.console and getConsole() use actorConsole with zero Runtime.enable.
  actorCalls.length = 0;
  const browser = standInBrowser({pages: {'https://console-actor.test/': '<!doctype html><html><body><p>Hello</p></body></html>'}});
  const server = await startTestDaemon();
  try {
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const {createBoundCdp} = await server.bundle.loadBrowser();
    const rawTab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-actor-console', windowId: 7});
    const sentCdp = [];
    const spyingTab = Object.create(rawTab);
    spyingTab.send = (method, params, sessionId, options) => {
      sentCdp.push(method);
      return rawTab.send(method, params, sessionId, options);
    };
    const session = await createReplSession({tab: spyingTab, naturalInput: false, timeoutMs: 20_000, actorConsole});
    try {
      const opened = await session.run('page = await openTab("https://console-actor.test/"); await page.console.logs();');
      assert.ok(!opened.isError, JSON.stringify(opened.content));
      const summary = await session.getConsole();
      assert.equal(summary.available, true);
      assert.ok(summary.entries.some(e => e.text === 'buffered native log'), `expected native log in ${JSON.stringify(summary.entries)}`);
      assert.equal(sentCdp.includes('Runtime.enable'), false, 'REPL page.console + browser_console never call Runtime.enable when actorConsole is wired');
      assert.ok(actorCalls.some(([m]) => m === 'AuxActor.watchConsole'), 'AuxActor.watchConsole routed over browser-level actorConsole');
    } finally {
      await session.dispose();
    }
    assert.equal(actorListeners.size, 0, 'session.dispose unsubscribes all actorConsole listeners');
  } finally {
    browser.close();
    await server.close();
  }
});
