import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {parseJsonc, removeJsonc, setJsonc} = await import(new URL('../src/developers/jsonc.ts', import.meta.url).href);
const {auxMcp, isAux, tomlServer} = await import(new URL('../src/developers/aux-mcp.ts', import.meta.url).href);

const roots = [];
after(() => roots.forEach(root => rmSync(root, {recursive: true, force: true})));
const temp = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-mcp-'));
  roots.push(root);
  return root;
};

test('JSONC: a server is added beside the others, keeping comments, order and trailing commas; set again changes nothing', () => {
  const text = '{\n  // my servers\n  "mcpServers": {\n    "github": {"command": "gh-mcp"}, // keep\n  },\n  "theme": "dark",\n}\n';
  const added = setJsonc(text, ['mcpServers', 'aux'], {command: '/u/.local/bin/aux', args: ['mcp']});
  assert.equal(added, '{\n  // my servers\n  "mcpServers": {\n    "github": {"command": "gh-mcp"}, // keep\n    "aux": {\n      "command": "/u/.local/bin/aux",\n      "args": [\n        "mcp"\n      ]\n    },\n  },\n  "theme": "dark",\n}\n');
  assert.deepEqual(parseJsonc(added), {mcpServers: {github: {command: 'gh-mcp'}, aux: {command: '/u/.local/bin/aux', args: ['mcp']}}, theme: 'dark'});
  assert.equal(setJsonc(added, ['mcpServers', 'aux'], {command: '/u/.local/bin/aux', args: ['mcp']}), added);
  // Removing it gives back the file as it was, byte for byte.
  assert.equal(removeJsonc(added, ['mcpServers', 'aux']), text);
});

test('JSONC: missing objects are made in the file’s own indentation; an empty or missing file gets a new one', () => {
  assert.equal(setJsonc('{\n\t"model": "x"\n}\n', ['mcp', 'servers', 'aux'], {type: 'local', command: ['aux', 'mcp']}),
    '{\n\t"model": "x",\n\t"mcp": {\n\t\t"servers": {\n\t\t\t"aux": {\n\t\t\t\t"type": "local",\n\t\t\t\t"command": [\n\t\t\t\t\t"aux",\n\t\t\t\t\t"mcp"\n\t\t\t\t]\n\t\t\t}\n\t\t}\n\t}\n}\n');
  assert.equal(setJsonc('{}', ['mcpServers', 'aux'], {command: 'aux'}), '{\n  "mcpServers": {\n    "aux": {\n      "command": "aux"\n    }\n  }\n}');
  assert.equal(setJsonc('', ['mcpServers', 'aux'], {command: 'aux'}), '{\n  "mcpServers": {\n    "aux": {\n      "command": "aux"\n    }\n  }\n}\n');
  assert.throws(() => setJsonc('{"mcpServers": []}', ['mcpServers', 'aux'], {}), /not an object/);
  assert.throws(() => setJsonc('{"a": }', ['mcpServers', 'aux'], {}), SyntaxError);
});

test('JSONC: removing takes the member, its comma and its line, wherever it sits; the only member leaves {}', () => {
  const first = '{\n  "mcpServers": {\n    "aux": {"command": "aux", "args": ["mcp"]},\n    "other": {"command": "x"}\n  }\n}\n';
  assert.equal(removeJsonc(first, ['mcpServers', 'aux']), '{\n  "mcpServers": {\n    "other": {"command": "x"}\n  }\n}\n');
  const last = '{\n  "mcpServers": {\n    "other": {"command": "x"}, /* note */\n    "aux": {"command": "aux"}\n  }\n}\n';
  assert.equal(removeJsonc(last, ['mcpServers', 'aux']), '{\n  "mcpServers": {\n    "other": {"command": "x"} /* note */\n  }\n}\n');
  assert.equal(removeJsonc('{"mcpServers": {"aux": {"command": "aux"}}}', ['mcpServers', 'aux']), '{"mcpServers": {}}');
  assert.equal(removeJsonc('{\n  "mcpServers": {\n    "aux": {}\n  }\n}', ['mcpServers', 'aux']), '{\n  "mcpServers": {}\n}');
  assert.equal(removeJsonc('{"x": 1}', ['mcpServers', 'aux']), '{"x": 1}');
});

