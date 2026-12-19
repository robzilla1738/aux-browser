import assert from 'node:assert/strict';
import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-home-modes-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('a used home: the private folders 0700, private files 0600, the rest default, none writable by others', async () => {
  const control = path.join(root, 'control'), task = path.join(root, 'task');
  // A home made with the default modes, as an earlier Aux made it.
  for (const folder of [control, path.join(control, 'u'), path.join(control, 'u', '0'), task, path.join(task, 'u'), path.join(task, 'u', '0', 'memory')]) mkdirSync(folder, {recursive: true});
  for (const folder of [control, path.join(control, 'u'), path.join(control, 'u', '0'), task, path.join(task, 'u'), path.join(task, 'u', '0'), path.join(task, 'u', '0', 'memory')]) chmodSync(folder, 0o755);
  const server = await startTestDaemon({env: {AUX_CONTROL_HOME: control, AUX_TASK_HOME: task}});
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    const made = await caller.sessions.create({accountId: 0});
    await caller.settings.set({accountId: 0, key: 'followUpBehavior', value: 'queue'});
    await caller.sessions.files.uploadAttachment({accountId: 0, sessionId: made.id ?? made.session?.id, attachment: {id: 'a1', type: 'file', name: 'note.txt', mimeType: 'text/plain', data: Buffer.from('hi').toString('base64')}});
    await new Promise(resolve => setTimeout(resolve, 300));
  } finally {
    await server.close();
  }
  const modes = new Map();
  const walk = folder => {
    for (const name of readdirSync(folder)) {
      const at = path.join(folder, name), found = lstatSync(at);
      modes.set(path.relative(root, at), {folder: found.isDirectory(), link: found.isSymbolicLink(), mode: found.mode & 0o777});
      if (found.isDirectory()) walk(at);
    }
  };
  walk(root);
  const mode = relative => modes.get(relative)?.mode.toString(8);
  for (const folder of ['control', 'control/u', 'control/u/0', 'task', 'task/u', 'task/u/0', 'task/u/0/memory']) assert.equal(mode(folder), '700', folder);
  const privateFiles = [...modes].filter(([relative]) => /^control\/logs\/.+\.log$|^control\/backups\/accounts\/.+\.json$|^control\/accounts\.json$|\/settings\.json$|\/sync\/.+\.json$|first-restore\.json$/.test(relative));
  for (const [relative, found] of privateFiles) assert.equal(found.mode.toString(8), '600', relative);
  for (const [relative, found] of modes) {
    if (found.link) continue;
    assert.equal(found.mode & 0o022, 0, `${relative} is writable by group or others (${found.mode.toString(8)})`);
    assert.ok(found.folder ? ['700', '755'].includes(found.mode.toString(8)) : ['600', '644'].includes(found.mode.toString(8)), `${relative}: ${found.mode.toString(8)}`);
  }
  assert.ok(modes.has('task/u/0/sessions') || [...modes.keys()].some(relative => relative.includes('attachments/note.txt')), 'the home was used');
});

test('a private folder with another mode stops start-up with the storage error', async () => {
  const home = mkdtempSync(path.join(root, 'loose-')), control = path.join(home, 'control'), task = path.join(home, 'task');
  mkdirSync(control, {recursive: true});
  mkdirSync(path.join(task, 'u', '0', 'memory'), {recursive: true});
  chmodSync(path.join(task, 'u', '0', 'memory'), 0o777);
  await assert.rejects(startTestDaemon({env: {AUX_CONTROL_HOME: control, AUX_TASK_HOME: task}}), {message: 'Aux account memory directory identity or permissions changed'});
});
