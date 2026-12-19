import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const HOME = `<!doctype html><html><head><title>GitHub</title></head><body><main><h1>Home</h1>
<a href="https://github.test/octocat">Your profile</a></main></body></html>`;
const MISSING = '<!doctype html><html><head><title>Page not found · GitHub</title></head><body><main><h1>404</h1></main></body></html>';
const PROFILE = '<!doctype html><html><head><title>octocat · GitHub</title></head><body><main><h1>octocat</h1></main></body></html>';
const server = await startTestDaemon(), browser = standInBrowser({pages: {'https://github.test/': HOME, 'https://github.test/settings/public-profile': MISSING, 'https://github.test/octocat': PROFILE},
  statuses: {'https://github.test/settings/public-profile': 404}, frameDocuments: {'https://github.test/settings/public-profile': 60}});
let repl, run, lent;
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  // The person's tab, attached by the reference their choice issued, as a chat finds it on their message.
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-chosen-moves', windowId: 7,
    referenceFor: async targetId => browser.chosen.get(targetId)});
  repl = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  lent = browser.openUserTab('https://github.test/');
  lent.followsMoves = true;
  browser.choose(lent);
  const attached = await run(`page = await attachBrowserTab(${JSON.stringify(lent.targetId)})`);
  assert.equal(attached.isError, false, attached.text);
});
after(async () => {
  try {
    await repl?.dispose();
    await server.close();
  } finally {
    browser.close();
  }
});

test('goto on the person\'s tab answers where it landed, a server\'s 404 page with many frames included, and the step is no error', async () => {
  const step = await run('console.log(JSON.stringify(await page.goto("https://github.test/settings/public-profile")))');
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\{"url":"https:\/\/github\.test\/settings\/public-profile","title":"Page not found · GitHub","status":404\}$/m);
  assert.match(step.text, /^\[Aux\] Page: Page not found · GitHub — https:\/\/github\.test\/settings\/public-profile \(was https:\/\/github\.test\/\) — HTTP 404$/m);
  const onward = await run('const landed = await page.goto("https://github.test/octocat")\nconsole.log(landed.title, landed.status)');
  assert.equal(onward.isError, false, onward.text);
  assert.match(onward.text, /^octocat · GitHub 200$/m);
});

test('a link\'s click and a step back move the person\'s tab with no error, and the page is read where it landed', async () => {
  await run('await page.goto("https://github.test/")');
  const click = await run('await page.getByRole("link", {name: "Your profile"}).click()\nconsole.log(page.url())');
  assert.equal(click.isError, false, click.text);
  assert.match(click.text, /^https:\/\/github\.test\/octocat$/m);
  // The stand-in's history: a step back leaves for the page before, as the browser starts that navigation.
  lent.window.history.back = () => lent.leaveTo('https://github.test/');
  const back = await run('await page.goBack()\nconsole.log(page.url())\nconsole.log(await page.title())');
  assert.equal(back.isError, false, back.text);
  assert.match(back.text, /^https:\/\/github\.test\/$/m);
  assert.match(back.text, /^GitHub$/m);
  // The tab's events pass again once the move is followed: the snapshot reads the page it landed on.
  const snapshot = await run('console.log((await page.snapshot()).tree)');
  assert.match(snapshot.text, /link "Your profile"/);
});

test('a script of the agent\'s that the move cut off is told where the page went, and the tab goes on', async () => {
  await run('await page.goto("https://github.test/")');
  const step = await run('await page.evaluate(() => { document.querySelector("a").click(); return "clicked"; })');
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\[Aux\] The page moved to https:\/\/github\.test\/octocat while this ran \(often its own doing, such as a click it made\), so its result could not be read back; what it did may have taken effect\. Read the page as it is now before repeating it\.$/m);
  assert.match(step.text, /^\[Aux\] Page: octocat · GitHub — https:\/\/github\.test\/octocat \(was https:\/\/github\.test\/\)/m);
  const next = await run('console.log(await page.title())');
  assert.equal(next.isError, false, next.text);
  assert.match(next.text, /^octocat · GitHub$/m);
});

test('a press the tab moved away before it ran is not done, and the step says so as information, not as an error', async () => {
  await run('await page.goto("https://github.test/")');
  // The person's own click (or a redirect) takes the tab elsewhere just as the agent's press goes.
  lent.movesFirst = {to: 'https://github.test/settings/public-profile', when: (method, params) => method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed'};
  const clicked = browser.clicks.length;
  const step = await run('await page.getByRole("link", {name: "Your profile"}).click()\nconsole.log("after the press")');
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\[Aux\] The page changed to https:\/\/github\.test\/settings\/public-profile before this ran; nothing was done\. Read the page as it is now, then go on\.$/m);
  assert.doesNotMatch(step.text, /after the press/);
  assert.equal(browser.clicks.length, clicked, 'nothing was pressed on the page the tab moved to');
  // The link was never followed: the tab is where the move took it.
  await new Promise(resolve => setTimeout(resolve, 200));
  const where = await run('console.log(page.url())');
  assert.match(where.text, /^https:\/\/github\.test\/settings\/public-profile$/m);
});

test('an input sent as the tab moved away is not sent again on the page the agent has not seen', async () => {
  await run('await page.goto("https://github.test/")');
  const pressed = browser.mouse.length;
  lent.movesFirst = {to: 'https://github.test/octocat', when: method => method === 'Input.dispatchMouseEvent'};
  const step = await run('await page.mouse.click(10, 10)');
  assert.equal(step.isError, false, step.text);
  assert.match(step.text, /^\[Aux\] The page changed to https:\/\/github\.test\/octocat before this ran; nothing was done\./m);
  assert.equal(browser.mouse.length, pressed, 'no mouse event reached the new page');
});
