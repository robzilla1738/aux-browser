// Tests for the lazy per-repo LSP JSON-RPC manager (`lsp/client.ts`, `lsp/manager.ts`),
// agent-callable `lsp_symbols`/`lsp_hover` tools (`tools/lsp.ts`), and post-edit auto-formatter (`formatter/index.ts`).
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {
  createLspManager,
  formatDiagnosticsForTool,
  registerGlobalLspBridge,
} = await import(new URL('../src/lsp/manager.ts', import.meta.url).href);
const {createLspTools} = await import(new URL('../src/tools/lsp.ts', import.meta.url).href);
const {
  formatFileAfterEdit,
  formatterFor,
} = await import(new URL('../src/formatter/index.ts', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-lsp-fmt-'));
after(() => rmSync(root, {recursive: true, force: true}));

// Real stdio LSP mock server written as a standalone Node script.
const mockLspScript = path.join(root, 'mock-lsp.mjs');
writeFileSync(
  mockLspScript,
  `#!/usr/bin/env node
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]));
}
let nextServerReq = 1000;
const docs = new Map();
function handle(msg) {
  if (msg.method === 'initialize') {
    // Also exercise server-to-client request handling during startup.
    send({jsonrpc: '2.0', id: nextServerReq++, method: 'workspace/configuration', params: {items: [{section: 'ts'}]}});
    send({jsonrpc: '2.0', id: msg.id, result: {capabilities: {hoverProvider: true, documentSymbolProvider: true, workspaceSymbolProvider: true}}});
    return;
  }
  if (msg.method === 'shutdown') {
    send({jsonrpc: '2.0', id: msg.id, result: null});
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
  if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.method === 'textDocument/didOpen' ? msg.params.textDocument.text : msg.params.contentChanges[0].text;
    docs.set(uri, text);
    const diagnostics = [];
    const lines = text.split('\\n');
    lines.forEach((line, idx) => {
      const col = line.indexOf('TYPE_ERROR');
      if (col >= 0) {
        diagnostics.push({
          range: {start: {line: idx, character: col}, end: {line: idx, character: col + 10}},
          severity: 1,
          source: 'mock-ts',
          code: 'TS2322',
          message: 'Type "string" is not assignable to type "number" — café',
        });
      }
    });
    send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri, diagnostics}});
    return;
  }
  if (msg.method === 'workspace/symbol') {
    const query = (msg.params?.query ?? '').toLowerCase();
    const all = [
      {name: 'buildSearchIndex', kind: 12, containerName: 'Search', location: {uri: [...docs.keys()][0] ?? 'file:///repo/src/search.ts', range: {start: {line: 4, character: 2}, end: {line: 4, character: 18}}}},
      {name: 'SessionStore', kind: 5, location: {uri: [...docs.keys()][0] ?? 'file:///repo/src/store.ts', range: {start: {line: 10, character: 0}, end: {line: 20, character: 1}}}},
    ].filter(item => !query || item.name.toLowerCase().includes(query));
    send({jsonrpc: '2.0', id: msg.id, result: all});
    return;
  }
  if (msg.method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [{
        name: 'Greeter',
        kind: 5,
        range: {start: {line: 0, character: 0}, end: {line: 5, character: 1}},
        selectionRange: {start: {line: 0, character: 6}, end: {line: 0, character: 13}},
        children: [{
          name: 'greet',
          kind: 6,
          range: {start: {line: 1, character: 2}, end: {line: 3, character: 3}},
          selectionRange: {start: {line: 1, character: 2}, end: {line: 1, character: 7}},
        }],
      }],
    });
    return;
  }
  if (msg.method === 'textDocument/hover') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: {kind: 'markdown', value: '\`\`\`ts\\nfunction greet(name: string): string\\n\`\`\`'},
        range: {start: {line: msg.params.position.line, character: msg.params.position.character}, end: {line: msg.params.position.line, character: msg.params.position.character + 5}},
      },
    });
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
`,
  'utf8',
);

test('LSP manager handles live diagnostics (with UTF-8 framing), workspace/document symbols, hover, global bridge, fail-open, and idle shutdown', async () => {
  const repo = path.join(root, 'repo-ts');
  mkdirSync(path.join(repo, 'src'), {recursive: true});
  writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
  const file = path.join(repo, 'src', 'app.ts');
  writeFileSync(file, 'const x: number = TYPE_ERROR;\n');

  const manager = createLspManager({
    idleTimeoutMs: 120,
    sweepIntervalMs: 5000,
    // The wait bounds a server that never publishes; the mock publishes at once, so only a hung one would reach it. A
    // busy Mac takes longer than 1.5 s to start the mock's Node, and the test then read no diagnostics at all.
    diagnosticsWaitMs: 30_000,
    resolveBinary: spec => spec.id === 'typescript' ? {command: process.execPath, args: [mockLspScript]} : null,
  });

  try {
    // 1. Live diagnostics on didOpen + didChange.
    const diags1 = await manager.notifyFileChanged(file, 'const x: number = TYPE_ERROR;\n', {root: repo});
    assert.equal(diags1.length, 1);
    assert.equal(diags1[0].severity, 'error');
    assert.equal(diags1[0].line, 1);
    assert.equal(diags1[0].code, 'TS2322');
    assert.match(diags1[0].message, /café/);
    const formatted = formatDiagnosticsForTool('src/app.ts', diags1);
    assert.match(formatted, /\[LSP diagnostics for src\/app\.ts: 1 error\(s\), 0 warning\(s\)\]/);
    assert.match(formatted, /TS2322/);

    // Fixing the error clears diagnostics via didChange.
    const diags2 = await manager.notifyFileChanged(file, 'const x: number = 42;\n', {root: repo});
    assert.equal(diags2.length, 0);
    assert.equal(formatDiagnosticsForTool('src/app.ts', diags2), '');

    // 2. Workspace symbols & globalThis.__auxLsp bridge.
    registerGlobalLspBridge(manager);
    const wsSyms = await globalThis.__auxLsp.workspaceSymbols(repo, 'build', 10);
    assert.equal(wsSyms.length, 1);
    assert.equal(wsSyms[0].name, 'buildSearchIndex');
    assert.equal(wsSyms[0].kind, 'function');
    assert.equal(wsSyms[0].path, 'src/app.ts');
    assert.equal(wsSyms[0].line, 5);

    // 3. Agent tools: lsp_symbols (document outline + workspace query) and lsp_hover.
    const [symbolsTool, hoverTool] = createLspTools(
      {cwd: repo, taskDir: repo, memoryDir: repo},
      {manager, workspaceRoot: repo},
    );
    const docOut = await symbolsTool.execute('t1', {path: 'src/app.ts'});
    assert.match(docOut.content[0].text, /\[class\] Greeter/);
    assert.match(docOut.content[0].text, /\[method\] Greeter\.greet/);

    const wsOut = await symbolsTool.execute('t2', {query: 'Session'});
    assert.match(wsOut.content[0].text, /\[class\] SessionStore/);

    const hoverOut = await hoverTool.execute('t3', {path: 'src/app.ts', line: 2, character: 2});
    assert.match(hoverOut.content[0].text, /function greet\(name: string\): string/);

    // 4. Fail-open when no language server is installed (e.g., .rs file with resolveBinary -> null).
    const rsFile = path.join(repo, 'src', 'lib.rs');
    writeFileSync(rsFile, 'fn main() {}\n');
    const rsDiags = await manager.notifyFileChanged(rsFile, 'fn main() {}\n', {root: repo});
    assert.deepEqual(rsDiags, []);

    // 5. Idle shutdown cleans up server after idleTimeoutMs.
    assert.equal(manager.activeServerCount(), 1);
    const closed = await manager.sweepIdle(Date.now() + 500);
    assert.equal(closed, 1);
    assert.equal(manager.activeServerCount(), 0);
  } finally {
    await manager.shutdownAll();
  }
});

test('auto-formatter detects project config via findUp, sees a formatter or config added or removed later, preserves UTF-8 BOM, and fails open without config', async () => {
  const repo = path.join(root, 'repo-fmt');
  const sub = path.join(repo, 'packages', 'app');
  mkdirSync(path.join(repo, 'node_modules', '.bin'), {recursive: true});
  mkdirSync(sub, {recursive: true});

  // Create a mock local prettier executable that formats by trimming trailing spaces and stripping BOM.
  const mockPrettier = path.join(repo, 'node_modules', '.bin', 'prettier');
  writeFileSync(
    mockPrettier,
    `#!/usr/bin/env node
import {readFileSync, writeFileSync} from 'node:fs';
const target = process.argv.at(-1);
const text = readFileSync(target, 'utf8').replace(/^\\uFEFF/, '');
const formatted = text.split('\\n').map(l => l.trimEnd()).join('\\n').replace(/=([^ =])/g, '= $1');
writeFileSync(target, formatted, 'utf8');
`,
    'utf8',
  );
  chmodSync(mockPrettier, 0o755);

  const file = path.join(sub, 'index.ts');
  const bom = '\uFEFF';
  const unformatted = 'const a=1;   \n';
  writeFileSync(file, bom + unformatted, 'utf8');

  // Without .prettierrc -> does NOT run (respects unconfigured repos).
  const skipped = await formatFileAfterEdit(file, unformatted, {mark: bom, workspaceRoot: repo});
  assert.equal(skipped.formatted, false);
  assert.equal(skipped.changed, false);

  // A .prettierrc added at the repo root (found via findUp from packages/app) after that lookup is what the next one sees.
  writeFileSync(path.join(repo, '.prettierrc'), '{"semi":true}\n');

  const formatted = await formatFileAfterEdit(file, unformatted, {mark: bom, workspaceRoot: repo});
  assert.equal(formatted.formatted, true);
  assert.equal(formatted.formatter, 'prettier');
  assert.equal(formatted.changed, true);
  assert.equal(formatted.content, 'const a= 1;\n');
  // Disk file must preserve original UTF-8 BOM even though formatter stripped it!
  const onDisk = readFileSync(file, 'utf8');
  assert.equal(onDisk.startsWith(bom), true, 'UTF-8 BOM preserved on disk');
  assert.equal(onDisk.slice(1), formatted.content);

  // Removing the formatter, then installing it again, is seen by the very next lookup too.
  rmSync(mockPrettier);
  assert.equal(await formatterFor(file, repo), null);
  writeFileSync(mockPrettier, '#!/bin/sh\n', 'utf8');
  chmodSync(mockPrettier, 0o755);
  assert.equal(await formatterFor(file, repo), 'prettier');
  rmSync(path.join(repo, '.prettierrc'));
  assert.equal(await formatterFor(file, repo), null);
});

test('LspClient.shutdown sends JSON-RPC shutdown + exit, manager respects opts.root bound, and lsp tools enforce permittedFile', async () => {
  const outer = path.join(root, 'lsp-boundary-outer');
  const inner = path.join(outer, 'subpkg');
  mkdirSync(inner, {recursive: true});
  writeFileSync(path.join(outer, 'tsconfig.json'), '{}'); // Marker only in outer, NOT in inner.
  const innerFile = path.join(inner, 'lonely.ts');
  writeFileSync(innerFile, 'export const n = 1;\n');

  const logFile = path.join(root, 'lsp-methods.log');
  const recorderServer = path.join(root, 'record-lsp.mjs');
  writeFileSync(
    recorderServer,
    `#!/usr/bin/env node
import {openSync, writeSync} from 'node:fs';
let buf = Buffer.alloc(0);
// Open the transcript before initialization. The last notification must be
// recorded within the client's shutdown grace period even on a busy disk.
const transcript = openSync(${JSON.stringify(logFile)}, 'wx');
const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body]));
};
process.stdin.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep < 0) return;
    const len = Number(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString('ascii'))?.[1] ?? 0);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8'));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method) writeSync(transcript, msg.method + '\\n');
    if (msg.method === 'initialize') send({jsonrpc: '2.0', id: msg.id, result: {capabilities: {}}});
    else if (msg.method === 'shutdown') send({jsonrpc: '2.0', id: msg.id, result: null});
    else if (msg.method === 'exit') process.exit(0);
    else if (msg.method === 'textDocument/didOpen') send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri: msg.params.textDocument.uri, diagnostics: []}});
  }
});
`,
    'utf8',
  );
  chmodSync(recorderServer, 0o755);

  const spawnedRoots = [];
  const manager = createLspManager({
    diagnosticsWaitMs: 600,
    resolveBinary: (spec, workspaceRoot) => {
      if (spec.id !== 'typescript') return null;
      spawnedRoots.push(workspaceRoot);
      return {command: process.execPath, args: [recorderServer]};
    },
  });

  try {
    // 1. Bounded by opts.root = inner -> must NOT walk above inner to outer/tsconfig.json.
    const bounded = await manager.notifyFileChanged(innerFile, 'export const n = 1;\n', {root: inner});
    assert.deepEqual(bounded, []);
    assert.deepEqual(spawnedRoots, []);

    // 2. Bounded by opts.root = outer -> spawns server for outer, then shutdown sends shutdown + exit cleanly!
    await manager.notifyFileChanged(innerFile, 'export const n = 1;\n', {root: outer});
    assert.deepEqual(spawnedRoots, [outer]);
    await manager.shutdownAll();

    const methods = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : [];
    assert.ok(methods.includes('initialize'), `expected initialize in ${methods}`);
    assert.ok(methods.includes('shutdown'), `expected shutdown in ${methods}`);
    assert.deepEqual(methods.slice(-2), ['shutdown', 'exit']);

    // 3. lsp_symbols and lsp_hover enforce context.permittedFile (not just context.permit).
    const permittedCalls = [];
    const ctx = {
      cwd: outer,
      taskDir: outer,
      memoryDir: outer,
      async permittedFile(mode, filePath, callId) {
        permittedCalls.push({mode, filePath, callId});
        throw new Error('Blocked by permittedFile gate');
      },
    };
    const [symTool, hoverTool] = createLspTools(ctx, {manager, workspaceRoot: outer});
    await assert.rejects(() => symTool.execute('call-sym', {path: 'subpkg/lonely.ts'}), /Blocked by permittedFile gate/);
    await assert.rejects(() => hoverTool.execute('call-hov', {path: 'subpkg/lonely.ts', line: 1}), /Blocked by permittedFile gate/);
    assert.deepEqual(
      permittedCalls.map(item => [item.mode, item.callId]),
      [['read', 'call-sym'], ['read', 'call-hov']],
    );
  } finally {
    await manager.shutdownAll();
  }
});
