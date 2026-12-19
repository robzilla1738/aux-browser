import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {chatToolset} from '../src/engine/toolset.ts';
import {openChatRepl} from '../src/repl/chat-host.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

const browser = standInBrowser();
const cursors = [];
const answer = browser.answer;
browser.answer = async command => {
  if (command.method === 'Aux.agentCursor') cursors.push(command.params);
  return answer(command);
};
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

test('a chat\'s browser REPL emits zero Aux.agentCursor IPCs and logs no cursor animation warnings', async () => {
  const daemon = server.running.daemon, chatId = 'chat-cursor';
  const api = await daemon.api();
  await api.call('settings.patch', {accountId: 0, key: 'experimental', patch: {computerUseAnimate: false}});
  const sessionDir = path.join(server.home, 'task/u/0/sessions', chatId);
  mkdirSync(sessionDir, {recursive: true});
  const chatRow = {id: chatId, createdAt: new Date(), incognito: false, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, permissionMode: 'full-access'};
  const store = {get: (_accountId, id) => (id === chatId ? chatRow : undefined), update: () => {}, listAllMessageRows: async () => [], getLatestTurn: () => undefined};
  const keptSessions = daemon.selectedSessions;
  daemon.selectedSessions = {capture: () => ({assertCurrent() {}, taskDir: sessionDir, close() {},
    files: {assertTaskSessionPath() {}, awaited: async work => work(), publishBrowserDownload: () => '', openReadFile: () => ({size: 0, read: () => Buffer.alloc(0), close() {}})}})};
  const warnings = [], warn = daemon.logger.warn;
  daemon.logger.warn = (message, ...rest) => (warnings.push(message), warn.call(daemon.logger, message, ...rest));
  const toolset = chatToolset({id: chatId, cwd: sessionDir, permissionMode: 'full-access', browserBinding: chatRow.browserBinding},
    {controlHome: path.join(server.home, 'control'), taskHome: path.join(server.home, 'task'), accountRoot: path.join(server.home, 'task/u/0'), saveToolState() {}, accountId: 0,
      openRepl: (confirm, extras) => openChatRepl(daemon, store, 0, chatId, sessionDir, {confirm, ...extras})});
  const repl = toolset.tools.find(tool => tool.name === 'repl');
  const call = async (toolCallId, code) => {
    const result = await repl.execute(toolCallId, {title: 'Focus', code});
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  try {
    const opened = await call('call_1', 'page = await openTab("https://fixtures.test/article.html")');
    assert.equal(opened.isError, false, opened.text);
    const focused = await call('call_2', 'await page.locator("h1").focus(); await page.screenshot();');
    assert.equal(focused.isError, false, focused.text);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(cursors, [], 'web browsing REPL emits zero Aux.agentCursor bridge commands');
    assert.deepEqual(warnings.filter(message => message.includes('cursor animation')), []);
  } finally {
    await toolset.dispose();
    daemon.selectedSessions = keptSessions;
    daemon.logger.warn = warn;
  }
});
