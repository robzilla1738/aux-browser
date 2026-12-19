import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const PAGE = `<!doctype html><html><head><title>Files</title></head><body><main><h1>Files</h1>
<button id="delete">Delete</button>
<button id="save">Save</button>
<button id="later">Empty trash</button></main></body></html>`;
const server = await startTestDaemon(), browser = standInBrowser({pages: {'https://dialogs.test/': PAGE}});
const cancels = [];
let repl, run;
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  browser.socket.addEventListener('message', event => {
    if (JSON.parse(event.data).method === 'cancelCommand') cancels.push(event.data);
  });
  // The buttons open dialogs as the press is released, and the page goes on with the answer.
  browser.onMouse = async (params, tab) => {
    if (params.type !== 'mouseReleased') return;
    const id = tab.hit(params.x, params.y).element?.id;
    if (id === 'delete') tab.window.document.title = (await tab.dialog('confirm', 'Delete it?')).accept ? 'Deleted' : 'Kept';
    if (id === 'save') await tab.dialog('alert', 'Saved');
    // A handler that asks a moment after the press, from a timer.
    if (id === 'later') setTimeout(() => void tab.dialog('confirm', 'Empty the trash for good?'), 30);
  };
  browser.onNavigate = (url, tab) => url.includes('leave') ? tab.dialog('beforeunload', '') : undefined;
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  // A tab of the person's is attached only by the reference their choice issued, as a chat finds it on their message.
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-dialogs', windowId: 7,
    referenceFor: async targetId => browser.chosen.get(targetId)});
  repl = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  assert.equal((await run('page = await openTab("https://dialogs.test/")')).isError, false);
});
after(async () => {
  try {
    await repl?.dispose();
    await server.close();
  } finally {
    browser.close();
  }
});
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

