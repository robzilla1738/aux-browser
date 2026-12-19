import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {chatToolset} from '../src/engine/toolset.ts';
import {createEditFileTool, createReadFileTool, FileReadTracker} from '../src/tools/files.ts';
import {createApplyPatchTool} from '../src/tools/patch.ts';
import {fdTool, findRipgrep, rgTool} from '../src/tools/search.ts';
import {directLauncher} from '../src/tools/shell.ts';
import {devServerTool} from '../src/tools/dev-server.ts';

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-slice3-')));
after(() => rmSync(tmp, {recursive: true, force: true}));

const rg = findRipgrep('/unused');
const textOf = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

test('edit_file supports indentation-flexible matching, replaceAll, and stale-mtime protection', async () => {
  const dir = path.join(tmp, 'edit-suite');
  mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'sample.ts');
  writeFileSync(file, [
    'export function run() {',
    '    const alpha = 1;',
    '    const beta = alpha + 1;',
    '    return beta;',
    '}',
    '',
  ].join('\n'));

  const readTracker = new FileReadTracker();
  const ctx = {cwd: dir, taskDir: path.join(dir, 'task'), memoryDir: path.join(dir, 'mem')};
  const read = createReadFileTool(ctx, {readTracker});
  const edit = createEditFileTool(ctx, {readTracker, format: false, lsp: false});

  // Read first to record baseline mtime/size.
  await read.execute('r1', {path: 'sample.ts'});

  // Indentation-flexible edit: oldText uses 2-space indent while file uses 4-space indent.
  const res = await edit.execute('e1', {
    path: 'sample.ts',
    edits: [{
      oldText: '  const alpha = 1;\n  const beta = alpha + 1;',
      newText: '  const alpha = 10;\n  const beta = alpha * 2;',
    }],
  });
  assert.match(textOf(res), /Successfully replaced 1 block\(s\) in sample\.ts/);
  const afterIndent = readFileSync(file, 'utf8');
  assert.ok(afterIndent.includes('    const alpha = 10;\n    const beta = alpha * 2;'), afterIndent);

  // replaceAll replaces every occurrence cleanly.
  writeFileSync(path.join(dir, 'multi.txt'), 'foo = 1\nfoo = 2\nfoo = 3\n');
  await read.execute('r2', {path: 'multi.txt'});
  await edit.execute('e2', {
    path: 'multi.txt',
    replaceAll: true,
    edits: [{oldText: 'foo', newText: 'bar'}],
  });
  assert.equal(readFileSync(path.join(dir, 'multi.txt'), 'utf8'), 'bar = 1\nbar = 2\nbar = 3\n');

  // External modification triggers stale-mtime error until re-read.
  const future = new Date(Date.now() + 5_000);
  writeFileSync(path.join(dir, 'multi.txt'), 'bar = 1\nexternal edit\nbar = 3\n');
  utimesSync(path.join(dir, 'multi.txt'), future, future);
  await assert.rejects(
    () => edit.execute('e3', {path: 'multi.txt', edits: [{oldText: 'bar = 1', newText: 'baz = 1'}]}),
    /modified on disk since you last read/i,
  );

  // Re-reading refreshes the tracker and allows the edit.
  await read.execute('r3', {path: 'multi.txt'});
  await edit.execute('e4', {path: 'multi.txt', edits: [{oldText: 'bar = 1', newText: 'baz = 1'}]});
  assert.match(readFileSync(path.join(dir, 'multi.txt'), 'utf8'), /^baz = 1/m);
});

