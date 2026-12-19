import assert from 'node:assert/strict';

import {execFileSync} from 'node:child_process';

import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';

import os from 'node:os';

import path from 'node:path';

import {after, test} from 'node:test';

import {startTestDaemon} from './helpers.mjs';

const {createRemoteHandler} = await import(new URL('../src/remote/handler.ts', import.meta.url).href);

const {isAllowedProcedure, RELAY_GATED_FEATURES} = await import(new URL('../src/remote/protocol.ts', import.meta.url).href);

const {PROCEDURES} = await import(new URL('../src/contract/table.gen.ts', import.meta.url).href);

const READS = ['code.status', 'code.changes', 'code.checkpoints', 'code.diff', 'code.fileDiff', 'code.compare'];

const ISSUES = ['code.issues', 'code.issueDetails', 'code.issuePreview', 'code.issuePublish'];

const REPOSITORIES = ['code.projectReviewRepositories', 'code.projectReviewChanges', 'code.projectReviewFile',
  'code.selectProjectReviewRepositories', 'code.openProjectRepositoryWorktree'];

const DEV_SERVERS = ['code.clearScript'];

const MCP_APPS = ['mcp.app.open', 'mcp.app.read', 'mcp.app.prepare', 'mcp.app.decide'];

const PLAN = ['models.providerCliPlan', 'models.providerCliSetPlan'];

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};

const folders = [];

const folder = label => {
  const made = realpathSync(mkdtempSync(path.join(os.tmpdir(), label)));
  folders.push(made);
  return made;
};

const server = await startTestDaemon(), {daemon} = server.running;

after(async () => {
  await server.close();
  for (const made of folders) rmSync(made, {recursive: true, force: true});
});

const {callProcedure} = await server.bundle.loadSync();

const phone = accountId => {
  const answers = new Map(), ran = [];
  const handler = createRemoteHandler({accountId, deliver: envelope => answers.get(envelope.id)?.(envelope), openLocal: () => { throw new Error('not used'); },
    call: (procedure, input) => (ran.push(procedure), callProcedure(daemon, accountId, procedure, input))});
  let sent = 0;
  const ask = (procedure, payload) => new Promise(resolve => {
    const id = `r${++sent}`;
    answers.set(id, ({payload: result, error}) => resolve(error ? {error} : result));
    handler.receive({ch: 'rpc', id, dir: 'req', path: procedure, payload});
  });
  return {ask, ran};
};

const repository = () => {
  const root = folder('aux-remote-code-'), git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, ...IDENTITY}}).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return {root, git};
};

const coder = async root => (await callProcedure(daemon, 0, 'sessions.create', {harnessId: 'coder', runtimeConfig: {workingDirs: [root]}})).id;

test('the Mac serves a phone the review, issue, worktree, dev server, MCP app and plan actions, with the desktop\'s kinds', () => {
  for (const procedure of [...READS, ...ISSUES, ...REPOSITORIES, ...DEV_SERVERS, ...MCP_APPS, ...PLAN]) assert.ok(isAllowedProcedure(procedure), procedure);
  assert.deepEqual([...READS, ...ISSUES, ...REPOSITORIES, ...DEV_SERVERS, ...MCP_APPS, ...PLAN].map(procedure => PROCEDURES[procedure]?.[0]),
    ['q', 'q', 'q', 'q', 'q', 'q', 'q', 'q', 'm', 'm', 'q', 'q', 'q', 'm', 'm', 'm', 'q', 'q', 'm', 'm', 'q', 'm']);
});

test('an authenticated phone still supplies the exact Project and checkout for its worktree', async () => {
  const sessionId = 'a-chat';
  await assert.rejects(callProcedure(daemon, 0, 'code.projectReviewRepositories', {sessionId}), {code: 'BAD_REQUEST'});
  await assert.rejects(callProcedure(daemon, 0, 'code.projectReviewChanges', {sessionId, projectId: 'a-project'}), {code: 'BAD_REQUEST'});
  await assert.rejects(callProcedure(daemon, 0, 'code.openProjectRepositoryWorktree', {sessionId, projectId: 'a-project', repositoryId: 'primary'}),
    {code: 'BAD_REQUEST'});
});

test('a phone stops a chat\'s run as the desktop\'s Stop does, on the link\'s account only', async () => {
  const {root} = repository(), sessionId = await coder(root);
  writeFileSync(path.join(root, 'aux.json'), JSON.stringify({scripts: [{name: 'serve', command: 'sleep 30'}]}));
  const {id} = await callProcedure(daemon, 0, 'code.runScript', {sessionId, name: 'serve'});
  const running = async () => (await callProcedure(daemon, 0, 'code.status', {sessionId})).runs.some(run => run.id === id && run.running);
  assert.equal(await running(), true);
  // A phone admitted for another account names this chat and this run, and its own account besides: nothing stops.
  const other = daemon.data.accounts.addAccount({name: 'Other phone', provider: 'anonymous', mode: 'local'}).id;
  const stranger = phone(other);
  assert.deepEqual(await stranger.ask('code.clearScript', {accountId: 0, sessionId, id}), {cleared: false});
  assert.deepEqual([stranger.ran, await running()], [['code.clearScript'], true]);
  // The link's own account stops it.
  assert.deepEqual(await phone(0).ask('code.clearScript', {accountId: other, sessionId, id}), {cleared: true});
  assert.equal(await running(), false);
});

