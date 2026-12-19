import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {git, setLoginPath} from './namespaces/code-git.mjs';
import {detectBranchStack, mergeStack, rebaseStack} from './namespaces/code-pr-stack.mjs';
import {isAiCoAuthorEmail, stripAiCoAuthoredByTrailers} from './namespaces/code-pull-requests.mjs';
import {create as createCode} from './namespaces/code.mjs';

const runGit = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alex Dev',
      GIT_AUTHOR_EMAIL: 'alex@example.com',
      GIT_COMMITTER_NAME: 'Alex Dev',
      GIT_COMMITTER_EMAIL: 'alex@example.com',
    },
  });

const refuse = (code, message) => Object.assign(new Error(message), {code});

function setupStackedRepo(base) {
  const root = path.join(base, 'repo');
  mkdirSync(root, {recursive: true});
  runGit(root, 'init', '-b', 'main');
  writeFileSync(path.join(root, 'base.txt'), 'v1\n');
  runGit(root, 'add', '.');
  runGit(root, 'commit', '-m', 'Initial main');

  // Layer 1: feat/part-1 based on main
  runGit(root, 'checkout', '-b', 'feat/part-1');
  runGit(root, 'config', 'branch.feat/part-1.auxBase', 'main');
  writeFileSync(path.join(root, 'part1.txt'), 'layer 1\n');
  runGit(root, 'add', '.');
  runGit(
    root,
    'commit',
    '-m',
    'Add part 1\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nCo-Authored-By: Jordan Human <jordan@company.com>',
  );

  // Layer 2: feat/part-2 based on feat/part-1
  runGit(root, 'checkout', '-b', 'feat/part-2');
  runGit(root, 'config', 'branch.feat/part-2.auxBase', 'feat/part-1');
  writeFileSync(path.join(root, 'part2.txt'), 'layer 2\n');
  runGit(root, 'add', '.');
  runGit(
    root,
    'commit',
    '-m',
    'Add part 2\n\nCo-Authored-By: Codex <noreply@openai.com>\nCo-Authored-By: Claude Monet <claude.monet@studio.org>',
  );

  return root;
}

test('stripAiCoAuthoredByTrailers removes exact AI co-authors and preserves all human co-authors', () => {
  assert.equal(isAiCoAuthorEmail('noreply@anthropic.com'), true);
  assert.equal(isAiCoAuthorEmail('claude@anthropic.com'), true);
  assert.equal(isAiCoAuthorEmail('copilot@github.com'), true);
  assert.equal(isAiCoAuthorEmail('198982749+copilot[bot]@users.noreply.github.com'), true);
  assert.equal(isAiCoAuthorEmail('cursoragent@cursor.com'), true);
  assert.equal(isAiCoAuthorEmail('claude.monet@studio.org'), false, 'human named Claude is preserved');
  assert.equal(isAiCoAuthorEmail('12345+alice@users.noreply.github.com'), false, 'human GitHub noreply is preserved');

  const raw = [
    'Implement stacked rebase',
    '',
    'Clean bottom-up restacking.',
    '',
    'Co-Authored-By: Claude Opus <noreply@anthropic.com>',
    'Co-Authored-By: Jordan Human <jordan@company.com>',
    'Co-Authored-By: GitHub Copilot <copilot@github.com>',
    'Co-Authored-By: Claude Monet <claude.monet@studio.org>',
  ].join('\n');

  const result = stripAiCoAuthoredByTrailers(raw);
  assert.equal(result.stripped.length, 2);
  assert.equal(result.kept.length, 2);
  assert.match(result.message, /Jordan Human <jordan@company\.com>/);
  assert.match(result.message, /Claude Monet <claude\.monet@studio\.org>/);
  assert.doesNotMatch(result.message, /anthropic\.com|copilot@github\.com/);
});

