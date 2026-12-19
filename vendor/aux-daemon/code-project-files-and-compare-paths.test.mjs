// A Project's files without a chat (code-project-files-v1), and the branch's patches in compare's own answer
// (code-compare-paths-v1): what the phone's Files on a Project's page and its whole-branch diff read.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {create as createCode} from './namespaces/code.mjs';

const runGit = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env: {...process.env,
  GIT_AUTHOR_NAME: 'Alex Dev', GIT_AUTHOR_EMAIL: 'alex@example.com', GIT_COMMITTER_NAME: 'Alex Dev', GIT_COMMITTER_EMAIL: 'alex@example.com'}});

function setup() {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-project-files-'));
  const root = path.join(base, 'repo');
  mkdirSync(path.join(root, 'src'), {recursive: true});
  runGit(root, 'init', '-b', 'main');
  writeFileSync(path.join(root, 'README.md'), 'hello\n');
  writeFileSync(path.join(root, 'src', 'app.js'), 'export const a = 1;\n');
  runGit(root, 'add', '.');
  runGit(root, 'commit', '-m', 'init');
  runGit(root, 'checkout', '-b', 'feat/x');
  runGit(root, 'config', 'branch.feat/x.auxBase', 'main');
  writeFileSync(path.join(root, 'src', 'app.js'), 'export const a = 2;\n');
  writeFileSync(path.join(root, 'src', 'new.js'), 'export const b = 3;\n');
  runGit(root, 'add', '.');
  runGit(root, 'commit', '-m', 'change');
  const plain = path.join(base, 'plain');
  mkdirSync(plain);
  const chats = new Map([['c1', {id: 'c1', title: 'Chat', cwd: root, projectId: 'p1', toolState: {}}]]);
  const projects = new Map([['p1', {id: 'p1', workspacePath: root}], ['p-plain', {id: 'p-plain', workspacePath: plain}],
    ['p-own', {id: 'p-own', workspacePath: path.join(base, 'task', 'projects', 'p-own')}]]);
  const services = {
    SessionStore: {get: (_a, id) => chats.get(id), update: () => {}, listFull: () => [...chats.values()]},
    ProjectStore: {get: (_a, id) => projects.get(id), list: () => [...projects.values()]},
    GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null},
    EventBus: {on: () => {}, emit: () => Promise.resolve()},
    settings: () => ({get: () => undefined, setAsync: async () => {}}),
    mergePermissionConfig: (_a, b) => b,
    permissionForMode: () => ({}),
    getSessionTaskDir: chat => path.join(base, 'task', 'sessions', chat.id),
    getAccountRoot: () => path.join(base, 'task'),
  };
  const chain = () => ({input() { return chain(); }, use() { return chain(); }, query(fn) { return {kind: 'query', fn}; }, mutation(fn) { return {kind: 'mutation', fn}; }});
  const router = createCode({accountProcedure: chain(), code: services, logger: {warn() {}, info() {}}});
  const call = (name, input) => router[name].fn({ctx: {accountId: 1}, input});
  return {base, root, call};
}

test('a Project’s files, search and one file read its repository without a chat, as a chat’s do', async () => {
  const {base, call} = setup();
  try {
    const byChat = await call('files', {sessionId: 'c1'}), byProject = await call('files', {projectId: 'p1'});
    assert.deepEqual(byProject, byChat);
    assert.ok(byProject.files.includes('src/app.js'));
    const file = await call('file', {projectId: 'p1', path: 'src/app.js'});
    assert.equal(file.text, 'export const a = 2;\n');
    const found = await call('searchFiles', {projectId: 'p1', query: 'app'});
    assert.ok(found.files.some(entry => entry.path === 'src/app.js'));
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('a Project with no repository, or in Aux’s own folders, or unknown says so; a file outside it is refused', async () => {
  const {base, call} = setup();
  try {
    await assert.rejects(call('files', {projectId: 'p-plain'}), /not a git repository/);
    await assert.rejects(call('files', {projectId: 'p-own'}), /not a git repository/);
    await assert.rejects(call('files', {projectId: 'nope'}), /Project not found/);
    await assert.rejects(call('files', {}), /Name a chat or a Project/);
    await assert.rejects(call('file', {projectId: 'p1', path: '../outside.txt'}), /this Project’s repository/);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('compare with paths answers those files’ patches and both versions; without paths it answers as before', async () => {
  const {base, call} = setup();
  try {
    const plain = await call('compare', {sessionId: 'c1'});
    assert.equal(plain.base, 'main');
    assert.deepEqual(plain.files.map(file => file.path).sort(), ['src/app.js', 'src/new.js']);
    assert.ok(plain.files.every(file => !('patch' in file)), 'no patches unless asked');

    const asked = await call('compare', {sessionId: 'c1', paths: ['src/app.js', 'src/new.js']});
    assert.deepEqual(asked.commits, plain.commits);
    const app = asked.files.find(file => file.path === 'src/app.js'), added = asked.files.find(file => file.path === 'src/new.js');
    assert.match(app.patch, /-export const a = 1;\n\+export const a = 2;/);
    assert.equal(app.before, 'export const a = 1;\n');
    assert.equal(app.after, 'export const a = 2;\n');
    assert.equal(app.binary, false);
    assert.equal(added.status, 'added');
    assert.equal(added.before, null);
    assert.equal(added.after, 'export const b = 3;\n');

    const one = await call('compare', {sessionId: 'c1', paths: ['src/new.js']});
    assert.ok(!('patch' in one.files.find(file => file.path === 'src/app.js')), 'only the asked files carry patches');
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});