test('TOML: Aux’s table as codex and grok write it; an entry is Aux’s when it runs the Aux CLI’s mcp', () => {
  const text = '# mine\nmodel = "o3" # keep\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.aux]\ncommand = "/Users/a b/.local/bin/aux"\nargs = ["mcp"]\nenabled = true\n\n[mcp_servers.aux.env]\nA = "1"\n';
  assert.deepEqual(tomlServer(text), {command: '/Users/a b/.local/bin/aux', args: ['mcp']});
  assert.deepEqual(tomlServer("[mcp_servers.\"aux\"]\ncommand = 'aux'\nargs = [\n  'mcp',\n]\n"), {command: 'aux', args: ['mcp']});
  assert.equal(tomlServer('[mcp_servers.other]\ncommand = "aux"\n'), undefined);
  assert.deepEqual([
    isAux({command: '/x/aux', args: ['mcp']}),
    isAux({command: '/A/Aux CLI.app/Contents/MacOS/aux-cli', args: ['mcp']}),
    isAux({command: '/x/aux', args: ['mcp', '--client', 'grok-build']}),
    isAux({command: '/x/aux', args: ['mcp', '--client=claude-code']}),
    isAux({command: '/x/aux', args: ['mcp', '--client=']}),
    isAux({command: '/x/aux', args: ['mcp', '--other', 'x']}),
    isAux({command: 'aux', args: []}),
    isAux({command: 'npx', args: ['mcp']}),
  ], [true, true, true, true, false, false, false, false]);
});

