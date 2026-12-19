// Which language server a TypeScript project gets (TypeScript 7's own `tsc --lsp --stdio`, which only answers for
// diagnostics, else typescript-language-server), and a server that can't start: reported with its reason, not started
// again on every request, and tried again once what is installed changes.
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createLspManager} = await import(new URL('../src/lsp/manager.ts', import.meta.url).href);
const {createEditorServices} = await import(new URL('../src/lsp/editor.ts', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-lsp-choice-'));
// Programs are looked for on the PATH (with no launcher, the process's own): only the system's here, not a package
// script's, which holds this package's own TypeScript.
const systemPath = '/usr/bin:/bin', ownPath = process.env.PATH;
process.env.PATH = systemPath;
after(() => {
  process.env.PATH = ownPath;
  rmSync(root, {recursive: true, force: true});
});
const starts = path.join(root, 'starts.log');
const started = () => readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean);

// A stdio server marking each TYPE_ERROR. Started with `--lsp` it behaves as TypeScript 7's does: it publishes no
// diagnostics (an empty list) and answers `textDocument/diagnostic`; otherwise it publishes them.
const server = path.join(root, 'server.mjs');
writeFileSync(server, `
const pulls = process.argv.includes('--lsp');
let buf = Buffer.alloc(0);
const docs = new Map();
const send = msg => { const body = Buffer.from(JSON.stringify(msg)); process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body])); };
const marked = text => text.split('\\n').flatMap((line, index) => {
  const at = line.indexOf('TYPE_ERROR');
  return at < 0 ? [] : [{range: {start: {line: index, character: at}, end: {line: index, character: at + 10}}, severity: 1, message: 'TYPE_ERROR here'}];
});
function handle(msg) {
  const p = msg.params ?? {};
  if (msg.method === 'initialize') return send({jsonrpc: '2.0', id: msg.id, result: {capabilities: pulls ? {diagnosticProvider: {}} : {}}});
  if (msg.method === 'shutdown') return send({jsonrpc: '2.0', id: msg.id, result: null});
  if (msg.method === 'exit') process.exit(0);
  if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
    const uri = p.textDocument.uri;
    docs.set(uri, p.textDocument.text ?? p.contentChanges[0].text);
    return send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri, diagnostics: pulls ? [] : marked(docs.get(uri))}});
  }
  if (msg.method === 'textDocument/diagnostic' && pulls) return send({jsonrpc: '2.0', id: msg.id, result: {kind: 'full', items: marked(docs.get(p.textDocument.uri) ?? '')}});
  if ('id' in msg) send({jsonrpc: '2.0', id: msg.id, error: {code: -32601, message: 'Unhandled method ' + msg.method}});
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

/** An executable at `file` that notes `name` and its arguments in the start log, then is the server above. */
const program = (file, name) => {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(starts)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} "$@"\n`);
  chmodSync(file, 0o755);
};
/** typescript-language-server as it answers with TypeScript 7 installed: it can't start. */
const brokenLanguageServer = file => {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, `#!/bin/sh\necho "typescript-language-server $*" >> ${JSON.stringify(starts)}\necho 'Could not find a valid TypeScript installation.' >&2\nexit 1\n`);
  chmodSync(file, 0o755);
};
/** An npm `typescript` package at `dir`, its `tsc` the server above. */
const typescriptPackage = (dir, version) => {
  mkdirSync(dir, {recursive: true});
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'typescript', version, bin: {tsc: './bin/tsc'}}));
  program(path.join(dir, 'bin', 'tsc'), `tsc@${version}`);
};
const project = name => {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, 'src'), {recursive: true});
  writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
  writeFileSync(path.join(dir, 'src', 'a.ts'), 'const a: number = TYPE_ERROR;\n');
  return dir;
};
const diagnose = async (lsp, repo) => (await lsp.notifyFileChanged(path.join(repo, 'src', 'a.ts'), 'const a: number = TYPE_ERROR;\n', {root: repo})).map(item => item.message);

test('a TypeScript 7 project gets its own tsc --lsp --stdio, asked for its diagnostics; an older one keeps typescript-language-server', async () => {
  rmSync(starts, {force: true});
  const ts7 = project('ts7');
  typescriptPackage(path.join(ts7, 'node_modules', 'typescript'), '7.0.2');
  brokenLanguageServer(path.join(ts7, 'node_modules', '.bin', 'typescript-language-server'));
  const ts5 = project('ts5');
  typescriptPackage(path.join(ts5, 'node_modules', 'typescript'), '5.9.3');
  program(path.join(ts5, 'node_modules', '.bin', 'typescript-language-server'), 'typescript-language-server');

  const lsp = createLspManager({diagnosticsWaitMs: 30_000});
  try {
    assert.equal(await lsp.serverFor(ts7, 'src/a.ts'), 'typescript');
    assert.deepEqual(await diagnose(lsp, ts7), ['TYPE_ERROR here']);
    assert.deepEqual(await diagnose(lsp, ts5), ['TYPE_ERROR here']);
    assert.deepEqual(started(), ['tsc@7.0.2 --lsp --stdio', 'typescript-language-server --stdio']);
    const fixed = await lsp.notifyFileChanged(path.join(ts7, 'src', 'a.ts'), 'const a: number = 1;\n', {root: ts7});
    assert.deepEqual(fixed, []);
  } finally {
    await lsp.shutdownAll();
  }
});

