// The formatter and the language servers inside Aux (release 790): the app's daemon has only the system folders on its PATH
// and may not start a program itself (spawn EPERM), so both look tools up on the login shell's PATH and start them through
// the daemon's launcher. Here that is the product's adapter on the real process module (its /bin/sh watchdog), with the
// login shell stood in for, so the only folder holding the tools is one Terminal would have and the daemon wouldn't. The
// native policy that refuses a direct start can't run here: a refusing launcher stands in for it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {usePrograms} = await import('../src/launch.ts');
const {loadProductLauncher} = await import('../src/launcher.ts');
const {formatFileAfterEdit, formatText} = await import('../src/formatter/index.ts');
const {createEditorServices} = await import('../src/lsp/editor.ts');
const {createLspManager} = await import('../src/lsp/manager.ts');
const {writeRepoFile} = await import('../../../vendor/aux-daemon/namespaces/code-files.mjs');

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-program-launcher-')));
const bin = path.join(root, 'login-bin');
mkdirSync(bin);
const product = await loadProductLauncher();
after(async () => {
  usePrograms(undefined);
  await product.stop();
  rmSync(root, {recursive: true, force: true});
});
assert.ok(!(process.env.PATH ?? '').split(':').includes(bin));

const tool = (name, script) => {
  const file = path.join(bin, name);
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
};
/** The product's launcher, recording each start; the login shell stood in for by one printing `bin` and node's folder. */
function recordingLauncher(inner = product.launcher) {
  const started = [];
  const launcher = (file, args, options) => {
    started.push({file, args, stdin: options.stdin ?? 'ignore'});
    if (args[0] === '-ilc') return inner('/bin/sh', ['-c', `echo __AUX_PATH_START__; echo ${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin; echo __AUX_PATH_END__`], options);
    return inner(file, args, options);
  };
  return {launcher, started};
}
const project = (name, files) => {
  const folder = path.join(root, name);
  mkdirSync(folder, {recursive: true});
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, file)), {recursive: true});
    writeFileSync(path.join(folder, file), text);
  }
  return folder;
};

test('gofmt only on the login PATH formats on save, started through the launcher by its absolute path', async () => {
  const gofmt = tool('gofmt', '#!/bin/sh\n[ "$#" = 0 ] || exit 2\nsed "s/func  *main( *) *{/func main() {/"\n');
  const go = project('go', {'go.mod': 'module x\n', '.vscode/settings.json': '{"editor.formatOnSave": true}', 'main.go': ''});
  const {launcher, started} = recordingLauncher();
  usePrograms(launcher);
  const editor = createEditorServices(createLspManager({resolveBinary: () => null}));
  const file = path.join(go, 'main.go');
  assert.deepEqual(await editor.tools(go, file), {formatter: 'gofmt', formatOnSave: true, languageServer: null});
  const saved = await writeRepoFile(go, 'main.go', 'package main\nfunc   main(){}\n', {prepare: (real, text) => editor.formatOnSave(go, real, text)});
  assert.equal(saved.formatError, undefined);
  assert.equal(saved.formatter, 'gofmt');
  assert.equal(readFileSync(file, 'utf8'), 'package main\nfunc main() {}\n');
  assert.ok(started.some(start => start.args[0] === '-ilc'), 'the login shell was asked for its PATH, through the launcher');
  assert.deepEqual(started.filter(start => start.file === gofmt).map(start => start.stdin), ['pipe']);
});

test('a project\'s node_modules/.bin/prettier runs after an agent\'s edit, with node from the login PATH', async () => {
  const web = project('web', {'.prettierrc': '{}', 'src/a.ts': ''});
  mkdirSync(path.join(web, 'node_modules', '.bin'), {recursive: true});
  const prettier = path.join(web, 'node_modules', '.bin', 'prettier');
  // `env node`: the daemon's own PATH has no node, so this ran only with the login PATH's.
  writeFileSync(prettier, '#!/usr/bin/env node\nconst fs = require("node:fs"), file = process.argv.at(-1);\nfs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("a=1", "a = 1"));\n');
  chmodSync(prettier, 0o755);
  const {launcher, started} = recordingLauncher();
  usePrograms(launcher);
  const file = path.join(web, 'src', 'a.ts');
  writeFileSync(file, 'const a=1;\n');
  const formatted = await formatFileAfterEdit(file, 'const a=1;\n', {workspaceRoot: web});
  assert.deepEqual({...formatted, mark: undefined}, {formatted: true, formatter: 'prettier', changed: true, content: 'const a = 1;\n', mark: undefined});
  assert.ok(started.some(start => start.file === prettier));
});