/** A temp home with stand-ins for `claude` and `codex` that do what theirs do, and record how they were run. */
function machine() {
  const root = temp(), HOME = path.join(root, 'home'), bin = path.join(root, 'bin'), log = path.join(root, 'ran.log');
  const env = {HOME, CLAUDE_CONFIG_DIR: path.join(HOME, 'dotfiles', 'claude'), CODEX_HOME: path.join(HOME, 'codex-home'), PATH: bin};
  for (const folder of [bin, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) mkdirSync(folder, {recursive: true});
  const tool = (name, body) => {
    writeFileSync(path.join(bin, name), `#!${process.execPath}\nconst fs = require('node:fs'), args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([${JSON.stringify(name)}, ...args]) + '\\n');\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  tool('claude', `const file = process.env.CLAUDE_CONFIG_DIR + '/.claude.json', config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (args[1] === 'add') { const rest = args.slice(args.indexOf('--') + 1); config.mcpServers = {...config.mcpServers, aux: {type: 'stdio', command: rest[0], args: rest.slice(1), env: {}}}; }
else delete config.mcpServers.aux;
fs.writeFileSync(file, JSON.stringify(config, null, 2));`);
  tool('codex', `const file = process.env.CODEX_HOME + '/config.toml', text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
if (process.env.CODEX_FAILS) { console.error('Error: config.toml is locked'); process.exit(1); }
if (args[1] === 'add') { const rest = args.slice(args.indexOf('--') + 1); fs.writeFileSync(file, text + '\\n[mcp_servers.aux]\\ncommand = ' + JSON.stringify(rest[0]) + '\\nargs = ["mcp"]\\n'); }
else fs.writeFileSync(file, text.replace(/\\n\\[mcp_servers\\.aux\\]\\ncommand = .*\\nargs = .*\\n/, ''));`);
  const ran = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const extra = {};
  const run = (file, args, variables) => new Promise(resolve => execFile(file, args, {env: {...variables, ...extra}}, (error, stdout, stderr) => resolve({exitCode: error ? error.code ?? 1 : 0, stdout, stderr})));
  writeFileSync(log, '');
  return {env, HOME, ran, extra, mcp: auxMcp({env: async () => env, run, directories: async () => [bin]})};
}
const AUX = '/Users/me/.local/bin/aux';
const shown = ({agents}) => agents.filter(agent => agent.installed).map(({id, registered, where, error}) => ({id, registered, where, ...error ? {error} : {}}));

test('on: each tool’s own CLI adds Aux (Claude Code and Codex), Cursor’s file is edited in place; again changes nothing; off takes exactly Aux back out', async () => {
  const {env, HOME, ran, mcp} = machine();
  const cursorText = '{\n  // tools\n  "mcpServers": {\n    "linear": {"url": "https://mcp.linear.app/sse"}\n  }\n}\n';
  mkdirSync(path.join(HOME, '.cursor'));
  writeFileSync(path.join(HOME, '.cursor', 'mcp.json'), cursorText);
  writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), '# mine\nmodel = "o3"\n');
  /* See THIRD_PARTY.md for applicable source credits. */
  mkdirSync(path.join(HOME, '.config', 'opencode'), {recursive: true});

  assert.deepEqual(shown(await mcp.status()), [
    {id: 'claude-code', registered: false, where: '~/dotfiles/claude/.claude.json'}, {id: 'codex', registered: false, where: '~/codex-home/config.toml'},
    {id: 'cursor', registered: false, where: '~/.cursor/mcp.json'}]);
  assert.equal((await mcp.status()).agents.find(agent => agent.id === 'opencode').installed, false);

  assert.deepEqual(shown(await mcp.set(AUX)), [
    {id: 'claude-code', registered: true, where: '~/dotfiles/claude/.claude.json'}, {id: 'codex', registered: true, where: '~/codex-home/config.toml'},
    {id: 'cursor', registered: true, where: '~/.cursor/mcp.json'}]);
  assert.deepEqual(ran().map(call => call.slice(0, 5)).sort(), [['claude', 'mcp', 'add', '-s', 'user'], ['codex', 'mcp', 'add', 'aux', '--']]);
  assert.deepEqual(ran().find(call => call[0] === 'claude').slice(-3), ['--', AUX, 'mcp']);
  assert.deepEqual(parseJsonc(readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8')), {mcpServers: {linear: {url: 'https://mcp.linear.app/sse'}, aux: {command: AUX, args: ['mcp']}}});
  assert.match(readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8'), /\/\/ tools/);

  const before = ran().length;
  await mcp.set(AUX);
  assert.equal(ran().length, before, 'a tool that already has Aux is left alone');

  assert.deepEqual(shown(await mcp.set(undefined)).map(agent => agent.registered), [false, false, false]);
  assert.deepEqual(ran().slice(before).map(call => call.slice(0, 3)).sort(), [['claude', 'mcp', 'remove'], ['codex', 'mcp', 'remove']]);
  assert.equal(readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8'), cursorText);
  assert.equal(readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8'), '# mine\nmodel = "o3"\n');
});

test('an old Aux path is replaced; another server named aux is never touched; a CLI that fails says why', async () => {
  const {env, HOME, ran, extra, mcp} = machine();
  writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({mcpServers: {aux: {command: '/old/Aux.app/aux-cli', args: ['mcp']}}}));
  mkdirSync(path.join(HOME, '.cursor'));
  const theirs = '{"mcpServers": {"aux": {"command": "npx", "args": ["-y", "aux-tools"]}}}';
  writeFileSync(path.join(HOME, '.cursor', 'mcp.json'), theirs);
  extra.CODEX_FAILS = '1';

  const {agents} = await mcp.set(AUX);
  assert.deepEqual(shown({agents}), [
    {id: 'claude-code', registered: true, where: '~/dotfiles/claude/.claude.json'},
    {id: 'codex', registered: false, where: '~/codex-home/config.toml', error: 'Error: config.toml is locked'},
    {id: 'cursor', registered: false, where: '~/.cursor/mcp.json', error: 'Another server named “aux” is set up in ~/.cursor/mcp.json.'}]);
  assert.deepEqual(ran().filter(call => call[0] === 'claude').map(call => call[2]), ['remove', 'add']);
  assert.equal(JSON.parse(readFileSync(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8')).mcpServers.aux.command, AUX);
  assert.equal(readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8'), theirs);

  // Off leaves their server too.
  await mcp.set(undefined);
  assert.equal(readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8'), theirs);
});

test('a config that isn’t valid says so and is left as it is', async () => {
  const {HOME, mcp} = machine();
  mkdirSync(path.join(HOME, '.cursor'));
  writeFileSync(path.join(HOME, '.cursor', 'mcp.json'), '{"mcpServers": {');
  const cursor = (await mcp.set(AUX)).agents.find(agent => agent.id === 'cursor');
  assert.equal(cursor.registered, false);
  assert.match(cursor.error, /^~\/\.cursor\/mcp\.json can’t be read: /);
  assert.equal(readFileSync(path.join(HOME, '.cursor', 'mcp.json'), 'utf8'), '{"mcpServers": {');
});

test('runCli starts the CLI through the daemon’s launcher by its path after `sh`, so a path with `=` in it still runs, with the variables set', async () => {
  const {directLauncher} = await import(new URL('../src/direct-launcher.ts', import.meta.url).href);
  const {runCli} = await import(new URL('../src/namespaces/developers.ts', import.meta.url).href);
  const folder = path.join(temp(), 'a=b'), cli = path.join(folder, 'claude'), ran = [];
  mkdirSync(folder);
  writeFileSync(cli, '#!/bin/sh\nprintf "%s|%s|%s" "$CLAUDE_CONFIG_DIR" "$1" "$2"\n');
  chmodSync(cli, 0o755);
  const launcher = (file, args, options) => (ran.push([file, ...args]), directLauncher(file, args, options));
  const result = await runCli({launcher})(cli, ['mcp', 'list'], {CLAUDE_CONFIG_DIR: '/x/claude'});
  assert.deepEqual([ran[0][0], ran[0].slice(-5), result.exitCode, result.stdout], ['/usr/bin/env', ['-c', 'exec "$0" "$@"', cli, 'mcp', 'list'], 0, '/x/claude|mcp|list']);
});