test('apply_patch rejects ambiguous hunks, rolls back atomically on failure, tracks all touched files, and batches LSP sync including deletes', async () => {
  const dir = path.join(tmp, 'patch-suite');
  mkdirSync(dir, {recursive: true});
  const aPath = path.join(dir, 'a.ts');
  const bPath = path.join(dir, 'b.ts');
  const dupPath = path.join(dir, 'dup.ts');
  const delPath = path.join(dir, 'gone.ts');
  writeFileSync(aPath, 'const a = 1;\n');
  writeFileSync(bPath, 'const b = 2;\n');
  writeFileSync(dupPath, 'const x = 1;\nconst y = 2;\nconst x = 1;\n');
  writeFileSync(delPath, 'export const gone = true;\n');

  const ctx = {cwd: dir, taskDir: path.join(dir, 'task'), memoryDir: path.join(dir, 'mem')};
  const syncedBatches = [];
  const fakeLsp = {
    async notifyFilesChanged(files) {
      syncedBatches.push(files);
      return new Map();
    },
    async notifyFileChanged() { return []; },
    async notifyFileDeleted() { return []; },
  };
  const patchTool = createApplyPatchTool(ctx, {overwrite: true, format: false, lsp: fakeLsp});

  // 1. Ambiguity rejection when hunk matches multiple locations.
  const ambiguous = [
    '*** Begin Patch',
    '*** Update File: dup.ts',
    '@@',
    '-const x = 1;',
    '+const x = 99;',
    '*** End Patch',
  ].join('\n');
  await assert.rejects(() => patchTool.execute('p-ambig', {input: ambiguous}), /matched 2 locations/i);
  assert.equal(readFileSync(dupPath, 'utf8'), 'const x = 1;\nconst y = 2;\nconst x = 1;\n');

  // 2. Atomic multi-file rollback: first file updates, second fails on permission -> first is restored!
  const rollbackCtx = {
    ...ctx,
    permit: async (mode, file) => {
      if (mode === 'write' && file.endsWith('b.ts')) throw new Error('blocked write on b.ts');
    },
  };
  const rollbackTool = createApplyPatchTool(rollbackCtx, {overwrite: true, format: false, lsp: false});
  const failingPatch = [
    '*** Begin Patch',
    '*** Update File: a.ts',
    '@@',
    '-const a = 1;',
    '+const a = 42;',
    '*** Update File: b.ts',
    '@@',
    '-const b = 2;',
    '+const b = 99;',
    '*** End Patch',
  ].join('\n');
  await assert.rejects(() => rollbackTool.execute('p-rb', {input: failingPatch}), /blocked write on b\.ts/);
  assert.equal(readFileSync(aPath, 'utf8'), 'const a = 1;\n', 'first file must be rolled back');

  // 3. Multi-file success: tracks ALL written files in auxFiles + single batched LSP sync including deleted file!
  const multiPatch = [
    '*** Begin Patch',
    '*** Update File: a.ts',
    '@@',
    '-const a = 1;',
    '+const a = 2;',
    '*** Update File: b.ts',
    '@@',
    '-const b = 2;',
    '+const b = 3;',
    '*** Delete File: gone.ts',
    '*** End Patch',
  ].join('\n');
  const res = await patchTool.execute('p-ok', {input: multiPatch});
  assert.equal(res.details.auxFiles.length, 2);
  assert.deepEqual(res.details.auxFiles.map(item => path.basename(item.path)), ['a.ts', 'b.ts']);
  assert.equal(path.basename(res.details.auxFile.path), 'a.ts');
  assert.equal(syncedBatches.length, 1, 'LSP sync must be batched once after all file operations');
  const deletedSync = syncedBatches[0].find(entry => entry.filePath.endsWith('gone.ts'));
  assert.ok(deletedSync && deletedSync.content === null, 'deleted file must be synced to LSP with content: null');
});

