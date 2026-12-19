// Bidirectional 10-CLI + T3 MCP Discovery, Duplicate Detection & Sync regression tests.
import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

const cliSync = await import(new URL('../src/mcp/cli-sync.ts', import.meta.url).href);
const {createCatalog} = await import(new URL('../src/native-sessions/catalog.mjs', import.meta.url).href);

const made = tempHome('aux-mcp-cli-sync-');
after(made.remove);

function writeFile(file, content) {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, content, 'utf8');
}

function seedAllElevenTools(home) {
  // 1. Claude Code (~/.claude/ + ~/.claude.json) — includes Aux self-entry which MUST be ignored
  mkdirSync(path.join(home, '.claude'), {recursive: true});
  writeFile(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      aux: {command: '/Applications/Aux.app/Contents/MacOS/aux-cli', args: ['mcp']},
      github: {command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: {GITHUB_TOKEN: 'dummy-gh-value'}},
    },
  }));
  // 2. Codex (~/.codex/sessions/ + ~/.codex/config.toml)
  mkdirSync(path.join(home, '.codex', 'sessions'), {recursive: true});
  writeFile(path.join(home, '.codex', 'config.toml'), `# User settings
model = "gpt-5.4"

[mcp_servers.aux]
command = "/usr/local/bin/aux"
args = ["mcp"]

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"

[mcp_servers.linear.http_headers]
Authorization = "Bearer dummy-lin-value"
`);
  // 3. Cursor (~/.cursor/mcp.json)
  writeFile(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {postgres: {command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', 'postgres://localhost/app']}},
  }));
  // 4. OpenCode (~/.config/opencode/opencode.json)
  writeFile(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      notion: {type: 'remote', url: 'https://mcp.notion.com/mcp', headers: {Authorization: 'Bearer dummy-ntn-value'}},
    },
  }));
  // 5. Gemini (~/.gemini/settings.json with JSONC comments)
  writeFile(path.join(home, '.gemini', 'settings.json'), `{
  // Keep this comment!
  "theme": "dark",
  "mcpServers": {
    "sentry": { "url": "https://mcp.sentry.dev/mcp", },
  },
}
`);
  // 6. Grok (~/.grok/config.toml)
  writeFile(path.join(home, '.grok', 'config.toml'), `[mcp_servers.slack]
command = "uvx"
args = ["slack-mcp"]
`);
  // 7. Factory Droid (~/.factory/mcp.json)
  writeFile(path.join(home, '.factory', 'mcp.json'), JSON.stringify({
    mcpServers: {figma: {url: 'https://mcp.figma.com/mcp'}},
  }));
  // 8. Antigravity (~/.gemini/config/mcp_config.json)
  writeFile(path.join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {stripe: {serverUrl: 'https://mcp.stripe.com'}},
  }));
  // 9. Muse (~/.config/muse/settings.json)
  writeFile(path.join(home, '.config', 'muse', 'settings.json'), JSON.stringify({
    mcpServers: {vercel: {url: 'https://mcp.vercel.com'}},
  }));
  // 10. Pi (~/.pi/agent/mcp.json)
  writeFile(path.join(home, '.pi', 'agent', 'mcp.json'), JSON.stringify({
    mcpServers: {sqlite: {command: 'mcp-sqlite', args: ['--db', '/tmp/test.db']}},
  }));
  /* See THIRD_PARTY.md for applicable source credits. */
  writeFile(path.join(home, '.t3', 'userdata', 'settings.json'), JSON.stringify({
    mcpServers: {
      cloudflare: {
        enabled: true,
        transport: {type: 'http', url: 'https://mcp.cloudflare.com', headers: [{name: 'X-Api-Key', value: 'dummy-cf-value'}]},
      },
    },
  }));
}