test('a formatter that fails or can\'t start says so: Format shows the error, a save keeps the text and reports it', async () => {
  tool('rustfmt', '#!/bin/sh\necho "error: expected item, found \\`fn\\`" >&2\nexit 1\n');
  const rust = project('rust', {'Cargo.toml': '[package]\n', '.vscode/settings.json': '{"editor.formatOnSave": true}', 'lib.rs': ''});
  const file = path.join(rust, 'lib.rs');
  usePrograms(recordingLauncher().launcher);
  const editor = createEditorServices(createLspManager({resolveBinary: () => null}));
  await assert.rejects(editor.format(rust, file, 'fn ('), {message: 'rustfmt failed: error: expected item, found `fn`'});
  const saved = await writeRepoFile(rust, 'lib.rs', 'fn (', {prepare: (real, text) => editor.formatOnSave(rust, real, text)});
  assert.equal(saved.formatError, 'rustfmt failed: error: expected item, found `fn`');
  assert.equal(readFileSync(file, 'utf8'), 'fn (');

  // Inside Aux a start the native refuses throws spawn EPERM: no longer "already formatted".
  const {launcher} = recordingLauncher((file, args, options) => {
    if (args[0] === '-c') return product.launcher(file, args, options);
    throw Object.assign(new Error('spawn EPERM'), {code: 'EPERM'});
  });
  usePrograms(launcher);
  assert.deepEqual(await formatText(file, 'fn (', {workspaceRoot: rust}), {formatted: false, changed: false, content: 'fn (', error: 'rustfmt couldn’t run: spawn EPERM'});
});

test('a language server only on the login PATH runs through the launcher, spoken to over its pipes, and goes at shutdown', async () => {
  const server = path.join(root, 'server.mjs');
  writeFileSync(server, `
let buf = Buffer.alloc(0);
const send = msg => { const body = Buffer.from(JSON.stringify(msg)); process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body])); };
process.stdin.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep < 0) return;
    const length = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, sep).toString())[1]);
    if (buf.length < sep + 4 + length) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + length).toString());
    buf = buf.subarray(sep + 4 + length);
    if (msg.method === 'initialize') send({jsonrpc: '2.0', id: msg.id, result: {capabilities: {}}});
    else if (msg.method === 'shutdown') send({jsonrpc: '2.0', id: msg.id, result: null});
    else if (msg.method === 'exit') process.exit(0);
    else if (msg.method === 'textDocument/didOpen') send({jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {uri: msg.params.textDocument.uri,
      diagnostics: [{range: {start: {line: 0, character: 0}, end: {line: 0, character: 3}}, severity: 1, message: 'pid ' + process.pid}]}});
  }
});
`);
  const typescript = tool('typescript-language-server', `#!/bin/sh\nexec node ${JSON.stringify(server)}\n`);
  const ts = project('ts', {'tsconfig.json': '{}', 'a.ts': ''});
  const {launcher, started} = recordingLauncher();
  usePrograms(launcher);
  const lsp = createLspManager();
  try {
    assert.equal(await lsp.serverFor(ts, 'a.ts'), 'typescript');
    const [diagnostic] = await lsp.notifyFileChanged(path.join(ts, 'a.ts'), 'let x', {root: ts, waitMs: 5_000});
    assert.match(diagnostic?.message ?? '', /^pid \d+$/);
    assert.deepEqual(started.filter(start => start.file === typescript).map(start => start.stdin), ['pipe']);
    const pid = Number(diagnostic.message.slice(4));
    await lsp.shutdownAll();
    for (const deadline = Date.now() + 3_000; Date.now() < deadline;) {
      try { process.kill(pid, 0); } catch { return; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('the language server outlived its shutdown');
  } finally {
    await lsp.shutdownAll();
  }
});

test('Aux’s own git runs through the launcher, on the login PATH, from the daemon’s start: before any Code card loads (QA 792)', async () => {
  const {repositoryRoot} = await import('../src/namespaces/project-for-folder.ts');
  const {toolEnv} = await import('../../../vendor/aux-daemon/namespaces/code-git.mjs');
  const repo = project('continued', {'a.txt': 'a\n'});
  execFileSync('git', ['init', '-q', repo]);
  // The native policy refuses the daemon a direct start: a launcher stands in that runs only what it is given.
  const {launcher, started} = recordingLauncher();
  usePrograms(launcher);
  assert.equal(await repositoryRoot(repo), repo);
  assert.ok(started.some(start => path.basename(start.file) === 'git'), 'git was started through the launcher');
  assert.ok((await toolEnv()).PATH.split(':').includes(bin), 'and its PATH is the login shell’s');
  usePrograms(undefined);
  assert.ok(!(await toolEnv()).PATH.split(':').includes(bin), 'without a launcher, the daemon’s own');
});
