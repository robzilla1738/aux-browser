// Tests for surgical File, Patch, PTY, POSIX Shell Lexer, Background Process, Formatter, and LSP tool upgrades.
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {
  createEditFileTool,
  createReadFileTool,
  createWriteFileTool,
  KeyedMutex,
} = await import(new URL('../src/tools/files.ts', import.meta.url).href);
const {createApplyPatchTool} = await import(new URL('../src/tools/patch.ts', import.meta.url).href);
const {loadPty, PtyQueryResponder, startTerminal} = await import(new URL('../src/tools/pty.ts', import.meta.url).href);
const {
  commandPrefixOf,
  extractCommandPrefixes,
  parseShell,
  scanShell,
} = await import(new URL('../src/tools/shell-lexer.ts', import.meta.url).href);
const {commandPrefixes, commandProgram, commandSubcommand} = await import(new URL('../src/tools/shell.ts', import.meta.url).href);
const {
  createBackgroundProcesses,
  scrubSecrets,
  StreamingSecretScrubber,
} = await import(new URL('../src/tools/processes.ts', import.meta.url).href);
const {createLspManager} = await import(new URL('../src/lsp/manager.ts', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-surgical-tools-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('sorted KeyedMutex serializes parallel edits & patches without race overwrites or deadlocks', async () => {
  const dir = path.join(root, 'mutex-repo');
  mkdirSync(dir, {recursive: true});
  const fileA = path.join(dir, 'a.txt');
  const fileB = path.join(dir, 'b.txt');
  writeFileSync(fileA, 'alpha=1\nbeta=1\n');
  writeFileSync(fileB, 'one=1\ntwo=1\n');

  const mutex = new KeyedMutex();
  const order = [];
  // Acquire opposite path orders concurrently -> sorted order prevents deadlock.
  await Promise.all([
    mutex.withLocks([fileB, fileA], async () => {
      order.push('first-in');
      await new Promise(resolve => setTimeout(resolve, 25));
      order.push('first-out');
    }),
    mutex.withLocks([fileA, fileB], async () => {
      order.push('second-in');
      order.push('second-out');
    }),
  ]);
  assert.deepEqual(order, ['first-in', 'first-out', 'second-in', 'second-out']);

  // Parallel edit_file calls on the same file with async write delay keep BOTH edits.
  const ctx = {
    cwd: dir,
    taskDir: dir,
    memoryDir: dir,
    async awaited(work) {
      await new Promise(resolve => setTimeout(resolve, 15));
      return work();
    },
  };
  const edit = createEditFileTool(ctx, '', {mutex, format: false, lsp: false});
  await Promise.all([
    edit.execute('e1', {path: 'a.txt', edits: [{oldText: 'alpha=1', newText: 'alpha=2'}]}),
    edit.execute('e2', {path: 'a.txt', edits: [{oldText: 'beta=1', newText: 'beta=2'}]}),
  ]);
  assert.equal(readFileSync(fileA, 'utf8'), 'alpha=2\nbeta=2\n');
});

test('conservative escape-drift auto-correction works on unambiguous misses in edit_file and apply_patch', async () => {
  const dir = path.join(root, 'escape-drift');
  mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'code.ts');
  writeFileSync(file, `const msg = "it's working";\nconst re = /\\d+\\n/;\n`);

  const ctx = {cwd: dir, taskDir: dir, memoryDir: dir};
  const edit = createEditFileTool(ctx, '', {format: false, lsp: false});

  // Spurious quote escape `\'` repaired unambiguously with diagnostic note.
  const res1 = await edit.execute('e1', {
    path: 'code.ts',
    edits: [{oldText: `const msg = "it\\'s working";`, newText: `const msg = "it\\'s great";`}],
  });
  assert.equal(res1.details.escapeDriftCorrected, true);
  assert.match(res1.content[0].text, /Escape drift auto-corrected/);
  assert.match(readFileSync(file, 'utf8'), /const msg = "it's great";/);

  // Doubled backslash `\\d+\\n` repaired in apply_patch.
  const patchTool = createApplyPatchTool(ctx, {overwrite: true, format: false, lsp: false});
  const res2 = await patchTool.execute('p1', {
    input: [
      '*** Begin Patch',
      '*** Update File: code.ts',
      '@@',
      '-const re = /\\\\d+\\\\n/;',
      '+const re = /\\\\w+\\\\n/;',
      '*** End Patch',
    ].join('\n'),
  });
  assert.equal(res2.details.escapeDriftCorrected, true);
  assert.match(res2.content[0].text, /Escape drift auto-corrected/);
  assert.match(readFileSync(file, 'utf8'), /const re = \/\\w\+\\n\/;/);

  // Four backslashes `\\\\` (representing doubled `\\`) collapse cleanly to two `\\`, NEVER three `\\\`.
  const slashFile = path.join(dir, 'slashes.ts');
  writeFileSync(slashFile, 'const win = "C:\\\\Users\\\\aux";\n');
  const res3 = await edit.execute('e2', {
    path: 'slashes.ts',
    edits: [{oldText: 'const win = "C:\\\\\\\\Users\\\\\\\\aux";', newText: 'const win = "D:\\\\\\\\Users\\\\\\\\aux";'}],
  });
  assert.equal(res3.details.escapeDriftCorrected, true);
  assert.equal(readFileSync(slashFile, 'utf8'), 'const win = "D:\\\\Users\\\\aux";\n');
});

test('read_file smart miss recovery (macOS U+202F screenshot, repo reroot, Did you mean) and nested AGENTS.md/CLAUDE.md discovery', async () => {
  const repo = path.join(root, 'aux-sample-repo');
  const nested = path.join(repo, 'packages', 'core', 'src');
  mkdirSync(nested, {recursive: true});

  // 1. macOS narrow no-break space U+202F screenshot filename.
  const screenshotName = 'Screenshot 2026-12-08 at 9.30.00\u202FAM.png';
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(path.join(repo, screenshotName), pngBytes);

  // 2. File inside nested package + nested AGENTS.md & CLAUDE.md (plus root AGENTS.md which should NOT re-announce).
  writeFileSync(path.join(repo, 'AGENTS.md'), '# Root agents\n');
  writeFileSync(path.join(repo, 'packages', 'AGENTS.md'), '# Packages agents\nUse pnpm.\n');
  writeFileSync(path.join(repo, 'packages', 'core', 'CLAUDE.md'), '# Core claude\nKeep pure.\n');
  writeFileSync(path.join(nested, 'widget.ts'), 'export const widget = 1;\n');
  writeFileSync(path.join(nested, 'widgets.ts'), 'export const widgets = 2;\n');
  writeFileSync(path.join(nested, 'widget-test.ts'), 'export const t = 3;\n');

  const discoveredEvents = [];
  const ctx = {cwd: repo, taskDir: repo, memoryDir: repo};
  const read = createReadFileTool(ctx, {
    workspaceRoot: repo,
    onInstructionsDiscovered: items => discoveredEvents.push(...items),
  });

  // Transparent Unicode canonicalization recovery (ASCII space matches U+202F on disk).
  const img = await read.execute('r1', {path: 'Screenshot 2026-12-08 at 9.30.00 AM.png'});
  assert.equal(img.content[1].type, 'image');
  assert.equal(img.details.recovery, 'unicode');

  // Transparent repo-prefix reroot ("aux-sample-repo/packages/core/src/widget.ts").
  const rerooted = await read.execute('r2', {path: 'aux-sample-repo/packages/core/src/widget.ts'});
  assert.equal(rerooted.content[0].text, 'export const widget = 1;\n');
  assert.equal(rerooted.details.recovery, 'reroot');

  // Dynamic nested AGENTS.md & CLAUDE.md discovered shallowest-to-deepest (excluding root AGENTS.md!).
  assert.deepEqual(
    rerooted.details.discoveredInstructions.map(item => [item.kind, item.relativePath]),
    [['AGENTS.md', 'packages/AGENTS.md'], ['CLAUDE.md', 'packages/core/CLAUDE.md']],
  );
  assert.equal(discoveredEvents.length, 2);

  // Already-known instructions are skipped on subsequent reads.
  const known = new Set(discoveredEvents.map(item => item.path));
  const readKnown = createReadFileTool(ctx, {workspaceRoot: repo, knownInstructions: known});
  const second = await readKnown.execute('r3', {path: 'packages/core/src/widget.ts'});
  assert.equal(second.details.discoveredInstructions, undefined);

  // Up to 3 "Did you mean" sibling suggestions on close miss.
  const miss = await read.execute('r4', {path: 'packages/core/src/widgt.ts'});
  assert.match(miss.content[0].text, /Error: file not found/);
  assert.match(miss.content[0].text, /Did you mean:/);
  assert.match(miss.content[0].text, /widget\.ts/);
});

test('edit_file, write_file, and apply_patch integrate auto-formatter (BOM-safe diff) and live LSP diagnostics', async () => {
  const repo = path.join(root, 'full-edit-pipeline');
  mkdirSync(path.join(repo, 'node_modules', '.bin'), {recursive: true});
  writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
  writeFileSync(path.join(repo, '.prettierrc'), '{}');

  // Mock local prettier that normalizes `=1` -> `= 1` and strips BOM.
  const prettierBin = path.join(repo, 'node_modules', '.bin', 'prettier');
  writeFileSync(
    prettierBin,
    `#!/usr/bin/env node
import {readFileSync, writeFileSync} from 'node:fs';
const target = process.argv.at(-1);
const text = readFileSync(target, 'utf8').replace(/^\\uFEFF/, '');
writeFileSync(target, text.replace(/=(\\d)/g, '= $1'), 'utf8');
`,
    'utf8',
  );
  chmodSync(prettierBin, 0o755);

  // Tiny mock LSP server publishing an error whenever `BAD_TYPE` appears.
  const lspScript = path.join(repo, 'lsp.mjs');
  writeFileSync(
    lspScript,
    `#!/usr/bin/env node
let buf = Buffer.alloc(0);
const send = m => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+b.length+'\\r\\n\\r\\n'), b])); };
process.stdin.on('data', c => {
  buf = Buffer.concat([buf, c]);
  while (true) {
    const s = buf.indexOf('\\r\\n\\r\\n'); if (s < 0) return;
    const len = Number(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, s).toString())?.[1] ?? 0);
    if (buf.length < s + 4 + len) return;
    const m = JSON.parse(buf.subarray(s + 4, s + 4 + len).toString());
    buf = buf.subarray(s + 4 + len);
    if (m.method === 'initialize') send({jsonrpc:'2.0', id:m.id, result:{capabilities:{}}});
    else if (m.method === 'shutdown') send({jsonrpc:'2.0', id:m.id, result:null});
    else if (m.method === 'exit') process.exit(0);
    else if (m.method === 'textDocument/didOpen' || m.method === 'textDocument/didChange') {
      const uri = m.params.textDocument.uri;
      const text = m.method === 'textDocument/didOpen' ? m.params.textDocument.text : m.params.contentChanges[0].text;
      const diags = text.includes('BAD_TYPE') ? [{range:{start:{line:0,character:0},end:{line:0,character:8}}, severity:1, code:'TS999', message:'Bad type assigned'}] : [];
      send({jsonrpc:'2.0', method:'textDocument/publishDiagnostics', params:{uri, diagnostics:diags}});
    }
  }
});
`,
    'utf8',
  );

  const lsp = createLspManager({
    diagnosticsWaitMs: 1200,
    resolveBinary: spec => spec.id === 'typescript' ? {command: process.execPath, args: [lspScript]} : null,
  });

  try {
    const ctx = {cwd: repo, taskDir: repo, memoryDir: repo};
    const file = path.join(repo, 'index.ts');
    writeFileSync(file, '\uFEFFconst a = 0;\n', 'utf8');

    const edit = createEditFileTool(ctx, '', {workspaceRoot: repo, lsp, lspWaitMs: 1200});
    const edited = await edit.execute('e1', {
      path: 'index.ts',
      edits: [{oldText: 'const a = 0;', newText: 'const a=1; // BAD_TYPE'}],
    });
    // Formatter ran, preserved BOM, diff reflects formatted `= 1`, and LSP diagnostic is appended!
    assert.equal(edited.details.formattedBy, 'prettier');
    assert.match(edited.details.diff, /\+const a= 1; \/\/ BAD_TYPE/);
    assert.match(edited.content[0].text, /\[LSP diagnostics for index\.ts: 1 error\(s\), 0 warning\(s\)\]/);
    assert.match(edited.content[0].text, /Bad type assigned/);
    assert.equal(readFileSync(file, 'utf8'), '\uFEFFconst a= 1; // BAD_TYPE\n');

    // write_file also formats + reports LSP diagnostics.
    const write = createWriteFileTool(ctx, {overwrite: true, workspaceRoot: repo, lsp, lspWaitMs: 1200});
    const written = await write.execute('w1', {file_path: 'other.ts', content: 'const b=2; // BAD_TYPE\n'});
    assert.equal(written.details.formattedBy, 'prettier');
    assert.match(written.content[0].text, /Bad type assigned/);
    assert.equal(readFileSync(path.join(repo, 'other.ts'), 'utf8'), 'const b= 2; // BAD_TYPE\n');

    // apply_patch also formats + reports LSP diagnostics.
    const patchTool = createApplyPatchTool(ctx, {overwrite: true, workspaceRoot: repo, lsp, lspWaitMs: 1200});
    const patched = await patchTool.execute('p1', {
      input: '*** Begin Patch\n*** Update File: index.ts\n@@\n-const a= 1; // BAD_TYPE\n+const a=9;\n*** End Patch',
    });
    assert.equal(patched.details.formattedBy['index.ts'], 'prettier');
    assert.equal(patched.details.diagnostics, undefined, 'cleared error produces no diagnostics block');
    assert.equal(readFileSync(file, 'utf8'), '\uFEFFconst a= 9;\n');
  } finally {
    await lsp.shutdownAll();
  }
});

test('native PTY launches the prepared command with its arguments and access intact', async () => {
  const native = {openpty: () => ({masterFd: openSync('/dev/null', 'r'), slaveFd: openSync('/dev/null', 'w'), ttyName: '/dev/test-pty'})};
  const command = {file: '/bin/bash', args: ['-c', 'echo "$HOME"'], env: {PATH: '/usr/bin'}, unconfined: true};
  const pty = loadPty({platform: 'darwin', arch: 'arm64', native, launcher(file, args, options) {
    assert.equal(file, '/bin/sh');
    assert.deepEqual(args.slice(3), ['/dev/test-pty', command.file, ...command.args]);
    assert.equal(options.unconfined, true);
    assert.equal(options.cwd, root);
    assert.equal(options.env.TERM, 'xterm-256color');
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => assert.fail('unexpected kill')};
  }});
  const terminal = startTerminal(pty, command, root, () => {});
  assert.deepEqual(await terminal.done, {exitCode: 0, signal: null});
});

