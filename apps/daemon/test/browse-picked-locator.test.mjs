import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const browser = standInBrowser(), picks = new Map();
let server, repl;
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-picked', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 20_000, readPick: async id => picks.get(id) ?? null});
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server?.close();
});
const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

test('an adopted element acts live, and goes stale when it is removed or the page navigates', async () => {
  const dispatched = [];
  const origAnswer = browser.answer;
  browser.answer = async command => {
    const inner = command.params?.command;
    if (inner?.method === 'Aux.debuggerDispatch') dispatched.push(inner.params.method);
    return origAnswer(command);
  };
  try {
    await repl.run('page = await openTab("https://fixtures.test/article.html")');
    const tab = [...browser.tabs.values()].at(-1), heading = tab.window.document.querySelector('h1');
    picks.set('heading', {id: 'heading', targetId: tab.targetId, backendNodeId: tab.backendNodeIdOf(heading)});
    assert.equal(text(await repl.run('held = await picked("heading")\nconsole.log(await held.textContent())')), heading.textContent);
    // A builder builds without checking.
    assert.equal(text(await repl.run('console.log(String(held.first()).startsWith("[Locator"))')), 'true');
    heading.remove();
    assert.match(text(await repl.run('await held.textContent()')), /Ref e\d+ is not on the page any more\. Take a fresh snapshot\./);
    assert.match(text(await repl.run('await held.isEnabled()')), /is not on the page any more/, 'isEnabled runs #guard on adopted locator');
    assert.match(text(await repl.run('await held.boundingBox()')), /is not on the page any more/, 'boundingBox runs #guard on adopted locator');
    picks.set('second', {id: 'second', targetId: tab.targetId, backendNodeId: tab.backendNodeIdOf(tab.window.document.querySelector('p'))});
    await repl.run('again = await picked("second")');
    tab.navigate('https://fixtures.test/article.html');
    assert.match(text(await repl.run('await again.textContent()')), /is not on the page any more/);
    await new Promise(resolve => setTimeout(resolve, 20));
    // Every DOM.resolveNode objectId created by #adopt must be released via Runtime.releaseObject.
    const resolved = dispatched.filter(method => method === 'DOM.resolveNode').length;
    const released = dispatched.filter(method => method === 'Runtime.releaseObject').length;
    assert.ok(resolved > 0 && released >= resolved, `expected Runtime.releaseObject (${released}) >= DOM.resolveNode (${resolved})`);
  } finally {
    browser.answer = origAnswer;
  }
});
