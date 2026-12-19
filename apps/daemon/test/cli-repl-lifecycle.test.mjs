import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

async function started() {
  let server;
  const selectedSessions = {capture(accountId, chatId) {
    const folder = `${server.home}/task/u/${accountId}/sessions/${chatId}`;
    return {assertCurrent() {}, get taskDir() { return folder; }, files: {assertTaskSessionPath() {}, awaited: async work => work()}};
  }};
  server = await startTestDaemon({start: {selectedSessions}});
  const browser = standInBrowser(), {daemon} = server.running;
  daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const repl = await caller.cli.replStart({accountId: 0});
  const opened = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'page = await openTab("https://fixtures.test/short.html")'});
  assert.equal(opened.isError, undefined, opened.content[0].text);
  return {server, browser, daemon, caller, repl};
}
const incomplete = server => server.lines.some(line => JSON.stringify(line).includes('Shutdown remains incomplete'));

test('a live REPL\'s chat is its session\'s, and a quiet one is not purged under it', async () => {
  const {server, browser, daemon, caller, repl} = await started();
  try {
    const db = daemon.data.stateSqlite(0), row = () => db.prepare('select archived_at from sessions where id = ?').get(repl.id);
    assert.ok(row(), 'the chat has the session\'s id');
    // Sixteen minutes quiet, as the purge's clock reads it.
    db.prepare('update sessions set updated_at = updated_at - 960 where id = ?').run(repl.id);
    await daemon.lifecycle.purgeEphemeral();
    assert.deepEqual({...row()}, {archived_at: null});
    assert.equal(browser.tabs.size, 1, 'its tab is open');
    const later = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'console.log(await page.title())'});
    assert.equal(later.isError, undefined, later.content[0].text);
    // An answer past the result budget comes back as a chat's step does: a preview, and the whole text in a file it names.
    const long = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'console.log("line\\n".repeat(20000) + "end")'});
    const [, file] = long.content[0].text.match(/^\[Output too large for one answer: \S+\. The full text is in (\/\S+); read it in parts\.\]/) ?? [];
    assert.ok(file && readFileSync(file, 'utf8').includes(`${'line\n'.repeat(20000)}end`), long.content[0].text.slice(0, 300));
    assert.equal(long.details.fullOutputPath, file);
    await caller.cli.replClose({accountId: 0, id: repl.id, closeMode: 'close-owned-tabs'});
    assert.equal(row(), undefined, 'closed with its chat');
  } finally {
    browser.close();
    await server.close();
  }
});

