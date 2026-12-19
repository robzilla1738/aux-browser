import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const {DEFAULT_AGENT_TAB_GROUP, detectToolFromEnv, normalizeToolController, toolTabFolderTitle} = await import(new URL('../src/browser/tool-folder.ts', import.meta.url).href);
const {detectClientController} = await import(new URL('../../remote-cli/aux.mjs', import.meta.url).href);

test('normalizeToolController and toolTabFolderTitle map local AI tools cleanly and preserve paired names', () => {
  assert.equal(normalizeToolController('grok'), 'Grok Build');
  assert.equal(normalizeToolController('grok-build'), 'Grok Build');
  assert.equal(normalizeToolController('Grok Build tabs'), 'Grok Build');
  assert.equal(normalizeToolController('Grok'), 'Grok');
  assert.equal(normalizeToolController('claude-code'), 'Claude Code');
  assert.equal(normalizeToolController('codex-mcp-client'), 'Codex');
  assert.equal(normalizeToolController('cursor-agent'), 'Cursor');
  assert.equal(normalizeToolController('antigravity'), 'Antigravity');
  assert.equal(normalizeToolController('opencode'), 'OpenCode');
  assert.equal(normalizeToolController('gemini-cli'), 'Gemini CLI');
  assert.equal(normalizeToolController('aux-cli'), undefined);
  assert.equal(normalizeToolController('unknown'), undefined);

  assert.equal(toolTabFolderTitle('grok-build'), 'Grok Build tabs');
  assert.equal(toolTabFolderTitle('claude-code'), 'Claude Code tabs');
  assert.equal(toolTabFolderTitle('Grok'), 'Grok tabs');
  assert.equal(toolTabFolderTitle('aux'), DEFAULT_AGENT_TAB_GROUP);
  assert.equal(toolTabFolderTitle(undefined), DEFAULT_AGENT_TAB_GROUP);

  assert.equal(detectToolFromEnv({AUX_CLIENT_NAME: 'grok-cli'}), 'Grok Build');
  assert.equal(detectToolFromEnv({CLAUDECODE: '1'}), 'Claude Code');
  assert.equal(detectToolFromEnv({CODEX_THREAD_ID: 'thr_1'}), 'Codex');
  assert.equal(detectToolFromEnv({CURSOR_AGENT: '1'}), 'Cursor');
  assert.equal(detectToolFromEnv({}), undefined);

  assert.equal(detectClientController('grok-build', {}), 'grok-build');
  assert.equal(detectClientController(undefined, {AUX_CLIENT_NAME: 'Claude Code'}), 'Claude Code');
  assert.equal(detectClientController(undefined, {GROK_BUILD: '1'}), 'Grok Build');
  assert.equal(detectClientController(undefined, {}), undefined);
});

test('local AI tool REPLs and browserRoute opens route tabs into labeled tool folders and preserve lineage on keep-tabs', async () => {
  let server;
  const selectedSessions = {
    capture(accountId, chatId) {
      const folder = `${server.home}/task/u/${accountId}/sessions/${chatId}`;
      return {assertCurrent() {}, get taskDir() { return folder; }, files: {assertTaskSessionPath() {}, awaited: async work => work()}};
    },
  };
  server = await startTestDaemon({start: {selectedSessions}});
  const browser = standInBrowser();
  const {daemon} = server.running;
  const seenCreates = [];
  const originalAnswer = browser.answer;
  browser.answer = async (command, route) => {
    const inner = command.method === 'Aux.runBoundBrowserAction' ? command.params?.command : command;
    if (inner?.method === 'Aux.createAgentTab') seenCreates.push(inner.params);
    return originalAnswer(command, route);
  };
  try {
    daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});

    // 1. CLI REPL with local tool controller normalizes controller, passes groupTitle, and keeps lineage on keep-tabs.
    const repl = await caller.cli.replStart({accountId: 0, controller: 'grok-build'});
    const opened = await caller.cli.replRun({accountId: 0, id: repl.id, code: 'page = await openTab("https://fixtures.test/short.html")'});
    assert.equal(opened.isError, undefined, opened.content?.[0]?.text);
    assert.equal(seenCreates.at(-1)?.groupTitle, 'Grok Build tabs');

    const db = daemon.data.stateSqlite(0);
    assert.deepEqual(JSON.parse(db.prepare('select trigger from sessions where id = ?').get(repl.id).trigger), {type: 'user', source: 'cli', controller: 'Grok Build'});

    await caller.cli.replClose({accountId: 0, id: repl.id, closeMode: 'keep-tabs'});
    assert.ok(db.prepare('select id from sessions where id = ?').get(repl.id), 'keep-tabs keeps the session row so sidebar lineage stays labeled');
    assert.equal(db.prepare('select count(*) as n from session_tabs where session_id = ?').get(repl.id).n, 1);

    // 2. cli.browserRoute open with controller opens directly in that tool's tab folder and records lineage.
    const first = await caller.cli.browserRoute({accountId: 0, operation: 'open', url: 'https://example.com/one', controller: 'claude-code'});
    const second = await caller.cli.browserRoute({accountId: 0, operation: 'open', url: 'https://example.com/two', controller: 'claude-code'});
    assert.equal(first.ok, true);
    assert.equal(first.controller, 'Claude Code');
    assert.equal(first.groupTitle, 'Claude Code tabs');
    assert.equal(second.groupTitle, 'Claude Code tabs');
    assert.equal(seenCreates.at(-2)?.groupTitle, 'Claude Code tabs');
    assert.equal(seenCreates.at(-1)?.groupTitle, 'Claude Code tabs');

    const holderRows = db.prepare("select id, trigger from sessions where json_extract(trigger, '$.controller') = 'Claude Code'").all();
    assert.equal(holderRows.length, 1, 'multiple opens from the same tool share one holder session');
    const ownedTabs = db.prepare('select target_id from session_tabs where session_id = ? and ownership = ?').all(holderRows[0].id, 'owned');
    assert.deepEqual(ownedTabs.map(row => row.target_id), [first.targetId, second.targetId]);
  } finally {
    browser.close();
    await server.close();
  }
});

test('models.listAvailable registers inventoryChanged with providerCli so background CLI detection notifies without opening Settings', async () => {
  const {createAuxProviderCli} = await import(new URL('../src/provider-cli/aux-daemon.mjs', import.meta.url).href);
  let resolved;
  const ready = new Promise(resolve => { resolved = resolve; });
  let calls = 0;
  const cli = createAuxProviderCli({
    detect: async () => {
      calls++;
      await ready;
      return {
        checkedAt: Date.now(),
        pathCheckedAt: Date.now(),
        directories: [],
        providers: [{id: 'claude', state: 'ready', checkedAt: Date.now(), models: [{id: 'claude-opus-4-6', name: 'Claude Opus 4.6'}]}],
      };
    },
  });
  let notified = 0;
  // Calling decorateModels (the path models.listAvailable takes) must register the account listener directly.
  cli.decorateModels([], 4, () => { notified++; });
  assert.equal(calls, 1, 'background detection started');
  resolved();
  for (const until = Date.now() + 2_000; notified === 0 && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(notified >= 1, 'background CLI detection notified listener registered by decorateModels');
});
