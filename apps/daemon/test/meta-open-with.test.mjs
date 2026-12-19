import assert from 'node:assert/strict';
import {appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-open-with-')));
const project = path.join(outside, 'garden-project'), granted = path.join(outside, 'granted'), elsewhere = path.join(outside, 'elsewhere');
for (const folder of [project, granted, elsewhere]) mkdirSync(folder, {recursive: true});
writeFileSync(path.join(project, 'plan.md'), '# Beds\n');
writeFileSync(path.join(granted, 'seeds.csv'), 'basil,chard\n');
writeFileSync(path.join(elsewhere, 'secret.txt'), 'no\n');

const isInside = (root, file) => file === root || file.startsWith(root + path.sep);
const REFUSED = 'Fixed input requires selected file authority outside private roots';
const RUNS_CODE = 'This file runs code when opened. Open it anyway, open it with an app you choose, or turn on Full access for this chat to open it directly.';
const IN_AUX_FOLDERS = 'Aux can\'t open or show a file in its own folders yet.';
const COPY_IN_AUX_FOLDERS = 'Aux can\'t copy a file in its own folders yet.';
const asked = [];
const host = {run(command, input) {
  const {filePath, iconDirectory} = JSON.parse(input), real = realpathSync(filePath);
  asked.push(real);
  if ([realpathSync(path.join(server.home, 'control')), realpathSync(path.join(server.home, 'task'))].some(root => isInside(root, real)))
    throw Object.assign(new Error(REFUSED), {code: 'AUX_FIXED_BUILTIN_REFUSED'});
  // An output is checked when it is given (AuxFixedBuiltins.inc): Open with's check asks for no icons.
  assert.ok(statSync(real).isFile() && (iconDirectory === undefined || iconDirectory.endsWith(path.join('cache', 'preview-images'))));
  return JSON.stringify({apps: [{appName: 'TextEdit', appPath: '/System/Applications/TextEdit.app', default: true}, {appName: 'Numbers', appPath: '/Applications/Numbers.app'}]});
}};
const linked = process._linkedBinding;
process._linkedBinding = function (name) {
  return name === 'aux_macos_utilities_builtin' ? host : linked.call(this, name);
};
after(async () => {
  process._linkedBinding = linked;
  await server.close();
  rmSync(outside, {recursive: true, force: true});
});

const list = async input => {
  const reply = await server.authorized('GET', `/trpc/meta.listOpenApps?input=${encodeURIComponent(JSON.stringify({accountId: 0, ...input}))}`);
  return reply.body.result ? reply.body.result.data : {error: reply.body.error?.message, code: reply.body.error?.data?.code};
};
const names = answer => answer.apps?.map(app => `${app.appName}${app.default ? ' (default)' : ''}`);

test('a file in a Project folder outside the Aux home reaches the host and lists its apps', async () => {
  await caller.projects.create({accountId: 0, id: 'garden', name: 'Garden', workspacePath: project});
  assert.deepEqual(names(await list({path: path.join(project, 'plan.md')})), ['TextEdit (default)', 'Numbers']);
  assert.equal(asked.at(-1), path.join(project, 'plan.md'));
});

test('a file in a folder the chat\'s permission grants lists its apps for that chat, and is refused without it', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Seeds', permission: {files: {readableRoots: [granted]}}});
  const id = chat.id ?? chat.session?.id;
  assert.deepEqual(names(await list({path: path.join(granted, 'seeds.csv'), session: {id}})), ['TextEdit (default)', 'Numbers']);
  assert.deepEqual(await list({path: path.join(granted, 'seeds.csv')}), {error: 'Path is outside the allowed folders.', code: 'FORBIDDEN'});
});

