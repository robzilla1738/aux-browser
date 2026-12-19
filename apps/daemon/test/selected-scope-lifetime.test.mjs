import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {loadBundle, startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
};

async function fixture(work) {
  const scopes = [], events = [], methods = [];
  let server, failOpen = false, failTabClose = false, callback, browserCallback, release;
  const selectedSessions = {capture(accountId, chatId) {
    const scope = {chatId, closes: 0};
    scopes.push(scope);
    const folder = path.join(server.home, 'task/u', String(accountId), 'sessions', chatId);
    return {assertCurrent() {}, taskDir: folder,
      async close() {
        scope.closes++;
        if (release) {
          release.started.resolve();
          await release.finish.promise;
        }
        events.push('scope closed');
      },
      get files() {
        if (failOpen) throw new Error('synthetic open failure');
        return {
          assertTaskSessionPath() {},
          async awaited(work) {
            if (callback) {
              const held = callback;
              callback = undefined;
              held.started.resolve();
              await held.finish.promise;
              events.push('callback settled');
            }
            return work();
          },
          publishBrowserDownload(bytes, _name, destination) { writeFileSync(destination, bytes); return destination; },
        };
      },
    };
  }};
  server = await startTestDaemon({start: {selectedSessions}});
  const browser = standInBrowser();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const bridge = server.running.daemon.bridge, original = bridge.runCommand.bind(bridge);
  bridge.runCommand = async (command, ...rest) => {
    methods.push(command.method);
    if (command.method === 'Aux.debuggerCloseTask') {
      events.push('task close');
    }
    if (browserCallback && command.method === 'Aux.debuggerDispatch' && JSON.stringify(command.params).includes('held-browser-callback')) {
      const held = browserCallback;
      browserCallback = undefined;
      held.started.resolve();
      await held.finish.promise;
      events.push('browser callback settled');
    }
    if (command.method === 'Aux.controlTab' && command.params?.action === 'close' && failTabClose) {
      failTabClose = false;
      throw new Error('synthetic tab close failure');
    }
    return original(command, ...rest);
  };
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {createdAt: accountCreatedAt} = await caller.accounts.get({accountId: 0});
  const input = {accountId: 0, accountCreatedAt};
  const start = () => caller.cli.replStart(input);
  const close = id => caller.cli.replClose({...input, id, closeMode: 'close-owned-tabs'});
  const run = (id, code) => caller.cli.replRun({...input, id, code});
  try {
    await work({scopes, events, methods, server, browser, start, close, run,
      failOpen: () => { failOpen = true; }, failTabClose: () => { failTabClose = true; },
      holdCallback: () => callback = {started: deferred(), finish: deferred()},
      holdBrowserCallback: () => browserCallback = {started: deferred(), finish: deferred()},
      holdRelease: () => release = {started: deferred(), finish: deferred()},
    });
  } finally {
    browser.close();
    await server.close();
  }
}

test('closing repeated CLI sessions releases each selected scope after browser teardown', {timeout: 20_000}, async () => fixture(async ({scopes, events, start, close}) => {
  for (let index = 0; index < 20; index++) {
    const {id} = await start();
    await close(id);
  }
  assert.equal(scopes.length, 20);
  assert.ok(scopes.every(scope => scope.closes === 1), 'completed CLI sessions must release their native scope');
  assert.deepEqual(events, Array.from({length: 20}, () => ['task close', 'scope closed']).flat());
}));

test('a failed open closes its created browser task before releasing the selected scope', {timeout: 10_000}, async () => fixture(async ({scopes, events, start, failOpen}) => {
  failOpen();
  await assert.rejects(start(), /synthetic open failure/);
  assert.equal(scopes[0].closes, 1);
  assert.deepEqual(events, ['task close', 'scope closed']);
}));

test('failed owned-tab cleanup retains the CLI session and scope for a successful retry', {timeout: 10_000}, async () => fixture(async ({scopes, browser, start, close, run, failTabClose}) => {
  const {id} = await start();
  await run(id, 'page = await openTab("https://fixtures.test/short.html")');
  failTabClose();
  await assert.rejects(close(id), /Could not close every temporary CLI tab/);
  assert.equal(scopes[0].closes, 0);
  assert.equal(browser.tabs.size, 1);
  await close(id);
  assert.equal(browser.tabs.size, 0);
  assert.equal(scopes[0].closes, 1);
}));

