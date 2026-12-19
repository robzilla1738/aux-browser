import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {chatToolset} from '../src/engine/toolset.ts';
import {openChatRepl} from '../src/repl/chat-host.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const browser = standInBrowser();
let server;
before(async () => {
  server = await startTestDaemon({start: {httpFetch: () => Promise.reject(new Error('No network in this fixture'))}});
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
});
after(async () => {
  browser.close();
  await server?.close();
});

test('a screenshot loses its socket, and the next chat call reattaches its own tab', async () => {
  const daemon = server.running.daemon, api = await server.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {id: chatId} = await caller.sessions.create({accountId: 0, title: 'Fixture for screenshot reconnect'});
  const sessionDir = path.join(server.home, 'task/u/0/sessions', chatId);
  mkdirSync(sessionDir, {recursive: true});
  const chatRow = {id: chatId, createdAt: new Date(), incognito: false, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, permissionMode: 'full-access'};
  const store = {get: (_accountId, id) => (id === chatId ? chatRow : undefined), update: (_accountId, _id, fields) => Object.assign(chatRow, fields), listAllMessageRows: async () => [], getLatestTurn: () => undefined};
  const keptSessions = daemon.selectedSessions;
  daemon.selectedSessions = {capture: () => ({assertCurrent() {}, taskDir: sessionDir, close() {},
    files: {assertTaskSessionPath() {}, awaited: async work => work(), publishBrowserDownload: () => '', openReadFile: () => ({size: 0, read: () => Buffer.alloc(0), close() {}})}})};
  let opened = 0;
  const toolset = chatToolset({id: chatId, cwd: sessionDir, permissionMode: 'full-access', browserBinding: chatRow.browserBinding},
    {controlHome: path.join(server.home, 'control'), taskHome: path.join(server.home, 'task'), accountRoot: path.join(server.home, 'task/u/0'), saveToolState() {}, accountId: 0,
      openRepl: (confirm, extras) => (opened++, openChatRepl(daemon, store, 0, chatId, sessionDir, {confirm, ...extras}))});
  const repl = toolset.tools.find(tool => tool.name === 'repl');
  const call = async (toolCallId, code) => {
    const result = await repl.execute(toolCallId, {title: 'Tabs', code});
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  const url = 'https://bridge-fixture.test/blank';
  const keptTab = browser.openUserTab('https://bridge-fixture.test/other-tab');
  const priorUrl = 'https://bridge-fixture.test/already-tracked';
  let prior;
  const answer = browser.answer;
  let captureAttempts = 0;
  browser.answer = async command => {
    const inner = command.params?.command;
    if (inner?.method === 'Aux.debuggerDispatch' && inner.params.method === 'Page.captureScreenshot') {
      captureAttempts++;
      if (captureAttempts === 1 || captureAttempts === 4) {
        if (captureAttempts === 1) browser.emit(prior, 'Target.detachedFromTarget', {sessionId: prior.sessionId});
        browser.close();
        return {data: ''};
      }
      if (captureAttempts === 3) throw new Error('A fixture capture failure from the browser');
      if (captureAttempts === 5) {
        browser.tabs.delete(prior.targetId);
        browser.emit(prior, 'Target.targetDestroyed', {targetId: prior.targetId}, null);
      }
    }
    return answer(command);
  };
  try {
    const started = await call('call_0', `const prior = await openTab(${JSON.stringify(priorUrl)});`);
    assert.equal(started.isError, false, started.text);
    prior = [...browser.tabs.values()].find(tab => tab.url === priorUrl);
    assert.ok(prior);
    const stopped = await call('call_1', `const p = await openTab(${JSON.stringify(url)}); await p.getByText(${JSON.stringify(url)}).first().click(); await sleep(50); const shot = await p.screenshot(); console.log(shot.length); await closeTab(p)`);
    assert.equal(stopped.isError, true, stopped.text);
    assert.match(stopped.text, /extension disconnected before this screenshot returned/);
    assert.doesNotMatch(stopped.text, /\[Aux\] Closed a tab\./, 'a detached debugger does not prove the tab closed');
    assert.equal(browser.tabs.get(prior.targetId), prior, 'a detached debugger is not a browser tab closure');
    assert.equal(captureAttempts, 1);
    assert.equal(browser.clicks.length, 1, 'the click reached the fixture');
    assert.equal(browser.commands.includes('Aux.controlTab'), false, 'the close after the failed screenshot did not run');
    const first = browser.task.taskId;
    const [owned] = [...browser.tabs.values()].filter(tab => tab.url === url);
    assert.ok(owned);
    assert.ok(stopped.text.includes(`[Aux] Opened tab: ${url} (targetId ${owned.targetId})`), stopped.text);
    assert.equal(browser.tabs.get(keptTab.targetId), keptTab);
    await browser.connect(server, await server.token(), {connectionId: 'standin-reconnected'});
    // Without a designated active tab the next call explicitly attaches this existing owned target.
    delete chatRow.activeTabTargetId;
    const again = await call('call_2', `const active = (await listBrowserTabs()).find(t => t.url === ${JSON.stringify(url)}); const kept = await attachBrowserTab(active.targetId); console.log((await kept.screenshot()).length > 0)`);
    assert.equal(again.isError, false, again.text);
    assert.match(again.text, /true/);
    assert.ok(again.text.includes(`[Aux] Attached tab: ${url} (targetId ${owned.targetId})`), again.text);
    assert.doesNotMatch(again.text, /\[Aux\] Opened tab:/);
    assert.match(again.text, /fresh REPL: the chat's tabs are kept; variables from earlier steps are gone/, 'the model is told its variables went with the old REPL');
    assert.equal(opened, 2);
    assert.notEqual(browser.task.taskId, first, 'the next call uses a fresh task');
    assert.equal(captureAttempts, 2, 'the interrupted screenshot is never silently replayed');
    assert.equal(browser.tabs.get(owned.targetId), owned, 'reattached the same tab');
    assert.equal(browser.tabs.get(keptTab.targetId), keptTab, 'left the unrelated tab alone');
    assert.equal(browser.clicks.length, 1, 'an earlier click is never replayed');
    const captureFailed = await call('call_3', 'await kept.screenshot()');
    assert.equal(captureFailed.isError, true);
    assert.match(captureFailed.text, /fixture capture failure from the browser/);
    assert.doesNotMatch(captureFailed.text, /fresh REPL/, 'told once, by the replacement\'s first step');
    const full = await call('call_4', 'await kept.screenshot({fullPage: true}); await closeTab(kept)');
    assert.equal(full.isError, true);
    assert.match(full.text, /extension disconnected before this screenshot returned/);
    assert.doesNotMatch(full.text, /Taken as the viewport instead/);
    assert.equal(captureAttempts, 4);
    assert.equal(browser.commands.includes('Aux.controlTab'), false, 'neither interrupted close ran');
    assert.equal(browser.tabs.get(owned.targetId), owned);
    await browser.connect(server, await server.token(), {connectionId: 'standin-reconnected-again'});
    const attached = await call('call_5', `const held = await attachBrowserTab(${JSON.stringify(owned.targetId)}); await attachBrowserTab(${JSON.stringify(prior.targetId)});`);
    assert.equal(attached.isError, false, attached.text);
    assert.match(attached.text, /variables from earlier steps are gone/);
    const destroyed = await call('call_6', 'await held.screenshot()');
    assert.equal(destroyed.isError, false, destroyed.text);
    assert.match(destroyed.text, /\[Aux\] Closed a tab\./, 'targetDestroyed confirmed the other tab is gone');
    const closed = await call('call_7', 'await closeTab(held)');
    assert.equal(closed.isError, false, closed.text);
    assert.match(closed.text, /\[Aux\] Closed a tab\./, 'the worker acknowledged this close');
    assert.equal(browser.commands.filter(method => method === 'Aux.controlTab').length, 1);
    assert.equal(browser.tabs.has(owned.targetId), false);
    assert.equal(browser.tabs.get(keptTab.targetId), keptTab);
  } finally {
    await toolset.dispose();
    daemon.selectedSessions = keptSessions;
  }
});

test('an interrupted navigation preserves the exact owned tab and reinstalls its limits on explicit attach', async () => {
  const daemon = server.running.daemon;
  const {createBoundCdp} = await server.bundle.loadBrowser();
  const {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'navigation-interruption', windowId: 7});
  const opened = [], closed = [];
  const session = await createReplSession({tab, naturalInput: false, tabs: {opened: page => opened.push(page.targetId),
    closed: targetId => closed.push(targetId), snapshotTaken() {}}});
  const run = async code => {
    const result = await session.run(code);
    return {isError: !!result.isError, text: result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')};
  };
  const url = 'http://127.0.0.1:3800/same-url', decoy = browser.openUserTab(url);
  const previousAnswer = browser.answer;
  const controls = [], navigation = [], limits = [];
  browser.answer = async command => {
    const inner = command.params?.command;
    if (inner?.method === 'Aux.controlTab') controls.push(inner.params.targetId);
    // A process swap before the document commits: the debugger goes, the tab stays, and nothing loaded yet.
    if (inner?.method === 'Aux.debuggerDispatch' && inner.params.method === 'Page.navigate' && inner.params.params.url.endsWith('/swap')
      && !navigation.includes(inner.params.params.url)) {
      const page = [...browser.tabs.values()].find(each => each.sessionId === inner.params.sessionId);
      navigation.push(inner.params.params.url);
      browser.emit(page, 'Target.detachedFromTarget', {sessionId: page.sessionId, targetId: page.targetId, targetStillPresent: true});
      throw Object.assign(new Error('The debugger detached before replying'), {code: 'AUX_NAVIGATION_REPLY_LOST'});
    }
    const result = await previousAnswer(command);
    if (inner?.method === 'Aux.debuggerDispatch' && inner.params.method === 'Fetch.enable') limits.push(inner.params.sessionId);
    if (inner?.method !== 'Aux.debuggerDispatch' || inner.params.method !== 'Page.navigate') return result;
    const page = browser.tabs.get(opened.at(-1));
    assert.ok(page);
    const address = inner.params.params.url;
    navigation.push(address);
    if (address.endsWith('/definitive-rejection')) throw new Error(JSON.stringify({code: -32000, message: 'Cannot navigate to invalid URL'}));
    if (address.endsWith('/reply-before-detach') || address.endsWith('/no-detach-evidence')) {
      if (address.endsWith('/reply-before-detach')) setTimeout(() => {
        browser.emit(page, 'Target.detachedFromTarget', {sessionId: page.sessionId, targetId: page.targetId, targetStillPresent: true});
      }, 50);
      throw Object.assign(new Error('The dispatched navigation response was lost'), {code: 'AUX_NAVIGATION_REPLY_LOST'});
    }
    if (address.endsWith('/closed')) {
      browser.tabs.delete(page.targetId);
      browser.emit(page, 'Target.targetDestroyed', {targetId: page.targetId}, null);
    } else {
      const known = /\/(?:recovered|lost-reply|new-document)$/.test(address);
      if (known) await new Promise(resolve => setTimeout(resolve, 0));
      browser.emit(page, 'Target.detachedFromTarget', {sessionId: page.sessionId, targetId: page.targetId,
        ...known ? {targetStillPresent: true} : {}, ...address.endsWith('/canceled') ? {canceledByUser: true} : {}});
      if (address.endsWith('/new-document')) page.navigate(address);
      if (address.endsWith('/lost-reply')) throw new Error('The debugger detached before replying');
    }
    return result;
  };
  try {
    const first = await run(`await allowSites(['127.0.0.1']); await openTab(${JSON.stringify(url)});`);
    assert.equal(first.isError, true, first.text);
    const [owned] = opened;
    assert.match(first.text, /The browser let go of Aux's debugger on this tab during the navigation, so where the tab ended up is unknown\. Read tab \S+ with attachBrowserTab/);
    assert.ok(first.text.includes(owned));
    assert.doesNotMatch(first.text, /Closed a tab|Opened tab/);
    assert.deepEqual(controls, []);
    assert.deepEqual(closed, []);
    assert.deepEqual(navigation, [url]);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(browser.tabs.get(owned)?.url, url);
    assert.equal(browser.tabs.get(decoy.targetId), decoy);
    assert.equal(limits.length, 1);

    const recovery = await run(`const recovered = await attachBrowserTab(${JSON.stringify(owned)}); console.log(recovered.targetId, recovered.url());`);
    assert.equal(recovery.isError, false, recovery.text);
    assert.match(recovery.text, new RegExp(`^${owned} ${url}`, 'm'));
    assert.deepEqual(navigation, [url], 'reattach does not replay navigation');
    assert.equal(limits.length, 2, 'reattach puts the replacement debugger under the current site limits');
    assert.deepEqual(opened, [owned], 'reattach does not add a new owned row');
    // The browser lets the debugger go mid-navigation and the tab stays: Aux attaches again and follows it to where it landed.
    for (const suffix of ['recovered', 'lost-reply', 'reply-before-detach', 'new-document']) {
      const address = `${url}/${suffix}`, limited = limits.length;
      const result = await run(`console.log((await openTab(${JSON.stringify(address)})).url());`);
      assert.equal(result.isError, false, result.text);
      assert.ok(result.text.includes(`[Aux] Opened tab: ${address} (targetId ${opened.at(-1)})`));
      assert.equal(navigation.filter(item => item === address).length, 1);
      assert.equal(limits.length - limited, 2, 'the new debugger is under the site limits too');
    }
    // The same on a tab the chat already holds: goto answers where the tab went, and the page goes on working.
    const swap = `${url}/swap`;
    const followed = await run(`const landed = await page.goto(${JSON.stringify(swap)}); console.log(landed.url, page.url(), await page.title());`);
    assert.equal(followed.isError, false, followed.text);
    assert.match(followed.text, new RegExp(`^${swap} ${swap} `, 'm'));
    assert.equal(navigation.filter(item => item === swap).length, 2, 'a navigation that had not committed is sent once more on the new debugger');
    const beforeUserDetach = browser.commands.filter(method => method === 'Aux.debuggerAttach').length;
    const canceled = await run(`await openTab(${JSON.stringify(`${url}/canceled`)});`);
    assert.equal(canceled.isError, true);
    assert.match(canceled.text, /The person stopped Aux's debugger on this tab during the navigation/);
    assert.equal(browser.commands.filter(method => method === 'Aux.debuggerAttach').length, beforeUserDetach + 1);
    const beforeUnknown = browser.commands.filter(method => method === 'Aux.debuggerAttach').length;
    const noEvidence = await run(`await openTab(${JSON.stringify(`${url}/no-detach-evidence`)});`);
    assert.equal(noEvidence.isError, true);
    assert.match(noEvidence.text, /Aux did not get the browser's answer to the navigation \(the browser said: The dispatched navigation response was lost\), so where the tab ended up is unknown/);
    assert.equal(browser.commands.filter(method => method === 'Aux.debuggerAttach').length, beforeUnknown + 1);
    assert.equal(browser.tabs.has(opened.at(-1)), true);
    assert.deepEqual(controls, []);
    const actualClose = await run(`await openTab(${JSON.stringify(`${url}/closed`)});`);
    assert.equal(actualClose.isError, true);
    assert.match(actualClose.text, /The tab was closed during navigation/);
    assert.equal(browser.tabs.has(opened.at(-1)), false);
    const closedTarget = opened.at(-1);
    assert.deepEqual(closed, [closedTarget]);
    const controlsBeforeRejection = controls.length;
    const rejected = await run(`await openTab(${JSON.stringify(`${url}/definitive-rejection`)});`);
    const rejectedTarget = opened.at(-1);
    assert.equal(rejected.isError, true);
    assert.match(rejected.text, /Cannot navigate to invalid URL/);
    assert.doesNotMatch(rejected.text, /is unknown/);
    assert.deepEqual(controls.slice(controlsBeforeRejection), [rejectedTarget], 'a definitive rejection closes its provisional tab');
    assert.equal(browser.tabs.has(rejectedTarget), false);
    assert.deepEqual(closed, [closedTarget, rejectedTarget]);
    assert.equal(browser.tabs.get(decoy.targetId), decoy);
  } finally {
    browser.answer = previousAnswer;
    await session.dispose();
  }
});

test('goto recovers across up to 3 transient process-swap detaches and stops on a 4th', async () => {
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-multi-swap', windowId: 7});
  const session = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false});
  const previousAnswer = browser.answer;
  const attempts = new Map();
  browser.answer = async command => {
    const inner = command.params?.command;
    if (inner?.method === 'Aux.debuggerDispatch' && inner.params.method === 'Page.navigate') {
      const target = inner.params.params.url;
      const count = (attempts.get(target) ?? 0) + 1;
      attempts.set(target, count);
      const dropTimes = target.endsWith('/three-swaps') ? 3 : target.endsWith('/four-swaps') ? 4 : 0;
      if (count <= dropTimes) {
        const page = [...browser.tabs.values()].find(each => each.sessionId === inner.params.sessionId);
        browser.emit(page, 'Target.detachedFromTarget', {sessionId: page.sessionId, targetId: page.targetId, targetStillPresent: true});
        throw Object.assign(new Error('The debugger detached before replying'), {code: 'AUX_NAVIGATION_REPLY_LOST'});
      }
    }
    return previousAnswer(command);
  };
  try {
    const run = async code => {
      const result = await session.run(code);
      return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
    };
    const opened = await run('page = await openTab("https://fixtures.test/short.html")');
    assert.equal(opened.isError, false, opened.text);
    const three = await run('const landed = await page.goto("https://fixtures.test/three-swaps"); console.log(landed.url)');
    assert.equal(three.isError, false, three.text);
    assert.equal(attempts.get('https://fixtures.test/three-swaps'), 4, '3 transient detaches recovered cleanly');
    const four = await run('await page.goto("https://fixtures.test/four-swaps")');
    assert.equal(four.isError, true, '4th transient detach exceeds retry cap');
    assert.equal(attempts.get('https://fixtures.test/four-swaps'), 4);
  } finally {
    browser.answer = previousAnswer;
    await session.dispose();
  }
});
