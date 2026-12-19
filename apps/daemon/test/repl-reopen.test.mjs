import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {TASK_ENDED} from '../src/browser/bound-actions.ts';
import {chatToolset} from '../src/engine/toolset.ts';
import {openChatRepl} from '../src/repl/chat-host.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const browser = standInBrowser();
let server;
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
});
after(async () => {
  browser.close();
  await server?.close();
});

test('a task the worker closed is replaced on the chat\'s next repl call, and its closure is still sent', async () => {
  const daemon = server.running.daemon, chatId = 'chat-reopen';
  const sessionDir = path.join(server.home, 'task/u/0/sessions', chatId);
  mkdirSync(sessionDir, {recursive: true});
  const chatRow = {id: chatId, createdAt: new Date(), incognito: false, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, permissionMode: 'full-access'};
  const store = {get: (_accountId, id) => (id === chatId ? chatRow : undefined), update: () => {}, listAllMessageRows: async () => [], getLatestTurn: () => undefined};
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
  try {
    const listed = await call('call_1', 'console.log((await listBrowserTabs()).length)');
    assert.equal(listed.isError, false, listed.text);
    const first = browser.task.taskId;
    // The worker closes the task on its own.
    browser.closingTasks.add(first);
    const refused = await call('call_2', 'await listBrowserTabs()');
    assert.equal(refused.isError, true);
    assert.ok(refused.text.includes(TASK_ENDED), refused.text);
    // The next call: a fresh REPL and task, and the old task's closure went to the worker, which finished it.
    const again = await call('call_3', 'console.log((await listBrowserTabs()).length)');
    assert.equal(again.isError, false, again.text);
    assert.equal(opened, 2);
    assert.notEqual(browser.task.taskId, first, 'a fresh task');
    assert.equal(browser.closingTasks.has(first), false, 'the closed task\'s closure was sent');
  } finally {
    await toolset.dispose();
    daemon.selectedSessions = keptSessions;
  }
});