test('a global TypeScript 7 serves a project with no TypeScript of its own', async () => {
  rmSync(starts, {force: true});
  const global = path.join(root, 'global');
  typescriptPackage(path.join(global, 'lib', 'node_modules', 'typescript'), '7.1.0');
  mkdirSync(path.join(global, 'bin'), {recursive: true});
  symlinkSync(path.join(global, 'lib', 'node_modules', 'typescript', 'bin', 'tsc'), path.join(global, 'bin', 'tsc'));
  brokenLanguageServer(path.join(global, 'bin', 'typescript-language-server'));
  const repo = project('no-own-typescript');
  process.env.PATH = `${path.join(global, 'bin')}:${systemPath}`;
  const lsp = createLspManager({diagnosticsWaitMs: 30_000});
  try {
    assert.deepEqual(await diagnose(lsp, repo), ['TYPE_ERROR here']);
    assert.deepEqual(started(), ['tsc@7.1.0 --lsp --stdio']);
  } finally {
    process.env.PATH = systemPath;
    await lsp.shutdownAll();
  }
});

test('a server that can not start is unavailable with its reason, is not restarted by background work, and is tried again once the install changes', async () => {
  rmSync(starts, {force: true});
  const repo = project('broken');
  brokenLanguageServer(path.join(repo, 'node_modules', '.bin', 'typescript-language-server'));
  const lsp = createLspManager({diagnosticsWaitMs: 30_000});
  const editor = createEditorServices(lsp);
  const file = path.join(repo, 'src', 'a.ts');
  try {
    assert.equal(await lsp.serverFor(repo, 'src/a.ts'), 'typescript');
    assert.deepEqual(await diagnose(lsp, repo), []);
    const failure = await lsp.unavailable(repo, 'src/a.ts');
    assert.equal(failure.server, 'typescript');
    assert.match(failure.reason, /Could not find a valid TypeScript installation/);
    assert.equal(await lsp.serverFor(repo, 'src/a.ts'), null);
    const tools = await editor.tools(repo, file);
    assert.equal(tools.languageServer, null);
    assert.deepEqual(tools.languageServerUnavailable, failure);
    assert.deepEqual(await diagnose(lsp, repo), []);
    assert.deepEqual(await lsp.workspaceSymbols(repo, 'a'), []);
    assert.deepEqual(lsp.workspaceServers(repo), {running: [], unavailable: [failure]});
    const tried = ['typescript-language-server --stdio', 'typescript-language-server --stdio'];
    assert.deepEqual(started(), tried, 'tried twice, then not again for background work');
    // Someone in the editor asking tries it again at once (twice, as any start), and still sees why it fails.
    assert.deepEqual((await editor.diagnostics(repo, file, 'const a = 1;\n')).unavailable, failure);
    assert.deepEqual(started(), [...tried, ...tried]);

    // Installing TypeScript 7 changes the program the project gets: the next request starts it.
    typescriptPackage(path.join(repo, 'node_modules', 'typescript'), '7.0.2');
    assert.deepEqual(await diagnose(lsp, repo), ['TYPE_ERROR here']);
    assert.equal(await lsp.unavailable(repo, 'src/a.ts'), null);
    assert.equal((await editor.tools(repo, file)).languageServer, 'typescript');
    assert.deepEqual(lsp.workspaceServers(repo), {running: ['typescript'], unavailable: []});
    assert.deepEqual(started(), [...tried, ...tried, 'tsc@7.0.2 --lsp --stdio']);
  } finally {
    await lsp.shutdownAll();
  }
});

/** typescript-language-server that fails its first `failures` starts, then is the server above. */
const flakyLanguageServer = (file, failures) => {
  const count = `${file}.count`;
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(count, '');
  writeFileSync(file, `#!/bin/sh
echo "typescript-language-server $*" >> ${JSON.stringify(starts)}
echo x >> ${JSON.stringify(count)}
if [ "$(wc -l < ${JSON.stringify(count)})" -le ${failures} ]; then echo 'busy' >&2; exit 1; fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} "$@"
`);
  chmodSync(file, 0o755);
};

test('a start that fails once is tried again at once, and a server held back after failing starts when the editor asks for it', async () => {
  rmSync(starts, {force: true});
  const once = project('fails-once');
  flakyLanguageServer(path.join(once, 'node_modules', '.bin', 'typescript-language-server'), 1);
  const held = project('fails-twice');
  flakyLanguageServer(path.join(held, 'node_modules', '.bin', 'typescript-language-server'), 2);
  const lsp = createLspManager({diagnosticsWaitMs: 30_000});
  const editor = createEditorServices(lsp);
  try {
    // A one-off failure costs nothing: the second start serves, and no failure is recorded.
    assert.deepEqual(await diagnose(lsp, once), ['TYPE_ERROR here']);
    assert.equal(await lsp.unavailable(once, 'src/a.ts'), null);

    // Two failures running hold back background work; the same, now working program starts when the editor asks.
    assert.deepEqual(await diagnose(lsp, held), []);
    assert.match((await lsp.unavailable(held, 'src/a.ts')).reason, /busy/);
    assert.deepEqual(await diagnose(lsp, held), []);
    const asked = await editor.diagnostics(held, path.join(held, 'src', 'a.ts'), 'const b: number = TYPE_ERROR;\n');
    assert.deepEqual(asked.diagnostics.map(item => item.message), ['TYPE_ERROR here']);
    assert.equal(await lsp.unavailable(held, 'src/a.ts'), null);
    assert.deepEqual(await diagnose(lsp, held), ['TYPE_ERROR here']);
    assert.equal(started().length, 5, 'fails-once: failed, then served; fails-twice: two failures, one start for the editor, none after');
  } finally {
    await lsp.shutdownAll();
  }
});
