import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createProjectRepositoryReview} from './namespaces/code-project-repositories.mjs';

test('Project repository review groups literal paths in selected local checkouts without changing Git state', async t => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'aux-review-checkouts-'));
  t.after(() => rmSync(workspace, {recursive: true, force: true}));
  const cmd = (where, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', where, ...args], {encoding: 'utf8'}).trim();
  const repo = (name, committed = true) => {
    const directory = path.join(workspace, name);
    cmd(workspace, 'init', '-q', '-b', 'main', directory);
    cmd(directory, 'config', 'user.name', 'Fixture');
    cmd(directory, 'config', 'user.email', 'fixture@example.test');
    writeFileSync(path.join(directory, 'shared.txt'), 'starting');
    cmd(directory, 'add', '--', 'shared.txt');
    if (committed) cmd(directory, 'commit', '-qm', 'Start');
    return directory;
  };
  const web = repo('web'), service = repo('service', false), alias = path.join(workspace, 'same-web');
  symlinkSync(web, alias);
  writeFileSync(path.join(web, 'shared.txt'), 'website checkout');
  writeFileSync(path.join(service, 'shared.txt'), 'service checkout');
  const literal = '- unusual name\n[example].txt';
  writeFileSync(path.join(web, literal), 'new, literal file\n');
  const stateFile = path.join(workspace, 'membership');
  writeFileSync(stateFile, '{}');
  const read = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const store = {read: id => read()[id] ?? {}, update: (id, edit) => {
    const state = read();
    state[id] = edit(state[id] ?? {});
    writeFileSync(stateFile, JSON.stringify(state));
  }};
  const chats = [
    {id: 'one', projectId: 'checkout', cwd: workspace},
    {id: 'two', projectId: 'checkout', cwd: web},
    {id: 'private', projectId: 'checkout', cwd: workspace, incognito: true},
  ];
  let additionalFolders;
  const projects = {get: (account, id) => account === 7 && id === 'checkout' ? {id, workspacePath: workspace, additionalFolders} : undefined};
  const sessionOf = (_account, id) => chats.find(chat => chat.id === id);
  const refuse = (code, message) => Object.assign(Error(message), {code});
  const create = () => createProjectRepositoryReview({store, projects, sessionOf, refuse});
  const first = create();
  assert.deepEqual((await first.projectState(7, 'one')).repositories, [], 'a plain Project initially reviews no unselected checkout');
  await first.add(7, 'one', web);
  await first.add(7, 'one', alias);
  const {repositories} = await first.add(7, 'one', service);
  assert.deepEqual(repositories.map(entry => entry.name), ['web', 'service']);
  const [website, api] = repositories;
  await assert.rejects(first.diff(7, 'one', website.id, 'shared.txt'), {code: 'FORBIDDEN'});
  await assert.rejects(first.groups(7, 'one', website.id), {code: 'FORBIDDEN'});
  await first.select(7, 'one', [website.id, api.id]);
  const resumed = create();
  const [primary] = (await resumed.projectState(7, 'two')).repositories;
  assert.deepEqual([primary.id, primary.selected], ['primary', true], 'another chat retains its independent working checkout selection');
  assert.deepEqual((await resumed.groups(7, 'one')).groups.map(group => [group.name, group.branch, group.files.map(file => file.path)]),
    [['web', 'main', ['shared.txt', literal]], ['service', 'main', ['shared.txt']]]);
  assert.deepEqual((await resumed.groups(7, 'one', api.id)).groups.map(group => [group.id, group.files.map(file => file.path)]), [[api.id, ['shared.txt']]]);
  const websiteIndex = readFileSync(path.join(web, '.git/index'));
  const apiIndex = readFileSync(path.join(service, '.git/index'));
  assert.match((await resumed.diff(7, 'one', website.id, 'shared.txt')).patch, /\+website checkout/);
  assert.match((await resumed.diff(7, 'one', api.id, 'shared.txt')).patch, /\+service checkout/);
  assert.match((await resumed.diff(7, 'one', website.id, literal)).patch, /\+new, literal file/);
  assert.deepEqual(readFileSync(path.join(web, '.git/index')), websiteIndex);
  assert.deepEqual(readFileSync(path.join(service, '.git/index')), apiIndex);
  await assert.rejects(resumed.diff(7, 'one', website.id, '..//membership'), {code: 'NOT_FOUND'});
  await assert.rejects(resumed.projectState(7, 'private'), {code: 'PRECONDITION_FAILED'});
  await assert.rejects(resumed.projectState(9, 'one'), {code: 'PRECONDITION_FAILED'});

  additionalFolders = [service, alias, web];
  assert.deepEqual((await resumed.projectState(7, 'one')).repositories.map(({id, selected, canRemove}) => [id, selected, canRemove]),
    [[api.id, true, false], [website.id, true, false]], 'configured repositories follow Project order and keep existing selections');
  additionalFolders = undefined;

  renameSync(service, path.join(workspace, 'previous-service'));
  repo('service');
  assert.equal((await resumed.groups(7, 'one')).groups[1].error, true, 'reusing the folder for another Git checkout does not change the stored identity');
  await assert.rejects(resumed.diff(7, 'one', api.id, 'shared.txt'), {code: 'CONFLICT'});
  await resumed.remove(7, 'one', api.id);
  assert.deepEqual((await resumed.groups(7, 'one')).groups.map(group => group.name), ['web']);
});
