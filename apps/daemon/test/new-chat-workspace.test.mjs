
// in that folder; New worktree starts it on a branch in a worktree of its own before its first turn, from the repository's
// ready worktree when one is kept (code-worktrees.mjs), and says plainly when the worktree can't be made.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-new-chat-')));
const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  await server.close();
  rmSync(scratch, {recursive: true, force: true});
});
globalThis.fetch = async url => {
  if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return realFetch(url);
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
  return new Response([chunk({role: 'assistant', content: 'Done.'}), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
};
const message = {role: 'user', content: [{type: 'text', text: 'Fix the parser now please'}], timestamp: Date.now()};
const GIT_ENV = {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const gitIn = folder => (...args) => execFileSync('git', args, {cwd: folder, env: GIT_ENV}).toString();
const repository = name => {
  const folder = path.join(scratch, name), git = gitIn(folder);
  mkdirSync(path.join(folder, 'packages/web'), {recursive: true});
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(folder, 'a.txt'), 'one\n');
  writeFileSync(path.join(folder, 'packages/web/index.js'), 'export {};\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return {folder, git};
};
const start = async input => {
  const chat = await caller.sessions.createAndPrompt({accountId: 0, permissionMode: 'guard', trigger: {type: 'user', source: 'tasks-page'}, model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message, ...input});
  await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
  return (await caller.sessions.get({accountId: 0, sessionId: chat.id}));
};
const code = async () => (await api.warm(['code']), globalThis.__auxCode);
const spares = folder => {
  const parent = path.join(folder, '.git', 'aux-worktrees');
  return existsSync(parent) ? readdirSync(parent).filter(id => existsSync(path.join(parent, id, '.git')) && !id.endsWith('-kept')
    && existsSync(path.join(folder, '.git', 'worktrees', id, 'aux-spare.json'))) : [];
};

test('Work in folder: a repository subfolder lands in one Project made for the repository, and the chat works in that subfolder', async () => {
  const {folder} = repository('app');
  const first = await caller.projects.forFolder({accountId: 0, folder: path.join(folder, 'packages/web')});
  assert.equal(first.created, true);
  assert.equal(first.project.workspacePath, folder);
  assert.equal(first.folder, path.join(folder, 'packages/web'));
  assert.equal(first.git, true);
  const again = await caller.projects.forFolder({accountId: 0, folder});
  assert.deepEqual([again.created, again.project.id], [false, first.project.id]);

  const chat = await start({projectId: first.project.id, cwd: first.folder});
  assert.equal(chat.cwd, path.join(folder, 'packages/web'));
  assert.equal(chat.projectId, first.project.id);
  assert.deepEqual((await caller.projects.get({accountId: 0, projectId: first.project.id})).newChat, {git: true, workspace: 'local'});
});

test('Work in folder outside git: its own Project, no worktree offered, and New worktree refused plainly', async () => {
  const folder = path.join(scratch, 'notes');
  mkdirSync(folder);
  const found = await caller.projects.forFolder({accountId: 0, folder});
  assert.deepEqual([found.created, found.git, found.project.workspacePath], [true, false, folder]);
  assert.deepEqual((await caller.projects.get({accountId: 0, projectId: found.project.id})).newChat, {git: false, workspace: 'local'});
  await assert.rejects(start({projectId: found.project.id, worktree: true}), {code: 'BAD_REQUEST', message: 'New worktree needs a folder in a git repository.'});
  await assert.rejects(caller.projects.forFolder({accountId: 0, folder: path.join(scratch, 'gone')}), {code: 'NOT_FOUND'});
  await assert.rejects(start({cwd: path.join(scratch, 'gone')}), {code: 'BAD_REQUEST'});
});

test('New worktree: the chat starts on its own branch, in the same subfolder of its own worktree', async () => {
  const {folder} = repository('cold');
  const {project} = await caller.projects.forFolder({accountId: 0, folder});
  const chat = await start({projectId: project.id, cwd: path.join(folder, 'packages/web'), worktree: true});
  const worktree = path.join(folder, '.git', 'aux-worktrees', chat.id);
  assert.equal(chat.cwd, path.join(worktree, 'packages/web'));
  assert.equal(gitIn(worktree)('rev-parse', '--abbrev-ref', 'HEAD').trim(), `aux/fix-the-parser-now-please-${chat.id.slice(-6).toLowerCase()}`);
});

test('a kept-ready worktree is taken by the next New-worktree chat, replaced, kept current and never loses work', async () => {
  const {folder, git} = repository('warm');
  const {project} = await caller.projects.forFolder({accountId: 0, folder});
  await caller.projects.setWorkspace({accountId: 0, id: project.id, workspace: 'worktree'});
  assert.deepEqual((await caller.projects.get({accountId: 0, projectId: project.id})).newChat, {git: true, workspace: 'worktree'});
  const module = await code();
  assert.deepEqual(await module.warmWorktree(0, project.id, folder), {ready: true});
  const [ready] = spares(folder);
  assert.ok(ready, 'one worktree is kept ready');
  // Not listed as anyone's worktree while it waits.
  assert.equal(spares(folder).length, 1);

  // The base moves: the ready worktree is brought to it, not handed over stale.
  writeFileSync(path.join(folder, 'b.txt'), 'two\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'second');
  await module.warmWorktree(0, project.id, folder);
  assert.deepEqual(spares(folder), [ready]);
  assert.equal(gitIn(path.join(folder, '.git/aux-worktrees', ready))('rev-parse', 'HEAD'), git('rev-parse', 'HEAD'));

  const chat = await start({projectId: project.id, worktree: true});
  assert.equal(chat.id, ready, 'the chat took the ready worktree');
  assert.equal(chat.cwd, path.join(folder, '.git', 'aux-worktrees', ready));
  assert.match(gitIn(chat.cwd)('rev-parse', '--abbrev-ref', 'HEAD'), /^aux\/fix-the-parser-now-please-/);
  assert.ok(existsSync(path.join(chat.cwd, 'b.txt')));
  // The next one is made ready in the background, and only one.
  await module.warmWorktree(0, project.id, folder);
  const [next, ...more] = spares(folder);
  assert.ok(next && next !== ready);
  assert.deepEqual(more, []);

  // Archiving the Project: an untouched ready worktree goes; one with changes is kept, as an ordinary worktree.
  const nextFolder = path.join(folder, '.git/aux-worktrees', next);
  writeFileSync(path.join(nextFolder, 'a.txt'), 'changed\n');
  await caller.projects.archive({accountId: 0, projectId: project.id});
  for (let tries = 0; tries < 50 && (spares(folder).length || !existsSync(`${nextFolder}-kept`)); tries++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(spares(folder), []);
  assert.ok(existsSync(path.join(`${nextFolder}-kept`, 'a.txt')), 'the changed worktree is kept');
});

test('a worktree that can’t be made is said plainly, and the chat isn’t left behind', async () => {
  const {folder} = repository('broken');
  const {project} = await caller.projects.forFolder({accountId: 0, folder});
  writeFileSync(path.join(folder, '.git', 'aux-worktrees'), 'not a folder');
  const before = (await caller.sessions.list({accountId: 0})).length;
  await assert.rejects(start({projectId: project.id, worktree: true}), error => {
    assert.match(error.message, /^The worktree wasn’t made: /);
    assert.equal(error.cause?.code, 'WORKTREE_FAILED');
    return true;
  });
  assert.equal((await caller.sessions.list({accountId: 0})).length, before);
});

test('a chat made before its first message (a /goal’s) takes the folder and New worktree the same way', async () => {
  const {folder} = repository('goal');
  const {project} = await caller.projects.forFolder({accountId: 0, folder});
  const made = await caller.sessions.create({accountId: 0, projectId: project.id, cwd: path.join(folder, 'packages/web'), worktree: true, trigger: {type: 'user', source: 'tasks-page'}});
  assert.equal(made.cwd, path.join(folder, '.git', 'aux-worktrees', made.id, 'packages/web'));
  await assert.rejects(caller.sessions.create({accountId: 0, cwd: path.join(scratch, 'gone')}), {code: 'BAD_REQUEST'});
});
