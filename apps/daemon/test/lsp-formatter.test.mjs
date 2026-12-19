// Targeted tests for LSP suite (7 new tools + aux.json custom servers + didClose + documentSymbols lock/no-didSave + settleMs)
// and formatter bug fixes (oxfmt stdin + findUpAny outside stopDir).
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createLspManager, DEFAULT_DIAGNOSTICS_WAIT_MS, DEFAULT_DIAGNOSTICS_SETTLE_MS} = await import(new URL('../src/lsp/manager.ts', import.meta.url).href);
const {createLspTools} = await import(new URL('../src/tools/lsp.ts', import.meta.url).href);
const {FileReadTracker, createReadFileTool, createEditFileTool} = await import(new URL('../src/tools/files.ts', import.meta.url).href);
const {findUpAny, formatText} = await import(new URL('../src/formatter/index.ts', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-lsp-fmt-'));
after(() => rmSync(root, {recursive: true, force: true}));

// Full-featured mock stdio LSP server recording notifications (`didSave`, `didClose`) and serving
// definition, references, implementation, rename, codeAction + resolve, callHierarchy, and two-phase diagnostics.
const mockLspScript = path.join(root, 'mock-lsp-full.mjs');
const logFile = path.join(root, 'lsp-events.log');
writeFileSync(mockLspScript, `#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
const logPath = process.env.MOCK_LSP_LOG;
const log = entry => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\\n'); };
let buf = Buffer.alloc(0);
const docs = new Map();
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]));
}
function handle(msg) {
  log({method: msg.method, uri: msg.params?.textDocument?.uri ?? null});
  if (msg.method === 'initialize') {
    send({jsonrpc: '2.0', id: msg.id, result: {capabilities: {
      hoverProvider: true, definitionProvider: true, referencesProvider: true,
      implementationProvider: true, renameProvider: true, codeActionProvider: {resolveProvider: true},
      callHierarchyProvider: true, documentSymbolProvider: true,
    }}});
    return;
  }
  if (msg.method === 'shutdown') { send({jsonrpc: '2.0', id: msg.id, result: null}); return; }
  if (msg.method === 'exit') process.exit(0);
  if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.method === 'textDocument/didOpen' ? msg.params.textDocument.text : msg.params.contentChanges[0].text;
    docs.set(uri, text);
    // Two-phase diagnostics when TWO_PHASE appears in text.
    if (text.includes('TWO_PHASE')) {
      send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri, diagnostics: []}});
      setTimeout(() => {
        send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri, diagnostics: [{
          range: {start: {line: 0, character: 0}, end: {line: 0, character: 9}},
          severity: 1, source: 'mock', code: 'PHASE2', message: 'Second-phase type error',
        }]}});
      }, 40);
      return;
    }
    const diagnostics = text.includes('BROKEN') ? [{
      range: {start: {line: 0, character: 0}, end: {line: 0, character: 6}},
      severity: 1, source: 'mock', code: 'E001', message: 'Broken symbol',
    }] : [];
    send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri, diagnostics}});
    return;
  }
  if (msg.method === 'textDocument/didClose') {
    docs.delete(msg.params.textDocument.uri);
    return;
  }
  if (msg.method === 'textDocument/documentSymbol') {
    send({jsonrpc: '2.0', id: msg.id, result: [{
      name: 'helper', kind: 12,
      range: {start: {line: 0, character: 0}, end: {line: 0, character: 20}},
      selectionRange: {start: {line: 0, character: 9}, end: {line: 0, character: 15}},
    }]});
    return;
  }
  if (msg.method === 'textDocument/definition') {
    send({jsonrpc: '2.0', id: msg.id, result: [{uri: msg.params.textDocument.uri, range: {start: {line: 0, character: 16}, end: {line: 0, character: 21}}}]});
    return;
  }
  if (msg.method === 'textDocument/references') {
    const uris = [...docs.keys()];
    send({jsonrpc: '2.0', id: msg.id, result: uris.map(uri => ({uri, range: {start: {line: 0, character: 0}, end: {line: 0, character: 5}}}))});
    return;
  }
  if (msg.method === 'textDocument/implementation') {
    send({jsonrpc: '2.0', id: msg.id, result: [{uri: msg.params.textDocument.uri, range: {start: {line: 1, character: 0}, end: {line: 1, character: 10}}}]});
    return;
  }
  if (msg.method === 'textDocument/rename') {
    const uri = msg.params.textDocument.uri;
    const newName = msg.params.newName;
    const text = docs.get(uri) ?? '';
    const idx = text.indexOf('oldFn');
    const changes = {};
    if (idx >= 0) {
      changes[uri] = [{range: {start: {line: 0, character: idx}, end: {line: 0, character: idx + 5}}, newText: newName}];
    }
    send({jsonrpc: '2.0', id: msg.id, result: {changes}});
    return;
  }
  if (msg.method === 'textDocument/codeAction') {
    const uri = msg.params.textDocument.uri;
    send({jsonrpc: '2.0', id: msg.id, result: [
      {title: 'Fix broken token', kind: 'quickfix', isPreferred: true, data: {uri}},
    ]});
    return;
  }
  if (msg.method === 'codeAction/resolve') {
    const uri = msg.params.data.uri;
    send({jsonrpc: '2.0', id: msg.id, result: {
      ...msg.params,
      edit: {changes: {[uri]: [{range: {start: {line: 0, character: 0}, end: {line: 0, character: 6}}, newText: 'FIXED'}]}},
    }});
    return;
  }
  if (msg.method === 'textDocument/prepareCallHierarchy') {
    const uri = msg.params.textDocument.uri;
    send({jsonrpc: '2.0', id: msg.id, result: [{
      name: 'oldFn', kind: 12, uri,
      range: {start: {line: 0, character: 0}, end: {line: 0, character: 25}},
      selectionRange: {start: {line: 0, character: 9}, end: {line: 0, character: 14}},
    }]});
    return;
  }
  if (msg.method === 'callHierarchy/incomingCalls') {
    const uri = msg.params.item.uri;
    send({jsonrpc: '2.0', id: msg.id, result: [{
      from: {name: 'main', kind: 12, uri, range: {start: {line: 2, character: 0}, end: {line: 2, character: 10}}, selectionRange: {start: {line: 2, character: 0}, end: {line: 2, character: 4}}},
      fromRanges: [{start: {line: 2, character: 5}, end: {line: 2, character: 10}}],
    }]});
    return;
  }
  if (msg.method === 'callHierarchy/outgoingCalls') {
    const uri = msg.params.item.uri;
    send({jsonrpc: '2.0', id: msg.id, result: [{
      to: {name: 'leaf', kind: 12, uri, range: {start: {line: 3, character: 0}, end: {line: 3, character: 10}}, selectionRange: {start: {line: 3, character: 0}, end: {line: 3, character: 4}}},
      fromRanges: [{start: {line: 0, character: 15}, end: {line: 0, character: 19}}],
    }]});
    return;
  }
}
process.stdin.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep === -1) return;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString('ascii'));
    if (!match) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(match[1]);
    if (buf.length < sep + 4 + len) return;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
    buf = buf.subarray(sep + 4 + len);
    handle(JSON.parse(body));
  }
});
`, 'utf8');

test('all 9 LSP tools work end-to-end and LSP bug fixes (no didSave on documentSymbols, settleMs, didClose LRU + delete) hold', async () => {
  assert.ok(DEFAULT_DIAGNOSTICS_WAIT_MS >= 2000, 'raised default post-edit diagnostics wait');
  assert.ok(DEFAULT_DIAGNOSTICS_SETTLE_MS >= 150, 'settleMs enabled');

  const repo = path.join(root, 'repo-all');
  mkdirSync(path.join(repo, 'src'), {recursive: true});
  writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
  const fileA = path.join(repo, 'src', 'a.ts');
  const fileB = path.join(repo, 'src', 'b.ts');
  const fileC = path.join(repo, 'src', 'c.ts');
  const fileD = path.join(repo, 'src', 'd.ts');
  writeFileSync(fileA, '\uFEFFexport function oldFn() { return 1; }\nclass Impl {}\n');
  writeFileSync(fileB, 'BROKEN\n');
  writeFileSync(fileC, 'TWO_PHASE\n');
  writeFileSync(fileD, 'export const d = 1;\n');

  const prevLog = process.env.MOCK_LSP_LOG;
  process.env.MOCK_LSP_LOG = logFile;
  const manager = createLspManager({
    diagnosticsWaitMs: 5000,
    diagnosticsSettleMs: 120,
    maxOpenDocuments: 2,
    resolveBinary: spec => spec.id === 'typescript' ? {command: process.execPath, args: [mockLspScript]} : null,
  });

  try {
    const tools = createLspTools({cwd: repo, taskDir: root, memoryDir: root}, {manager, workspaceRoot: repo});
    const byName = new Map(tools.map(t => [t.name, t]));
    for (const expected of [
      'lsp_symbols', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_diagnostics',
      'lsp_implementation', 'lsp_rename', 'lsp_code_actions', 'lsp_call_hierarchy',
    ]) {
      assert.ok(byName.has(expected), `missing tool ${expected}`);
    }

    // documentSymbols must NOT emit didSave.
    const syms = await byName.get('lsp_symbols').execute('t1', {path: 'src/a.ts'});
    assert.match(syms.content[0].text, /helper/);
    const eventsAfterSyms = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(eventsAfterSyms.some(e => e.method === 'textDocument/didSave'), false, 'documentSymbols must not emit didSave');

    // definition, references, implementation, call_hierarchy
    const def = await byName.get('lsp_definition').execute('t2', {path: 'src/a.ts', line: 1, character: 16});
    assert.match(def.content[0].text, /src\/a\.ts:1:17/);

    const refs = await byName.get('lsp_references').execute('t3', {path: 'src/a.ts', line: 1, character: 16});
    assert.match(refs.content[0].text, /src\/a\.ts:1:1/);

    const impl = await byName.get('lsp_implementation').execute('t4', {path: 'src/a.ts', line: 1, character: 16});
    assert.match(impl.content[0].text, /src\/a\.ts:2:1/);

    const hierarchy = await byName.get('lsp_call_hierarchy').execute('t5', {path: 'src/a.ts', line: 1, character: 16});
    assert.match(hierarchy.content[0].text, /Incoming callers \(1\):/);
    assert.match(hierarchy.content[0].text, /main/);
    assert.match(hierarchy.content[0].text, /Outgoing callees \(1\):/);
    assert.match(hierarchy.content[0].text, /leaf/);

    // diagnostics & two-phase settleMs
    const diag = await byName.get('lsp_diagnostics').execute('t6', {path: 'src/b.ts'});
    assert.match(diag.content[0].text, /Broken symbol/);

    const phase2 = await manager.notifyFileChanged(fileC, 'TWO_PHASE\n', {root: repo});
    assert.equal(phase2.length, 1, 'settleMs captured second-phase diagnostics');
    assert.equal(phase2[0].code, 'PHASE2');

    // rename dry_run then real atomic rename (preserving UTF-8 BOM!)
    const dryRename = await byName.get('lsp_rename').execute('t7', {path: 'src/a.ts', line: 1, character: 16, new_name: 'newFn', dry_run: true});
    assert.equal(dryRename.details.dryRun, true);
    assert.match(readFileSync(fileA, 'utf8'), /oldFn/);

    const realRename = await byName.get('lsp_rename').execute('t8', {path: 'src/a.ts', line: 1, character: 16, new_name: 'newFn'});
    assert.equal(realRename.details.renamed, true);
    const afterRename = readFileSync(fileA, 'utf8');
    assert.ok(afterRename.startsWith('\uFEFF'), 'UTF-8 BOM preserved by lsp_rename');
    assert.match(afterRename, /export function newFn/);

    // code_actions list + codeAction/resolve + apply
    const actionsList = await byName.get('lsp_code_actions').execute('t9', {path: 'src/b.ts', line: 1, character: 0});
    assert.match(actionsList.content[0].text, /1\. Fix broken token/);
    const appliedAction = await byName.get('lsp_code_actions').execute('t10', {path: 'src/b.ts', line: 1, character: 0, apply_index: 1});
    assert.equal(appliedAction.details.applied, true);
    assert.equal(readFileSync(fileB, 'utf8'), 'FIXED\n');

    // Opening more files than maxOpenDocuments (2) + notifyFilesChanged delete triggers textDocument/didClose.
    await manager.notifyFilesChanged([
      {filePath: fileD, content: 'export const d = 2;\n'},
      {filePath: fileB, content: null},
    ], {root: repo});
    const allEvents = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(allEvents.some(e => e.method === 'textDocument/didClose'), 'didClose emitted on LRU eviction or delete');
  } finally {
    if (prevLog === undefined) delete process.env.MOCK_LSP_LOG;
    else process.env.MOCK_LSP_LOG = prevLog;
    await manager.shutdownAll();
  }
});

test('aux.json supports custom LSP servers and disabling built-ins', async () => {
  const repo = path.join(root, 'repo-custom');
  mkdirSync(repo, {recursive: true});
  writeFileSync(path.join(repo, 'aux.json'), JSON.stringify({
    lsp: {
      customlang: {
        command: [process.execPath, mockLspScript],
        extensions: ['.mylang'],
        languageIds: {'.mylang': 'mylang'},
        rootMarkers: ['aux.json'],
      },
      ruby: {disabled: true},
    },
  }));
  const file = path.join(repo, 'hello.mylang');
  writeFileSync(file, 'BROKEN\n');
  const rbFile = path.join(repo, 'app.rb');
  writeFileSync(rbFile, 'puts 1\n');

  const manager = createLspManager({diagnosticsWaitMs: 5000, diagnosticsSettleMs: 50});
  try {
    assert.equal(await manager.serverFor(repo, 'hello.mylang'), 'customlang');
    assert.equal(await manager.serverFor(repo, 'app.rb'), null, 'disabled server is skipped');
    const diags = await manager.notifyFileChanged(file, 'BROKEN\n', {root: repo});
    assert.equal(diags.length, 1);
    assert.equal(diags[0].code, 'E001');
  } finally {
    await manager.shutdownAll();
  }
});

test('formatter: oxfmt formats via stdin with zero temp files, and findUpAny does not walk to / outside stopDir', async () => {
  // 1. findUpAny outside stopDir
  const parentWithMarker = path.join(root, 'outer-parent');
  const outsideDir = path.join(parentWithMarker, 'outside', 'sub');
  const workspaceDir = path.join(parentWithMarker, 'workspace');
  mkdirSync(outsideDir, {recursive: true});
  mkdirSync(workspaceDir, {recursive: true});
  writeFileSync(path.join(parentWithMarker, '.prettierrc'), '{}');
  // Because outsideDir is NOT inside workspaceDir, findUpAny must return undefined instead of walking up to parentWithMarker or /.
  assert.equal(findUpAny(outsideDir, ['.prettierrc'], workspaceDir), undefined);
  // Inside workspaceDir with marker in workspaceDir works as expected.
  writeFileSync(path.join(workspaceDir, '.prettierrc'), '{}');
  assert.equal(findUpAny(workspaceDir, ['.prettierrc'], workspaceDir), path.join(workspaceDir, '.prettierrc'));

  // 2. oxfmt formats via stdin (--stdin-filepath) and never leaves .aux-format-* temp files
  const oxfmtRepo = path.join(root, 'repo-oxfmt');
  const binDir = path.join(oxfmtRepo, 'node_modules', '.bin');
  mkdirSync(binDir, {recursive: true});
  writeFileSync(path.join(oxfmtRepo, 'oxfmt.json'), '{}');
  const fakeOxfmt = path.join(binDir, 'oxfmt');
  writeFileSync(fakeOxfmt, `#!/bin/sh
if [ "$1" != "--stdin-filepath" ]; then
  echo "expected --stdin-filepath, got $*" >&2
  exit 2
fi
cat | sed 's/const x=1/const x = 1/'
`, 'utf8');
  chmodSync(fakeOxfmt, 0o755);

  const targetFile = path.join(oxfmtRepo, 'index.ts');
  writeFileSync(targetFile, 'const x=1;\n');
  const formatted = await formatText(targetFile, 'const x=1;\n', {workspaceRoot: oxfmtRepo});
  assert.equal(formatted.error, undefined);
  assert.equal(formatted.formatted, true);
  assert.equal(formatted.formatter, 'oxfmt');
  assert.equal(formatted.changed, true);
  assert.equal(formatted.content, 'const x = 1;\n');
  assert.equal(readdirSync(oxfmtRepo).some(name => name.startsWith('.aux-format-')), false, 'no .aux-format-* temp files created');
});

test('read_file -> lsp_rename / lsp_code_actions -> edit_file shares FileReadTracker without false stale-mtime errors', async () => {
  const repo = path.join(root, 'repo-tracker');
  mkdirSync(path.join(repo, 'src'), {recursive: true});
  writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
  const fileA = path.join(repo, 'src', 'a.ts');
  const fileB = path.join(repo, 'src', 'b.ts');
  writeFileSync(fileA, 'export function oldFn() { return 1; }\n');
  writeFileSync(fileB, 'BROKEN\n');

  const manager = createLspManager({
    diagnosticsWaitMs: 2000,
    diagnosticsSettleMs: 50,
    resolveBinary: spec => spec.id === 'typescript' ? {command: process.execPath, args: [mockLspScript]} : null,
  });

  try {
    const readTracker = new FileReadTracker();
    const ctx = {cwd: repo, taskDir: root, memoryDir: root, readTracker};
    const readFile = createReadFileTool(ctx, {workspaceRoot: repo});
    const editFile = createEditFileTool(ctx, '', {workspaceRoot: repo, format: false, lsp: false});
    const lspTools = new Map(createLspTools(ctx, {manager, workspaceRoot: repo}).map(t => [t.name, t]));

    // 1. read_file -> lsp_rename (changes byte size: oldFn -> muchLongerFnName) -> edit_file succeeds cleanly.
    await readFile.execute('r1', {path: 'src/a.ts'});
    const renamed = await lspTools.get('lsp_rename').execute('r2', {
      path: 'src/a.ts', line: 1, character: 16, new_name: 'muchLongerFnName',
    });
    assert.equal(renamed.details.renamed, true);
    const editedA = await editFile.execute('r3', {
      path: 'src/a.ts',
      edits: [{oldText: 'return 1;', newText: 'return 2;'}],
    });
    assert.match(editedA.content[0].text, /Successfully replaced/);
    assert.equal(readFileSync(fileA, 'utf8'), 'export function muchLongerFnName() { return 2; }\n');

    // 2. read_file -> lsp_code_actions (apply_index changes byte size: BROKEN -> FIXED) -> edit_file succeeds cleanly.
    await readFile.execute('r4', {path: 'src/b.ts'});
    const fixed = await lspTools.get('lsp_code_actions').execute('r5', {
      path: 'src/b.ts', line: 1, character: 0, apply_index: 1,
    });
    assert.equal(fixed.details.applied, true);
    const editedB = await editFile.execute('r6', {
      path: 'src/b.ts',
      edits: [{oldText: 'FIXED', newText: 'FIXED_AND_EDITED'}],
    });
    assert.match(editedB.content[0].text, /Successfully replaced/);
    assert.equal(readFileSync(fileB, 'utf8'), 'FIXED_AND_EDITED\n');

    // 3. External disk write AFTER lsp_rename / edit_file still triggers stale-mtime protection.
    writeFileSync(fileB, 'EXTERNAL_CHANGE\n');
    await assert.rejects(
      () => editFile.execute('r7', {path: 'src/b.ts', edits: [{oldText: 'EXTERNAL_CHANGE', newText: 'NOPE'}]}),
      /modified on disk since you last read it/,
    );
  } finally {
    await manager.shutdownAll();
  }
});