test('a chat\'s own file meets the host\'s refusal; a path outside every allowed folder is Aux\'s FORBIDDEN, never asked of the host', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Notes'}), id = chat.id ?? chat.session?.id;
  const folder = path.join(server.home, 'task/u/0/sessions', id, 'artifacts');
  mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(folder, 'notes.md'), 'x');
  assert.equal((await list({path: 'artifacts/notes.md', session: {id}})).error, REFUSED);
  const before = asked.length;
  assert.deepEqual(await list({path: path.join(elsewhere, 'secret.txt'), session: {id}}), {error: 'Path is outside the allowed folders.', code: 'FORBIDDEN'});
  assert.deepEqual(await list({path: path.join(elsewhere, 'secret.txt')}), {error: 'Path is outside the allowed folders.', code: 'FORBIDDEN'});
  assert.equal(asked.length, before);
});

/** A chat whose transcript holds `rows` (as its engine stores them), and calls on it. */
const recordingChat = async (title, rows) => {
  const chat = await caller.sessions.create({accountId: 0, title}), id = chat.id ?? chat.session?.id;
  const sessions = path.join(server.home, 'control/u/0/sessions'), folder = readdirSync(sessions).find(name => name.endsWith(`_${id}`)) ?? `${new Date().toISOString().slice(0, 10)}_${id}`;
  mkdirSync(path.join(sessions, folder), {recursive: true});
  appendFileSync(path.join(sessions, folder, 'messages.jsonl'), rows.map(row => `${JSON.stringify({timestamp: Date.now(), ...row})}\n`).join(''));
  return id;
};
const call = (id, name, args) => ({role: 'assistant', content: [{type: 'toolCall', id, name, arguments: args}]});
const result = (id, name, details, isError = false) => {
  if (details.auxFile) {
    const {dev, ino, birthtimeMs} = statSync(details.auxFile.path);
    details = {...details, auxFile: {...details.auxFile, identity: {dev, ino, birthtimeMs}}};
  }
  return {role: 'toolResult', toolCallId: id, toolName: name, content: [{type: 'text', text: isError ? 'denied' : 'ok'}], details, isError};
};
const mutate = async (procedure, input) => {
  const reply = await server.authorized('POST', `/trpc/meta.${procedure}`, {body: JSON.stringify({accountId: 0, ...input}), headers: {'content-type': 'application/json'}});
  return reply.body.result ? reply.body.result.data ?? null : {error: reply.body.error?.message, code: reply.body.error?.data?.code};
};
const FORBIDDEN = {error: 'Path is outside the allowed folders.', code: 'FORBIDDEN'};

test('recorded external files retain their identity across edits and reject replacements, other paths to them and legacy path-only results', async () => {
  const file = path.join(elsewhere, 'identity.txt'), replacement = path.join(elsewhere, 'replacement.txt'), alias = path.join(elsewhere, 'identity-link.txt');
  writeFileSync(file, 'original');
  const id = await recordingChat('Identity', [result('identity', 'read_file', {auxFile: {path: file, access: 'read'}})]);
  writeFileSync(file, 'edited in place');
  assert.ok((await list({path: file, session: {id}})).apps);
  // Another hard link to it is another path, never recorded; the recorded path still lists (a pnpm store links its files).
  linkSync(file, alias);
  assert.ok((await list({path: file, session: {id}})).apps);
  assert.deepEqual(await list({path: alias, session: {id}}), FORBIDDEN);
  rmSync(alias);
  writeFileSync(replacement, 'replacement');
  renameSync(replacement, file);
  assert.deepEqual(await list({path: file, session: {id}}), FORBIDDEN);
  const legacy = await recordingChat('Legacy', [{role: 'toolResult', details: {auxFile: {path: file, access: 'written'}, filesChanged: [{path: file}]}}]);
  assert.deepEqual(await list({path: file, session: {id: legacy}}), FORBIDDEN);
  const fresh = await recordingChat('Read replacement', [result('fresh', 'read_file', {auxFile: {path: file, access: 'read'}})]);
  assert.ok((await list({path: file, session: {id: fresh}})).apps);
});

