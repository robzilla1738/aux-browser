// SSH Projects: what a chat gets from its host beyond files and commands, run against this Mac's
// `/bin/sh` in place of a host. The project's formatter and language server are fakes on the "host's" PATH; the skills,
// agents, commands and nested AGENTS.md are files in the "host's" folder; a tool the host lacks is skipped quietly.
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-host-tooling-')));
const home = path.join(scratch, 'home'), bin = path.join(scratch, 'bin'), host = path.join(scratch, 'host project');
for (const dir of [home, bin, host]) mkdirSync(dir, {recursive: true});
// The "host": its own home, and a PATH of its fakes, this node and the system's tools (no formatter or server of this Mac's).
process.env.HOME = home;
process.env.SHELL = '/usr/bin/false';
process.env.PATH = [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':');

const remote = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const tooling = await import(new URL('../src/ssh/remote-tooling.ts', import.meta.url).href);
const files = await import(new URL('../src/tools/files.ts', import.meta.url).href);
const patch = await import(new URL('../src/tools/patch.ts', import.meta.url).href);
const lspTools = await import(new URL('../src/tools/lsp.ts', import.meta.url).href);
const {Skills} = await import(new URL('../src/skills/skills.ts', import.meta.url).href);
const definitions = await import(new URL('../src/skills/definitions.ts', import.meta.url).href);

const space = remote.createRemoteWorkspace({shell: remote.localShell(), folder: host, label: 'test host'});
after(async () => {
  await space.files.lsp.shutdownAll();
  rmSync(scratch, {recursive: true, force: true});
});

