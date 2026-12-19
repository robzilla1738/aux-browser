import assert from 'node:assert/strict';
import {existsSync, mkdirSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0, projectId: null};
after(() => server.close());

test('deleting user/<skill>/SKILL.md removes the file and keeps the folder with its other files', async () => {
  const dir = await caller.projects.getSkillsDirectory(A), folder = path.join(dir, 'user', 'mine');
  mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(folder, 'SKILL.md'), '---\nname: mine\ndescription: Mine\n---\nMine.\n');
  writeFileSync(path.join(folder, 'notes.txt'), 'notes');
  await caller.projects.deleteSkill({...A, skillPath: 'user/mine/SKILL.md'});
  assert.deepEqual([existsSync(path.join(folder, 'SKILL.md')), existsSync(path.join(folder, 'notes.txt'))], [false, true]);
  // Naming the folder removes the folder.
  await caller.projects.deleteSkill({...A, skillPath: 'user/mine'});
  assert.equal(existsSync(folder), false);
});

test('a path leaving user/ is "Path escape"; user itself and a link out are "Invalid skill path"', async () => {
  const dir = await caller.projects.getSkillsDirectory(A);
  mkdirSync(path.join(dir, 'user'), {recursive: true});
  symlinkSync(server.home, path.join(dir, 'user', 'out'));
  for (const [skillPath, message] of [['builtin/browse', 'Path escape'], ['../../x', 'Path escape'], ['user', 'Invalid skill path'], ['user/out', 'Invalid skill path']])
    await assert.rejects(caller.projects.deleteSkill({...A, skillPath}), {code: 'BAD_REQUEST', message}, skillPath);
  assert.ok(existsSync(server.home), 'the link\'s target was touched');
});

test('user-created symlinks under user/ work for reading and deleting removes only the symlink; Aux private state stays refused', async () => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const dir = await caller.projects.getSkillsDirectory(A);
  const external = mkdtempSync(path.join(tmpdir(), 'aux-user-skill-'));
  try {
    writeFileSync(path.join(external, 'SKILL.md'), '---\nname: linked-skill\ndescription: Linked\n---\nBody.\n');
    writeFileSync(path.join(external, 'extra.txt'), 'keep me');
    const linkPath = path.join(dir, 'user', 'linked-skill');
    symlinkSync(external, linkPath);
    const listed = await caller.projects.listSkillFiles({...A, skillName: 'user/linked-skill'});
    assert.ok(listed.includes('SKILL.md'), 'lists files inside user-created symlinked skill');
    await caller.projects.deleteSkill({...A, skillPath: 'user/linked-skill'});
    assert.equal(existsSync(linkPath), false, 'symlink itself is removed');
    assert.equal(existsSync(path.join(external, 'extra.txt')), true, 'external target folder is preserved untouched');

    // Symlink into Aux Control/ private state is still refused.
    const controlLink = path.join(dir, 'user', 'private-control');
    symlinkSync(path.join(server.home, 'control'), controlLink);
    await assert.rejects(caller.projects.listSkillFiles({...A, skillName: 'user/private-control'}), {code: 'BAD_REQUEST'});

    // Symlinked SKILL.md inside a regular skill folder pointing to controlHome/accounts.json is refused by every mutation/copy.
    const sneaky = path.join(dir, 'user', 'sneaky');
    mkdirSync(sneaky, {recursive: true});
    const fakeAccountFile = path.join(server.home, 'control', 'accounts.json');
    if (!existsSync(fakeAccountFile)) writeFileSync(fakeAccountFile, '{}');
    symlinkSync(fakeAccountFile, path.join(sneaky, 'SKILL.md'));
    await assert.rejects(caller.projects.setSkillEnabled({...A, skillPath: 'user/sneaky', enabled: false}), {code: 'BAD_REQUEST'});
    await assert.rejects(caller.projects.setSkillAgents({...A, skillPath: 'user/sneaky', agents: ['aux']}), {code: 'BAD_REQUEST'});
    await assert.rejects(caller.projects.updateSkill({...A, skillPath: 'user/sneaky', name: 'sneaky', description: 'd', body: 'b'}), {code: 'BAD_REQUEST'});
    await assert.rejects(caller.projects.copySkillForCustomization({...A, skillPath: 'user/sneaky'}), {code: 'BAD_REQUEST'});

    // A user repo path that merely contains /Aux/Control/ or a file named models.json outside real controlHome is NOT falsely blocked.
    const userAuxRepo = path.join(external, 'Aux', 'Control', 'my-skill');
    mkdirSync(userAuxRepo, {recursive: true});
    writeFileSync(path.join(userAuxRepo, 'SKILL.md'), '---\nname: repo-skill\ndescription: Repo\n---\nBody.\n');
    writeFileSync(path.join(userAuxRepo, 'models.json'), '{"ok":true}');
    const repoLink = path.join(dir, 'user', 'repo-skill');
    symlinkSync(userAuxRepo, repoLink);
    const repoFiles = await caller.projects.listSkillFiles({...A, skillName: 'user/repo-skill'});
    assert.ok(repoFiles.includes('SKILL.md') && repoFiles.includes('models.json'), 'non-Aux folder named Aux/Control or models.json is allowed');
  } finally {
    rmSync(external, {recursive: true, force: true});
  }
});
