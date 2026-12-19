// One message to several models at once (sessions.compare): a chat for each, grouped, each on a branch of its own in a
// worktree when the Project is a git repository, listed as one in the browser's lists, and read back in the order chosen.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

// Project discovery walks upward. A TMPDIR inside a checkout would turn the
// plain-folder case into worktree creation in the enclosing repository.
const temp = realpathSync(os.tmpdir());
const discovery = spawnSync('git', ['rev-parse', '--git-dir'], {cwd: temp, encoding: 'utf8'});
assert.equal(discovery.status, 128, 'Comparison tests need a temporary directory outside a Git repository');
const cases = await import('./sample-model.mjs');
const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
const projects = mkdtempSync(path.join(temp, 'aux-compare-'));
const root = mkdtempSync(path.join(projects, 'repo-'));
const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  // All three projects stay registered for the life of the daemon. Close it
  // first, then allow Git's last file operations to settle during teardown.
  try {
    await server.close();
  } finally {
    await rm(projects, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

// The fixture model answers every request at once.
globalThis.fetch = async url => {
  if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return realFetch(url);
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
  return new Response([chunk({role: 'assistant', content: 'Done.'}), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
};
const message = {role: 'user', content: [{type: 'text', text: 'Fix the parser.'}], timestamp: Date.now()};
const model = thinkingLevel => ({...cases.SESSION_MODEL, thinkingLevel, fastMode: false});

test('in a repository each compared chat gets its own branch and worktree, and the lists show the group once', async () => {
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'}}).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  await caller.projects.create({accountId: 0, id: 'repo', name: 'Repo', workspacePath: root});
  const sent = await caller.sessions.compare({accountId: 0, projectId: 'repo', permissionMode: 'guard', trigger: {type: 'user', source: 'tasks-page'}, models: [model('high'), model('low')], message});
  assert.match(sent.id, /^cmp_/);
  assert.deepEqual(sent.chats.map(chat => [chat.error, chat.model.thinkingLevel]), [[undefined, 'high'], [undefined, 'low']]);
  for (const {sessionId} of sent.chats) await server.running.daemon.lifecycle.waitForIdle(0, sessionId);

  const group = await caller.sessions.compareGroup({accountId: 0, groupId: sent.id});
  assert.deepEqual(group.map(chat => chat.id), sent.chats.map(chat => chat.sessionId));
  assert.deepEqual(group.map(chat => chat.trigger.compare), [{id: sent.id, index: 0}, {id: sent.id, index: 1}]);
  const folders = group.map(chat => chat.cwd);
  assert.equal(new Set(folders).size, 2);
  for (const [index, chat] of group.entries()) {
    assert.equal(path.dirname(chat.cwd), path.join(root, '.git', 'aux-worktrees'));
    assert.match(chat.branch, new RegExp(`^aux/${cases.SESSION_MODEL.modelId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${chat.id.slice(-6).toLowerCase().replace(/[^a-z0-9_-]/g, '')}$`), `chat ${index}`);
  }
  assert.match(git('worktree', 'list'), new RegExp(group[1].branch.replace('/', '\\/')));

  // The sidebar and the Library list the group as its first chat; archiving it, the next one stands for the group.
  const listed = async () => (await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).body.recents.map(row => row.id);
  assert.deepEqual((await listed()).filter(id => group.some(chat => chat.id === id)), [group[0].id]);
  const library = (await server.authorized('GET', '/session/for-chrome/library?accountId=0')).body;
  assert.deepEqual(library.projects.find(project => project.id === 'repo').chats.map(row => row.id), [group[0].id]);
  await caller.sessions.archive({accountId: 0, sessionId: group[0].id});
  assert.deepEqual((await listed()).filter(id => group.some(chat => chat.id === id)), [group[1].id]);
  assert.deepEqual((await caller.sessions.compareGroup({accountId: 0, groupId: sent.id})).map(chat => chat.id), [group[1].id]);
});

test('a read-only compare shares the folder, since nothing changes files', async () => {
  const sent = await caller.sessions.compare({accountId: 0, projectId: 'repo', permissionMode: 'read-only', models: [model('high'), model('low')], message});
  for (const {sessionId} of sent.chats) await server.running.daemon.lifecycle.waitForIdle(0, sessionId);
  const group = await caller.sessions.compareGroup({accountId: 0, groupId: sent.id});
  assert.deepEqual(group.map(chat => chat.cwd), [root, root]);
});

test('a model that cannot start is answered with why, and none starting is refused', async () => {
  const missing = {provider: 'nobody', modelId: 'nothing', thinkingLevel: 'off', fastMode: false};
  const sent = await caller.sessions.compare({accountId: 0, models: [model('high'), missing], message});
  assert.equal(sent.chats[0].error, undefined);
  assert.equal(typeof sent.chats[1].error, 'string');
  await server.running.daemon.lifecycle.waitForIdle(0, sent.chats[0].sessionId);
  // The chat that could not start is not left behind.
  assert.deepEqual((await caller.sessions.compareGroup({accountId: 0, groupId: sent.id})).map(chat => chat.id), [sent.chats[0].sessionId]);
  await assert.rejects(caller.sessions.compare({accountId: 0, models: [missing, missing], message}), {code: 'BAD_REQUEST', message: sent.chats[1].error});
});

const git = (folder, ...args) => execFileSync('git', args, {cwd: folder, env: {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'}}).toString();
const missing = {provider: 'nobody', modelId: 'nothing', thinkingLevel: 'off', fastMode: false};

test('a model that cannot start in a repository leaves no worktree or branch behind; the one that started keeps its own', async () => {
  const sent = await caller.sessions.compare({accountId: 0, projectId: 'repo', permissionMode: 'guard', models: [model('high'), missing], message});
  await server.running.daemon.lifecycle.waitForIdle(0, sent.chats[0].sessionId);
  const kept = (await caller.sessions.compareGroup({accountId: 0, groupId: sent.id}))[0];
  const worktrees = git(root, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('branch refs/heads/aux/'));
  assert.ok(worktrees.some(line => line.endsWith(kept.branch)));
  assert.equal(git(root, 'branch', '--list', 'aux/*').split('\n').filter(Boolean).length, worktrees.length, 'every aux branch has its worktree');
  assert.equal(typeof sent.chats[1].error, 'string');
});

test('one of a group moved to another Project lists in both, each where it is', async () => {
  const sent = await caller.sessions.compare({accountId: 0, projectId: 'repo', permissionMode: 'read-only', models: [model('high'), model('low')], message});
  for (const {sessionId} of sent.chats) await server.running.daemon.lifecycle.waitForIdle(0, sessionId);
  const other = mkdtempSync(path.join(projects, 'other-'));
  await caller.projects.create({accountId: 0, id: 'other', name: 'Other', workspacePath: other});
  await caller.sessions.moveToProject({accountId: 0, sessionId: sent.chats[0].sessionId, projectId: 'other'});
  const library = (await server.authorized('GET', '/session/for-chrome/library?accountId=0')).body;
  const listed = id => library.projects.find(project => project.id === id).chats.map(row => row.id).filter(each => sent.chats.some(chat => chat.sessionId === each));
  assert.deepEqual([listed('other'), listed('repo')], [[sent.chats[0].sessionId], [sent.chats[1].sessionId]]);
  // Neither stands for the other now, so neither carries a group's size.
  const rows = await caller.sessions.listPreviewItems({accountId: 0, compare: 'lead', limit: 200});
  assert.deepEqual(rows.filter(row => sent.chats.some(chat => chat.sessionId === row.id)).map(row => row.compared), [undefined, undefined]);
});

test('a group lists as one row with its size; with a request id a resend answers the same group, and the models start together', async () => {
  // Each setup waits for the other worktrees to start. Git speed and host load do not measure overlap.
  const arrivals = path.join(root, '.git', 'compare-setup-arrivals');
  mkdirSync(arrivals);
  writeFileSync(path.join(root, 'compare-setup.mjs'), `
import {readdirSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
const arrivals = ${JSON.stringify(arrivals)};
writeFileSync(join(arrivals, basename(process.cwd())), 'started');
const deadline = Date.now() + 15_000;
while (readdirSync(arrivals).length < 3) {
  if (Date.now() > deadline) throw new Error('Three compare setups did not overlap');
  await setTimeout(20);
}
writeFileSync(join(arrivals, basename(process.cwd())), 'finished');
`);
  writeFileSync(path.join(root, 'aux.json'), JSON.stringify({scripts: [{name: 'setup', command: 'node compare-setup.mjs', runOnWorktreeCreate: true, async: false}]}));
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'setup script');
  const requestId = crypto.randomUUID(), input = {accountId: 0, projectId: 'repo', permissionMode: 'guard', models: [model('high'), model('low'), model('medium')], message, requestId};
  const [first, again] = await Promise.all([caller.sessions.compare(input), caller.sessions.compare(input)]);
  const completedSetups = readdirSync(arrivals).filter(name => readFileSync(path.join(arrivals, name), 'utf8') === 'finished');
  assert.equal(completedSetups.length, 3, 'all three setup scripts ran together');
  const retried = await caller.sessions.compare(input);
  assert.deepEqual([again, retried].map(sent => sent.chats.map(chat => chat.sessionId)), [first.chats.map(chat => chat.sessionId), first.chats.map(chat => chat.sessionId)]);
  assert.equal(new Set([first.id, again.id, retried.id]).size, 1);
  await assert.rejects(caller.sessions.compare({...input, message: {...message, content: [{type: 'text', text: 'Something else.'}]}}), {code: 'CONFLICT'});
  for (const {sessionId} of first.chats) await server.running.daemon.lifecycle.waitForIdle(0, sessionId);
  const rows = (await caller.sessions.listPreviewItems({accountId: 0, compare: 'lead', limit: 200})).filter(row => row.trigger?.compare?.id === first.id);
  assert.deepEqual(rows.map(row => [row.id, row.compared]), [[first.chats[0].sessionId, {id: first.id, count: 3}]]);
});

test('in a Project folder without git, writable compared chats plan instead of editing the same files, and the group says why', async () => {
  const plain = mkdtempSync(path.join(projects, 'plain-'));
  await caller.projects.create({accountId: 0, id: 'plain', name: 'Plain', workspacePath: plain});
  const sent = await caller.sessions.compare({accountId: 0, projectId: 'plain', permissionMode: 'full-access', models: [model('high'), model('low')], message});
  for (const {sessionId} of sent.chats) await server.running.daemon.lifecycle.waitForIdle(0, sessionId);
  const group = await caller.sessions.compareGroup({accountId: 0, groupId: sent.id});
  assert.deepEqual(group.map(chat => chat.trigger.compare.plans), [true, true]);
  assert.deepEqual(await Promise.all(group.map(async chat => (await caller.models.providerCliPlan({accountId: 0, sessionId: chat.id}))?.on)), [true, true]);
  const readOnly = await caller.sessions.compare({accountId: 0, projectId: 'plain', permissionMode: 'read-only', models: [model('high'), model('low')], message});
  for (const {sessionId} of readOnly.chats) await server.running.daemon.lifecycle.waitForIdle(0, sessionId);
  assert.deepEqual((await caller.sessions.compareGroup({accountId: 0, groupId: readOnly.id})).map(chat => chat.trigger.compare.plans), [undefined, undefined]);
});