const script = (name, body) => {
  writeFileSync(path.join(bin, name), body);
  chmodSync(path.join(bin, name), 0o755);
};
// gofmt: upper-cases the file it is given, and says where it ran.
script('gofmt', '#!/bin/sh\nf=$2; tr a-z A-Z < "$f" > "$f.t" && cat "$f.t" > "$f" && rm -f "$f.t"; pwd > "$f.cwd"\n');
// gopls: a language server that reports the first line of each document it is sent as an error, and its symbols.
script('gopls', `#!/usr/bin/env node
let buffer = Buffer.alloc(0);
const send = message => { const body = Buffer.from(JSON.stringify({jsonrpc: '2.0', ...message})); process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`); process.stdout.write(body); };
const report = (uri, text) => send({method: 'textDocument/publishDiagnostics', params: {uri, diagnostics: [{range: {start: {line: 0, character: 0}, end: {line: 0, character: 1}}, severity: 1, source: 'fake-gopls', message: 'host saw: ' + text.split('\\n')[0] + ' in ' + process.cwd()}]}});
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    if (message.method === 'initialize') send({id: message.id, result: {capabilities: {textDocumentSync: 1, documentSymbolProvider: true, hoverProvider: true}, processId: message.params.processId}});
    else if (message.method === 'textDocument/didOpen') report(message.params.textDocument.uri, message.params.textDocument.text);
    else if (message.method === 'textDocument/didChange') report(message.params.textDocument.uri, message.params.contentChanges.at(-1).text);
    else if (message.method === 'textDocument/documentSymbol') send({id: message.id, result: [{name: 'HostSymbol', kind: 12, range: {start: {line: 0, character: 0}, end: {line: 0, character: 4}}, selectionRange: {start: {line: 0, character: 0}, end: {line: 0, character: 4}}}]});
    else if (message.method === 'textDocument/hover') send({id: message.id, result: {contents: {kind: 'markdown', value: 'hovered on the host, pid parent ' + process.ppid}}});
    else if (message.method === 'shutdown') send({id: message.id, result: null});
    else if (message.method === 'exit') process.exit(0);
    else if (message.id !== undefined && !message.method) {}
    else if (message.id !== undefined) send({id: message.id, result: null});
  }
});
`);

const context = () => ({cwd: host, taskDir: path.join(scratch, 'task'), memoryDir: path.join(scratch, 'memory'), remote: space.files});

test('after a write, the project\'s formatter on the host formats it in the project\'s folder, and the host\'s language server reports on it', async () => {
  const go = path.join(host, 'go');
  mkdirSync(path.join(go, 'pkg'), {recursive: true});
  writeFileSync(path.join(go, 'go.mod'), 'module example\n');
  const result = await files.createWriteFileTool(context()).execute('w', {file_path: 'go/pkg/main.go', content: '﻿package main\n'});
  // Formatted on the host, its BOM kept, in the folder of its go.mod.
  assert.equal(readFileSync(path.join(go, 'pkg', 'main.go'), 'utf8'), '﻿PACKAGE MAIN\n');
  assert.equal(readFileSync(path.join(go, 'pkg', 'main.go.cwd'), 'utf8').trim(), go);
  assert.equal(result.details.formattedBy, 'gofmt');
  // The server saw the formatted text, ran in the go.mod's folder on the host, and was told no pid of this Mac's.
  assert.equal(result.details.diagnostics.length, 1);
  assert.match(result.details.diagnostics[0].message, new RegExp(`host saw: PACKAGE MAIN in ${go}`));
  assert.match(result.content[0].text, /host saw: PACKAGE MAIN/);
  const edited = await files.createEditFileTool(context()).execute('e', {path: 'go/pkg/main.go', edits: [{oldText: 'PACKAGE MAIN', newText: 'package other'}]});
  assert.equal(readFileSync(path.join(go, 'pkg', 'main.go'), 'utf8'), '﻿PACKAGE OTHER\n');
  assert.match(edited.details.diagnostics[0].message, /host saw: PACKAGE OTHER/);
  const patched = await patch.createApplyPatchTool(context(), {overwrite: true}).execute('p', {input: '*** Begin Patch\n*** Add File: go/pkg/b.go\n+package b\n*** End Patch'});
  assert.equal(readFileSync(path.join(go, 'pkg', 'b.go'), 'utf8'), 'PACKAGE B\n');
  assert.match(JSON.stringify(patched.details), /host saw: PACKAGE B/);
  // The LSP tools ask the host's server.
  const [symbols, hover] = lspTools.createLspTools(context(), {workspaceRoot: host});
  assert.match((await symbols.execute('s', {path: 'go/pkg/main.go'})).content[0].text, /HostSymbol/);
  assert.match((await hover.execute('h', {path: 'go/pkg/main.go', line: 1, character: 0})).content[0].text, /hovered on the host/);
});

test('a file whose formatter or server the host doesn\'t have is written as it is, with no diagnostics', async () => {
  writeFileSync(path.join(host, 'pyproject.toml'), '[tool.ruff]\n');
  const result = await files.createWriteFileTool(context()).execute('w', {file_path: 'tool.py', content: 'x  =  1\n'});
  assert.equal(readFileSync(path.join(host, 'tool.py'), 'utf8'), 'x  =  1\n');
  assert.equal(result.details.formattedBy, undefined);
  assert.equal(result.details.diagnostics, undefined);
  assert.equal(result.content[0].text, "Successfully wrote 'tool.py'");
  // A formatter that fails leaves the file as written.
  script('shfmt', '#!/bin/sh\necho broken > "$2"; exit 3\n');
  writeFileSync(path.join(host, '.editorconfig'), 'root = true\n');
  await files.createWriteFileTool(context()).execute('w2', {file_path: 'run.sh', content: '﻿echo  hi\n'});
  assert.equal(readFileSync(path.join(host, 'run.sh'), 'utf8'), '﻿echo  hi\n');
});

test('the Files editor on a host file offers the host\'s formatter and language server, formats unsaved text without touching the file, and saves formatted where the Project asks', async () => {
  const {readdirSync} = await import('node:fs');
  const go = path.join(host, 'go'), file = path.join(go, 'pkg', 'main.go');
  writeFileSync(file, 'package main\n');
  const editor = space.editor;
  assert.deepEqual(await editor.tools(host, file), {formatter: 'gofmt', formatOnSave: false, languageServer: 'go'});
  assert.deepEqual(await editor.tools(host, path.join(host, 'tool.py')), {formatter: null, formatOnSave: false, languageServer: null}, 'quietly nothing where the host has none');
  const formatted = await editor.format(host, file, 'package unsaved\n');
  assert.deepEqual(formatted, {text: 'PACKAGE UNSAVED\n', formatter: 'gofmt', changed: true});
  assert.equal(readFileSync(file, 'utf8'), 'package main\n', 'the file itself is never touched');
  assert.deepEqual(readdirSync(path.join(go, 'pkg')).filter(name => /^\.aux-format-[\da-f]+\.go$/.test(name)), [], 'its copy is gone');
  assert.deepEqual(await editor.formatOnSave(host, file, 'package saved\n'), {text: 'package saved\n', formatter: null}, 'saved as it is unless the Project asks');
  mkdirSync(path.join(host, '.vscode'), {recursive: true});
  writeFileSync(path.join(host, '.vscode', 'settings.json'), '{\n  // the Project’s own\n  "[go]": {"editor.formatOnSave": true},\n}\n');
  assert.equal((await editor.tools(host, file)).formatOnSave, true);
  assert.deepEqual(await editor.formatOnSave(host, file, 'package saved\n'), {text: 'PACKAGE SAVED\n', formatter: 'gofmt'});
  rmSync(path.join(host, '.vscode'), {recursive: true});
  const checked = await editor.diagnostics(host, file, 'package buffer\n');
  assert.equal(checked.server, 'go');
  assert.match(checked.diagnostics[0].message, /host saw: package buffer/);
  assert.match((await editor.hover(host, file, 'package buffer\n', 1, 0)).contents, /hovered on the host/);
  assert.deepEqual(await editor.definition(host, file, 'package buffer\n', 1, 0), {server: 'go', locations: []}, 'the host’s server answered: nothing there');
});

/** An npm `typescript` 7 package at `dir` whose `tsc` is TypeScript 7's server: it publishes no diagnostics, and answers
 * `textDocument/diagnostic` only when started with --lsp --stdio. */
const typescript7 = dir => {
  mkdirSync(path.join(dir, 'bin'), {recursive: true});
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'typescript', version: '7.0.2', bin: {tsc: './bin/tsc'}}));
  writeFileSync(path.join(dir, 'bin', 'tsc'), `#!/usr/bin/env node
