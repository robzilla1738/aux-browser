import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const server = await startTestDaemon(), browser = standInBrowser();
const dispatched = [], cancels = [];
let repl, run, MARGIN;
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  browser.socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'cancelCommand') cancels.push(message.id);
  });
  const bridge = server.running.daemon.bridge, runCommand = bridge.runCommand;
  bridge.runCommand = (command, route, options) => {
    if (command.method === 'Aux.debuggerDispatch') dispatched.push({method: command.params.method, options: options ?? {}});
    return runCommand(command, route, options);
  };
  const loaded = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  MARGIN = loaded.DISPATCH_MARGIN_MS;
  const tab = await loaded.createBoundCdp({bridge, accountId: 0, profileId: 'Default', chatId: 'chat-deadlines', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 60_000, naturalInput: false});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  assert.equal((await run('page = await openTab("https://fixtures.test/article.html")')).isError, false);
});
after(async () => {
  try {
    await repl?.dispose();
    await server.close();
  } finally {
    browser.close();
  }
});
const last = method => dispatched.findLast(entry => entry.method === method)?.options;

test('a navigation slower than goto waits is let go, not cancelled, and the task goes on', async () => {
  let answer;
  browser.onNavigate = url => url.includes('slow') ? new Promise(resolve => { answer = resolve; }) : undefined;
  try {
    const gave = await run('await page.goto("https://slow.test/", {timeout: 200})');
    assert.match(gave.text, /^Error: Navigation to https:\/\/slow\.test\/ did not finish within 200 ms\.$/m);
    const navigate = last('Page.navigate');
    assert.equal(navigate.timeoutMs, 200 + MARGIN);
    assert.equal(navigate.release.aborted, true, 'released when goto gave up');
    answer();
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = await run('console.log(await page.title())');
    assert.equal(after.isError, false, after.text);
    assert.deepEqual(cancels, [], 'nothing was cancelled, so the task is still open');
  } finally {
    browser.onNavigate = undefined;
  }
});

test('a page script waits as long as its step has left, a screenshot as long as its own timeout; neither is held to the bridge\'s 30 s', async () => {
  const read = await run('console.log(await page.evaluate(() => 1 + 1))\nawait page.screenshot({timeout: 45000})');
  assert.equal(read.isError, false, read.text);
  const evaluate = last('Runtime.evaluate'), shot = last('Page.captureScreenshot');
  assert.ok(evaluate.timeoutMs > 30_000 && evaluate.timeoutMs <= 60_000 + MARGIN, `step clock: ${evaluate.timeoutMs}`);
  assert.equal(evaluate.release.aborted, true, 'let go once its step ended');
  assert.equal(shot.timeoutMs, 45_000 + MARGIN);
  // Outside a step (the step report, a live view's capture), a command keeps the bridge's own limit.
  await repl.currentPage().evaluate(() => 2);
  assert.equal(last('Runtime.evaluate').timeoutMs, undefined);
});

test('goto is done when the document a script redirect put in place of its own is interactive', async () => {
  // The navigation's document commits and never becomes interactive: its script replaces it first.
  browser.loading = new Set(['https://redirecting.test/']);
  browser.onNavigate = (url, tab) => {
    if (url.includes('redirecting')) setTimeout(() => tab.navigate('https://landed.test/'), 300);
  };
  try {
    const started = Date.now(), went = await run('await page.goto("https://redirecting.test/", {timeout: 5000})\nconsole.log(page.url())');
    assert.equal(went.isError, false, went.text);
    assert.match(went.text, /^https:\/\/landed\.test\/$/m);
    assert.ok(Date.now() - started < 3000, 'not held to its timeout');
  } finally {
    browser.onNavigate = undefined;
    browser.loading = undefined;
  }
});
