// Per-Project and per-chat MCP servers: a chat gets every enabled server's tools unless its Project
// leaves a server out, and its own choice wins over its Project's. Nobody who touches no switch sees a change.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {createPermissions} = await import(new URL('../src/engine/permissions.ts', import.meta.url).href);
const {boundSchema} = await import(new URL('../src/schemas/bound.ts', import.meta.url).href);
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-mcp-chat-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0');
mkdirSync(account, {recursive: true});
const places = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
const permissions = createPermissions({...places, userHome: home});
const tool = (server, name) => ({name: `mcp__${server}__${name}`, mcpServer: server, label: name, description: name, parameters: {}, execute: async () => ({content: []})});
const mcpTools = () => [tool('docs', 'search'), tool('linear', 'issues'), tool('github', 'prs')];
const mcpOf = (runtimeConfig, projectOff) => chatToolset(
  {id: 'c', cwd: account, permissionMode: 'guard', permission: permissions.permissionForMode('guard', account, path.join(account, 'sessions/c'), account), runtimeConfig, projectId: 'atlas'},
  {...places, accountRoot: account, saveToolState() {}, mcpTools, ...projectOff ? {projectMcpOff: () => projectOff} : {}},
).names.filter(name => name.startsWith('mcp__'));

test('a chat gets every server unless its Project or the chat itself leaves one out; the chat’s own choice wins', () => {
  assert.deepEqual(mcpOf(undefined), ['mcp__docs__search', 'mcp__linear__issues', 'mcp__github__prs'], 'no switch touched: all of them');
  assert.deepEqual(mcpOf(undefined, ['linear']), ['mcp__docs__search', 'mcp__github__prs'], 'the Project leaves Linear out');
  assert.deepEqual(mcpOf({mcpOff: null}, ['linear']), ['mcp__docs__search', 'mcp__github__prs'], 'null follows the Project');
  assert.deepEqual(mcpOf({mcpOff: []}, ['linear']), ['mcp__docs__search', 'mcp__linear__issues', 'mcp__github__prs'], 'the chat turns Linear back on');
  assert.deepEqual(mcpOf({mcpOff: ['docs', 'github']}), ['mcp__linear__issues']);
});

test('the chat’s choice is kept on its record: null or absent follows its Project, and nothing else changes', () => {
  const full = boundSchema('sessionRuntimeConfigSchema'), patch = boundSchema('sessionRuntimeConfigPatchSchema');
  assert.equal(full.parse({}).mcpOff, undefined);
  assert.deepEqual(patch.parse({mcpOff: ['docs']}), {mcpOff: ['docs']});
  assert.deepEqual(patch.parse({mcpOff: null}), {mcpOff: null});
  assert.throws(() => patch.parse({mcpOff: ['__proto__']}));
  assert.deepEqual(patch.parse({proactiveMode: true}), {proactiveMode: true}, 'the other fields are as they were');
});

test('through the daemon: a Project’s choice, a new chat’s view of it, a chat made with its own, setChatServers, and CLI chats with duplicate detection', async () => {
  const {startTestDaemon, tempHome} = await import('./helpers.mjs');
  const {writeFileSync} = await import('node:fs');
  const server = await startTestDaemon(), api = await server.running.api(), made = tempHome('aux-mcp-chat-servers-');
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  try {
    const claudeDir = path.join(made.home, 'claude-cfg');
    mkdirSync(claudeDir, {recursive: true});
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined}), A = {accountId: 0};
    // A stdio server that only says hello and lists nothing, so its check connects at once.
    const script = path.join(made.home, 'server.mjs');
    writeFileSync(script, `let b='';process.stdin.on('data',c=>{b+=c;for(let e=b.indexOf('\\n');e>=0;e=b.indexOf('\\n')){const l=b.slice(0,e).trim();b=b.slice(e+1);if(!l)continue;const{id,method,params}=JSON.parse(l);if(id===undefined)continue;
const r=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'t',version:'1'}}:method==='tools/list'?{tools:[]}:{};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:r})+'\\n');}});`);
    // Configure `docs` natively inside Claude Code's config to exercise duplicate detection.
    writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({
      mcpServers: {docs: {command: process.execPath, args: [script]}},
    }));
    for (const name of ['docs', 'linear']) {
      await caller.mcp.saveServer({...A, name, server: {enabled: true, transport: 'stdio', command: process.execPath, args: [script], env: {}}});
      await caller.mcp.setEnabled({...A, name, enabled: true});
    }
    const {state} = await server.bundle.loadOrm();
    server.running.daemon.data.stateDb(0).insert(state.ProjectTable).values([{id: 'atlas', name: 'Atlas', workspacePath: server.home}]).run();
    const on = reply => reply.servers.filter(row => row.on).map(row => row.name);

    assert.deepEqual(on(await caller.mcp.newChatServers(A)), ['docs', 'linear'], 'no switch touched: all of them');
    await caller.mcp.setProjectServers({...A, projectId: 'atlas', off: ['linear']});
    const fresh = await caller.mcp.newChatServers({...A, projectId: 'atlas', provider: 'anthropic'});
    assert.deepEqual([on(fresh), fresh.own, fresh.inProject, fresh.reaches, fresh.cliId], [['docs'], false, true, true, null]);

    const cliView = await caller.mcp.newChatServers({...A, projectId: 'atlas', provider: 'claude-code'});
    assert.equal(cliView.reaches, true, 'a local agent CLI also receives Aux-configured user MCP servers');
    assert.equal(cliView.cliId, 'claude');
    assert.equal(cliView.servers.find(s => s.name === 'docs')?.duplicateInCli, true);
    assert.equal(cliView.duplicates.some(d => d.name === 'docs' && d.cliId === 'claude'), true);

    // A new chat made with its own choice keeps it; one made without follows its Project.
    const own = await caller.sessions.create({...A, projectId: 'atlas', runtimeConfig: {mcpOff: ['docs']}});
    const own_ = await caller.mcp.chatServers({...A, sessionId: own.id});
    assert.deepEqual([on(own_), own_.own], [['linear'], true]);
    const follows = await caller.sessions.create({...A, projectId: 'atlas'});
    assert.deepEqual(on(await caller.mcp.chatServers({...A, sessionId: follows.id})), ['docs']);

    // `mcp.setChatServers` toggles servers per chat and `null` reverts to following the Project.
    const toggled = await caller.mcp.setChatServers({...A, sessionId: follows.id, off: ['docs']});
    assert.deepEqual([on(toggled), toggled.own], [['linear'], true]);
    const reverted = await caller.mcp.setChatServers({...A, sessionId: follows.id, off: null});
    assert.deepEqual([on(reverted), reverted.own], [['docs'], false]);
  } finally {
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    await server.close();
    made.remove();
  }
});
