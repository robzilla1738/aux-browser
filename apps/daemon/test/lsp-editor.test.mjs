// The Files editor's daemon side: the language servers for an unsaved buffer (diagnostics, hover,
// definition, references), a turn's introduced problems, format without writing, format on save only when the Project
// asks, and saving with a conflict check that never leaves the repository.
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createLspManager} = await import(new URL('../src/lsp/manager.ts', import.meta.url).href);
const {asksFormatOnSave, createEditorServices, introducedProblems, parseJsonc} = await import(new URL('../src/lsp/editor.ts', import.meta.url).href);
const {formatText} = await import(new URL('../src/formatter/index.ts', import.meta.url).href);
const {readRepoFile, textSha, writeRepoFile} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-files.mjs', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-lsp-editor-'));
after(() => rmSync(root, {recursive: true, force: true}));

// A stdio server whose diagnostics, hover and locations come from the text it was last given.
const server = path.join(root, 'server.mjs');
writeFileSync(server, `
let buf = Buffer.alloc(0);
const docs = new Map();
const send = msg => { const body = Buffer.from(JSON.stringify(msg)); process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body])); };
const marks = {TYPE_ERROR: 1, WARN_ME: 2, HINT_ME: 4};
function handle(msg) {
  const p = msg.params ?? {};
  if (msg.method === 'initialize') return send({jsonrpc: '2.0', id: msg.id, result: {capabilities: {}}});
  if (msg.method === 'shutdown') return send({jsonrpc: '2.0', id: msg.id, result: null});
  if (msg.method === 'exit') process.exit(0);
  if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
    const uri = p.textDocument.uri, text = p.textDocument.text ?? p.contentChanges[0].text;
    docs.set(uri, text);
    const diagnostics = text.split('\\n').flatMap((line, index) => Object.entries(marks).flatMap(([mark, severity]) => {
      const at = line.indexOf(mark);
      return at < 0 ? [] : [{range: {start: {line: index, character: at}, end: {line: index, character: at + mark.length}}, severity, code: mark, message: mark + ' here'}];
    }));
    return send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri, diagnostics}});
  }
  const uri = p.textDocument?.uri, dir = uri && uri.slice(0, uri.lastIndexOf('/'));
  if (msg.method === 'textDocument/hover') return send({jsonrpc: '2.0', id: msg.id, result: {contents: {kind: 'plaintext', value: 'text: ' + docs.get(uri)}}});
  if (msg.method === 'textDocument/definition') return send({jsonrpc: '2.0', id: msg.id, result: [
    {targetUri: dir + '/def.ts', targetRange: {start: {line: 0, character: 0}, end: {line: 3, character: 1}}, targetSelectionRange: {start: {line: 1, character: 4}, end: {line: 1, character: 9}}},
    {targetUri: 'file:///outside/lib.d.ts', targetSelectionRange: {start: {line: 9, character: 2}, end: {line: 9, character: 5}}},
  ]});
  if (msg.method === 'textDocument/references') return send({jsonrpc: '2.0', id: msg.id, result: [
    {uri, range: {start: {line: p.position.line, character: 0}, end: {line: p.position.line, character: 3}}},
    {uri: dir + '/def.ts', range: {start: {line: 1, character: 4}, end: {line: 1, character: 9}}},
  ]});
  if ('id' in msg) send({jsonrpc: '2.0', id: msg.id, result: null});
}
process.stdin.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep < 0) return;
    const length = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, sep).toString())[1]);
    if (buf.length < sep + 4 + length) return;
    const body = buf.subarray(sep + 4, sep + 4 + length).toString();
    buf = buf.subarray(sep + 4 + length);
    handle(JSON.parse(body));
  }
});
`);

const repo = path.join(root, 'repo');
mkdirSync(path.join(repo, 'src'), {recursive: true});
writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
writeFileSync(path.join(repo, 'src', 'def.ts'), 'export {}\nlet value = 1;\n');
const onDisk = 'export const a = 1;\nconst b = WARN_ME;\n';
writeFileSync(path.join(repo, 'src', 'app.ts'), onDisk);
const manager = () => createLspManager({resolveBinary: spec => spec.id === 'typescript' ? {command: process.execPath, args: [server]} : null});