test('readAllCliMcpServers discovers all 10 CLIs + T3 Code and excludes Aux self-entries', async () => {
  const home = path.join(made.home, 'all-11');
  seedAllElevenTools(home);
  const results = await cliSync.readAllCliMcpServers({home, env: {HOME: home}, directories: []});
  assert.equal(results.length, 11);
  const byId = new Map(results.map(r => [r.cliId, r]));
  assert.deepEqual(byId.get('claude').servers.map(s => s.name), ['github'], 'Aux self-entry excluded');
  assert.deepEqual(byId.get('codex').servers.map(s => s.name), ['linear'], 'Aux self-entry excluded');
  assert.deepEqual(byId.get('cursor').servers.map(s => s.name), ['postgres']);
  assert.deepEqual(byId.get('opencode').servers.map(s => s.name), ['notion']);
  assert.deepEqual(byId.get('gemini').servers.map(s => s.name), ['sentry']);
  assert.deepEqual(byId.get('grok').servers.map(s => s.name), ['slack']);
  assert.deepEqual(byId.get('droid').servers.map(s => s.name), ['figma']);
  assert.deepEqual(byId.get('antigravity').servers.map(s => s.name), ['stripe']);
  assert.deepEqual(byId.get('muse').servers.map(s => s.name), ['vercel']);
  assert.deepEqual(byId.get('pi').servers.map(s => s.name), ['sqlite']);
  assert.deepEqual(byId.get('t3').servers.map(s => s.name), ['cloudflare']);
  assert.equal(byId.get('t3').writable, false);
});

