import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {projectHolding, repositoryRoot} from '../src/namespaces/project-for-folder.ts';
import {launcher, setProcesses} from '../../../vendor/aux-daemon/namespaces/code-git.mjs';

test('a folder belongs to the deepest active Project that holds it, and a worktree to its repository', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-pff-')));
  const repo = path.join(root, 'repo'), inner = path.join(repo, 'packages', 'app'), tree = path.join(root, 'tree');
  mkdirSync(inner, {recursive: true});
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'x'], {env: {...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@a'}});
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
  // Asked through the daemon's launcher, by the program's absolute path: inside Aux the daemon may not start git itself.
  const direct = launcher(), started = [];
  setProcesses({...direct, capture: (file, args, options) => { started.push(file); return direct.capture(file, args, options); }});
  try {
    assert.equal(await repositoryRoot(tree), repo);
    assert.equal(await repositoryRoot(inner), repo);
    assert.equal(await repositoryRoot(root), null);
  } finally { setProcesses(null); }
  assert.equal(started.length, 3);
  assert.ok(started.every(file => path.isAbsolute(file) && path.basename(file) === 'git'), started.join(', '));
  const projects = [{id: 'outer', name: 'o', workspacePath: root}, {id: 'repo', name: 'r', workspacePath: repo}, {id: 'old', name: 'x', workspacePath: inner, archivedAt: 1}];
  assert.equal(projectHolding(projects, inner)?.id, 'repo');
  assert.equal(projectHolding(projects.slice(2), inner), undefined);
});