test('the buffer is diagnosed as typed, and the server reads the file from disk again after', async () => {
  const lsp = manager();
  try {
    const editor = createEditorServices(lsp);
    const file = path.join(repo, 'src', 'app.ts');
    const buffer = 'const x = TYPE_ERROR;\n  HINT_ME;\n';
    const found = await editor.diagnostics(repo, file, buffer);
    assert.equal(found.server, 'typescript');
    assert.equal(found.fresh, true);
    assert.deepEqual(found.diagnostics.map(({severity, line, character, endLine, endCharacter}) => ({severity, line, character, endLine, endCharacter})), [
      {severity: 'error', line: 1, character: 11, endLine: 1, endCharacter: 21},
      {severity: 'hint', line: 2, character: 3, endLine: 2, endCharacter: 10},
    ]);
    // Asked about the file without a buffer, the server has what is on disk, not the unsaved text.
    assert.equal((await lsp.hover(repo, 'src/app.ts', 1, 0))?.contents, `text: ${onDisk.trim()}`);
    assert.equal((await editor.hover(repo, file, buffer, 1, 0)).contents, `text: ${buffer.trim()}`);

    assert.equal((await editor.tools(repo, file)).languageServer, 'typescript');
    assert.equal((await editor.tools(repo, path.join(repo, 'notes.md'))).languageServer, null);
    assert.deepEqual(await editor.diagnostics(repo, path.join(repo, 'notes.md'), '# hi'), {server: null, fresh: true, diagnostics: []});
  } finally {
    await lsp.shutdownAll();
  }
});

test('definition and references point into the repository, or say where outside it', async () => {
  const lsp = manager();
  try {
    const editor = createEditorServices(lsp);
    const file = path.join(repo, 'src', 'app.ts');
    const definition = await editor.definition(repo, file, 'x\nvalue\n', 2, 1);
    assert.deepEqual(definition.locations.map(({path: where, inside, line, character}) => ({where, inside, line, character})), [
      {where: 'src/def.ts', inside: true, line: 2, character: 4},
      {where: '/outside/lib.d.ts', inside: false, line: 10, character: 2},
    ]);
    const references = await editor.references(repo, file, 'one\n  value here\n', 2, 3);
    // The open file's row reads the buffer; another file's row reads the disk.
    assert.deepEqual(references.locations.map(({path: where, line, text}) => ({where, line, text})), [
      {where: 'src/app.ts', line: 2, text: 'value here'},
      {where: 'src/def.ts', line: 2, text: 'let value = 1;'},
    ]);
  } finally {
    await lsp.shutdownAll();
  }
});

test('a turn introduces only what its files did not have before, matched by message and not by line', async () => {
  const warn = {severity: 'warning', line: 2, character: 1, message: 'unused', code: 6133};
  const error = {severity: 'error', line: 5, character: 1, message: 'missing', code: 2304};
  assert.deepEqual(introducedProblems([warn], [{...warn, line: 9}, {...warn, line: 12}, error, {...error, severity: 'hint'}]),
    [{...warn, line: 12}, error]);

  const lsp = manager();
  try {
    const editor = createEditorServices(lsp);
    let reads = 0;
    const blobs = {'base:src/app.ts': 'const b = WARN_ME;\n', 'now:src/app.ts': 'const b = WARN_ME;\nconst c = TYPE_ERROR;\nWARN_ME;\n', 'now:src/new.ts': 'HINT_ME TYPE_ERROR\n'};
    const read = async specs => (reads++, specs.map(spec => ({text: blobs[spec] ?? null})));
    const comparison = {from: 'base', to: 'now', files: [
      {path: 'src/app.ts', status: 'modified', added: 2, removed: 0},
      {path: 'src/new.ts', status: 'added', added: 1, removed: 0},
      {path: 'src/gone.ts', status: 'deleted', added: 0, removed: 3},
      {path: 'logo.png', status: 'added', added: null, removed: null},
    ]};
    const {files} = await editor.turnProblems(repo, comparison, read);
    assert.deepEqual(files.map(file => ({path: file.path, problems: file.problems.map(({severity, line}) => `${severity}:${line}`)})), [
      {path: 'src/app.ts', problems: ['error:2', 'warning:3']},
      {path: 'src/new.ts', problems: ['error:1']},
    ]);
    // The same turn and snapshot answer from the cache.
    await editor.turnProblems(repo, comparison, read);
    assert.equal(reads, 1);
    // The server is back on the disk's text.
    assert.equal((await lsp.hover(repo, 'src/app.ts', 1, 0))?.contents, `text: ${onDisk.trim()}`);
  } finally {
    await lsp.shutdownAll();
  }
});

