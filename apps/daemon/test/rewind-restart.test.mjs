// A staged Undo outlives a daemon restart: the
// conversation's half is kept in the chat's row and the files' half beside the checkpoints, so after a restart over the
// same home the undone turn stays hidden, Redo brings back the turn and its files, and the next send commits it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const made = tempHome(), folder = mkdtempSync(path.join(tmpdir(), 'aux-rewind-restart-')), elsewhere = mkdtempSync(path.join(tmpdir(), 'aux-rewind-moved-'));
let server, scope;
after(async () => {
  await server?.close();
  made.remove();
  rmSync(folder, {recursive: true, force: true});
  rmSync(elsewhere, {recursive: true, force: true});
});
const git = (...args) => execFileSync('git', args, {cwd: folder, env: {...process.env, ...IDENTITY}}).toString();
git('init', '-q', '-b', 'main');
writeFileSync(path.join(folder, 'a.txt'), 'one\n');
git('add', '-A');
git('commit', '-q', '-m', 'first');
const root = git('rev-parse', '--show-toplevel').trim();
const read = file => existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), 'utf8') : null;
const kept = () => git('for-each-ref', '--format=%(refname)', 'refs/aux/staged/').trim();

/** The daemon over the one home, started again: a restart. */
async function restart() {
  await server?.close();
  server = await startTestDaemon({home: made.home});
  const api = await server.running.api();
  return api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
}
const until = async (check, what) => {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`timed out: ${what}`);
};

const at = Date.parse('2026-12-09T15:00:00Z');
const exported = JSON.stringify({kind: 'aux.chat', version: 1, exportedAt: new Date(at).toISOString(),
  chat: {id: 'restart-source', title: 'Edit the file', createdAt: new Date(at).toISOString(), cwd: root,
    model: {provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'off', fastMode: false}},
  messages: [{role: 'user', content: [{type: 'text', text: 'Edit a.txt'}], timestamp: at},
    {role: 'assistant', content: [{type: 'text', text: 'Edited.'}], provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'stop', timestamp: at + 1}]});

/** Undo as the chat does it (session/store.ts `stepBack`): the conversation's half, then the files'. */
async function undo(caller, scope, messageId) {
  const plan = await caller.code.rewindPlan({...scope, messageId});
  assert.equal(plan.available, true, plan.reason ?? 'the turn can be rewound');
  await caller.chats.rewind({...scope, messageId, files: true});
  await caller.code.rewind({...scope, messageId});
}

test('a staged Undo survives a restart: the turn stays hidden, and Redo brings back the turn and its files', async () => {
  let caller = await restart();
  const {session} = await caller.chats.import({accountId: 0, text: exported});
  scope = {accountId: 0, sessionId: session.id};
  const messageId = (await caller.sessions.messageRows(scope)).find(row => row.role === 'user').id;
  await until(async () => (await caller.code.checkpoints(scope)).checkpoints.some(point => point.messageId === messageId), 'the turn’s checkpoint');
  // The turn's work.
  writeFileSync(path.join(root, 'a.txt'), 'edited\n');
  writeFileSync(path.join(root, 'new.txt'), 'new\n');
  await undo(caller, scope, messageId);
  assert.deepEqual([read('a.txt'), read('new.txt'), kept()], ['one\n', null, `refs/aux/staged/${session.id}/rewind`]);

  caller = await restart();
  const {rewind} = await caller.chats.rewindState(scope);
  assert.deepEqual([rewind.messageId, rewind.steps, rewind.turns, rewind.files], [messageId, 1, 1, true], 'the conversation’s half is kept');
  assert.deepEqual(await caller.sessions.messages(scope), [], 'its turn stays hidden');
  assert.deepEqual((await caller.code.status(scope)).staged, {messageId, steps: 1}, 'the files’ half is kept');
  assert.deepEqual((await caller.code.rewindPlan({...scope, messageId})).staged, {messageId, steps: 1});

  // Redo, as the chat does it: the files, then the conversation.
  assert.deepEqual(await caller.code.undoRewind(scope), {undone: true, staged: null});
  assert.deepEqual(await caller.chats.undoRewind(scope), {rewind: null});
  assert.deepEqual([read('a.txt'), read('new.txt'), kept()], ['edited\n', 'new\n', ''], 'the files are back and nothing is left staged');
  assert.deepEqual((await caller.sessions.messages(scope)).map(message => message.role), ['user', 'assistant'], 'and the turn');
  assert.equal((await caller.chats.rewindState(scope)).rewind, null);

  caller = await restart();
  assert.equal((await caller.chats.rewindState(scope)).rewind, null, 'a Redo is kept too');
  assert.equal((await caller.code.status(scope)).staged, null);
});

