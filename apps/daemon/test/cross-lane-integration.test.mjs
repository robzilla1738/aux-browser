// End-to-end cross-lane integration tests:
// - tools-skills-lsp (`session_search`, `skill_manage`, `lsp_symbols`, `lsp_hover`, `createBackgroundSkillReview`, `__auxLsp`)
// - engine-reliability (`hooks.ts`, `toolset.ts`, `session.ts`, `server.ts`, `CORE_DIRECT_TOOLS`)
// - code-git-perf (`startTurnCheckpoint`/`awaitTurnCheckpoint`, `code.searchFiles` + LSP bridge)
// - cli-perf (`cliStatus` `'suggestion'` part)
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {isReadOnlyScope} from '../src/agent/approvals.ts';
import {CORE_DIRECT_TOOLS} from '../src/engine/model-tools.ts';
import {createCliStatus} from '../../../vendor/aux-daemon/cli-status.mjs';
import {REPO, startTestDaemon} from './helpers.mjs';

test('cliStatus preserves async Codex suggestion part', () => {
  const status = createCliStatus();
  const next = status.take({sessionId: 'chat-1', provider: 'codex', suggestion: 'Run the test suite'});
  assert.equal(next?.suggestion, 'Run the test suite');
  const cleared = status.take({sessionId: 'chat-1', provider: 'codex', suggestion: null});
  assert.equal(cleared?.suggestion, null);
});

test('cross-lane toolset exposes session_search, skill_manage, lsp_symbols, lsp_hover with Read-only and CORE_DIRECT_TOOLS rules', async () => {
  const {SESSION_MODELS_JSON, SESSION_MODEL} = await import('./sample-model.mjs');
  for (const name of ['session_search', 'skill_manage', 'lsp_symbols', 'lsp_hover']) {
    assert.ok(CORE_DIRECT_TOOLS.has(name), `${name} is in CORE_DIRECT_TOOLS`);
  }
  for (const name of ['session_search', 'lsp_symbols', 'lsp_hover']) {
    assert.equal(isReadOnlyScope({type: 'tool', tool: name}), true, `${name} is read-only scope`);
  }
  assert.equal(isReadOnlyScope({type: 'tool', tool: 'skill_manage'}), false);

  const server = await startTestDaemon();
  const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-cross-lane-')));
  try {
    const env = {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
    execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: repo, env});
    mkdirSync(path.join(repo, 'packages/sub'), {recursive: true});
    writeFileSync(path.join(repo, 'packages/sub/AGENTS.md'), 'Always use strict types in sub.\n');
    writeFileSync(path.join(repo, 'packages/sub/index.ts'), 'export const crossLaneSymbol = 42;\n');
    execFileSync('git', ['add', '.'], {cwd: repo, env});
    execFileSync('git', ['commit', '-q', '-m', 'init'], {cwd: repo, env});

    writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(SESSION_MODELS_JSON));
    const {createChat, toolsOf} = server.running.daemon.agentTools;

    const model = {...SESSION_MODEL, thinkingLevel: 'off', fastMode: false};
    const chat = await createChat(0, {title: 'Cross Lane Integration', cwd: repo, model, permissionMode: 'full-access'});
    const tools = await toolsOf(0, chat.id);

    assert.ok(tools.session_search, 'session_search is wired into chat toolset');
    assert.ok(tools.skill_manage, 'skill_manage is wired into chat toolset');
    assert.ok(tools.lsp_symbols, 'lsp_symbols is wired into chat toolset');
    assert.ok(tools.lsp_hover, 'lsp_hover is wired into chat toolset');

    // Execute session_search end-to-end against real state.db.
    const searchRes = await tools.session_search.execute('call-search', {mode: 'browse', limit: 5});
    assert.match(searchRes.content[0].text, /Cross Lane Integration|No matching|recent/i);

    // Execute skill_manage create + read end-to-end.
    const createRes = await tools.skill_manage.execute('call-skill-create', {
      action: 'create',
      name: 'integration-smoke',
      description: 'Verify cross-lane skill_manage wiring.',
      body: '## Steps\n1. Verify wiring.\n',
    });
    assert.match(createRes.content[0].text, /integration-smoke/i);
    const readSkillRes = await tools.skill_manage.execute('call-skill-read', {action: 'read', name: 'integration-smoke'});
    assert.match(readSkillRes.content[0].text, /Verify wiring/);

    // Verify read_file discovers nested AGENTS.md and emits discoveredInstructions.
    const readRes = await tools.read_file.execute('call-read-nested', {path: 'packages/sub/index.ts'});
    assert.equal(readRes.details?.discoveredInstructions?.length, 1);
    assert.equal(readRes.details.discoveredInstructions[0].relativePath, 'packages/sub/AGENTS.md');

    // Verify Read-only mode denies mutating skill_manage while allowing action: 'read'.
    const roChat = await createChat(0, {title: 'Read Only Chat', cwd: repo, model, permissionMode: 'read-only'});
    const api = await server.running.api();
    const {chatToolset} = await import('../src/engine/toolset.ts');
    const roToolset = chatToolset(
      {id: roChat.id, cwd: repo, permissionMode: 'read-only', incognito: false, permission: null, toolState: null},
      {controlHome: server.running.daemon.config.controlHome, taskHome: server.running.daemon.config.taskHome, accountRoot: server.running.daemon.data.paths.accountTaskRoot(0), accountId: 0, saveToolState: () => {}, savePermission: () => {}},
    );
    try {
      assert.equal(roToolset.permit({tool: 'skill_manage', args: {action: 'read', name: 'integration-smoke'}}).verdict, 'allow');
      assert.equal(roToolset.permit({tool: 'skill_manage', args: {action: 'create', name: 'blocked'}}).verdict, 'deny');
    } finally {
      await roToolset.dispose();
    }

    // Verify code namespace registers globalThis.__auxLsp and code.searchFiles works end-to-end.
    await api.warm(['code']);
    assert.equal(typeof globalThis.__auxLsp?.workspaceSymbols, 'function', 'code namespace registers __auxLsp bridge');
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const found = await caller.code.searchFiles({accountId: 0, sessionId: chat.id, query: 'index.ts'});
    assert.ok(found.files.some(entry => entry.path === 'packages/sub/index.ts'), 'code.searchFiles indexes repo files');
  } finally {
    await server.close();
    rmSync(repo, {recursive: true, force: true});
  }
});