test('a phone reads a chat\'s status, changes and one file\'s diff, on the link\'s account whatever account it names', async () => {
  const {root} = repository(), sessionId = await coder(root), {ask} = phone(0);
  writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
  writeFileSync(path.join(root, 'b.txt'), 'new\n');
  assert.deepEqual(await ask('code.changes', {accountId: 5, sessionId}), {since: 'commit', files: [
    {path: 'a.txt', status: 'modified', added: 1, removed: 0}, {path: 'b.txt', status: 'added', added: 1, removed: 0}]});
  const status = await ask('code.status', {sessionId});
  assert.deepEqual([status.repo, status.branch, status.base, status.dirty, status.checkpoint], [true, 'main', null, 2, null]);
  const file = await ask('code.fileDiff', {sessionId, path: 'a.txt'});
  assert.deepEqual([file.before, file.after, file.binary], ['one\n', 'one\ntwo\n', false]);
  assert.match(file.diff, /^diff --git a\/a\.txt b\/a\.txt\n[\s\S]*\n\+two\n$/);
  const {beforeRevision, afterRevision, ...sameFile} = await ask('code.fileDiff', {sessionId, path: 'a.txt', includeRevisions: true});
  assert.deepEqual(sameFile, file);
  assert.match(beforeRevision, /^[a-f0-9]{40,64}$/);
  assert.match(afterRevision, /^[a-f0-9]{40,64}$/);
  assert.notEqual(beforeRevision, afterRevision);
  assert.deepEqual(await ask('code.compare', {sessionId}), {base: null, files: [], commits: []});
  assert.deepEqual(await ask('code.checkpoints', {sessionId}), {checkpoints: []});
  assert.deepEqual(await ask('code.diff', {sessionId, from: 'no-such-message'}), {error: {code: 'NOT_FOUND', message: 'This message has no checkpoint.'}});
});

test('a phone admitted for another account does not reach the chat, and a chat with no repository says so', async () => {
  const {root} = repository(), sessionId = await coder(root);
  const other = daemon.data.accounts.addAccount({name: 'Spare', provider: 'anonymous', mode: 'local'}).id;
  for (const procedure of ['code.status', 'code.changes']) assert.deepEqual(await phone(other).ask(procedure, {accountId: 0, sessionId}), {error: {code: 'NOT_FOUND', message: 'Chat not found'}}, procedure);
  assert.deepEqual(await phone(other).ask('models.providerCliSetPlan', {accountId: 0, sessionId, on: true}), {error: {code: 'NOT_FOUND', message: 'Session not found'}});
  const plain = await coder(folder('aux-remote-plain-')), {ask} = phone(0);
  assert.equal((await ask('code.status', {sessionId: plain})).repo, false);
  assert.deepEqual(await ask('code.changes', {sessionId: plain}), {error: {code: 'PRECONDITION_FAILED', message: 'This chat’s folder is not a git repository.'}});
});

test('a diff reads the chat\'s repository only: nothing outside it, and nothing .gitignore leaves out', async () => {
  const {root, git} = repository(), sessionId = await coder(root), {ask} = phone(0);
  const outside = path.join(folder('aux-remote-outside-'), 'secret.txt');
  writeFileSync(outside, 'outside the repository\n');
  writeFileSync(path.join(root, '.gitignore'), '.env\n');
  writeFileSync(path.join(root, '.env'), 'TOKEN=kept-on-the-mac\n');
  git('add', '.gitignore');
  for (const file of [outside, path.relative(root, outside), '../secret.txt']) {
    const answer = await ask('code.fileDiff', {sessionId, path: file});
    assert.equal(answer.error?.code, 'INTERNAL_SERVER_ERROR', file);
    assert.match(answer.error.message, /is outside repository/, file);
    assert.equal((await ask('code.fileDiff', {sessionId, path: 'a.txt', previous: file})).error?.code, 'INTERNAL_SERVER_ERROR', file);
  }
  assert.deepEqual(await ask('code.fileDiff', {sessionId, path: '.env'}), {diff: '', before: null, after: null, binary: false});
});

test('a phone runs what the desktop runs (code.commit among them); only a name the daemon has no procedure for is refused', async () => {
  const {root} = repository(), sessionId = await coder(root), {ask, ran} = phone(0);
  for (const procedure of ['code.commit', 'code.push', 'code.gitAction', 'code.restore', 'code.rewind', 'code.branch', 'code.runScript', 'code.terminalRun', 'code.terminalWrite', 'code.openIn', 'code.file'])
    assert.ok(isAllowedProcedure(procedure), procedure);
  writeFileSync(path.join(root, 'b.txt'), 'new\n');
  const answer = await ask('code.commit', {sessionId, message: 'From the phone'});
  assert.notEqual(answer?.error?.code, 'FORBIDDEN', JSON.stringify(answer));
  assert.deepEqual(ran, ['code.commit'], 'the call reached the daemon');
  for (const procedure of ['code.nope', 'constructor', '__proto__'])
    assert.deepEqual(await ask(procedure, {sessionId}), {error: {code: 'FORBIDDEN', message: `Procedure is not allowlisted: ${procedure}`}});
  assert.deepEqual(ran, ['code.commit']);
});

test('a phone reads and switches a chat\'s plan mode', async () => {
  const {root} = repository(), sessionId = await coder(root), {ask} = phone(0);
  assert.deepEqual(await ask('models.providerCliPlan', {sessionId}), {on: false});
  assert.deepEqual(await ask('models.providerCliSetPlan', {sessionId, on: true}), {on: true});
  assert.deepEqual(await ask('models.providerCliPlan', {sessionId}), {on: true});
  assert.deepEqual(await ask('models.providerCliSetPlan', {sessionId, on: false}), {on: false});
  assert.deepEqual(await ask('models.providerCliSetPlan', {sessionId: 'no-such-chat', on: true}), {error: {code: 'NOT_FOUND', message: 'Session not found'}});
});