test('PtyQueryResponder answers DSR, cursor, window size, DEC private mode across split chunks and strips queries', async () => {
  const replies = [];
  const responder = new PtyQueryResponder(reply => replies.push(reply), {cols: 120, rows: 40});

  // Feed queries split arbitrarily across chunks, mixed with normal text and SGR color codes.
  const raw = '\x1b[32mHello\x1b[0m\r\nPrompt> \x1b[5n\x1b[18t\x1b[6n\x1b[?2026$p\x1b[cDone';
  let output = '';
  for (let i = 0; i < raw.length; i += 2) {
    output += responder.feed(raw.slice(i, i + 2));
  }
  output += responder.flush();

  assert.equal(output, '\x1b[32mHello\x1b[0m\r\nPrompt> Done');
  assert.deepEqual(replies, [
    '\x1b[0n',          // DSR ESC[5n
    '\x1b[8;40;120t',   // Window size ESC[18t
    '\x1b[2;9R',        // Cursor row 2, col 9 ("Prompt> " is 8 chars after \r\n)
    '\x1b[?2026;2$y',   // DECRQM ESC[?2026$p
    '\x1b[?62;c',       // DA1 ESC[c
  ]);

  // Verify startTerminal wires resize -> updated ESC[18t reply.
  const writtenBack = [];
  let emitData, emitExit;
  const fakePty = {
    spawn() {
      return {
        pid: 0,
        onData: fn => { emitData = fn; },
        onExit: fn => { emitExit = fn; },
        write: data => writtenBack.push(data),
        resize() {},
        kill() {},
      };
    },
  };
  const chunks = [];
  const term = startTerminal(fakePty, {file: '/bin/bash', args: ['-c', 'tui'], env: {}}, root, c => chunks.push(c.toString('utf8')));
  term.resize(132, 50);
  emitData('before\x1b[18tafter');
  emitExit({exitCode: 0});
  await term.done;
  assert.deepEqual(writtenBack, ['\x1b[8;50;132t']);
  assert.equal(chunks.join(''), 'beforeafter');
});