test('a file a successful tool result of the chat reports reading opens wherever it is: that file only, for that chat only', async () => {
  const report = path.join(elsewhere, 'report.pdf');
  writeFileSync(report, '%PDF');
  const id = await recordingChat('Read', [call('c1', 'read_file', {path: report}), result('c1', 'read_file', {auxFile: {path: report, access: 'read'}})]);
  assert.deepEqual(names(await list({path: report, session: {id}})), ['TextEdit (default)', 'Numbers']);
  assert.deepEqual(await list({path: path.join(elsewhere, 'secret.txt'), session: {id}}), FORBIDDEN);
  assert.deepEqual(await list({path: report}), FORBIDDEN, 'only for the chat that records it');
  const resolved = await server.authorized('GET', `/trpc/meta.resolvePath?input=${encodeURIComponent(JSON.stringify({accountId: 0, path: report, session: {id}}))}`);
  assert.deepEqual(resolved.body.result.data, {absolutePath: report});
});

test('a path only a tool call names, or a call that was denied or failed, is not recorded', async () => {
  const named = path.join(elsewhere, 'named.txt'), denied = path.join(elsewhere, 'denied.txt'), failed = path.join(elsewhere, 'failed.txt');
  for (const file of [named, denied, failed]) writeFileSync(file, 'x');
  const id = await recordingChat('Asked', [
    call('c1', 'read_file', {path: named}),
    call('c2', 'read_file', {path: denied}), result('c2', 'read_file', {}, true),
    // A failed result never carries a file; one that claims to is still not counted.
    call('c3', 'write_file', {file_path: failed}), result('c3', 'write_file', {auxFile: {path: failed, access: 'written'}}, true),
  ]);
  const before = asked.length;
  for (const file of [named, denied, failed]) assert.deepEqual(await list({path: file, session: {id}}), FORBIDDEN, file);
  assert.equal(asked.length, before, 'never asked of the host');
});

test('a recorded file swapped for a link, or reached through one, is refused', async () => {
  const kept = path.join(elsewhere, 'kept.txt'), swapped = path.join(elsewhere, 'swapped.txt'), alias = path.join(elsewhere, 'alias.txt');
  writeFileSync(kept, 'x');
  writeFileSync(swapped, 'x');
  const id = await recordingChat('Links', [result('c1', 'read_file', {auxFile: {path: kept, access: 'read'}}), result('c2', 'read_file', {auxFile: {path: swapped, access: 'read'}})]);
  rmSync(swapped);
  symlinkSync(path.join(elsewhere, 'secret.txt'), swapped);
  symlinkSync(kept, alias);
  const before = asked.length;
  assert.deepEqual(await list({path: swapped, session: {id}}), FORBIDDEN, 'the recorded path is now a link');
  assert.deepEqual(await list({path: alias, session: {id}}), FORBIDDEN, 'a link to a recorded file');
  assert.equal(asked.length, before);
  assert.deepEqual(names(await list({path: kept, session: {id}})), ['TextEdit (default)', 'Numbers']);
});

test('a recorded file that runs code opens only with an app the person picks; a file the chat read is copied; openWith takes only an app the host lists', async () => {
  const script = path.join(elsewhere, 'setup.command'), marked = path.join(elsewhere, 'tool'), bundle = path.join(elsewhere, 'Helper.app'), notes = path.join(elsewhere, 'notes.txt');
  writeFileSync(script, 'echo hi');
  writeFileSync(marked, 'echo hi');
  chmodSync(marked, 0o755);
  mkdirSync(path.join(bundle, 'Contents'), {recursive: true});
  writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), '<plist/>');
  writeFileSync(notes, 'x');
  const id = await recordingChat('Runs', [script, marked, bundle, notes].map((file, at) => result(`c${at}`, 'read_file', {auxFile: {path: file, access: 'read'}}))
    .concat(result('w1', 'write_file', {auxFile: {path: marked, access: 'written'}})));
  const daemon = server.running.daemon, kept = daemon.launcher, opened = [];
  daemon.launcher = (file, args) => {
    opened.push([file, ...args]);
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => {}};
  };
  try {
    for (const file of [script, marked, bundle]) assert.deepEqual(await mutate('open', {path: file, session: {id}}), {error: RUNS_CODE, code: 'FORBIDDEN'}, file);
    // A script opens in the editor the person picks: that is editing it.
    for (const file of [script, marked]) assert.equal(await mutate('openWith', {path: file, session: {id}, appPath: '/System/Applications/TextEdit.app'}), null, file);
    assert.deepEqual(opened.map(command => command.slice(0, 3)), [script, marked].map(() => ['/usr/bin/open', '-a', '/System/Applications/TextEdit.app']));
    assert.equal(await mutate('copyFile', {path: notes, session: {id}}), null);
    assert.equal(opened.at(-1)[0], '/usr/bin/osascript');
  } finally {
    daemon.launcher = kept;
  }
  // An app the host doesn't list for the file is refused before anything opens, inside the roots too.
  assert.deepEqual(await mutate('openWith', {path: notes, session: {id}, appPath: '/System/Applications/Calculator.app'}), {error: 'App not found', code: 'NOT_FOUND'});
  assert.deepEqual(await mutate('openWith', {path: path.join(project, 'plan.md'), appPath: '/System/Applications/Calculator.app'}), {error: 'App not found', code: 'NOT_FOUND'});
});

