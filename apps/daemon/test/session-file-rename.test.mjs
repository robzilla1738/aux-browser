// Renaming a chat's file (sessions.files.rename): a name that differs only by case is the same file on a volume that
// ignores case, so it is renamed; a name another file has is refused.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-file-rename-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('a chat file is renamed by case alone, and a name another file has is refused', async () => {
  const server = await startTestDaemon({env: {AUX_CONTROL_HOME: path.join(root, 'control'), AUX_TASK_HOME: path.join(root, 'task')}});
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    const made = await caller.sessions.create({accountId: 0}), sessionId = made.id ?? made.session?.id;
    const folder = path.join(root, 'task', 'u', '0', 'sessions', sessionId, 'output');
    mkdirSync(folder, {recursive: true});
    writeFileSync(path.join(folder, 'Report.txt'), 'one');
    writeFileSync(path.join(folder, 'other.txt'), 'two');
    assert.deepEqual(await caller.sessions.files.rename({accountId: 0, sessionId, path: 'output/Report.txt', name: 'report.txt'}), {path: 'output/report.txt'});
    assert.deepEqual(readdirSync(folder).sort(), ['other.txt', 'report.txt']);
    await assert.rejects(caller.sessions.files.rename({accountId: 0, sessionId, path: 'output/report.txt', name: 'other.txt'}), /already exists/);
  } finally {
    await server.close();
  }
});