test('POSIX ShellScan/ShellParse handles quotes, escapes, pipelines, redirects, substitutions, and multi-word prefixes', () => {
  const tokens = scanShell(`FOO="hello world" git -C /tmp/repo stash pop 2>&1 | rg 'foo\\bar' && echo $(docker compose ps)`);
  assert.ok(tokens.some(t => t.kind === 'word' && t.value === 'FOO=hello world'));
  assert.ok(tokens.some(t => t.kind === 'redirect' && t.value === '2>&'));
  assert.ok(tokens.some(t => t.kind === 'op' && t.value === '|'));
  assert.ok(tokens.some(t => t.kind === 'op' && t.value === '&&'));

  const parsed = parseShell(`FOO="hello world" git -C /tmp/repo stash pop 2>&1 | rg "a b" && echo $(docker compose up -d)`);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0].env, {FOO: 'hello world'});
  assert.deepEqual(parsed[0].argv, ['git', '-C', '/tmp/repo', 'stash', 'pop']);
  assert.equal(parsed[0].redirects[0].operator, '>&');
  assert.equal(parsed[2].substitutions.length, 1);
  assert.deepEqual(parsed[2].substitutions[0].argv, ['docker', 'compose', 'up', '-d']);

  // commandProgram beats naive split(/\s+/) when quoted env value contains spaces!
  assert.equal(commandProgram(`MSG="hello world" /usr/bin/git status`), 'git');
  assert.equal(commandProgram(`env NODE_ENV=test pnpm test`), 'pnpm');
  assert.equal(commandSubcommand(`git -C /repo stash list`), 'git stash list');
  assert.equal(commandPrefixOf(['git', '-C', '/repo', 'stash', 'pop']).prefix, 'git stash *');
  assert.equal(commandPrefixOf(['docker', '--context', 'prod', 'compose', 'up']).prefix, 'docker compose *');
  assert.deepEqual(
    commandPrefixes(`git stash pop && echo $(docker compose ps)`),
    ['git stash *', 'echo *', 'docker compose *'],
  );
  // Arithmetic expansion $((...)) is NOT parsed as a command substitution, while nested $(...) inside it still is.
  assert.deepEqual(commandPrefixes(`echo $((1 + 2))`), ['echo *']);
  assert.deepEqual(commandPrefixes(`echo "$(( (1 + 2) * 3 ))"`), ['echo *']);
  assert.deepEqual(commandPrefixes(`echo $(( $(wc -l < foo.txt) + 1 ))`), ['echo *', 'wc *']);
  assert.equal(extractCommandPrefixes(`# comment\n  FOO=1 bar`).length, 1);
});