test('saving refuses paths outside the repository and returns a change made on disk instead of overwriting it', async () => {
  const outside = path.join(root, 'outside.txt');
  writeFileSync(outside, 'secret');
  symlinkSync(outside, path.join(repo, 'link.txt'));
  assert.deepEqual(await writeRepoFile(repo, '../outside.txt', 'x'), {path: '../outside.txt', refused: true});
  assert.deepEqual(await writeRepoFile(repo, 'link.txt', 'x'), {path: 'link.txt', refused: true});
  assert.equal(readFileSync(outside, 'utf8'), 'secret');

  const read = await readRepoFile(repo, 'src/def.ts');
  assert.equal(read.sha, textSha(read.text));
  assert.equal(read.writable, true);
  const saved = await writeRepoFile(repo, 'src/def.ts', 'mine\n', {baseSha: read.sha});
  assert.deepEqual(saved, {path: 'src/def.ts', sha: textSha('mine\n')});
  writeFileSync(path.join(repo, 'src', 'def.ts'), 'theirs\n');
  assert.deepEqual(await writeRepoFile(repo, 'src/def.ts', 'mine again\n', {baseSha: saved.sha}),
    {path: 'src/def.ts', conflict: true, sha: textSha('theirs\n'), text: 'theirs\n'});
  assert.equal(readFileSync(path.join(repo, 'src', 'def.ts'), 'utf8'), 'theirs\n');
  // Keeping one's own text is saving without the version it was read at.
  await writeRepoFile(repo, 'src/def.ts', 'mine again\n');
  assert.equal(readFileSync(path.join(repo, 'src', 'def.ts'), 'utf8'), 'mine again\n');
  // A save the Project formats returns the text it wrote.
  assert.deepEqual(await writeRepoFile(repo, 'src/def.ts', 'a', {prepare: async (_file, text) => ({text: text.toUpperCase(), formatter: 'prettier'})}),
    {path: 'src/def.ts', sha: textSha('A'), text: 'A', formatter: 'prettier'});
});

test('Format runs the Project formatter on the text without writing the file; format on save only where the Project asks', async () => {
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, 'node_modules', '.bin'), {recursive: true});
  writeFileSync(path.join(project, '.prettierrc'), '{}');
  const bin = path.join(project, 'node_modules', '.bin', 'prettier');
  writeFileSync(bin, '#!/bin/sh\n[ "$1" = "--stdin-filepath" ] || exit 2\ntr a-z A-Z\n');
  chmodSync(bin, 0o755);
  const file = path.join(project, 'a.ts');
  writeFileSync(file, 'on disk');
  assert.deepEqual(await formatText(file, '﻿const a = 1;', {workspaceRoot: project}),
    {formatted: true, formatter: 'prettier', changed: true, content: '﻿CONST A = 1;'});
  assert.equal(readFileSync(file, 'utf8'), 'on disk');

  assert.equal(asksFormatOnSave(project, file), false);
  mkdirSync(path.join(project, '.vscode'));
  writeFileSync(path.join(project, '.vscode', 'settings.json'), '{\n  // ours\n  "editor.formatOnSave": false,\n  "[typescript]": {"editor.formatOnSave": true,},\n}\n');
  assert.equal(asksFormatOnSave(project, file), true);
  assert.equal(asksFormatOnSave(project, path.join(project, 'a.py')), false);
  assert.deepEqual(parseJsonc('{"a": "// not a comment", /* b */ "c": [1, 2,],}'), {a: '// not a comment', c: [1, 2]});
  const editor = createEditorServices(manager());
  assert.deepEqual(await editor.formatOnSave(project, file, 'x'), {text: 'X', formatter: 'prettier'});
  assert.deepEqual(await editor.tools(project, file), {formatter: 'prettier', formatOnSave: true, languageServer: 'typescript'});
});