test('detectBranchStack distinguishes unstacked branches from stacked chains', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-stack-detect-'));
  try {
    const root = setupStackedRepo(base);

    // Unstacked single branch off main
    runGit(root, 'checkout', 'main');
    runGit(root, 'checkout', '-b', 'solo');
    runGit(root, 'config', 'branch.solo.auxBase', 'main');
    const soloStack = await detectBranchStack({root, branch: 'solo', git});
    assert.equal(soloStack.stacked, false);

    // Trunk itself is not stacked
    const mainStack = await detectBranchStack({root, branch: 'main', git});
    assert.equal(mainStack.stacked, false);

    // Stacked branch shows both layers bottom-up
    const stack = await detectBranchStack({root, branch: 'feat/part-2', git});
    assert.equal(stack.stacked, true);
    assert.equal(stack.rootBase, 'main');
    assert.deepEqual(
      stack.layers.map(l => [l.branch, l.base, l.isCurrent]),
      [
        ['feat/part-1', 'main', false],
        ['feat/part-2', 'feat/part-1', true],
      ],
    );
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('rebaseStack restacks child branches cleanly and aborts cleanly with conflict file list on conflict', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-stack-rebase-'));
  try {
    const root = setupStackedRepo(base);

    // Advance main with a non-conflicting commit -> clean restack
    runGit(root, 'checkout', 'main');
    writeFileSync(path.join(root, 'upstream.txt'), 'from main\n');
    runGit(root, 'add', '.');
    runGit(root, 'commit', '-m', 'Advance main');

    runGit(root, 'checkout', 'feat/part-2');
    const stack = await detectBranchStack({root, branch: 'feat/part-2', git});
    const rebased = await rebaseStack({root, layers: stack.layers, rootBase: stack.rootBase, git, refuse});
    assert.equal(rebased.ok, true);
    assert.deepEqual(rebased.rebased.map(r => r.branch), ['feat/part-1', 'feat/part-2']);
    assert.equal(readFileSync(path.join(root, 'upstream.txt'), 'utf8'), 'from main\n');

    // Now create a conflict on part1.txt on main -> rebaseStack reports conflict & cleanly aborts
    runGit(root, 'checkout', 'main');
    writeFileSync(path.join(root, 'part1.txt'), 'conflicting main content\n');
    runGit(root, 'add', '.');
    runGit(root, 'commit', '-m', 'Conflict part1 on main');

    runGit(root, 'checkout', 'feat/part-2');
    const stack2 = await detectBranchStack({root, branch: 'feat/part-2', git});
    const conflicted = await rebaseStack({root, layers: stack2.layers, rootBase: stack2.rootBase, git, refuse});
    assert.equal(conflicted.ok, false);
    assert.equal(conflicted.conflict?.branch, 'feat/part-1');
    assert.deepEqual(conflicted.conflict?.files, ['part1.txt']);
    assert.equal(runGit(root, 'status', '--porcelain').trim(), '', 'repo stays clean after aborted rebase');
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('mergeStack merges bottom-up, retargets children, and strips AI Co-Authored-By while preserving humans', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-stack-merge-'));
  try {
    const root = setupStackedRepo(base);
    const stack = await detectBranchStack({root, branch: 'feat/part-2', git});

    const outcome = await mergeStack({
      root,
      layers: stack.layers,
      rootBase: stack.rootBase,
      method: 'squash',
      stripAiTrailers: true,
      git,
      refuse,
    });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.merged.map(m => m.branch), ['feat/part-1', 'feat/part-2']);
    assert.equal(outcome.merged[0].strippedAiTrailers, 1);
    assert.equal(outcome.merged[1].strippedAiTrailers, 1);

    const logText = runGit(root, 'log', 'main', '-n', '2', '--format=%B---');
    assert.match(logText, /Jordan Human <jordan@company\.com>/);
    assert.match(logText, /Claude Monet <claude\.monet@studio\.org>/);
    assert.doesNotMatch(logText, /anthropic\.com|openai\.com/);
    assert.equal(runGit(root, 'config', '--get', 'branch.feat/part-2.auxBase').trim(), 'main', 'child retargeted to rootBase');
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('code.subject returns null when unlinked and returns linked Issue or PR chip metadata when linked', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-subject-'));
  const root = setupStackedRepo(base);
  try {
    const chats = new Map([
      ['c-unlinked', {id: 'c-unlinked', title: 'Plain', cwd: root, permissionMode: 'full-access', toolState: {}}],
      [
        'c-issue',
        {
          id: 'c-issue',
          title: 'Issue thread',
          cwd: root,
          permissionMode: 'full-access',
          toolState: {
            code: {
              issues: [{number: 88, title: 'Fix dark mode contrast', url: 'https://github.com/o/r/issues/88', repo: 'o/r'}],
            },
          },
        },
      ],
    ]);
    const services = {
      SessionStore: {get: (_a, id) => chats.get(id), update: () => {}, listFull: () => [...chats.values()]},
      ProjectStore: {get: () => undefined, list: () => []},
      GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null},
      EventBus: {on: () => {}, emit: () => Promise.resolve()},
      settings: () => ({get: () => undefined, setAsync: async () => {}}),
      mergePermissionConfig: (_a, b) => b,
      permissionForMode: () => ({}),
      getSessionTaskDir: chat => path.join(base, 'task', 'sessions', chat.id),
      getAccountRoot: () => path.join(base, 'task'),
    };
    const chain = () => ({input() { return chain(); }, use() { return chain(); }, query(fn) { return {kind: 'query', fn}; }, mutation(fn) { return {kind: 'mutation', fn}; }});
    const router = createCode({accountProcedure: chain(), code: services, logger: {warn() {}, info() {}}});

    const unlinked = await router.subject.fn({ctx: {accountId: 1}, input: {sessionId: 'c-unlinked'}});
    assert.equal(unlinked.subject, null);

    const linkedIssue = await router.subject.fn({ctx: {accountId: 1}, input: {sessionId: 'c-issue'}});
    assert.deepEqual(linkedIssue.subject, {
      kind: 'issue',
      number: 88,
      title: 'Fix dark mode contrast',
      url: 'https://github.com/o/r/issues/88',
      state: 'open',
    });

    // Status exposes stack ONLY when stacked
    const status = await router.status.fn({ctx: {accountId: 1}, input: {sessionId: 'c-issue'}});
    assert.equal(status.stack?.stacked, true);
    assert.equal(status.subject?.number, 88);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('single-PR merge requests commits and strips AI Co-Authored-By trailers found only in commits', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-single-pr-strip-'));
  try {
    const root = path.join(base, 'repo');
    const bin = path.join(base, 'bin');
    const logFile = path.join(base, 'gh.log');
    mkdirSync(root, {recursive: true});
    mkdirSync(bin, {recursive: true});
    runGit(root, 'init', '-b', 'main');
    runGit(root, 'remote', 'add', 'origin', 'git@github.com:o/r.git');
    writeFileSync(path.join(root, 'a.txt'), 'init\n');
    runGit(root, 'add', '.');
    runGit(root, 'commit', '-m', 'init');
    runGit(root, 'checkout', '-b', 'feat/commit-trailers');
    const sha = 'c'.repeat(40);

    const prJson = JSON.stringify({
      number: 19,
      title: 'Ship feature',
      url: 'https://github.com/o/r/pull/19',
      state: 'OPEN',
      body: '',
      headRefName: 'feat/commit-trailers',
      baseRefName: 'main',
      headRefOid: sha,
      statusCheckRollup: [],
      comments: [],
      reviews: [],
      commits: [
        {
          messageHeadline: 'Implement feature',
          messageBody: 'Details here\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nCo-Authored-By: Maya Human <maya@company.com>',
        },
      ],
    });
    const prJsonFile = path.join(base, 'pr.json');
    writeFileSync(prJsonFile, prJson);

    writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
case "$1 $2" in
  "--version "*) echo "gh version 2.60.0";;
  "api --method") echo '[[{"number":19,"state":"open","head":{"ref":"feat/commit-trailers","repo":{"full_name":"o/r"}},"base":{"ref":"main","repo":{"full_name":"o/r"}}}]]';;
  "pr view") cat ${JSON.stringify(prJsonFile)};;
  "api graphql") echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}}';;
  "repo view") echo '{"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":false}';;
  "pr merge") ;;
  *) exit 1;;