test('rg supports files_with_matches, count, multiline, and global max_matches cap', {skip: !rg}, async () => {
  const dir = path.join(tmp, 'rg-suite');
  mkdirSync(dir, {recursive: true});
  writeFileSync(path.join(dir, 'one.ts'), 'alpha\nbeta\ngamma\nalpha\n');
  writeFileSync(path.join(dir, 'two.ts'), 'alpha\nstart(\n  multiline_arg\n)\nalpha\n');
  const ctx = {cwd: dir, taskDir: path.join(dir, 'task'), memoryDir: path.join(dir, 'mem'), shell: {cwd: dir}, rg: () => rg};
  const search = rgTool(ctx);

  const filesOnly = await search('rg1', {pattern: 'alpha', files_with_matches: true});
  const matchedFiles = textOf(filesOnly).split('\n').sort();
  assert.deepEqual(matchedFiles, ['one.ts', 'two.ts']);
  assert.equal(filesOnly.details.files, 2);

  const counted = await search('rg2', {pattern: 'alpha', count: true});
  assert.match(textOf(counted), /one\.ts: 2/);
  assert.match(textOf(counted), /two\.ts: 2/);
  assert.equal(counted.details.lines, 4);

  const multi = await search('rg3', {pattern: 'start\\(\\n\\s+multiline_arg', multiline: true});
  assert.match(textOf(multi), /two\.ts/);
  assert.equal(multi.details.lines, 2);

  const capped = await search('rg4', {pattern: 'alpha', max_matches: 2});
  assert.equal(capped.details.lines, 2);
  assert.equal(capped.details.capped, true);
  assert.match(textOf(capped), /Stopped after 2 matches/);
});

test('fd sorts by mtime-descending, supports sort=name, avoids /usr/bin hardcodes and skips local rg --json', {skip: !rg}, async () => {
  const dir = path.join(tmp, 'fd-suite');
  mkdirSync(path.join(dir, 'sub'), {recursive: true});
  const older = path.join(dir, 'a-older.txt');
  const newer = path.join(dir, 'z-newer.txt');
  writeFileSync(older, 'old');
  writeFileSync(newer, 'new');
  writeFileSync(path.join(dir, '.ignore'), 'ignored-dir/\n');
  mkdirSync(path.join(dir, 'ignored-dir'), {recursive: true});
  utimesSync(older, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  utimesSync(newer, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));

  const spawned = [];
  const ctx = {
    cwd: dir,
    taskDir: path.join(dir, 'task'),
    memoryDir: path.join(dir, 'mem'),
    shell: {cwd: dir},
    rg: () => rg,
    launch: directLauncher,
    prepare: cmd => {
      spawned.push(cmd);
      return {...cmd, env: process.env};
    },
  };
  const find = fdTool(ctx);

  const byMtime = await find('fd1', {type: 'file'});
  assert.deepEqual(textOf(byMtime).split('\n'), ['z-newer.txt', 'a-older.txt']);

  const byName = await find('fd2', {type: 'file', sort: 'name'});
  assert.deepEqual(textOf(byName).split('\n'), ['a-older.txt', 'z-newer.txt']);

  spawned.length = 0;
  const dirsRes = await find('fd3', {type: 'directory'});
  assert.deepEqual(textOf(dirsRes).split('\n'), ['sub/']);
  // Local `.ignore` read in Node (no `rg --json` spawn!), and no hardcoded `/usr/bin/find` or `/usr/bin/printf`.
  assert.equal(spawned.some(cmd => cmd.args.includes('--json')), false, 'should not spawn rg --json locally');
  for (const cmd of spawned) {
    assert.equal(cmd.args.some(arg => arg.includes('/usr/bin/')), false, `unexpected /usr/bin hardcode: ${JSON.stringify(cmd.args)}`);
  }
});

