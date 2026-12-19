import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {checkoutFrom, createProjectCloner, githubCloneSource} from '../src/namespaces/project-clone.ts';

const run = promisify(execFile);
const remote = 'https://github.com/owner/repository.git';
const git = async (cwd, ...args) => (await run('/usr/bin/git', args, {cwd, env: {...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid'}})).stdout.trim();

test('resolves the longest branch in a file link and explicitly selects a pull request head', () => {
  const sha = 'a'.repeat(40), another = 'b'.repeat(40);
  const refs = `ref: refs/heads/main\tHEAD\n${another}\tHEAD\n${sha}\trefs/heads/feature/header\n${another}\trefs/heads/feature\n${sha}\trefs/pull/14/head\n`;
  const file = githubCloneSource('https://github.com/owner/repository/blob/feature/header/src/header.ts#L18');
  assert.deepEqual(checkoutFrom(file, refs), {kind: 'branch', name: 'feature/header', commit: sha, file: 'src/header.ts'});
  const pull = githubCloneSource('https://github.com/owner/repository/pull/14/files');
  assert.deepEqual(checkoutFrom(pull, refs), {kind: 'pull', name: '14', commit: sha, fetchRef: 'refs/pull/14/head'});
  assert.throws(() => githubCloneSource('https://github.com.example.com/owner/repository'), /GitHub repository/);
  assert.throws(() => githubCloneSource('https://secret@github.com/owner/repository'), /GitHub repository/);
});

test('a local repository can cancel, fail and retry its exact clone without publishing partial Projects', async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'aux-clone-test-'));
  const origin = path.join(fixture, 'origin'), accountRoot = path.join(fixture, 'account');
  await mkdir(origin);
  const records = new Map();
  let blockClone = false, failClone = false, entered;
  const cloner = createProjectCloner({
    accountTaskRoot: () => accountRoot,
    projects: {
      get: (_, id) => records.get(id),
      getAvailableId: (_, id) => id,
      create: (_, project) => records.set(project.id, project),
    },
    write: work => work(),
    async command(args, {cwd, signal}) {
      if (args[0] === 'clone' && blockClone) {
        entered();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
      }
      if (args[0] === 'clone' && failClone) throw Error('fixture clone failure');
      return (await run('/usr/bin/git', args.map(arg => arg === remote ? origin : arg), {cwd, signal, maxBuffer: 8 * 1024 * 1024})).stdout;
    },
  });
  try {
    await git(origin, 'init', '-q', '-b', 'main');
    await writeFile(path.join(origin, 'body.txt'), 'base\n');
    await git(origin, 'add', 'body.txt');
    await git(origin, 'commit', '-q', '-m', 'Base');
    await git(origin, 'checkout', '-q', '-b', 'feature/header');
    await writeFile(path.join(origin, 'body.txt'), 'selected PR head\n');
    await git(origin, 'commit', '-q', '-am', 'Feature');
    const head = await git(origin, 'rev-parse', 'HEAD');
    await git(origin, 'update-ref', 'refs/pull/14/head', head);
    await git(origin, 'checkout', '-q', 'main');

    const plan = await cloner.inspect(4, 'https://github.com/owner/repository/pull/14');
    assert.equal(plan.target.commit, head);
    assert.equal(plan.remote, remote);
    assert.throws(() => cloner.start(5, plan.id), /refresh this clone plan/);
    const running = new Promise(resolve => { entered = resolve; });
    blockClone = true;
    const stopped = cloner.start(4, plan.id);
    assert.equal(cloner.start(4, plan.id), stopped, 'repeated clicks join a clone');
    await running;
    assert.deepEqual(cloner.cancel(4, plan.id), {cancelled: true});
    assert.deepEqual(await stopped, {phase: 'cancelled'});
    assert.deepEqual(await readdir(path.dirname(plan.destination)), []);
    assert.equal(records.size, 0);

    blockClone = false;
    failClone = true;
    await assert.rejects(cloner.start(4, plan.id), /fixture clone failure/);
    assert.deepEqual(await readdir(path.dirname(plan.destination)), []);
    failClone = false;
    assert.deepEqual(await cloner.start(4, plan.id), {phase: 'complete', projectId: plan.projectId});
    assert.deepEqual(await cloner.start(4, plan.id), {phase: 'complete', projectId: plan.projectId});
    assert.equal(await git(plan.destination, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(plan.destination, 'branch', '--show-current'), 'pr-14');
    assert.equal(await readFile(path.join(plan.destination, 'body.txt'), 'utf8'), 'selected PR head\n');
    assert.equal(records.size, 1);
    const branch = await cloner.inspect(4, 'https://github.com/owner/repository/blob/feature/header/body.txt');
    assert.equal(branch.target.file, 'body.txt');
    assert.equal(branch.target.name, 'feature/header');
    assert.deepEqual(await cloner.start(4, branch.id), {phase: 'complete', projectId: branch.projectId});
    assert.equal(await git(branch.destination, 'branch', '--show-current'), 'feature/header');
    assert.equal(await git(branch.destination, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature/header');

    const collision = await cloner.inspect(4, 'https://github.com/owner/repository');
    await mkdir(collision.destination);
    await writeFile(path.join(collision.destination, 'existing'), 'preserve me');
    await assert.rejects(cloner.start(4, collision.id), /destination is already in use/);
    assert.equal(await readFile(path.join(collision.destination, 'existing'), 'utf8'), 'preserve me');

  } finally {
    await rm(fixture, {recursive: true, force: true});
  }
});