test('a file read in another letter case lists its apps; a legacy external attachment path grants no access', async () => {
  writeFileSync(path.join(elsewhere, 'Report.txt'), 'x');
  const {createReadFileTool} = await server.bundle.loadTools(), taskDir = path.join(outside, 'task');
  mkdirSync(taskDir, {recursive: true});
  const read = await createReadFileTool({cwd: elsewhere, taskDir, memoryDir: taskDir, permit: () => {}}).execute('c1', {path: 'REPORT.TXT'});
  assert.equal(read.details.auxFile.path, path.join(elsewhere, 'Report.txt'), 'recorded as it is on disk');
  // Exercise a noncanonical path even when the test runner passes a resolved TMPDIR.
  const loose = mkdtempSync(path.join(os.tmpdir(), 'aux-attached-'));
  mkdirSync(path.join(loose, 'files'));
  symlinkSync('files', path.join(loose, 'alias'));
  const attached = path.join(loose, 'alias', 'brief.pdf');
  writeFileSync(attached, '%PDF');
  try {
    assert.notEqual(realpathSync(attached), attached);
    const id = await recordingChat('Case', [{role: 'user', content: [{type: 'text', text: 'see this'}], attachments: [{type: 'file', name: 'brief.pdf', path: attached}]},
      call('c1', 'read_file', {path: 'REPORT.TXT'}), {role: 'toolResult', toolCallId: 'c1', toolName: 'read_file', content: read.content, details: read.details, isError: false}]);
    assert.deepEqual(names(await list({path: path.join(elsewhere, 'REPORT.TXT'), session: {id}})), ['TextEdit (default)', 'Numbers']);
    assert.deepEqual(names(await list({path: path.join(elsewhere, 'Report.txt'), session: {id}})), ['TextEdit (default)', 'Numbers']);
    assert.deepEqual(await list({path: attached, session: {id}}), FORBIDDEN);
  } finally {
    rmSync(loose, {recursive: true, force: true});
  }
});

test('a file that runs code opens with its default app from a Full access chat only; elsewhere it opens in an app the person picks, and is revealed', async () => {
  const runs = path.join(granted, 'report.terminal');
  writeFileSync(runs, '<plist/>');
  const chat = await caller.sessions.create({accountId: 0, title: 'Terminal', permission: {files: {readableRoots: [granted]}}}), id = chat.id ?? chat.session?.id;
  const daemon = server.running.daemon, kept = daemon.launcher, opened = [];
  daemon.launcher = (file, args) => {
    opened.push([file, ...args]);
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => {}};
  };
  try {
    assert.deepEqual(await mutate('open', {path: runs, session: {id}}), {error: RUNS_CODE, code: 'FORBIDDEN'});
    assert.deepEqual(opened, [], 'nothing opened');
    // Open Anyway: the page calls again with the person's yes, and the file opens with its default app.
    assert.equal(await mutate('open', {path: runs, session: {id}, confirmed: true}), null);
    assert.deepEqual(opened.splice(0), [['/usr/bin/open', runs]]);
    assert.equal(await mutate('open', {path: runs, session: {id}, mode: 'reveal'}), null);
    assert.equal(await mutate('openWith', {path: runs, session: {id}, appPath: '/System/Applications/TextEdit.app'}), null);
    const full = await caller.sessions.create({accountId: 0, title: 'Full', permissionMode: 'full-access', permission: {files: {readableRoots: [granted]}}});
    assert.equal(await mutate('open', {path: runs, session: {id: full.id ?? full.session?.id}}), null);
    assert.deepEqual(opened, [['/usr/bin/open', '-R', realpathSync(runs)], ['/usr/bin/open', '-a', '/System/Applications/TextEdit.app', realpathSync(runs)], ['/usr/bin/open', realpathSync(runs)]]);
  } finally {
    daemon.launcher = kept;
  }
});

