import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const browser = standInBrowser();
let server, tab, createReplSession;
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser();
  ({createReplSession} = await server.bundle.loadRepl());
  tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-plumbing', windowId: 7});
});
after(async () => {
  browser.close();
  await server?.close();
});
const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

test('openTab prints its snapshot; snapshot() with no page says what to do; a tab let go; an attach first asks idle chats to let it go', async () => {
  const released = [], repl = await createReplSession({tab, timeoutMs: 20_000, releaseIdle: async targetId => void released.push(targetId)});
  try {
    const empty = await repl.run('await snapshot()');
    assert.match(text(empty), /No page is attached\. Use attachBrowserTab\(targetId\) or openTab\(url\)\./);
    const opened = await repl.run('page = await openTab("https://fixtures.test/article.html")\nconsole.log("opened")');
    assert.match(text(opened), /opened\nSnapshot as the page became usable; it may still be loading\. Call snapshot\(\) only if it changes\.\n- title: "Building a Garden Shed/);
    const targetId = (await repl.run('console.log(page.targetId)')).content[0].text.trim();
    assert.equal((await repl.run(`console.log(await auxReleasePage(page))`)).content[0].text.trim(), 'true');
    await repl.run(`page = await attachBrowserTab("tab:${targetId}")`);
    assert.ok(released.includes(targetId), 'idle chats were asked to let the tab go before the attach');
  } finally {
    await repl.dispose();
  }
});

test('a tab that will not attach prints a [system] line in the next step, not an empty page', async () => {
  const repl = await createReplSession({tab, timeoutMs: 20_000, targetId: 'T-not-here'});
  try {
    const first = await repl.run('console.log(page === null)');
    assert.match(text(first), /^true\n\[system\] tab T-not-here is not attached: /m);
    assert.doesNotMatch(text(await repl.run('console.log(1)')), /\[system\]/, 'said once');
  } finally {
    await repl.dispose();
  }
});