test('a click that opens a confirm returns; the agent accepts it in the same step, and the page goes on', async () => {
  const step = await run('await page.locator("#delete").click()\nawait page.handleDialog({accept: true})');
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\[dialog\] confirm: Delete it\? \(open: answer it with page\.handleDialog\(\{accept\}\); the tab's other calls wait for it; https:\/\/dialogs\.test\/\)$/m);
  assert.match(step.text, /^\[dialog\] confirm: Delete it\? \(accepted\)$/m);
  assert.match((await run('console.log(await page.title())')).text, /^Deleted$/m);
  assert.deepEqual(browser.dialogAnswers.at(-1), {accept: true});
  assert.deepEqual(cancels, [], 'nothing timed out and nothing was cancelled, so the task is still open');
});

test('a confirm is named as it opens and held across steps: the next step answers it; meanwhile the tab\'s calls are refused at once', async () => {
  const answers = browser.dialogAnswers.length, started = Date.now();
  const first = await run('await page.locator("#delete").click()\nconsole.log(await page.title())');
  assert.ok(Date.now() - started < 5000, 'not held until a timeout');
  assert.match(first.text, /^Error: The page shows a confirm dialog \("Delete it\?"\): answer it with page\.handleDialog\(\{accept\}\) first\.$/m);
  assert.match(first.text, /^\[dialog\] confirm: Delete it\? \(open: /m);
  assert.equal(browser.dialogAnswers.length, answers, 'not dismissed at the end of the step it opened in');
  const second = await run('await page.handleDialog({accept: false})');
  assert.match(second.text, /^\[dialog\] confirm: Delete it\? \(dismissed\)$/m);
  const after = await run('console.log(await page.title())\nawait page.handleDialog({accept: true})');
  assert.match(after.text, /^Kept$/m);
  assert.match(after.text, /^Error: The page shows no dialog to answer\.$/m);
  assert.deepEqual(cancels, []);
});

test('one no step answers is dismissed at the end of the first step that began with it named', async () => {
  await run('await page.locator("#delete").click()');
  const answers = browser.dialogAnswers.length;
  const next = await run('console.log("other work")');
  assert.match(next.text, /^\[dialog\] confirm: Delete it\? \(dismissed: no step answered it\)$/m);
  assert.deepEqual(browser.dialogAnswers.slice(answers), [{accept: false}]);
});

test('a confirm that opens between steps is named by the next step, and the one after can still answer it', async () => {
  const tab = browser.tabs.get((await run('console.log(page.targetId)')).text.split('\n')[0]);
  const answered = tab.dialog('confirm', 'Session expiring. Stay signed in?');
  await settle();
  const told = await run('console.log("looking")');
  assert.match(told.text, /^\[dialog\] confirm: Session expiring\. Stay signed in\? \(open: /m);
  assert.doesNotMatch(told.text, /dismissed/);
  await run('await page.handleDialog({accept: true})');
  assert.deepEqual(await answered, {accept: true});
});

test('an alert is accepted for the agent and reported; a beforeunload the agent\'s navigation raises on its own tab is accepted', async () => {
  const step = await run('await page.locator("#save").click()\nawait page.goto("https://dialogs.test/leave")\nconsole.log(page.url())');
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\[dialog\] alert: Saved \(accepted\)$/m);
  assert.match(step.text, /^\[dialog\] beforeunload \(accepted\)$/m);
  assert.deepEqual(browser.dialogAnswers.slice(-2), [{accept: true}, {accept: true}]);
});

test('on the person\'s tab: a beforeunload the agent\'s navigation raises is dismissed; their own dialogs are theirs, never answered', async () => {
  const lent = browser.openUserTab('https://dialogs.test/');
  browser.choose(lent);
  const step = await run(`lent = await attachBrowserTab(${JSON.stringify(lent.targetId)})\nawait lent.goto("https://dialogs.test/leave")`);
  assert.match(step.text, /^\[dialog\] beforeunload \(dismissed, so the tab keeps what the person typed\)$/m);
  assert.deepEqual(browser.dialogAnswers.at(-1), {accept: false});
  // The person, in their tab: a confirm their click opened, then leaving the page.
  const answers = browser.dialogAnswers.length, theirs = lent.dialog('confirm', 'Delete your draft?');
  await settle();
  const told = await run('console.log("unrelated work")');
  assert.match(told.text, /^\[dialog\] confirm: Delete your draft\? \(on the person's tab, theirs to answer; the tab's calls wait until they do; https:\/\/dialogs\.test\/leave\)$/m);
  const refused = await run('console.log(await lent.title())');
  assert.match(refused.text, /^Error: The person's tab shows them a confirm dialog \("Delete your draft\?"\), theirs to answer: work in another tab, or wait until they have\.$/m);
  assert.match((await run('await lent.handleDialog({accept: true})')).text, /^Error: The person's tab shows them a confirm dialog/m);
  await run('console.log("more work")');
  assert.equal(browser.dialogAnswers.length, answers, 'Aux answered nothing of theirs');
  lent.closeDialog({accept: false});
  assert.deepEqual(await theirs, {accept: false});
  await settle();
  assert.match((await run('console.log(await lent.title())')).text, /^\[dialog\] confirm: Delete your draft\? \(answered by the person\)$/m);
  const leaving = lent.dialog('beforeunload', '');
  await settle();
  await run('console.log("still working")');
  assert.equal(browser.dialogAnswers.length, answers, 'nor their leaving the page');
  lent.closeDialog({accept: true});
  await leaving;
  await run('await auxReleasePage(lent)');
});

test('a tab that already shows a dialog is not attached: it is let go after a short wait, never cancelled', async () => {
  const busy = browser.openUserTab('https://dialogs.test/'), showing = busy.dialog('confirm', 'Already open?');
  browser.choose(busy);
  const started = Date.now();
  const step = await run(`await attachBrowserTab(${JSON.stringify(busy.targetId)})`);
  assert.match(step.text, /is not attached: Attaching the tab \(it may be showing a dialog\) timed out after 5000 ms\./);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual(cancels, []);
  busy.closeDialog({accept: false});
  await showing;
});

test('the turn ending dismisses the agent\'s dialog left unanswered', async () => {
  assert.match((await run('await page.goto("https://dialogs.test/")\nawait page.locator("#delete").click()')).text, /\(open: /);
  const answers = browser.dialogAnswers.length;
  await repl.endTurn();
  assert.deepEqual(browser.dialogAnswers.slice(answers), [{accept: false}]);
});

test('with natural input on, the paced click a confirm holds is let go too', async () => {
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-dialogs-paced', windowId: 7});
  const paced = await createReplSession({tab, timeoutMs: 20_000, naturalInput: true});
  try {
    const result = await paced.run('page = await openTab("https://dialogs.test/")\nawait page.locator("#delete").click()\nawait page.handleDialog({accept: false})');
    const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    assert.equal(result.isError, undefined, text);
    assert.match(text, /^\[dialog\] confirm: Delete it\? \(dismissed\)$/m);
    assert.deepEqual(cancels, []);
  } finally {
    await paced.dispose('close-owned-tabs');
  }
});

test('on the person\'s tab, a confirm the agent\'s click raises a moment later, while the page settles, is the agent\'s (N2)', async () => {
  const lent = browser.openUserTab('https://dialogs.test/');
  browser.choose(lent);
  const step = await run(`later = await attachBrowserTab(${JSON.stringify(lent.targetId)})\nawait later.locator("#later").click()\nawait later.handleDialog({accept: false})`);
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\[dialog\] confirm: Empty the trash for good\? \(open: /m);
  assert.match(step.text, /^\[dialog\] confirm: Empty the trash for good\? \(dismissed\)$/m);
  await run('await auxReleasePage(later)');
});