test('a file in Aux\'s own folders (a chat\'s, the account\'s memory) is answered with one plain line for open and reveal, before anything is started', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Own'}), id = chat.id ?? chat.session?.id;
  const folder = path.join(server.home, 'task/u/0/sessions', id, 'artifacts'), memory = path.join(server.home, 'task/u/0/memory');
  mkdirSync(folder, {recursive: true});
  mkdirSync(memory, {recursive: true});
  writeFileSync(path.join(folder, 'notes.md'), 'x');
  writeFileSync(path.join(folder, 'run.terminal'), '<plist/>');
  writeFileSync(path.join(memory, 'aux-open-test.md'), 'x');
  const daemon = server.running.daemon, kept = daemon.launcher, opened = [];
  daemon.launcher = (file, args) => {
    opened.push([file, ...args]);
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => {}};
  };
  try {
    for (const mode of ['open', 'reveal']) {
      for (const file of ['artifacts/notes.md', 'artifacts/run.terminal']) assert.deepEqual(await mutate('open', {path: file, session: {id}, mode}), {error: IN_AUX_FOLDERS, code: 'FORBIDDEN'}, `${mode} ${file}`);
      assert.deepEqual(await mutate('open', {path: path.join(memory, 'aux-open-test.md'), mode}), {error: IN_AUX_FOLDERS, code: 'FORBIDDEN'}, `${mode} memory`);
    }
    assert.deepEqual(opened, [], 'nothing started');
  } finally {
    daemon.launcher = kept;
  }
});

test('copy and open with on a file in Aux\'s own folders get their plain lines; reveal on an app bundle shows it; a failure never echoes the path', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'Lows', permission: {files: {readableRoots: [granted]}}}), id = chat.id ?? chat.session?.id;
  const folder = path.join(server.home, 'task/u/0/sessions', id, 'artifacts');
  mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(folder, 'notes.md'), 'x');
  const bundle = path.join(granted, 'Helper.app');
  mkdirSync(path.join(bundle, 'Contents'), {recursive: true});
  writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), '<plist/>');
  writeFileSync(path.join(granted, 'plain.txt'), 'x');
  const daemon = server.running.daemon, kept = daemon.launcher, opened = [];
  let fails = false;
  daemon.launcher = (file, args, options) => {
    opened.push([file, ...args]);
    if (fails) options.onStderr(Buffer.from(`The file ${args.at(-1)} does not exist.`));
    return {done: Promise.resolve({exitCode: fails ? 1 : 0, signal: null}), kill: () => {}};
  };
  try {
    assert.deepEqual(await mutate('copyFile', {path: 'artifacts/notes.md', session: {id}}), {error: COPY_IN_AUX_FOLDERS, code: 'FORBIDDEN'});
    assert.deepEqual(await mutate('openWith', {path: 'artifacts/notes.md', session: {id}, appPath: '/System/Applications/TextEdit.app'}), {error: IN_AUX_FOLDERS, code: 'FORBIDDEN'});
    assert.deepEqual(opened, [], 'nothing started');
    assert.equal(await mutate('open', {path: bundle, session: {id}, mode: 'reveal'}), null);
    assert.deepEqual(opened, [['/usr/bin/open', '-R', realpathSync(bundle)]], 'the bundle revealed, not opened');
    fails = true;
    const failed = await mutate('open', {path: path.join(granted, 'plain.txt'), session: {id}, mode: 'reveal'});
    assert.deepEqual(failed, {error: 'Failed to reveal path (exit code 1).', code: 'INTERNAL_SERVER_ERROR'});
  } finally {
    daemon.launcher = kept;
  }
});