const lsp = process.argv.includes('--lsp') && process.argv.includes('--stdio');
let buffer = Buffer.alloc(0);
const docs = new Map();
const send = message => { const body = Buffer.from(JSON.stringify({jsonrpc: '2.0', ...message})); process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`); process.stdout.write(body); };
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    const uri = message.params?.textDocument?.uri;
    if (message.method === 'initialize') send({id: message.id, result: {capabilities: {diagnosticProvider: {}}}});
    else if (message.method === 'textDocument/didOpen' || message.method === 'textDocument/didChange') {
      docs.set(uri, message.params.textDocument.text ?? message.params.contentChanges.at(-1).text);
      send({method: 'textDocument/publishDiagnostics', params: {uri, diagnostics: []}});
    } else if (message.method === 'textDocument/diagnostic' && lsp) send({id: message.id, result: {kind: 'full', items: [{range: {start: {line: 0, character: 0}, end: {line: 0, character: 1}}, severity: 1, message: 'tsc on the host saw: ' + docs.get(uri).split('\\n')[0]}]}});
    else if (message.method === 'shutdown') send({id: message.id, result: null});
    else if (message.method === 'exit') process.exit(0);
    else if (message.id !== undefined && message.method) send({id: message.id, error: {code: -32601, message: 'unhandled'}});
  }
});
`);
  chmodSync(path.join(dir, 'bin', 'tsc'), 0o755);
};

test('a TypeScript 7 project on the host gets its own tsc --lsp --stdio, asked for its diagnostics, ahead of typescript-language-server', async () => {
  const ts7 = path.join(host, 'ts7'), file = path.join(ts7, 'src', 'a.ts'), pkg = path.join(ts7, 'node_modules', 'typescript');
  mkdirSync(path.join(ts7, 'src'), {recursive: true});
  writeFileSync(path.join(ts7, 'tsconfig.json'), '{}');
  writeFileSync(file, 'const a = 1;\n');
  // TypeScript 7's server: it publishes no diagnostics, and answers `textDocument/diagnostic` only when started with --lsp --stdio.
  typescript7(pkg);
  script('typescript-language-server', '#!/bin/sh\necho "Could not find a valid TypeScript installation." >&2; exit 1\n');
  try {
    const checked = await space.editor.diagnostics(host, file, 'const b = 2;\n');
    assert.equal(checked.server, 'typescript');
    assert.deepEqual(checked.diagnostics.map(item => item.message), ['tsc on the host saw: const b = 2;']);
  } finally {
    rmSync(path.join(bin, 'typescript-language-server'));
  }
});

test('the editor for a host file says why its language server could not start, and the next request after an install starts the new one', async () => {
  const project = path.join(host, 'ts-broken'), file = path.join(project, 'src', 'a.ts');
  mkdirSync(path.join(project, 'src'), {recursive: true});
  writeFileSync(path.join(project, 'tsconfig.json'), '{}');
  writeFileSync(file, 'const a = 1;\n');
  script('typescript-language-server', '#!/bin/sh\necho "Could not find a valid TypeScript installation." >&2; exit 1\n');
  try {
    const failed = await space.editor.diagnostics(project, file, 'const a = 1;\n');
    assert.equal(failed.server, null);
    assert.equal(failed.unavailable.server, 'typescript');
    assert.match(failed.unavailable.reason, /Could not find a valid TypeScript installation/);
    const tools = await space.editor.tools(project, file);
    assert.equal(tools.languageServer, null);
    assert.deepEqual(tools.languageServerUnavailable, failed.unavailable);

    // Within the host's minute-long lookup cache: the failure has it looked for again, so TypeScript 7 is used at once.
    typescript7(path.join(project, 'node_modules', 'typescript'));
    const after = await space.editor.tools(project, file);
    assert.equal(after.languageServer, 'typescript');
    assert.equal(after.languageServerUnavailable, undefined);
    const checked = await space.editor.diagnostics(project, file, 'const c = 3;\n');
    assert.deepEqual(checked.diagnostics.map(item => item.message), ['tsc on the host saw: const c = 3;']);
  } finally {
    rmSync(path.join(bin, 'typescript-language-server'));
  }
});