test('a REPL whose extension connection was replaced closes cleanly, its tab with it, and is gone', async () => {
  const {server, browser, caller, repl} = await started();
  try {
    browser.close();
    for (const until = Date.now() + 3000; server.running.daemon.bridge.listConnectedProfiles(0).length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
    await browser.connect(server, await server.token(), {connectionId: 'standin-restarted'});
    assert.deepEqual(await caller.cli.replClose({accountId: 0, id: repl.id, closeMode: 'cancel-owned-tabs'}), {ok: true});
    await assert.rejects(caller.cli.replState({accountId: 0, id: repl.id}), /REPL session not found/);
    assert.equal(browser.tabs.size, 0, 'its tab was closed through the new connection, as the chat\'s own');
  } finally {
    browser.close();
    await server.close();
  }
  assert.equal(incomplete(server), false);
});

test('a stop while the browser says nothing still ends the REPL and completes', async () => {
  const {server, browser} = await started();
  // The browser stays connected and answers nothing more: the bridge ends its connection at the stop.
  browser.answer = () => new Promise(() => {});
  try {
    await server.close();
  } finally {
    browser.close();
  }
  assert.equal(incomplete(server), false);
  assert.ok(!server.stages.some(stage => /exec\.failed/.test(stage)), server.stages.join('\n'));
});

test('the ephemeral purge closes a quiet chat\'s tab as that chat\'s own task, which the browser lets close only its own tabs', async () => {
  const server = await startTestDaemon(), browser = standInBrowser(), {daemon} = server.running;
  try {
    daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const chat = daemon.lifecycle.sessions.insert(0, {title: 'Quiet CLI chat', ephemeral: true}), db = daemon.data.stateSqlite(0);
    db.prepare('update sessions set browser_binding = ? where id = ?').run(JSON.stringify({profileId: 'Default', browserMode: 'default', windowId: 7}), chat.id);
    // The chat's REPL opened a tab, then went away without closing it; another chat's tab stays the other chat's.
    const {createBoundCdp, createSessionTabs} = await server.bundle.loadBrowser();
    const own = await createBoundCdp({bridge: daemon.bridge, accountId: 0, profileId: 'Default', chatId: chat.id, windowId: 7});
    const other = await createBoundCdp({bridge: daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'another-chat', windowId: 7});
    const [mine, theirs] = [await own.createAgentTab('https://fixtures.test/short.html'), await other.createAgentTab('https://fixtures.test/short.html')];
    await Promise.all([own.close(), other.close()]);
    const rows = createSessionTabs({database: id => daemon.data.stateSqlite(id), bus: daemon.bus});
    for (const {targetId} of [mine, theirs]) rows.insert(0, {sessionId: chat.id, ownership: 'owned', source: 'open_tab', targetId, url: 'https://fixtures.test/short.html', data: {}});
    db.prepare('update sessions set updated_at = updated_at - 960 where id = ?').run(chat.id);
    await daemon.lifecycle.purgeEphemeral();
    assert.deepEqual([browser.tabs.has(mine.targetId), browser.tabs.has(theirs.targetId)], [false, true], 'its own tab closed; the other chat\'s refused');
    // A tab it could not close keeps the chat for the next round.
    assert.ok(db.prepare('select id from sessions where id = ?').get(chat.id));
  } finally {
    browser.close();
    await server.close();
  }
});

test('after a reconnect a tab already gone counts as closed: the REPL closes and the stop completes (N1)', async () => {
  const {server, browser, caller, repl} = await started();
  try {
    browser.close();
    for (const until = Date.now() + 3000; server.running.daemon.bridge.listConnectedProfiles(0).length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
    // The tab went with its window while the connection was down.
    browser.tabs.clear();
    await browser.connect(server, await server.token(), {connectionId: 'standin-restarted'});
    assert.deepEqual(await caller.cli.replClose({accountId: 0, id: repl.id, closeMode: 'close-owned-tabs'}), {ok: true});
    await assert.rejects(caller.cli.replState({accountId: 0, id: repl.id}), /REPL session not found/);
  } finally {
    browser.close();
    await server.close();
  }
  assert.equal(incomplete(server), false);
});

test('a REPL closed while no browser is connected has its tab closed once the profile connects again (N7)', async () => {
  const {server, browser, caller, repl} = await started();
  try {
    const [left] = browser.tabs.keys();
    browser.close();
    for (const until = Date.now() + 3000; server.running.daemon.bridge.listConnectedProfiles(0).length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(await caller.cli.replClose({accountId: 0, id: repl.id, closeMode: 'close-owned-tabs'}), {ok: true});
    assert.ok(browser.tabs.has(left), 'nothing could close it yet');
    await browser.connect(server, await server.token(), {connectionId: 'standin-restarted'});
    for (const until = Date.now() + 3000; browser.tabs.has(left) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(browser.tabs.has(left), false, 'closed as the chat\'s own tab through the new connection');
  } finally {
    browser.close();
    await server.close();
  }
});

test('a CLI REPL whose browser task the worker closed opens a fresh one on its next run, as a chat does', async () => {
  const {server, browser, caller, repl} = await started();
  try {
    const first = browser.task.taskId;
    browser.closingTasks.add(first);
    const refused = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'await listBrowserTabs()'});
    assert.equal(refused.isError, true, 'the run that meets the closing task says so');
    const again = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'console.log((await listBrowserTabs()).length)'});
    // The closing task refuses everything but its closure, so a run that succeeds ran on a fresh task; the old one's
    // closure reached the worker, which finished it.
    assert.equal(again.isError, undefined, again.content[0].text);
    for (const until = Date.now() + 3000; browser.closingTasks.has(first) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(browser.closingTasks.has(first), false, 'the old task was closed');
    await caller.cli.replClose({accountId: 0, id: repl.id, closeMode: 'close-owned-tabs'});
  } finally {
    browser.close();
    await server.close();
  }
});

test('aux eval\'s answer has the step\'s value, console and Aux\'s notes apart; one over the budget keeps what fits and names the rest (5b)', async () => {
  const {server, browser, caller, repl} = await started();
  try {
    const run = async code => (await caller.cli.replRun({accountId: 0, id: repl.id, code})).eval;
    const small = await run('console.log("one", NaN);\n[1 + 1, NaN, undefined, 2n]');
    assert.deepEqual({...small, elapsedMs: 0}, {ok: true, value: [2, {$aux: 'number', value: 'NaN'}, {$aux: 'undefined'}, {$aux: 'bigint', value: '2'}],
      console: 'one NaN', notes: '', imagesOmitted: 0, elapsedMs: 0, truncated: false});
    const threw = await run('console.log("before")\nthrow new TypeError("bad")');
    assert.deepEqual([threw.ok, threw.error, threw.console, 'value' in threw], [false, 'TypeError: bad', 'before', false]);
    // A console over the budget: the value whole, the console's start, and the whole answer in a file.
    const loud = await run('console.log("line\\n".repeat(20000) + "end")\n42');
    assert.deepEqual([loud.ok, loud.truncated, loud.cut, loud.value], [true, true, ['console'], 42]);
    assert.ok(loud.console.startsWith('line\nline\n') && loud.console.length < 40_960, loud.console.slice(-40));
    assert.ok(Buffer.byteLength(JSON.stringify(loud)) <= 40_960);
    const whole = JSON.parse(readFileSync(loud.fullResultPath, 'utf8'));
    assert.equal(Buffer.byteLength(readFileSync(loud.fullResultPath)), loud.fullBytes);
    assert.deepEqual([whole.console, whole.value, whole.truncated], [`${'line\n'.repeat(20000)}end`, 42, undefined]);
    // The whole reply, what the step printed and its answer apart, keeps to one budget: never the text twice past it.
    const sent = reply => Buffer.byteLength(JSON.stringify(reply.content)) + Buffer.byteLength(JSON.stringify(reply.eval));
    const loudReply = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'console.log("line\\n".repeat(20000) + "end")\n42'});
    const wide = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'console.log("x".repeat(30000))\n1'});
    assert.deepEqual([loudReply.eval.value, wide.eval.value, wide.eval.cut], [42, 1, ['console']]);
    for (const reply of [loudReply, wide]) assert.ok(sent(reply) <= 40_960, `${sent(reply)} bytes`);
    // A value over the budget is left out whole: part of a value would be another value.
    const large = await run('console.log("small")\n"x".repeat(50000)');
    assert.deepEqual([large.truncated, large.cut, 'value' in large, large.console], [true, ['value'], false, 'small']);
    assert.equal(JSON.parse(readFileSync(large.fullResultPath, 'utf8')).value, 'x'.repeat(50000));
  } finally {
    browser.close();
    await server.close();
  }
});