test('relative workspace paths, coding-chat artifacts, memory paths, ~/ paths, file:// URLs, and deleted files resolve cleanly', async () => {
  const workspace = path.join(outside, 'workspace-chat'), extra = path.join(outside, 'extra-dir');
  mkdirSync(path.join(workspace, 'artifacts'), {recursive: true});
  mkdirSync(path.join(workspace, 'src'), {recursive: true});
  mkdirSync(extra, {recursive: true});
  const catInWorkspace = path.join(workspace, 'artifacts', 'cat.png');
  const appSource = path.join(workspace, 'src', 'app.ts');
  const spaced = path.join(workspace, 'my cat.png');
  const extraFile = path.join(extra, 'design.txt');
  writeFileSync(catInWorkspace, 'png');
  writeFileSync(appSource, 'export {};\n');
  writeFileSync(spaced, 'png');
  writeFileSync(extraFile, 'spec');

  const chat = await caller.sessions.create({
    accountId: 0,
    title: 'Workspace reveal',
    cwd: workspace,
    runtimeConfig: {workingDirs: [workspace, extra]},
  });
  const id = chat.id ?? chat.session?.id;
  // Also create a memory file in accountTaskRoot/memory to verify relative `memory/...` resolution.
  const memoryFile = path.join(server.home, 'task/u/0/memory/NOTES.md');
  mkdirSync(path.dirname(memoryFile), {recursive: true});
  writeFileSync(memoryFile, '# notes\n');

  const resolve = async input => {
    const reply = await server.authorized('GET', `/trpc/meta.resolvePath?input=${encodeURIComponent(JSON.stringify({accountId: 0, ...input}))}`);
    return reply.body.result ? reply.body.result.data : {error: reply.body.error?.message, code: reply.body.error?.data?.code};
  };

  assert.deepEqual(await resolve({path: 'artifacts/cat.png', session: {id}}), {absolutePath: realpathSync(catInWorkspace)});
  assert.deepEqual(await resolve({path: './src/app.ts', session: {id}}), {absolutePath: realpathSync(appSource)});
  assert.deepEqual(await resolve({path: 'design.txt', session: {id}}), {absolutePath: realpathSync(extraFile)});
  assert.deepEqual(await resolve({path: 'memory/NOTES.md', session: {id}}), {absolutePath: realpathSync(memoryFile)});
  assert.deepEqual(await resolve({path: `file://${encodeURI(spaced)}`, session: {id}}), {absolutePath: realpathSync(spaced)});
  assert.deepEqual(await resolve({path: 'artifacts/deleted-cat.png', session: {id}}), {error: 'File not found', code: 'NOT_FOUND'});

  // Tilde expansion against userHome works inside allowed folders and still forbids paths outside roots.
  const prevHome = server.running.daemon.config.userHome;
  server.running.daemon.config.userHome = outside;
  try {
    assert.deepEqual(await resolve({path: '~/workspace-chat/artifacts/cat.png', session: {id}}), {absolutePath: realpathSync(catInWorkspace)});
    assert.deepEqual(await resolve({path: '~/elsewhere/secret.txt', session: {id}}), FORBIDDEN);
  } finally {
    server.running.daemon.config.userHome = prevHome;
  }

  // Reveal in Finder runs `open -R` on the resolved workspace file without error.
  const daemon = server.running.daemon, kept = daemon.launcher, opened = [];
  daemon.launcher = (file, args) => {
    opened.push([file, ...args]);
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => {}};
  };
  try {
    assert.equal(await mutate('open', {path: 'artifacts/cat.png', session: {id}, mode: 'reveal'}), null);
    assert.deepEqual(opened, [['/usr/bin/open', '-R', realpathSync(catInWorkspace)]]);
  } finally {
    daemon.launcher = kept;
  }
});