test('after a restart the next send commits the staged Undo: its turn is cut and nothing is left to Redo', async () => {
  // The chat the first test left with its turn back.
  let caller = await restart();
  const messageId = (await caller.sessions.messageRows(scope)).find(row => row.role === 'user').id;
  await undo(caller, scope, messageId);
  assert.equal(read('a.txt'), 'one\n');

  caller = await restart();
  assert.equal((await caller.chats.rewindState(scope)).rewind?.messageId, messageId);
  // The send commits before its turn begins, whatever the model then does (this home has none signed in).
  await caller.sessions.queue({...scope, prompt: 'Make it two lines instead.'}).catch(() => {});
  assert.equal((await caller.chats.rewindState(scope)).rewind, null, 'the Undo is committed');
  assert.ok(!(await caller.sessions.messageRows(scope)).some(row => JSON.stringify(row).includes('Edit a.txt')), 'its turn is cut');
  await caller.code.status(scope);
  await until(() => kept() === '', 'the files’ half goes with it');
  assert.equal(read('a.txt'), 'one\n', 'the files stay as the Undo left them');
  await assert.rejects(caller.code.undoRewind(scope), /no rewind to undo/);

  caller = await restart();
  assert.deepEqual([(await caller.chats.rewindState(scope)).rewind, (await caller.code.status(scope)).staged], [null, null], 'and stays committed');
});

test('a kept Undo whose files can’t come back (written for another folder) is dropped, and Redo still brings back the turn', async () => {
  // Nothing reads the chat's code first: its turn's checkpoint is taken as its message is added, after a restart too.
  let caller = await restart();
  const {session} = await caller.chats.import({accountId: 0, text: exported.replace('restart-source', 'restart-moved')});
  const moved = {accountId: 0, sessionId: session.id};
  const messageId = (await caller.sessions.messageRows(moved)).find(row => row.role === 'user').id;
  await until(async () => (await caller.code.checkpoints(moved)).checkpoints.some(point => point.messageId === messageId), 'the turn’s checkpoint');
  writeFileSync(path.join(root, 'a.txt'), 'moved away\n');
  await undo(caller, moved, messageId);
  const before = read('a.txt');

  // Behind Aux's back the kept copy comes to name another folder, as if the chat's checkout had moved.
  const ref = `refs/aux/staged/${session.id}/rewind`, text = git('cat-file', 'blob', `${ref}:rewind.json`);
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {cwd: root, input: text.replace(JSON.stringify(root), JSON.stringify('/elsewhere'))}).toString().trim();
  const tree = execFileSync('git', ['mktree'], {cwd: root, input: `100644 blob ${blob}\trewind.json\n`}).toString().trim();
  git('update-ref', ref, git('commit-tree', tree, '-m', 'moved').trim());

  caller = await restart();
  assert.equal((await caller.code.status(moved)).staged, null, 'what no longer fits isn’t offered');
  assert.equal(kept(), '', 'and is deleted');
  assert.equal((await caller.chats.rewindState(moved)).rewind.files, true, 'the conversation still has its step');
  const redo = await caller.code.undoRewind(moved);
  assert.deepEqual([redo.undone, redo.staged, typeof redo.reason], [false, null, 'string'], 'Redo says the files can’t come back');
  assert.equal((await caller.chats.rewindState(moved)).rewind.files, false, 'the step is the conversation’s alone now');
  assert.deepEqual(await caller.chats.undoRewind(moved), {rewind: null});
  assert.deepEqual((await caller.sessions.messages(moved)).map(message => message.role), ['user', 'assistant'], 'the turn is back');
  assert.equal(read('a.txt'), before, 'and the files are left as they are');
});

test('a chat that moves to another repository leaves nothing staged in the old one, and Redo brings back the turn alone', async () => {
  let caller = await restart();
  const {session} = await caller.chats.import({accountId: 0, text: exported.replace('restart-source', 'restart-relocated')});
  const chat = {accountId: 0, sessionId: session.id}, ref = `refs/aux/staged/${session.id}/rewind`;
  const messageId = (await caller.sessions.messageRows(chat)).find(row => row.role === 'user').id;
  await until(async () => (await caller.code.checkpoints(chat)).checkpoints.some(point => point.messageId === messageId), 'the turn’s checkpoint');
  writeFileSync(path.join(root, 'a.txt'), 'relocated\n');
  await undo(caller, chat, messageId);
  assert.ok(kept().split('\n').includes(ref), 'the Undo is kept in the chat’s repository');
  const left = read('a.txt');

  // After a restart nothing of the chat's staged Undo is in memory: the move alone has to find it.
  caller = await restart();
  execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: elsewhere});
  await caller.projects.create({accountId: 0, id: 'here', name: 'Here', workspacePath: root});
  await caller.projects.create({accountId: 0, id: 'relocated', name: 'Elsewhere', workspacePath: elsewhere});
  await caller.sessions.moveToProject({...chat, projectId: 'here'});
  assert.ok(kept().split('\n').includes(ref), 'joining a Project in the same folder keeps the Undo');
  await caller.sessions.moveToProject({...chat, projectId: 'relocated'});
  assert.equal((await caller.sessions.get(chat)).cwd, elsewhere, 'the chat works in the other repository now');
  await until(async () => (await caller.chats.rewindState(chat)).rewind.files === false, 'the step is the conversation’s alone');
  assert.ok(!kept().split('\n').includes(ref), 'the old repository lets go of the staged Undo');
  assert.equal((await caller.code.status(chat)).staged, null);
  assert.deepEqual(await caller.chats.undoRewind(chat), {rewind: null});
  assert.deepEqual((await caller.sessions.messages(chat)).map(message => message.role), ['user', 'assistant'], 'Redo brings back the turn');
  assert.equal(read('a.txt'), left, 'and leaves the folder it moved from as the Undo left it');
});