esac
`,
    );
    chmodSync(path.join(bin, 'gh'), 0o755);

    const chat = {id: 'c-merge', title: 'Merge', cwd: root, permissionMode: 'full-access', toolState: {}};
    const services = {
      SessionStore: {get: (_a, id) => (id === chat.id ? chat : undefined), update: () => {}, listFull: () => [chat]},
      ProjectStore: {get: () => undefined, list: () => []},
      GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null},
      EventBus: {on: () => {}, emit: () => Promise.resolve()},
      settings: () => ({get: () => undefined, setAsync: async () => {}}),
      mergePermissionConfig: (_a, b) => b,
      permissionForMode: () => ({}),
      getSessionTaskDir: c => path.join(base, 'task', 'sessions', c.id),
      getAccountRoot: () => path.join(base, 'task'),
    };
    const chain = () => ({input() { return chain(); }, use() { return chain(); }, query(fn) { return {kind: 'query', fn}; }, mutation(fn) { return {kind: 'mutation', fn}; }});
    // The fake gh is on the login PATH, which the daemon gives code-git as it starts (launch.ts `usePrograms`).
    setLoginPath(async () => `${bin}:${process.env.PATH}`);
    try {
      createCode({accountProcedure: chain(), code: services, logger: {warn() {}, info() {}}});
      const {pullRequest} = globalThis.__auxCode.agent;
      const ask = async () => {};
      await pullRequest(1, chat.id, {action: 'read', number: 19}, ask);
      await pullRequest(1, chat.id, {action: 'merge', number: 19}, ask);
    } finally {
      setLoginPath(null);
    }

    const calls = readFileSync(logFile, 'utf8');
    assert.match(calls, /pr view 19 --json .*commits/);
    const mergeIdx = calls.indexOf('pr merge 19');
    assert.ok(mergeIdx >= 0, 'expected gh pr merge invocation');
    const mergeSlice = calls.slice(mergeIdx);
    assert.match(mergeSlice, /--subject Ship feature \(#19\)/);
    assert.match(mergeSlice, /Co-Authored-By: Maya Human <maya@company\.com>/);
    assert.doesNotMatch(mergeSlice, /noreply@anthropic\.com/);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('emitPrEvents suppresses stale merged PR polls after switching branches on the same root', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aux-pr-stale-branch-'));
  try {
    const root = path.join(base, 'repo');
    const bin = path.join(base, 'bin');
    const gateFile = path.join(base, 'release-gate');
    mkdirSync(root, {recursive: true});
    mkdirSync(bin, {recursive: true});
    runGit(root, 'init', '-b', 'main');
    runGit(root, 'remote', 'add', 'origin', 'git@github.com:o/r.git');
    writeFileSync(path.join(root, 'a.txt'), 'init\n');
    runGit(root, 'add', '.');
    runGit(root, 'commit', '-m', 'init');
    runGit(root, 'checkout', '-b', 'feat/old-branch');

    // Fake `gh` waits until gateFile exists before answering that feat/old-branch is MERGED.
    writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh
case "$1" in
  --version) echo "gh version 2.60.0";;
  api)
    i=0
    while [ ! -f ${JSON.stringify(gateFile)} ] && [ "$i" -lt 40 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    echo '{"data":{"b0":{"nodes":[{"number":42,"title":"Old PR","state":"MERGED","isDraft":false,"url":"https://github.com/o/r/pull/42","headRefName":"feat/old-branch","baseRefName":"main","headRepository":{"nameWithOwner":"o/r"},"reviewDecision":"APPROVED","reviewThreads":{"nodes":[]},"commits":{"nodes":[{"commit":{"statusCheckRollup":null}}]}}]}}}'
    ;;
  *) exit 1;;
esac
`,
    );
    chmodSync(path.join(bin, 'gh'), 0o755);

    const emitted = [];
    const chat = {id: 'c-branch', title: 'Branch chat', cwd: root, permissionMode: 'full-access', toolState: {}};
    const services = {
      SessionStore: {get: (_a, id) => (id === chat.id ? chat : undefined), update: () => {}, listFull: () => [chat]},
      ProjectStore: {get: () => undefined, list: () => []},
      GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null},
      EventBus: {on: () => {}, emit: (event, payload) => { emitted.push({event, payload}); return Promise.resolve(); }},
      settings: () => ({get: () => undefined, setAsync: async () => {}}),
      mergePermissionConfig: (_a, b) => b,
      permissionForMode: () => ({}),
      getSessionTaskDir: c => path.join(base, 'task', 'sessions', c.id),
      getAccountRoot: () => path.join(base, 'task'),
    };
    const chain = () => ({input() { return chain(); }, use() { return chain(); }, query(fn) { return {kind: 'query', fn}; }, mutation(fn) { return {kind: 'mutation', fn}; }});
    setLoginPath(async () => `${bin}:${process.env.PATH}`);
    try {
      const router = createCode({accountProcedure: chain(), code: services, logger: {warn() {}, info() {}}});
      // Kick off PR poll for feat/old-branch (slow gh call is now in flight).
      await router.status.fn({ctx: {accountId: 1}, input: {sessionId: chat.id}});
      await new Promise(resolve => setTimeout(resolve, 60));

      // User switches root to a completely different branch BEFORE the stale PR poll resolves.
      runGit(root, 'checkout', '-b', 'feat/new-branch');
      await router.status.fn({ctx: {accountId: 1}, input: {sessionId: chat.id}});

      // Now release the stale feat/old-branch MERGED response.
      writeFileSync(gateFile, 'go');
      await new Promise(resolve => setTimeout(resolve, 250));

      const stalePrEvents = emitted.filter(e => e.event === 'code:pr-event' && e.payload?.number === 42);
      assert.equal(stalePrEvents.length, 0, 'stale merged PR poll must not emit code:pr-event after switching branches');
    } finally {
      setLoginPath(null);
    }
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});