test('upsertTomlMcpServer replaces existing sections cleanly and writeServerToCli preserves JSONC comments', async () => {
  const before = `# top comment
model = "o3"

[mcp_servers.demo]
command = "old"
args = ["a"]

[mcp_servers.demo.env]
OLD_KEY = "1"

[other]
keep = true
`;
  const updated = cliSync.upsertTomlMcpServer(before, 'demo', {
    enabled: true, transport: 'stdio', command: 'new-bin', args: ['--fast'], env: {API_KEY: 'abc'},
  });
  assert.match(updated, /# top comment/);
  assert.match(updated, /\[other\]\nkeep = true/);
  assert.doesNotMatch(updated, /OLD_KEY/);
  const reparsed = cliSync.parseCliMcpConfig('toml', updated);
  assert.deepEqual(reparsed.map(s => ({name: s.name, command: s.command, args: s.args, env: s.env})), [
    {name: 'demo', command: 'new-bin', args: ['--fast'], env: {API_KEY: 'abc'}},
  ]);

  const geminiFile = path.join(made.home, 'jsonc-test', 'settings.json');
  writeFile(geminiFile, `{
  // Keep my comment!
  "theme": "dark",
  "mcpServers": {
    "sentry": { "url": "https://mcp.sentry.dev/mcp" }
  }
}
`);
  const geminiTarget = cliSync.CLI_MCP_TARGETS.find(t => t.cliId === 'gemini');
  await cliSync.writeServerToCli(geminiTarget, geminiFile, 'docs', {
    enabled: true, transport: 'streamable-http', url: 'https://docs.example.com/mcp', auth: {type: 'auto'},
  });
  const afterText = readFileSync(geminiFile, 'utf8');
  assert.match(afterText, /\/\/ Keep my comment!/);
  const parsedGemini = cliSync.parseCliMcpConfig('jsonc', afterText);
  assert.deepEqual(parsedGemini.map(s => s.name).sort(), ['docs', 'sentry']);
});

test('native-sessions catalog.setup() discovers MCP servers from all 10 CLIs + T3', async () => {
  const home = path.join(made.home, 'catalog-setup');
  seedAllElevenTools(home);
  const catalog = createCatalog({
    ctx: () => ({home, env: {HOME: home}, runRoot: path.join(home, 'runs'), auxLogins: {claude: [], codex: []}}),
    agentOf: async () => undefined,
    cacheFile: path.join(home, 'cache.jsonl'),
    watchFs: null,
  });
  try {
    const items = await catalog.setup();
    const mcpItems = items.filter(i => i.kind === 'mcpServer');
    const toolsFound = new Set(mcpItems.map(i => i.tool));
    for (const tool of ['claude', 'codex', 'cursor', 'opencode', 'gemini', 'grok', 'droid', 'antigravity', 'muse', 'pi', 't3']) {
      assert.equal(toolsFound.has(tool), true, `catalog.setup() should discover MCP servers from ${tool}`);
    }
  } finally {
    catalog.stop();
  }
});

test('daemon mcp.discoverCliServers redacts secrets and mcp.syncCliServers imports, detects conflicts, and exports cleanly', async () => {
  const home = path.join(made.home, 'daemon-sync');
  seedAllElevenTools(home);
  const savedEnv = {
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GROK_HOME: process.env.GROK_HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    T3_HOME: process.env.T3_HOME,
  };
  const server = await startTestDaemon();
  try {
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.GROK_HOME;
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.T3_HOME;

    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const A = {accountId: 0};

    // 1. Discover across all 10 CLIs + T3 — verify ZERO secret leaks
    const discovered = await caller.mcp.discoverCliServers({...A});
    assert.equal(discovered.clis.length, 11);
    assert.equal(discovered.summary.discoveredCount, 11);
    assert.equal(discovered.summary.newCount, 11);
    const serialized = JSON.stringify(discovered);
    assert.equal(serialized.includes('dummy-gh-value'), false, 'env secret must never leak over discoverCliServers');
    assert.equal(serialized.includes('dummy-lin-value'), false, 'header secret must never leak over discoverCliServers');
    assert.equal(serialized.includes('dummy-ntn-value'), false, 'opencode header secret must never leak');
    const claudeGh = discovered.clis.find(c => c.cliId === 'claude').servers[0];
    assert.deepEqual(claudeGh.envKeys, ['GITHUB_TOKEN']);
    const codexLin = discovered.clis.find(c => c.cliId === 'codex').servers[0];
    assert.deepEqual(codexLin.headerKeys, ['Authorization']);

    // 2. Import selected CLI servers into Aux (keeping real secret values server-side)
    const imp = await caller.mcp.syncCliServers({
      ...A,
      direction: 'import',
      cliIds: ['claude', 'codex'],
    });
    assert.deepEqual(imp.imported.map(i => i.auxName).sort(), ['github', 'linear']);
    assert.deepEqual(imp.failed, []);
    const storedMcp = await caller.settings.get({...A, key: 'mcp'});
    assert.equal(storedMcp.servers.github.transport, 'stdio');
    assert.equal(storedMcp.servers.linear.transport, 'streamable-http');

    // 3. Re-importing skips already synced servers
    const impAgain = await caller.mcp.syncCliServers({...A, direction: 'import', cliIds: ['claude']});
    assert.equal(impAgain.imported.length, 0);
    assert.equal(impAgain.skipped.length, 1);

    // 4. Conflict detection when CLI config differs from Aux
    writeFile(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: {github: {command: 'npx', args: ['-y', '@other/github-fork']}},
    }));
    const conflictSkip = await caller.mcp.syncCliServers({...A, direction: 'import', cliIds: ['claude'], onConflict: 'skip'});
    assert.equal(conflictSkip.conflicts.length, 1);
    assert.equal(conflictSkip.conflicts[0].auxName, 'github');

    const conflictOverwrite = await caller.mcp.syncCliServers({...A, direction: 'import', cliIds: ['claude'], onConflict: 'overwrite'});
    assert.equal(conflictOverwrite.imported.length, 1);
    assert.equal(conflictOverwrite.conflicts.length, 0);

    // 5. Export Aux servers out to Cursor, Gemini (JSONC), Grok (TOML), and OpenCode
    const exp = await caller.mcp.syncCliServers({
      ...A,
      direction: 'export',
      cliIds: ['cursor', 'gemini', 'grok', 'opencode'],
      serverNames: ['linear'],
    });
    assert.deepEqual(exp.exported.map(e => e.cliId).sort(), ['cursor', 'gemini', 'grok', 'opencode']);
    assert.deepEqual(exp.failed, []);

    // Verify each exported CLI file actually parses back with `linear`
    const rescan = await cliSync.readAllCliMcpServers({home, env: {HOME: home}, cliIds: ['cursor', 'gemini', 'grok', 'opencode']});
    for (const cli of rescan) {
      assert.equal(cli.servers.some(s => s.name === 'linear' && s.url === 'https://mcp.linear.app/mcp'), true, `${cli.cliId} should have exported linear`);
    }
    // Verify Gemini comment survived export
    assert.match(readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'), /Keep this comment!/);

    // 6. Second export skips already-exported server
    const expAgain = await caller.mcp.syncCliServers({
      ...A,
      direction: 'export',
      cliIds: ['cursor'],
      serverNames: ['linear'],
    });
    assert.equal(expAgain.exported.length, 0);
    assert.equal(expAgain.skipped.length, 1);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await server.close();
  }
});
