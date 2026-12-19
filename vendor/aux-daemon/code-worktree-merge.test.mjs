// Hermetic: merging a worktree into its base, on scratch repositories in the temp folder with a
// temp HOME, so no one's own git config takes part.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.HOME = mkdtempSync(path.join(tmpdir(), 'aux-merge-home-'));

const repo = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-merge-'));
  const git = (cwd, ...args) => execFileSync('git', args, {cwd, env: {...process.env, GIT_CONFIG_NOSYSTEM: '1'}}).toString().trim();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Person');
  git(root, 'config', 'user.email', 'person@example.com');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'first');
  return {root: git(root, 'rev-parse', '--show-toplevel'), git};
};
const commit = (git, cwd, file, text, message) => {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
};
const chat = (id, cwd) => ({id, cwd, title: 'T', permissionMode: 'default', runtimeConfig: {workingDirs: []}});

/** The code namespace with stand-ins for tRPC, zod and the daemon's services, as code.test.mjs builds it. */
const namespace = async (session, chats = []) => {
  const {create} = await import('./namespaces/code.mjs');
  const chain = () => new Proxy(() => {}, {get: () => chain, apply: () => chain()});
  const accountProcedure = {input: () => ({query: handler => handler, mutation: handler => handler})};
  const store = new Map([session, ...chats].map(item => [item.id, item]));
  const code = {SessionStore: {get: (_, id) => store.get(id), update: (_, id, changes) => Object.assign(store.get(id), changes), listAllMessages: async () => [],
    listFull: (_, {statuses}) => [...store.values()].filter(item => statuses.includes(item.status))},
  EventBus: {on: () => {}, emit: () => {}}, GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null},
  getSessionTaskDir: item => `/tasks/u/0/sessions/${item.id}`, getAccountRoot: () => '/account', settings: () => ({get: () => ({})}),
  permissionForMode: (_, cwd) => ({files: {writableRoots: [cwd]}}), mergePermissionConfig: (a, b) => ({...a, ...b})};
  const procedures = create({accountProcedure, z: new Proxy({}, {get: () => chain}), TRPCError: class extends Error { constructor({message}) { super(message); } }, code});
  return (name, input = {}) => procedures[name]({ctx: {accountId: 1}, input: {sessionId: session.id, ...input}});
};
/** A chat on its own worktree branch `feature`, with one commit there. */
const worktreeChat = async () => {
  const {root, git} = repo();
  const session = chat('chat-m', root), call = await namespace(session);
  const {cwd} = await call('branch', {name: 'feature', base: 'main', setup: false});
  commit(git, cwd, 'b.txt', 'from the branch\n', 'Add b');
  return {root, git, cwd, call, session};
};

test('merge: a merge commit on the moved base, the worktree removed, the chat back on the checkout, and Undo', async () => {
  const {root, git, cwd, call, session} = await worktreeChat();
  commit(git, root, 'c.txt', 'on main meanwhile\n', 'Add c');
  const before = git(root, 'rev-parse', 'main');
  const plan = await call('mergeWorktreePlan');
  assert.deepEqual([plan.branch, plan.base, plan.ahead, plan.behind, plan.changes, plan.blocked, plan.own, plan.removeAfter, plan.checkout],
    ['feature', 'main', 1, 1, 0, null, true, true, root]);
  const merged = await call('mergeWorktree', {strategy: 'merge', remove: true});
  assert.equal(merged.status, 'merged');
  assert.deepEqual([merged.removed, merged.moved], [true, root]);
  assert.equal(git(root, 'log', '-1', '--format=%P').split(' ').length, 2, 'a merge commit');
  assert.equal(git(root, 'log', '-1', '--format=%s %an'), 'Merge branch \'feature\' into main Person', 'in the person’s name');
  assert.equal(readFileSync(path.join(root, 'b.txt'), 'utf8'), 'from the branch\n', 'the checkout has the branch’s work');
  assert.equal(existsSync(cwd), false);
  assert.equal(session.cwd, root, 'the chat is on the checkout');
  assert.ok(git(root, 'rev-parse', 'feature'), 'the branch stays');
  assert.deepEqual(await call('undoMergeWorktree', {undo: merged.undo}), {undone: true});
  assert.equal(git(root, 'rev-parse', 'main'), before);
  assert.equal(existsSync(path.join(root, 'b.txt')), false);
});

