import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {buildHunkPatch, createGitActions} from '../../../vendor/aux-daemon/namespaces/code-git-actions.mjs';
import {createAgentCode} from '../../../vendor/aux-daemon/namespaces/code-agent.mjs';
import {EMPTY_TREE, baseOf, baseRef, compareUrl, git, ok, run} from '../../../vendor/aux-daemon/namespaces/code-git.mjs';
import {snapshotTree} from '../../../vendor/aux-daemon/namespaces/code-checkpoints.mjs';
import {startTestDaemon} from './helpers.mjs';

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-code-rpcs-')));
after(() => rmSync(tmp, {recursive: true, force: true}));

function initRepo(name) {
  const dir = path.join(tmp, name);
  mkdirSync(dir, {recursive: true});
  execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: dir});
  execFileSync('git', ['config', 'user.email', 'test@aux.local'], {cwd: dir});
  execFileSync('git', ['config', 'user.name', 'Aux Test'], {cwd: dir});
  return dir;
}

const refuse = (code, message) => Object.assign(new Error(message), {code});

test('hunk/line staging, stagedFiles, commitPreview.stagedFiles, and scope:{staged:true} partial commits work cleanly', async () => {
  const repo = initRepo('hunk-stage');
  const file = path.join(repo, 'app.txt');
  const lines = Array.from({length: 25}, (_, i) => `line ${i + 1}`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  execFileSync('git', ['add', 'app.txt'], {cwd: repo});
  execFileSync('git', ['commit', '-q', '-m', 'init'], {cwd: repo});

  // Make two well-separated hunks (lines 2 and 22)
  const modified = [...lines];
  modified[1] = 'line 2 changed A';
  modified[21] = 'line 22 changed B';
  writeFileSync(file, `${modified.join('\n')}\n`);

  const actions = createGitActions({
    services: {SessionStore: {get: () => null, update() {}}},
    logger: {warn() {}},
    refuse,
    git,
    ok,
    run,
    snapshotTree,
    baseRef,
    baseOf,
    hasGh: async () => false,
    setPr() {},
    compareUrl,
    EMPTY_TREE,
    references: async () => [],
    github: {accountOf: () => null},
    hosts: null,
  });

  // Stage ONLY hunk 0
  const staged0 = await actions.stageHunk(repo, {path: 'app.txt', action: 'stage', hunkIndex: 0});
  assert.equal(staged0.ok, true);
  assert.equal(staged0.staged, true);
  assert.deepEqual(staged0.stagedFiles, ['app.txt']);

  const preview = await actions.commitPreview(repo);
  assert.deepEqual(preview.stagedFiles, ['app.txt']);

  const status = await actions.stagedFilesOf(repo);
  assert.equal(status.files.length, 1);
  assert.equal(status.files[0].staged, true);
  assert.equal(status.files[0].unstaged, true);

  // Commit ONLY the staged hunk using scope: {staged: true}
  const sha = await actions.doCommit(repo, 'commit hunk 0 only', {staged: true}, preview.revision);
  assert.match(sha, /^[0-9a-f]{40}$/);

  // HEAD has hunk 0, NOT hunk 1; working tree still has hunk 1 unstaged!
  const committed = execFileSync('git', ['show', 'HEAD:app.txt'], {cwd: repo, encoding: 'utf8'});
  assert.ok(committed.includes('line 2 changed A'));
  assert.ok(!committed.includes('line 22 changed B'));
  const remainingDiff = execFileSync('git', ['diff', 'app.txt'], {cwd: repo, encoding: 'utf8'});
  assert.ok(remainingDiff.includes('line 22 changed B'));

  // Line-range staging + unstaging
  const stagedLine = await actions.stageHunk(repo, {path: 'app.txt', action: 'stage', lineRange: {start: 21, end: 23}});
  assert.equal(stagedLine.staged, true);
  const unstaged = await actions.stageHunk(repo, {path: 'app.txt', action: 'unstage', hunkIndex: 0});
  assert.equal(unstaged.staged, false);
  assert.deepEqual(unstaged.stagedFiles, []);
});

test('conflictsOf, contextDiff, and contextCommits return exact structured payloads', async () => {
  const repo = initRepo('conflicts-context');
  writeFileSync(path.join(repo, 'shared.txt'), 'base line\n');
  execFileSync('git', ['add', 'shared.txt'], {cwd: repo});
  execFileSync('git', ['commit', '-q', '-m', 'base commit'], {cwd: repo});

  execFileSync('git', ['checkout', '-q', '-b', 'feature'], {cwd: repo});
  writeFileSync(path.join(repo, 'shared.txt'), 'feature version\n');
  execFileSync('git', ['commit', '-qam', 'feature change'], {cwd: repo});

  execFileSync('git', ['checkout', '-q', 'main'], {cwd: repo});
  writeFileSync(path.join(repo, 'shared.txt'), 'main version\n');
  execFileSync('git', ['commit', '-qam', 'main change'], {cwd: repo});

  const actions = createGitActions({
    services: {SessionStore: {get: () => null, update() {}}},
    logger: {warn() {}},
    refuse,
    git,
    ok,
    run,
    snapshotTree,
    baseRef,
    baseOf,
    hasGh: async () => false,
    setPr() {},
    compareUrl,
    EMPTY_TREE,
    references: async () => [],
    github: {accountOf: () => null},
    hosts: null,
  });

  // contextCommits list + query + detail
  const commitsRes = await actions.contextCommits(repo, {limit: 10});
  assert.equal(commitsRes.branch, 'main');
  assert.equal(commitsRes.commits.length, 2);
  const detailRes = await actions.contextCommits(repo, {sha: commitsRes.commits[0].sha});
  assert.match(detailRes.detail.message, /main change/);
  assert.match(detailRes.detail.diff, /\+main version/);

  // contextDiff unstaged vs staged
  writeFileSync(path.join(repo, 'extra.txt'), 'hello\n');
  const allDiff = await actions.contextDiff(repo, {scope: 'all'});
  assert.ok(allDiff.files.some(f => f.path === 'extra.txt' && f.additions === 1));
  execFileSync('rm', ['-f', 'extra.txt'], {cwd: repo});

  // Create real merge conflict
  let conflicted = false;
  try {
    execFileSync('git', ['merge', 'feature'], {cwd: repo, stdio: 'pipe'});
  } catch {
    conflicted = true;
  }
  assert.equal(conflicted, true);

  const conflictReport = await actions.conflictsOf(repo);
  assert.equal(conflictReport.hasConflicts, true);
  assert.equal(conflictReport.operation, 'merge');
  assert.equal(conflictReport.files.length, 1);
  assert.equal(conflictReport.files[0].path, 'shared.txt');
  assert.equal(conflictReport.files[0].conflictMarkers, 1);
  assert.match(conflictReport.files[0].preview, /<<<<<<< HEAD/);
  assert.match(conflictReport.prompt, /shared\.txt/);
});

test('prChecks and prCheckLog parse statusCheckRollup, Actions run/job IDs, and failing job logs', async () => {
  const repo = initRepo('pr-checks');
  writeFileSync(path.join(repo, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], {cwd: repo});
  execFileSync('git', ['commit', '-q', '-m', 'init'], {cwd: repo});

  const agent = createAgentCode({
    services: {SessionStore: {get: () => ({id: 's1', cwd: repo, toolState: {}}), update() {}}},
    run,
    git,
    refuse,
    key: (a, s) => `${a}:${s}`,
    notify() {},
    repo: {setPr() {}},
    repoOf: async () => ({session: {id: 's1', cwd: repo, toolState: {}}, root: repo}),
    watches: new Map(),
    startWatch: async () => false,
    unwatch() {},
    baseOf: async () => 'main',
    commitPreview: async () => ({}),
    commitSelection: () => [],
    doCommit: async () => '',
    doPush: async () => true,
    doPullRequest: async () => ({}),
    github: {
      accountOf: () => null,
      environment: async () => ({}),
      command: async (_root, _env, _target, args) => {
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              number: 42,
              title: 'Add the launch',
              url: 'https://github.com/org/repo/pull/42',
              headRefOid: 'a'.repeat(40),
              statusCheckRollup: [
                {name: 'ci / test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/org/repo/actions/runs/987654/job/123456', isRequired: true},
                {name: 'vercel', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://vercel.com/deploy/abc'},
              ],
            }),
          };
        }
        if (args[0] === 'run' && args[1] === 'view') {
          return {
            code: 0,
            stderr: '',
            stdout: [
              'ci / test\tRun tests\t2026-12-14T10:00:00Z running suite',
              'ci / test\tRun tests\t2026-12-14T10:00:01Z ##[error]AssertionError: expected 1 to equal 2',
            ].join('\n'),
          };
        }
        return {code: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}`};
      },
    },
  });

  const checks = await agent.prChecks(0, 's1', {number: 42});
  assert.equal(checks.number, 42);
  assert.equal(checks.state, 'failing');
  assert.equal(checks.checks.length, 2);
  assert.deepEqual(checks.checks[0], {
    name: 'ci / test',
    status: 'failure',
    url: 'https://github.com/org/repo/actions/runs/987654/job/123456',
    required: true,
    runId: '987654',
    jobId: '123456',
    isActions: true,
    hasLog: true,
  });
  assert.equal(checks.checks[1].isActions, false);
  assert.equal(checks.checks[1].hasLog, false);

  const logRes = await agent.prCheckLog(0, 's1', {number: 42, check: 'ci / test'});
  assert.equal(logRes.number, 42);
  assert.equal(logRes.check, 'ci / test');
  assert.match(logRes.log, /AssertionError: expected 1 to equal 2/);
});

test('code.ts exposes contextConsole, contextNetwork, ingestPreviewErrors, previewErrors, clearPreviewErrors and emits session:preview-errors', async () => {
  const server = await startTestDaemon();
  try {
    const repo = initRepo('daemon-rpc-repo');
    writeFileSync(path.join(repo, 'index.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'index.ts'], {cwd: repo});
    execFileSync('git', ['commit', '-q', '-m', 'init'], {cwd: repo});

    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const created = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [repo]}});
    const sessionId = created.id;
    assert.ok(sessionId, `expected session id, got ${JSON.stringify(created)}`);

    const events = [];
    const off = server.running.daemon.bus.on('session:preview-errors', event => events.push(event));

    try {
      const consoleRes = await caller.code.contextConsole({accountId: 0, sessionId});
      assert.equal(consoleRes.available, false);
      assert.deepEqual(consoleRes.entries, []);

      const networkRes = await caller.code.contextNetwork({accountId: 0, sessionId});
      assert.equal(networkRes.available, false);
      assert.deepEqual(networkRes.entries, []);

      const ingested = await caller.code.ingestPreviewErrors({
        accountId: 0,
        sessionId,
        url: 'http://localhost:3000/dashboard',
        consoleErrors: [{type: 'error', source: 'exception', text: 'ReferenceError: foo is not defined', line: 12}],
        failedRequests: [{method: 'GET', url: 'http://localhost:3000/api/stats', status: 500, ms: 44}],
      });
      assert.equal(ingested.totalCount, 2);
      assert.ok(ingested.latestSeq >= 2);
      assert.equal(events.length, 1);
      assert.equal(events[0].data.sessionId, sessionId);
      assert.equal(events[0].data.totalCount, 2);

      const errs = await caller.code.previewErrors({accountId: 0, sessionId});
      assert.equal(errs.available, true);
      assert.equal(errs.url, 'http://localhost:3000/dashboard');
      assert.equal(errs.consoleErrors.length, 1);
      assert.equal(errs.failedRequests.length, 1);
      assert.equal(errs.totalCount, 2);

      const cleared = await caller.code.clearPreviewErrors({accountId: 0, sessionId});
      assert.equal(cleared.cleared, true);
      const afterClear = await caller.code.previewErrors({accountId: 0, sessionId});
      assert.equal(afterClear.totalCount, 0);

      // Verify git RPCs through tRPC end-to-end too
      const diffRes = await caller.code.contextDiff({accountId: 0, sessionId, scope: 'all'});
      assert.equal(diffRes.scope, 'all');
      const commitsRes = await caller.code.contextCommits({accountId: 0, sessionId, limit: 5});
      assert.equal(commitsRes.commits.length, 1);
      const conflictRes = await caller.code.conflicts({accountId: 0, sessionId});
      assert.equal(conflictRes.hasConflicts, false);
    } finally {
      off();
    }
  } finally {
    await server.close();
  }
});

test('buildHunkPatch handles pure line-range patch slicing cleanly', () => {
  const sample = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,4 @@',
    ' keep1',
    '+addA',
    '+addB',
    ' keep2',
  ].join('\n');
  const onlyFirst = buildHunkPatch(sample, {lineRange: {start: 2, end: 2}});
  assert.ok(onlyFirst.includes('+addA'));
  assert.ok(!onlyFirst.includes('+addB'));
  assert.match(onlyFirst, /@@ -1,2 \+1,3 @@/);
});
