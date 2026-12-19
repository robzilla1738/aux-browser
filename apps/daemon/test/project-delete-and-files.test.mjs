import assert from 'node:assert/strict';
import {existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('an active Project is deleted without archiving it first, its files left on the Mac; hidden files are listed only when asked', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const accountId = 0, id = 'project-gone';
    const folder = await caller.projects.defaultWorkspacePath({accountId, projectId: id});
    await caller.projects.create({accountId, id, name: 'Gone', workspacePath: folder.workspacePath});
    for (const name of ['.env.example', 'plan.md']) writeFileSync(path.join(folder.workspacePath, name), 'x');
    assert.deepEqual(await caller.projects.listFiles({accountId, projectId: id, sourcePath: folder.workspacePath}), ['MEMORY.md', 'plan.md']);
    assert.deepEqual(await caller.projects.listFiles({accountId, projectId: id, sourcePath: folder.workspacePath, includeHidden: true}), ['.env.example', 'MEMORY.md', 'plan.md']);
    assert.deepEqual(await caller.projects.delete({accountId, projectId: id}), {deleted: true});
    assert.equal((await caller.projects.list({accountId})).some(project => project.id === id), false);
    assert.equal(existsSync(path.join(folder.workspacePath, 'plan.md')), true, 'its files stay');
  } finally { await server.close(); }
});