test('reading a file on the host brings the nested AGENTS.md and CLAUDE.md beside it, once', async () => {
  mkdirSync(path.join(host, 'svc', 'api'), {recursive: true});
  writeFileSync(path.join(host, 'AGENTS.md'), 'root rules (already in the prompt)\n');
  writeFileSync(path.join(host, 'svc', 'AGENTS.md'), 'service rules\n');
  writeFileSync(path.join(host, 'svc', 'api', 'CLAUDE.md'), 'api rules\n');
  writeFileSync(path.join(host, 'svc', 'api', 'handler.txt'), 'hello\n');
  const discovered = [], known = new Set([path.join(host, 'svc', 'AGENTS.md')]);
  const read = await files.createReadFileTool(context(), {knownInstructions: known, onInstructionsDiscovered: found => discovered.push(...found)}).execute('r', {path: 'svc/api/handler.txt'});
  assert.match(read.content[0].text, /hello/);
  assert.deepEqual(discovered.map(({relativePath, content, kind}) => ({relativePath, content, kind})), [{relativePath: 'svc/api/CLAUDE.md', content: 'api rules\n', kind: 'CLAUDE.md'}]);
  assert.deepEqual(read.details.discoveredInstructions.map(entry => entry.path), [path.join(host, 'svc', 'api', 'CLAUDE.md')]);
});

test('the Project\'s skills, agents and commands are read from the host\'s folder, as this Mac reads its own', async () => {
  const skills = path.join(host, '.agents', 'skills');
  mkdirSync(path.join(skills, 'deploy', 'nested'), {recursive: true});
  mkdirSync(path.join(skills, 'group', 'lint'), {recursive: true});
  mkdirSync(path.join(skills, '.hidden'), {recursive: true});
  writeFileSync(path.join(skills, 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship it from the host\n---\nSteps.\n');
  writeFileSync(path.join(skills, 'deploy', 'nested', 'SKILL.md'), '---\nname: nested\ndescription: Not a skill of its own\n---\n');
  writeFileSync(path.join(skills, 'group', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: Lint on the host\n---\n');
  writeFileSync(path.join(skills, 'loose.md'), '---\nname: loose\ndescription: A loose skill\n---\n');
  writeFileSync(path.join(skills, '.hidden', 'SKILL.md'), '---\nname: hidden\ndescription: Hidden\n---\n');
  mkdirSync(path.join(host, '.claude', 'agents'), {recursive: true});
  mkdirSync(path.join(host, '.agents', 'commands'), {recursive: true});
  writeFileSync(path.join(host, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews on the host\n---\nReview carefully.\n');
  writeFileSync(path.join(host, '.agents', 'commands', 'ship.md'), '---\ndescription: Ship the host\n---\nShip $ARGUMENTS\n');
  writeFileSync(path.join(host, '.agents', 'commands', 'huge.md'), `---\ndescription: big\n---\n${'x'.repeat(definitions.MAX_DEFINITION_BYTES + 1)}`);

  const dirs = definitions.projectDefinitionDirs(host);
  const found = await tooling.hostAgentFiles(space.access, host, dirs, definitions.DEFINITION_WALK);
  const listed = await new Skills([{root: skills, files: found.skills}]).list();
  assert.deepEqual(listed.map(skill => skill.name), ['deploy', 'lint', 'loose']);
  assert.equal(listed.find(skill => skill.name === 'deploy').description, 'Ship it from the host');

  const places = {taskRoot: path.join(scratch, 'task'), userHome: home, projectFolder: host, projectFiles: found.definitions};
  const {agents, commands, problems} = definitions.listDefinitions(places);
  assert.deepEqual(agents.filter(agent => agent.source !== 'aux').map(agent => agent.name), ['reviewer']);
  assert.deepEqual(commands.map(command => command.name), ['ship']);
  assert.deepEqual(problems.map(problem => [path.basename(problem.path), problem.reason]), [['huge.md', 'too-large']]);
  // A turn's later looks share the first; a change is seen once that look is old.
  assert.equal(await tooling.hostAgentFiles(space.access, host, dirs, definitions.DEFINITION_WALK), found);
  assert.equal(tooling.lastHostAgentFiles(space.access, host, dirs), found);
});
