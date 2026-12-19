import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const git = (folder, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', folder, ...args], {encoding: 'utf8'}).trim();
const filename = 'checkout.ts';
const write = (folder, content) => writeFileSync(path.join(folder, filename), content + '\n');

function repository(workspace, name) {
  const root = path.join(workspace, name);
  git(workspace, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.name', 'Aux test');
  git(root, 'config', 'user.email', 'aux@example.test');
  write(root, 'return total;');
  writeFileSync(path.join(root, '.gitattributes'), 'checkout.ts filter=aux-project-test\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'Initial commit');
  write(root, 'return editedInOriginal;');
  git(root, 'add', '--', filename);
  write(root, 'return unstagedInOriginal;');
  return root;
}

test('Project worktree actions keep each repository and chat history on its own checkout', async () => {
  const server = await startTestDaemon();
  try {
    const {home} = server, api = await server.running.api(), accountId = 0, projectId = 'checkout';
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
    const workspace = realpathSync(home);
    const desktop = repository(workspace, 'desktop'), service = repository(workspace, 'service');
    const desktopRemote = path.join(workspace, 'desktop.git'), serviceRemote = path.join(workspace, 'service.git');
    for (const [root, remote] of [[desktop, desktopRemote], [service, serviceRemote]]) {
      git(workspace, 'init', '--bare', '-q', remote);
      git(root, 'remote', 'add', 'origin', remote);
    }
    const extra = path.join(workspace, 'extra');
    mkdirSync(extra);

    const filter = path.join(workspace, 'fixture-filter'), marker = path.join(workspace, 'filter-ran');
    writeFileSync(filter, '#!/bin/sh\nprintf "ran" > "$(dirname "$0")/filter-ran"\ncat\n', {mode: 0o700});
    git(desktop, 'config', 'filter.aux-project-test.smudge', filter);
    git(desktop, 'config', 'filter.aux-project-test.required', 'true');
    git(desktop, 'config', 'filter.aux-project-test.clean', filter);
    await caller.projects.create({accountId, id: projectId, name: 'Checkout', workspacePath: desktop, color: 'mono', icon: 'folder'});
    const origin = await caller.sessions.create({accountId, projectId, permissionMode: 'read-only', runtimeConfig: {workingDirs: [extra]}});
    const params = {accountId, sessionId: origin.id};
    const {repositories} = await caller.code.addProjectReviewRepository({...params, path: service});
    const {id: serviceId, checkoutId: serviceCheckout} = repositories.find(row => row.root === service);
    const primaryCheckout = repositories.find(row => row.primary).checkoutId;
    await assert.rejects(caller.code.projectReviewRepositories({...params, projectId: 'moved'}), {code: 'CONFLICT'});
    const open = repositoryId => caller.code.openProjectRepositoryWorktree({...params, repositoryId});
    await assert.rejects(open(serviceId), {code: 'FORBIDDEN'});
    await caller.code.selectProjectReviewRepositories({...params, repositoryIds: ['primary', serviceId]});

    const scoped = {...params, projectId, repositoryId: 'primary', checkoutId: primaryCheckout};
    const {groups: [selected]} = await caller.code.projectReviewChanges(scoped);
    const head = selected.head;
    assert.equal(head, git(desktop, 'rev-parse', 'HEAD'));
    await assert.rejects(caller.code.projectReviewChanges({...scoped, checkoutId: serviceCheckout}), {code: 'CONFLICT'});
    await assert.rejects(caller.code.projectReviewFile({...scoped, head: 'a'.repeat(40), path: filename}), {code: 'CONFLICT'});
    await assert.rejects(caller.code.openProjectRepositoryWorktree({...scoped, head: 'a'.repeat(40)}), {code: 'CONFLICT'});
    await assert.rejects(caller.code.openProjectRepositoryWorktree(scoped), {code: 'CONFLICT'});
    const [left, repeat, right] = await Promise.all([caller.code.openProjectRepositoryWorktree({...scoped, head}), open('primary'), open(serviceId)]);
    assert.deepEqual(repeat, left);
    assert.notEqual(left.chatId, right.chatId);
    assert.equal(existsSync(marker), false, 'initial checkout does not invoke a repository smudge or clean filter');
    const leftContext = {accountId, sessionId: left.chatId}, rightContext = {accountId, sessionId: right.chatId};
    const [leftChat, rightChat] = await Promise.all([caller.sessions.get(leftContext), caller.sessions.get(rightContext)]);
    assert.deepEqual([leftChat.projectId, rightChat.projectId], [projectId, projectId]);
    assert.equal(leftChat.cwd, path.join(desktop, '.git', 'aux-worktrees', left.chatId));
    assert.equal(rightChat.cwd, path.join(service, '.git', 'aux-worktrees', right.chatId));
    assert.equal(leftChat.permissionMode, origin.permissionMode);
    assert.equal(leftChat.permission.files.readableRoots.includes(leftChat.cwd), true);
    assert.equal(leftChat.permission.files.readableRoots.includes(extra), false);
    assert.equal((await caller.sessions.get(params)).cwd, desktop);
    assert.equal(readFileSync(path.join(leftChat.cwd, filename), 'utf8'), 'return total;\n');
    assert.equal(readFileSync(path.join(rightChat.cwd, filename), 'utf8'), 'return total;\n');
    for (const context of [leftContext, rightContext]) {
      const status = await caller.code.status(context);
      assert.equal(status.checkpoint.messageId, null);
      assert.equal(status.branch, `aux/project-${context.sessionId}`);
      assert.equal(status.base, 'main');
      assert.equal(status.dirty, 0);
    }
    assert.equal((await caller.code.status(params)).checkpoint, null);
    const choices = await caller.code.projectReviewRepositories(rightContext);
    const former = choices.repositories.find(row => row.root === desktop);
    assert.equal(former.worktreeChatId, left.chatId);
    await caller.code.selectProjectReviewRepositories({...rightContext, repositoryIds: ['primary', former.id]});
    assert.deepEqual(await caller.code.openProjectRepositoryWorktree({...rightContext, repositoryId: former.id}), left);

    // The product's ordinary selected-file commit must write only within the linked chat's checkout.
    write(leftChat.cwd, 'return editedInWorktree;');
    const preview = await caller.code.commitPreview(leftContext);
    assert.deepEqual(preview.files.map(row => row.path), [filename]);
    await caller.code.commit({...leftContext, scope: {paths: [filename]}, message: 'Change desktop', revision: preview.revision});
    assert.equal(git(leftChat.cwd, 'show', `HEAD:${filename}`), 'return editedInWorktree;');
    assert.equal(git(rightChat.cwd, 'show', `HEAD:${filename}`), 'return total;');
    for (const root of [desktop, service]) {
      assert.equal(git(root, 'branch', '--show-current'), 'main');
      assert.equal(git(root, 'show', `:${filename}`), 'return editedInOriginal;');
      assert.equal(readFileSync(path.join(root, filename), 'utf8'), 'return unstagedInOriginal;\n');
    }
    assert.deepEqual(await caller.code.openProjectRepositoryWorktree(scoped), left);
    const draftAction = await caller.code.gitAction({...leftContext, action: 'create_pr'});
    assert.equal(draftAction.pushed, true);
    assert.deepEqual([draftAction.prDraft.title, draftAction.prDraft.head, draftAction.prDraft.branch, draftAction.prDraft.base],
      ['Change desktop', git(leftChat.cwd, 'rev-parse', 'HEAD'), `aux/project-${left.chatId}`, 'main']);
    assert.equal(git(desktopRemote, 'for-each-ref', '--format=%(refname)'), `refs/heads/aux/project-${left.chatId}`);
    assert.equal(git(serviceRemote, 'for-each-ref', '--format=%(refname)'), '');
    const records = JSON.parse(readFileSync(server.running.daemon.data.paths.projectRepositoryReviews, 'utf8'));
    assert.deepEqual(Object.values(records.accounts[0].worktreeChats).map(link => link.chatId).sort(), [left.chatId, right.chatId].sort());
    await server.running.daemon.shutdown('test restart');
    const restarted = await startTestDaemon({env: {AUX_HOME: home}});
    try {
      const resumed = await restarted.running.api();
      const call = resumed.core.createCallerFactory(resumed.router)({honoCtx: undefined, clientKind: 'chromium'});
      assert.deepEqual(await call.code.openProjectRepositoryWorktree({...params, repositoryId: 'primary'}), left);
      assert.deepEqual(await call.code.openProjectRepositoryWorktree({...params, repositoryId: serviceId}), right);
      assert.equal((await call.code.status(leftContext)).checkpoint.messageId, null);
    } finally {
      await restarted.close();
    }
  } finally {
    await server.close();
  }
});