test('dev_server supports status, logs, stop, restart, and start with read-only gating', async () => {
  const calls = [];
  const tool = devServerTool(async input => {
    calls.push(input);
    if (input.action === 'status') {
      return {action: 'status', existing: true, running: true, exitCode: null, ports: [5173], cwd: tmp, output: '', servers: [{id: 'srv-1', command: 'npm run dev', running: true, exitCode: null, ports: [5173]}]};
    }
    if (input.action === 'logs') {
      return {id: 'srv-1', action: 'logs', command: 'npm run dev', existing: true, running: true, exitCode: null, ports: [5173], cwd: tmp, output: 'listening on 5173\n'};
    }
    if (input.action === 'stop') {
      return {id: 'srv-1', action: 'stop', command: 'npm run dev', stopped: true, existing: true, running: false, exitCode: 0, ports: [], cwd: tmp, output: ''};
    }
    return {id: 'srv-2', action: input.action, command: input.command ?? 'npm run dev', existing: false, running: true, exitCode: null, ports: [5173], cwd: tmp, output: 'restarted\n'};
  });

  const statusRes = await tool.execute('d1', {action: 'status'});
  assert.match(textOf(statusRes), /srv-1.*npm run dev.*5173/);
  const logsRes = await tool.execute('d2', {action: 'logs', tail: 500});
  assert.match(textOf(logsRes), /listening on 5173/);
  const stopRes = await tool.execute('d3', {action: 'stop', id: 'srv-1'});
  assert.match(textOf(stopRes), /Stopped `npm run dev`/);
  const restartRes = await tool.execute('d4', {action: 'restart', command: 'npm run dev'});
  assert.match(textOf(restartRes), /Restarted: `npm run dev`/);
  assert.deepEqual(calls.map(c => c.action), ['status', 'logs', 'stop', 'restart']);
});