test('background processes support watch_patterns (cooldown + strike breaker), opt-in heartbeat, and boundary-safe secret scrubbing', async () => {
  // 1. Boundary-safe streaming secret scrubber across arbitrary splits.
  const scrubber = new StreamingSecretScrubber();
  const fakeOpenAi = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';
  const fakeGh = 'ghp_1234567890abcdefghij1234567890';
  const line = `Using ${fakeOpenAi} and ${fakeGh} ok\n`;
  let scrubbed = '';
  for (let i = 0; i < line.length; i += 7) {
    scrubbed += scrubber.push(line.slice(i, i + 7));
  }
  scrubbed += scrubber.flush();
  assert.ok(!scrubbed.includes(fakeOpenAi));
  assert.ok(!scrubbed.includes(fakeGh));
  assert.match(scrubbed, /\[REDACTED:openai-key\]/);
  assert.match(scrubbed, /\[REDACTED:github-token\]/);
  assert.match(scrubSecrets('API_KEY=supersecretvalue12345'), /API_KEY=\[REDACTED:env-secret\]/);

  // 2. Watch patterns with cooldown + strike circuit breaker + heartbeat + scrubbed output.
  const taskDir = path.join(root, 'proc-home', 'sessions', 'chat-watch');
  mkdirSync(taskDir, {recursive: true});
  const delivered = [];
  let clock = 1_000;
  const registry = createBackgroundProcesses({
    taskDir,
    deliver: async msg => { delivered.push(msg); },
    now: () => clock,
  });

  let emitOut, resolveDone;
  const donePromise = new Promise(resolve => { resolveDone = resolve; });
  const entry = await registry.start(
    {
      title: 'dev-server',
      cwd: root,
      watchPatterns: ['READY|ERROR'],
      watchCooldownMs: 5_000,
      watchMaxStrikes: 3,
      heartbeatSeconds: 0.12,
    },
    async onStdout => {
      emitOut = text => onStdout(Buffer.from(text));
      return {pid: 0, done: donePromise, kill() { resolveDone({exitCode: 0, signal: null}); }};
    },
  );

  // First match delivers (with secret scrubbed across split chunks!).
  emitOut('READY token=sk-ant-1234567890');
  emitOut('abcdefghijklmno999\n');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(delivered.some(msg => msg.includes('Watch match') && msg.includes('[REDACTED:anthropic-key]') && !msg.includes('abcdefghijklmno999')));

  // Three rapid matches inside cooldown trip circuit breaker.
  emitOut('ERROR spam 1\nERROR spam 2\nERROR spam 3\n');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(delivered.some(msg => msg.includes('circuit breaker')));

  // Opt-in heartbeat fires while running.
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.ok(delivered.some(msg => msg.includes('Heartbeat for bt-1 "dev-server"')));

  // Stream log on entry also has secrets scrubbed.
  assert.ok(!entry.stdout.text.includes('abcdefghijklmno999'));
  assert.match(entry.stdout.text, /\[REDACTED:anthropic-key\]/);

  resolveDone({exitCode: 0, signal: null});
  await registry.stopAll();
});