test('squash: one commit with the message given; rebase: the branch replayed on the base, which fast-forwards', async () => {
  const squashing = await worktreeChat();
  commit(squashing.git, squashing.cwd, 'b.txt', 'from the branch, again\n', 'Change b');
  const before = squashing.git(squashing.root, 'rev-parse', 'main');
  const squashed = await squashing.call('mergeWorktree', {strategy: 'squash', message: 'Add b\n\nAll of it.', remove: false});
  assert.equal(squashed.status, 'merged');
  assert.equal(squashing.git(squashing.root, 'log', '-1', '--format=%P'), before, 'one parent: the base');
  assert.equal(squashing.git(squashing.root, 'log', '-1', '--format=%B'), 'Add b\n\nAll of it.');
  assert.ok(existsSync(squashing.cwd), 'kept when not asked to go');

  const rebasing = await worktreeChat();
  commit(rebasing.git, rebasing.root, 'c.txt', 'on main meanwhile\n', 'Add c');
  const rebased = await rebasing.call('mergeWorktree', {strategy: 'rebase', remove: false});
  assert.equal(rebased.status, 'merged');
  assert.equal(rebasing.git(rebasing.root, 'rev-parse', 'main'), rebasing.git(rebasing.root, 'rev-parse', 'feature'), 'the base fast-forwarded to the rebased branch');
  assert.equal(rebasing.git(rebasing.root, 'log', '--format=%s', 'main'), 'Add b\nAdd c\nfirst', 'linear');
});

test('a conflict changes nothing and names the files, for merge and for rebase', async () => {
  for (const strategy of ['merge', 'rebase']) {
    const {root, git, cwd, call} = await worktreeChat();
    commit(git, cwd, 'a.txt', 'the branch’s line\n', 'Branch edit');
    commit(git, root, 'a.txt', 'main’s line\n', 'Main edit');
    const [main, feature] = [git(root, 'rev-parse', 'main'), git(root, 'rev-parse', 'feature')];
    const result = await call('mergeWorktree', {strategy, remove: true});
    assert.deepEqual(result, {status: 'conflict', files: ['a.txt']}, strategy);
    assert.deepEqual([git(root, 'rev-parse', 'main'), git(root, 'rev-parse', 'feature')], [main, feature], 'both sides untouched');
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.equal(git(cwd, 'status', '--porcelain'), '', 'no rebase left half done');
    assert.ok(existsSync(cwd));
  }
});

test('a checkout with changes blocks the merge and says which; the worktree’s own changes are committed first', async () => {
  const {root, git, cwd, call} = await worktreeChat();
  writeFileSync(path.join(root, 'a.txt'), 'the person’s own edit\n');
  const {blocked} = await call('mergeWorktreePlan');
  assert.deepEqual(blocked, {reason: 'dirty', checkout: root, count: 1, files: ['a.txt']});
  const main = git(root, 'rev-parse', 'main');
  assert.deepEqual(await call('mergeWorktree', {strategy: 'squash'}), {status: 'blocked', blocked});
  assert.equal(git(root, 'rev-parse', 'main'), main);
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'the person’s own edit\n', 'their work untouched');
  git(root, 'checkout', '--', 'a.txt');
  writeFileSync(path.join(cwd, 'wip.txt'), 'not committed\n');
  assert.equal((await call('mergeWorktreePlan')).changes, 1);
  await assert.rejects(call('mergeWorktree', {strategy: 'merge'}), /Commit the worktree’s changes first/);
});

test('with the base checked out nowhere, the merge moves the branch ref alone', async () => {
  const {root, git, call} = await worktreeChat();
  git(root, 'checkout', '-q', '-b', 'elsewhere');
  writeFileSync(path.join(root, 'scratch.txt'), 'the person’s untracked file\n');
  assert.equal((await call('mergeWorktreePlan')).checkout, null);
  const merged = await call('mergeWorktree', {strategy: 'squash', message: 'Add b'});
  assert.equal(merged.status, 'merged');
  assert.equal(git(root, 'log', '-1', '--format=%s', 'main'), 'Add b');
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'elsewhere', 'the checkout stays where it was');
});
