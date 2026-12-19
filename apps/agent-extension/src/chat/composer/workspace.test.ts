// Where a new chat works: the folder it is sent with, and Local or New worktree, offered only in git.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DaemonError} from '../../platform/daemon.ts';
import {createDraftStore} from './draft-store.ts';
import {folderLabel, isWorktreeFailure, startFields, startOf} from './workspace.ts';

const web = {path: '/code/app/packages/web', projectName: 'app', projectFolder: '/code/app', git: true};

test('New worktree is offered only in git, follows the Project default, and a choice in the composer wins', () => {
  assert.deepEqual(startOf({projectId: 'app'}, {git: true, workspace: 'worktree'}), {git: true, workspace: 'worktree'});
  assert.deepEqual(startOf({projectId: 'app', workspace: 'local'}, {git: true, workspace: 'worktree'}), {git: true, workspace: 'local'});
  assert.deepEqual(startOf({projectId: 'notes', workspace: 'worktree'}, {git: false, workspace: 'worktree'}), {git: false, workspace: 'local'});
  assert.deepEqual(startOf({projectId: null}, undefined), {git: false, workspace: 'local'});
  // A chosen folder says for itself whether it is in git; an incognito chat never gets a worktree.
  assert.deepEqual(startOf({projectId: 'app', folder: {...web, git: false}, workspace: 'worktree'}, {git: true, workspace: 'worktree'}), {git: false, workspace: 'local'});
  assert.deepEqual(startOf({projectId: 'app', incognito: true, workspace: 'worktree'}, {git: true, workspace: 'worktree'}).workspace, 'local');
});

test('the chat is sent with its folder only when it is not the Project’s own, and with worktree only when chosen', () => {
  assert.deepEqual(startFields({projectId: 'app', folder: web}, {git: true, workspace: 'local'}), {cwd: web.path});
  assert.deepEqual(startFields({projectId: 'app', folder: {...web, path: web.projectFolder}, workspace: 'worktree'}, undefined), {worktree: true});
  assert.deepEqual(startFields({projectId: 'app', folder: web, workspace: 'worktree'}, undefined), {cwd: web.path, worktree: true});
  assert.deepEqual(startFields({projectId: 'app'}, {git: true, workspace: 'local'}), {});
});

test('the folder reads as its path within the Project, or its own name outside it', () => {
  assert.equal(folderLabel(web), 'packages/web');
  assert.equal(folderLabel({...web, path: '/code/app/packages/web/src/routes/settings'}), '…/routes/settings');
  assert.equal(folderLabel({...web, path: '/code/app'}), undefined);
  assert.equal(folderLabel({...web, path: '/elsewhere/app-review'}), 'app-review');
  assert.equal(folderLabel(null), undefined);
});

test('only the daemon’s WORKTREE_FAILED reads as a worktree failure', () => {
  assert.equal(isWorktreeFailure(new DaemonError('The worktree wasn’t made: disk full', 500, 'INTERNAL_SERVER_ERROR', 'WORKTREE_FAILED')), true);
  assert.equal(isWorktreeFailure(new DaemonError('Nope', 400, 'BAD_REQUEST')), false);
  assert.equal(isWorktreeFailure(new Error('x')), false);
});

test('a new chat’s folder and workspace are kept with its other choices, and a folder needs its Project', () => {
  const items = new Map<string, string>();
  const storage = {getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key)};
  const drafts = createDraftStore({session: storage, local: undefined}, {later: () => 0, cancel: () => {}});
  drafts.writeChoices('new', {model: null, permissionMode: null, finalConfirm: null, projectId: 'app', folder: web, workspace: 'worktree'});
  assert.deepEqual(drafts.readChoices('new'), {model: null, permissionMode: null, finalConfirm: null, projectId: 'app', folder: web, workspace: 'worktree'});
  drafts.writeChoices('new', {model: null, permissionMode: null, finalConfirm: null, projectId: null, folder: web});
  assert.equal(drafts.readChoices('new')?.folder, undefined);
});