test('toolset wires read_file pdfText/toPng/onSkillRead, SSH git tools, MCP non-approval pass-through, and permission-safe CodeMode REPL bridge', async () => {
  const workDir = path.join(tmp, 'toolset-suite');
  const account = path.join(workDir, 'task', 'u', '0');
  const proj = path.join(workDir, 'project');
  const skillDir = path.join(proj, 'skills', 'demo');
  mkdirSync(skillDir, {recursive: true});
  writeFileSync(path.join(proj, 'doc.pdf'), '%PDF-1.4\nfake');
  writeFileSync(path.join(proj, 'photo.heic'), Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]));
  writeFileSync(path.join(skillDir, 'SKILL.md'), 'name: Demo Skill\nicon: rocket\n\nInstructions.\n');

  const savedStates = [];
  const skillsReadEvents = [];
  const nonApprovalSuspends = [];
  let capturedReplExtras;

  const fakeRemote = {
    hostId: 'remote-1',
    label: 'devbox',
    folder: '/srv/repo',
    files: {stat: async () => null, read: async () => Buffer.alloc(0)},
    ready: async () => {},
    stashEnv: async () => undefined,
    command: cmd => cmd,
  };

  const toolset = chatToolset(
    {
      id: 'chat-tools',
      cwd: proj,
      permissionMode: 'read-only',
      permission: {files: {readableRoots: [proj]}},
      browserBinding: {profileId: 'Default', windowId: 1},
    },
    {
      controlHome: path.join(workDir, 'control'),
      taskHome: path.join(workDir, 'task'),
      accountRoot: account,
      saveToolState: changed => savedStates.push(changed),
      pdfText: async () => ['Page one body', 'Page two body'],
      toPng: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
      onSkillRead: (file, skill) => skillsReadEvents.push({file, skill}),
      code: {
        pullRequest: async () => ({text: 'ok'}),
        issue: async () => ({text: 'ok'}),
        devServer: async () => ({existing: false, running: true, exitCode: null, ports: [], cwd: proj, output: ''}),
      },
      mcpTools: ({suspend}) => [{
        name: 'mcp__demo__elicit',
        label: 'Elicit',
        description: 'test',
        parameters: {type: 'object', properties: {}},
        async execute(id) {
          const answer = await suspend('ask-user-question', id, {questions: [{header: 'Pick', question: 'Which?'}]});
          return {content: [{type: 'text', text: JSON.stringify(answer)}]};
        },
      }],
      openRepl: async (_confirm, extras) => {
        capturedReplExtras = extras;
        return {
          toolState: {},
          send: async () => ({}),
          run: async () => ({content: [{type: 'text', text: 'ok'}], details: {elapsedMs: 1}}),
          currentPage: () => null,
          releasePage: async () => false,
          closeTab: async () => false,
          readSource: async () => ({url: '', text: ''}),
          renderSearch: async () => ({url: '', results: [], challenge: false, consent: false}),
          renderPage: async () => ({url: '', text: ''}),
          cookiesFor: async () => '',
          dispose: async () => {},
          interrupted: () => false,
        };
      },
    },
  );
  toolset.bind({
    suspend: async (kind, toolCallId, request) => {
      nonApprovalSuspends.push({kind, toolCallId, request});
      return {answers: [{header: 'Pick', answer: 'A'}]};
    },
  });

  // 1. read_file pdfText + toPng + onSkillRead wired!
  const readTool = toolset.tools.find(t => t.name === 'read_file');
  const pdfRes = await readTool.execute('c-pdf', {path: 'doc.pdf'});
  assert.match(textOf(pdfRes), /Page one body/);
  const heicRes = await readTool.execute('c-heic', {path: 'photo.heic'});
  assert.equal(heicRes.content[1].mimeType, 'image/png');
  await readTool.execute('c-skill', {path: 'skills/demo/SKILL.md'});
  assert.equal(skillsReadEvents.length, 1);
  assert.equal(skillsReadEvents[0].skill.name, 'Demo Skill');
  assert.ok(savedStates.some(s => Array.isArray(s.skillsRead) && s.skillsRead.length === 1));

  // 2. dev_server read-only actions allowed while start/stop/restart denied in read-only mode.
  assert.equal(toolset.permit({tool: 'dev_server', args: {action: 'status'}}).verdict, 'allow');
  assert.equal(toolset.permit({tool: 'dev_server', args: {action: 'logs'}}).verdict, 'allow');
  assert.equal(toolset.permit({tool: 'dev_server', args: {action: 'start', command: 'npm run dev'}}).verdict, 'deny');
  assert.equal(toolset.permit({tool: 'dev_server', args: {action: 'stop'}}).verdict, 'deny');

  // 3. MCP non-approval suspension passes straight through without crashing on `request.scope`.
  const elicitTool = toolset.tools.find(t => t.name === 'mcp__demo__elicit');
  const elicitRes = await elicitTool.execute('c-elicit', {});
  assert.equal(nonApprovalSuspends.length, 1);
  assert.equal(nonApprovalSuspends[0].kind, 'ask-user-question');
  assert.match(textOf(elicitRes), /Pick/);

  // 4. REPL wires promoteOnTimeout + permission-safe CodeMode tools (denies dev_server start in read-only!).
  const replTool = toolset.tools.find(t => t.name === 'repl');
  await replTool.execute('c-repl', {title: 'init', code: '1'});
  assert.equal(capturedReplExtras.promoteOnTimeout, true);
  assert.equal(typeof capturedReplExtras.onBackgroundTimeout, 'function');
  assert.equal(typeof capturedReplExtras.onBackgroundComplete, 'function');
  const gatedDevServer = capturedReplExtras.codeTools.find(t => t.name === 'dev_server');
  assert.ok(gatedDevServer, 'dev_server should be exposed in codeTools');
  await assert.rejects(
    () => gatedDevServer.execute('nested-1', {action: 'start', command: 'npm run dev'}),
    /Permission denied: dev_server/,
  );

  // 5. SSH project keeps pull_request and issue tools without local `.git` statSync!
  const sshToolset = chatToolset(
    {id: 'chat-ssh', cwd: 'ssh:remote-1:/srv/repo', permissionMode: 'full-access'},
    {
      controlHome: path.join(workDir, 'control'),
      taskHome: path.join(workDir, 'task'),
      accountRoot: account,
      saveToolState() {},
      remote: fakeRemote,
      code: {pullRequest: async () => ({text: 'ok'}), issue: async () => ({text: 'ok'})},
    },
  );
  assert.ok(sshToolset.names.includes('pull_request'), 'SSH project must keep pull_request');
  assert.ok(sshToolset.names.includes('issue'), 'SSH project must keep issue');
});