test('unknown task closure remains a failure when REPL disposal is retried', {timeout: 10_000}, async () => {
  const bundle = await loadBundle(), {createBoundCdp} = await bundle.loadBrowser(), {createReplSession} = await bundle.loadRepl();
  let closes = 0, untracked = 0;
  const bridge = {
    async runCommand({method}) {
      if (method === 'Aux.getBrowserActionContext') return {accountId: 0, profileId: 'Default', windowId: 7};
      assert.equal(method, 'Aux.debuggerCloseTask');
      closes++;
      throw new Error('synthetic task close failure');
    },
    listConnectedProfiles: () => [{profileId: 'Default', connectionId: 'synthetic-connection'}],
    onBrowserActionEvent: () => () => {},
  };
  const tab = await createBoundCdp({bridge, accountId: 0, profileId: 'Default', chatId: 'synthetic-chat', windowId: 7, noteUntracked: () => untracked++});
  const repl = await createReplSession({tab});
  await assert.rejects(repl.dispose(), /synthetic task close failure/);
  await assert.rejects(repl.dispose(), /synthetic task close failure/);
  assert.deepEqual([closes, untracked], [1, 1]);
});

test('task close fences admission while physical settlement is pending and after it fails', {timeout: 10_000}, async () => {
  const bundle = await loadBundle(), {createBoundCdp} = await bundle.loadBrowser(), finish = deferred();
  let closes = 0;
  const bridge = {
    async runCommand({method}) {
      if (method === 'Aux.getBrowserActionContext') return {accountId: 0, profileId: 'Default', windowId: 7};
      assert.equal(method, 'Aux.debuggerCloseTask');
      closes++;
      await finish.promise;
      throw new Error('synthetic task settlement failure');
    },
    listConnectedProfiles: () => [{profileId: 'Default', connectionId: 'synthetic-connection'}],
    onBrowserActionEvent: () => () => {},
  };
  const tab = await createBoundCdp({bridge, accountId: 0, profileId: 'Default', chatId: 'closing-chat', windowId: 7});
  const closing = tab.close();
  try {
    assert.equal(tab.closed, true, 'closed admission does not claim successful physical settlement');
    await assert.rejects(tab.send('Target.getTargets'), {message: 'The browser task is closed.'});
  } finally {
    finish.resolve();
  }
  await assert.rejects(closing, /synthetic task settlement failure/);
  await assert.rejects(tab.close(), /synthetic task settlement failure/);
  await assert.rejects(tab.send('Target.getTargets'), {message: 'The browser task is closed.'});
  assert.equal(closes, 1);
});

test('close waits for an unawaited host callback before releasing native custody', {timeout: 10_000}, async () => fixture(async ({scopes, events, start, close, run, holdCallback}) => {
  const {id} = await start();
  await run(id, 'page = await openTab("https://fixtures.test/short.html")');
  const callback = holdCallback();
  await run(id, 'page.screenshot({path: "held.png"}); console.log("started")');
  await callback.started.promise;
  let settled = false;
  const closing = close(id).then(value => { settled = true; return value; });
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false);
    assert.equal(scopes[0].closes, 0);
  } finally {
    callback.finish.resolve();
  }
  await closing;
  assert.equal(scopes[0].closes, 1);
  assert.deepEqual(events, ['callback settled', 'task close', 'scope closed']);
}));

test('close drains unawaited browser callbacks as well as native file callbacks', {timeout: 10_000}, async () => fixture(async ({scopes, events, start, close, run, holdBrowserCallback}) => {
  const {id} = await start();
  await run(id, 'page = await openTab("https://fixtures.test/short.html")');
  const callback = holdBrowserCallback();
  await run(id, 'page.evaluate(() => "held-browser-callback"); console.log("started")');
  await callback.started.promise;
  const closing = close(id);
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(events, []);
  } finally {
    callback.finish.resolve();
  }
  await closing;
  assert.equal(scopes[0].closes, 1);
  assert.deepEqual(events, ['browser callback settled', 'task close', 'scope closed']);
}));

test('concurrent closes share native settlement and keep the chat until it finishes', {timeout: 10_000}, async () => fixture(async ({scopes, server, start, close, holdRelease}) => {
  const {id} = await start(), release = holdRelease();
  const first = close(id), second = close(id);
  await release.started.promise;
  try {
    assert.equal(scopes[0].closes, 1);
    assert.ok(server.running.daemon.data.stateSqlite(0).prepare('select id from sessions where id = ?').get(scopes[0].chatId));
  } finally {
    release.finish.resolve();
  }
  await Promise.all([first, second]);
  assert.equal(scopes[0].closes, 1);
  assert.equal(server.running.daemon.data.stateSqlite(0).prepare('select id from sessions where id = ?').get(scopes[0].chatId), undefined);
}));

test('an owned target keeps its debugger alive until its download lease can be released', {timeout: 10_000}, async () => fixture(async ({scopes, methods, start, close, run}) => {
  const {id} = await start();
  await run(id, 'page = await openTab("https://fixtures.test/short.html")');
  methods.length = 0;
  await close(id);
  const detach = methods.indexOf('Aux.debuggerDetach'), destroy = methods.indexOf('Aux.controlTab');
  assert.ok(detach >= 0 && detach < destroy, 'release the debugger and download lease before destroying its command target');
  assert.equal(scopes[0].closes, 1);
}));
