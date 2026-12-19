// Verification & micro-benchmark suite for Deliverable 1:
// - Cached ref-counted LRU read-only `repositoryView` dirs
// - Persistent per-scope checkpoint scratch index (<commonDir>/aux-checkpoint-indexes/, fingerprint, check-ignore, nested .git, LRU/TTL)
// - Cached `snapshotTree(root)` by (root, status.fingerprint) + watcher invalidation
// - Single-spawn `changedFiles`, 2-spawn `fileDiff` via `git cat-file --batch`, batched `update-ref --stdin -z`, periodic ref pruning
// - Non-blocking `startTurnCheckpoint` / `awaitTurnCheckpoint` TTFT overlap
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import test, {after} from 'node:test';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-git-perf-')));
after(() => rmSync(scratch, {recursive: true, force: true}));

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const plain = (cwd, ...args) => execFileSync('git', args, {cwd, env: {...process.env, ...IDENTITY}, stdio: ['ignore', 'pipe', 'ignore']}).toString();

const {
  clearRepositoryViews,
  ok,
  onRunFinished,
  repositoryView,
} = await import('./namespaces/code-git.mjs');
const {
  batchReadBlobs,
  batchUpdateRefs,
  changedFiles,
  checkpoint,
  createTurns,
  invalidateSnapshot,
  listCheckpoints,
  snapshotTree,
} = await import('./namespaces/code-checkpoints.mjs');
const {createRepositoryStatus} = await import('./namespaces/code-status.mjs');
const {create: createCodeNamespace} = await import('./namespaces/code.mjs');

function makeRepo(name, fileCount = 10) {
  const root = path.join(scratch, name);
  mkdirSync(root, {recursive: true});
  plain(root, 'init', '-q', '-b', 'main');
  for (let i = 0; i < fileCount; i++) {
    const dir = path.join(root, `pkg-${Math.floor(i / 25)}`);
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, `file-${i}.txt`), `initial content ${i}\nline two ${i}\n`);
  }
  plain(root, 'add', '-A');
  plain(root, 'commit', '-q', '-m', 'init');
  return root;
}

function countGitSpawns() {
  const runs = [];
  const stop = onRunFinished(command => { if (command === 'git') runs.push(command); });
  return {
    get count() { return runs.length; },
    reset() { runs.length = 0; },
    stop,
  };
}

test('repositoryView caches materialized dirs per (commonDir, stamp), defers eviction while held, and cleans up on clearRepositoryViews', async () => {
  const root = makeRepo('view-cache', 4);
  clearRepositoryViews();
  // Let the 1ms racy-index window settle after makeRepo writes .git/config and initial commit.
  await new Promise(resolve => setTimeout(resolve, 15));
  const v1 = await repositoryView(root);
  const dir1 = v1.env.GIT_COMMON_DIR;
  assert.equal(v1.cached, true);
  v1.close();
  assert.ok(existsSync(dir1), 'cached view stays materialized after close');

  const v2 = await repositoryView(root);
  assert.equal(v2.env.GIT_COMMON_DIR, dir1, 'second call reuses the exact cached directory');

  // Hold v2 open while changing repo config (moving stamp); after the 1ms racy-index window settles,
  // the replacement is cached and the stale view stays alive only until v2 closes.
  plain(root, 'config', 'aux.cachetest', 'v2');
  await new Promise(resolve => setTimeout(resolve, 15));
  const v3 = await repositoryView(root);
  const dir3 = v3.env.GIT_COMMON_DIR;
  assert.notEqual(dir3, dir1, 'stamp change materializes a fresh view');
  assert.equal(v3.cached, true);
  assert.ok(existsSync(dir1), 'stale view stays alive while ref-counted by v2');
  v2.close();
  assert.ok(!existsSync(dir1), 'stale view is deleted as soon as its last ref closes');
  v3.close();
  assert.ok(existsSync(dir3), 'fresh cached view remains available');

  // Uncached repo (include.path) deletes its view immediately on close.
  writeFileSync(path.join(root, '.git/extra.cfg'), '[aux]\n\tinc = 1\n');
  plain(root, 'config', 'include.path', 'extra.cfg');
  const uncached = await repositoryView(root);
  const uncachedDir = uncached.env.GIT_COMMON_DIR;
  assert.equal(uncached.cached, false);
  uncached.close();
  assert.ok(!existsSync(uncachedDir), 'uncached view is removed immediately on close');

  clearRepositoryViews();
  assert.ok(!existsSync(dir3), 'clearRepositoryViews removes remaining cached views');
});

test('persistent per-scope checkpoint scratch index reuses, strips newly ignored untracked files, isolates nested .git, and sweeps stale entries', async () => {
  const root = makeRepo('scratch-idx', 6);
  const commonDir = path.join(root, '.git');
  const indexDir = path.join(commonDir, 'aux-checkpoint-indexes');

  // Create untracked file + snapshot -> scratch index created under <commonDir>/aux-checkpoint-indexes/.
  writeFileSync(path.join(root, 'scratch.log'), 'temp log\n');
  const tree1 = await snapshotTree(root, {scope: 'chat-a', bypassCache: true});
  const list1 = (await ok(root, ['ls-tree', '-r', '--name-only', tree1])).trim().split('\n');
  assert.ok(list1.includes('scratch.log'), 'untracked file captured in tree1');
  const idxFiles = readdirSync(indexDir).filter(name => !name.endsWith('.meta.json') && !name.endsWith('.tmp'));
  assert.equal(idxFiles.length, 1, 'persistent scratch index persisted in commonDir');

  // Now ignore scratch.log -> persistent index must strip newly ignored untracked path via check-ignore!
  writeFileSync(path.join(root, '.gitignore'), '*.log\n');
  const tree2 = await snapshotTree(root, {scope: 'chat-a', bypassCache: true});
  const list2 = (await ok(root, ['ls-tree', '-r', '--name-only', tree2])).trim().split('\n');
  assert.ok(!list2.includes('scratch.log'), 'newly ignored untracked path stripped from persistent scratch index');
  assert.ok(list2.includes('.gitignore'));

  // Create a brand new untracked nested git repo -> must NOT index nested .git internals into outer tree.
  const nested = path.join(root, 'sub-new');
  mkdirSync(nested, {recursive: true});
  plain(nested, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(nested, 'inner.txt'), 'nested\n');
  plain(nested, 'add', '-A');
  plain(nested, 'commit', '-q', '-m', 'nested');
  const tree3 = await snapshotTree(root, {scope: 'chat-a', bypassCache: true});
  const entries3 = (await ok(root, ['ls-tree', '-r', tree3])).trim().split('\n');
  assert.ok(!entries3.some(line => line.includes('sub-new/.git') || line.endsWith('/.git')), 'nested .git directory never leaked into tree');
  assert.ok(entries3.some(line => line.startsWith('160000 commit ') && line.endsWith('\tsub-new')), 'untracked nested repo recorded safely as 160000 gitlink');

  // Seed 35 stale/extra scratch index files (including one 15 days old) and verify LRU max 32 + 14d sweep.
  const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  const expiredFile = path.join(indexDir, 'expired-entry-0000000000000000');
  writeFileSync(expiredFile, 'old');
  utimesSync(expiredFile, oldTime, oldTime);
  for (let i = 0; i < 34; i++) {
    const p = path.join(indexDir, `extra-${String(i).padStart(2, '0')}-0000000000000000`);
    writeFileSync(p, 'extra');
    const t = new Date(Date.now() - (40 - i) * 1000);
    utimesSync(p, t, t);
  }
  await snapshotTree(root, {scope: 'chat-b', bypassCache: true});
  // Background sweep runs right after snapshotTree finishes without adding latency to the critical path.
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && existsSync(expiredFile)) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!existsSync(expiredFile), '15-day idle scratch index was swept');
  const remaining = readdirSync(indexDir).filter(name => !name.endsWith('.meta.json') && !name.endsWith('.tmp'));
  assert.ok(remaining.length <= 32, `scratch index count (${remaining.length}) bounded to LRU max 32`);
});

test('snapshotTree caches by (root, fingerprint) with 0 git spawns on hit and invalidates on edit or watcher notice', async () => {
  const root = makeRepo('snap-cache', 8);
  const tracker = countGitSpawns();
  try {
    const dirty = ['pkg-0/file-0.txt'];
    // First snapshot initializes <commonDir>/aux-checkpoint-indexes/ (once per repo lifetime);
    // once that directory exists and settles past git's 1ms racy-index window, cache hits run 0 git spawns!
    const t1 = await snapshotTree(root, {scope: 'snap', fingerprint: 'fp-1', dirtyPaths: dirty});
    assert.ok(tracker.count > 0);
    await new Promise(resolve => setTimeout(resolve, 15));
    await repositoryView(root).then(v => v.close());
    tracker.reset();

    // Warm cache hit with same fingerprint and unchanged disk files -> 0 git spawns!
    const t2 = await snapshotTree(root, {scope: 'snap', fingerprint: 'fp-1', dirtyPaths: dirty});
    assert.equal(t2, t1);
    assert.equal(tracker.count, 0, 'warm snapshotTree cache hit ran 0 git spawns');

    // Disk edit with stale fingerprint still detected by stat verification, and the immediate next hit runs 0 spawns!
    writeFileSync(path.join(root, 'pkg-0/file-0.txt'), 'edited content!\n');
    const t3 = await snapshotTree(root, {scope: 'snap', fingerprint: 'fp-1', dirtyPaths: dirty});
    assert.notEqual(t3, t1, 'disk stat verification detects edited file even with same fingerprint');
    assert.ok(tracker.count > 0);
    tracker.reset();
    assert.equal(await snapshotTree(root, {scope: 'snap', fingerprint: 'fp-1', dirtyPaths: dirty}), t3);
    assert.equal(tracker.count, 0, 'immediate cache hit after incremental re-snapshot ran 0 git spawns');

    // Watcher invalidation forces fresh snapshot.
    tracker.reset();
    invalidateSnapshot(root);
    const t4 = await snapshotTree(root, {scope: 'snap', fingerprint: 'fp-1', dirtyPaths: dirty});
    assert.equal(t4, t3);
    assert.ok(tracker.count > 0, 'invalidateSnapshot forces re-snapshot');
  } finally {
    tracker.stop();
  }
});

test('changedFiles runs 1 git spawn (with renames & binary), batchReadBlobs runs 1 cat-file --batch, and batchUpdateRefs batches via --stdin -z', async () => {
  const root = makeRepo('single-spawn', 6);
  const base = plain(root, 'rev-parse', 'HEAD').trim();

  // Make a mix of changes: modify, delete, add, rename, binary.
  writeFileSync(path.join(root, 'pkg-0/file-0.txt'), 'modified line 1\nline two 0\nadded line 3\n');
  rmSync(path.join(root, 'pkg-0/file-1.txt'));
  writeFileSync(path.join(root, 'added.txt'), 'brand new\nsecond line\n');
  writeFileSync(path.join(root, 'pkg-0/renamed.txt'), readFileSync(path.join(root, 'pkg-0/file-2.txt')));
  rmSync(path.join(root, 'pkg-0/file-2.txt'));
  writeFileSync(path.join(root, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));

  const tree = await snapshotTree(root, {scope: 'diff-test'});
  const tracker = countGitSpawns();
  try {
    // 1. changedFiles must run in 1 git spawn!
    tracker.reset();
    const files = await changedFiles(root, base, tree);
    assert.equal(tracker.count, 1, `changedFiles should take 1 git spawn, got ${tracker.count}`);
    const byPath = new Map(files.map(f => [f.path, f]));
    assert.equal(byPath.get('pkg-0/file-0.txt')?.status, 'modified');
    assert.equal(byPath.get('pkg-0/file-0.txt')?.added, 2);
    assert.equal(byPath.get('pkg-0/file-0.txt')?.removed, 1);
    assert.equal(byPath.get('pkg-0/file-1.txt')?.status, 'deleted');
    assert.equal(byPath.get('added.txt')?.status, 'added');
    assert.equal(byPath.get('added.txt')?.added, 2);
    assert.equal(byPath.get('pkg-0/renamed.txt')?.status, 'renamed');
    assert.equal(byPath.get('pkg-0/renamed.txt')?.from, 'pkg-0/file-2.txt');
    assert.equal(byPath.get('img.bin')?.added, null);
    assert.equal(byPath.get('img.bin')?.removed, null);

    // 2. batchReadBlobs reads 6 specs (including missing & binary) in 1 git cat-file --batch spawn!
    tracker.reset();
    const blobs = await batchReadBlobs(root, [
      `${base}:pkg-0/file-0.txt`,
      `${tree}:pkg-0/file-0.txt`,
      `${base}:added.txt`,
      `${tree}:added.txt`,
      `${tree}:img.bin`,
      `${tree}:pkg-0/renamed.txt`,
    ]);
    assert.equal(tracker.count, 1, `batchReadBlobs should take 1 git spawn, got ${tracker.count}`);
    assert.equal(blobs[0].missing, false);
    assert.match(blobs[0].text, /initial content 0/);
    assert.match(blobs[1].text, /added line 3/);
    assert.equal(blobs[2].missing, true);
    assert.match(blobs[3].text, /brand new/);
    assert.equal(blobs[4].binary, true);
    assert.match(blobs[5].text, /initial content 2/);

    // 3. batchUpdateRefs creates + deletes multiple refs in 1 git update-ref --stdin -z spawn!
    tracker.reset();
    await batchUpdateRefs(root, [
      {type: 'update', ref: 'refs/aux/test-batch/a', oid: base},
      {type: 'update', ref: 'refs/aux/test-batch/b', oid: base},
      {type: 'update', ref: 'refs/aux/test-batch/c', oid: base},
    ]);
    assert.equal(tracker.count, 1, `batchUpdateRefs should take 1 git spawn, got ${tracker.count}`);
    assert.equal(plain(root, 'rev-parse', 'refs/aux/test-batch/b').trim(), base);
    tracker.reset();
    await batchUpdateRefs(root, [
      {type: 'delete', ref: 'refs/aux/test-batch/a'},
      {type: 'delete', ref: 'refs/aux/test-batch/b'},
      {type: 'delete', ref: 'refs/aux/test-batch/c'},
    ]);
    assert.equal(tracker.count, 1);
  } finally {
    tracker.stop();
  }
});

test('non-blocking startTurnCheckpoint / awaitTurnCheckpoint overlaps capture and deduplicates concurrent callers, and checkpoint pruning batches every Nth turn', async () => {
  const root = makeRepo('overlap-turns', 20);
  const sessions = new Map([['s1', {id: 's1', cwd: root, trigger: null}]]);
  const services = {
    SessionStore: {get: (_acc, id) => sessions.get(id) ?? null},
  };
  const key = (acc, id) => `${acc}:${id}`;
  const repo = createRepositoryStatus({services, logger: {warn() {}}, key, github: null});
  const turns = createTurns({
    services,
    logger: {warn() {}},
    key,
    rootOf: async () => root,
    knownRoot: new Map([[root, root]]),
    ownFolder: () => false,
    changed: () => {},
    statusOf: async dir => repo.statusOf(dir),
    agentBusy: () => false,
    refuse: msg => { throw new Error(msg); },
  });

  // Start overlapping checkpoint, await it concurrently -> deduplicates in-flight promise and waits cleanly!
  const started = turns.startTurnCheckpoint({accountId: 0, sessionId: 's1', messageId: 'm-1', trigger: 'user'});
  assert.equal(started.started, true);
  const [r1, waited] = await Promise.all([
    started.promise,
    turns.awaitTurnCheckpoint(0, 's1', {timeoutMs: 10_000}),
  ]);
  assert.ok(r1 && r1.commit, 'startTurnCheckpoint captured a commit');
  assert.equal(waited.ready, true, 'awaitTurnCheckpoint joined the in-flight capture');
  assert.equal(waited.waited, true);
  assert.equal(plain(root, 'rev-parse', `${r1.commit}^{tree}`).trim(), plain(root, 'rev-parse', 'HEAD^{tree}').trim());
  assert.deepEqual(await turns.awaitTurnCheckpoint(0, 's1'), {ready: true, waited: false}, 'subsequent await returns immediately');

  // Taking a preset-tree checkpoint (worktree add short-circuit) runs zero snapshotTree spawns.
  const tracker = countGitSpawns();
  try {
    const head = plain(root, 'rev-parse', 'HEAD').trim();
    const headTree = plain(root, 'rev-parse', 'HEAD^{tree}').trim();
    tracker.reset();
    const fastCp = await checkpoint(root, 's-fast', 'worktree-start', 'checkpoints', null, {tree: headTree, head});
    assert.equal(plain(root, 'rev-parse', `${fastCp.commit}^{tree}`).trim(), headTree);
    assert.equal(plain(root, 'rev-parse', `${fastCp.commit}^`).trim(), head);
    // Only commit-tree + update-ref (2 spawns, zero snapshotTree / read-tree / add / write-tree!)
    assert.equal(tracker.count, 2, `preset-tree checkpoint should run 2 git spawns, got ${tracker.count}`);
  } finally {
    tracker.stop();
  }

  // Verify ref list exists.
  const listed = await listCheckpoints(root, 's1');
  assert.ok(listed.some(cp => cp.commit === r1.commit));
});

test('fileDiff on warm snapshot uses <= 2 git spawns and benchmark on 200-file repo', async t => {
  const root = makeRepo('bench-200', 200);
  const sessions = new Map([['s-bench', {id: 's-bench', cwd: root}]]);
  const chain = () => new Proxy(() => {}, {get: () => chain, apply: () => chain()});
  const accountProcedure = {input: () => ({query: handler => handler, mutation: handler => handler})};
  let onStopFn = null;
  const router = createCodeNamespace({
    router: procedures => procedures,
    accountProcedure,
    z: chain,
    TRPCError: class TRPCError extends Error { constructor(opts) { super(opts.message); this.code = opts.code; } },
    logger: {warn() {}, info() {}},
    code: {
      SessionStore: {get: (_acc, id) => sessions.get(id) ?? null, update: () => {}, listAllMessages: async () => []},
      GlobalAgentSessionServer: {isRunning: () => false},
      getSessionTaskDir: chat => path.join(scratch, 'aux-tasks', 'sessions', String(chat.id)),
      onStop: (_name, fn) => { onStopFn = fn; },
    },
  });
  const call = (name, input) => router[name]({input, ctx: {accountId: 0}});
  try {
    writeFileSync(path.join(root, 'pkg-0/file-0.txt'), 'bench modified\nline two 0\n');
    // Build the persistent scratch index before controlling the clock. Creating
    // its directory changes .git's ctime, which repositoryView checks.
    await snapshotTree(root, {scope: 's-bench'});
    await new Promise(resolve => setTimeout(resolve, 15));
    // Hold the status cache's clock through the warm read. Under load, setup
    // can outlast its 1.5 s lifetime. Git, filesystem stamps and performance.now
    // still run in real time.
    t.mock.timers.enable({apis: ['Date'], now: Date.now()});
    const st = await call('status', {accountId: 0, sessionId: 's-bench'});
    await call('changes', {accountId: 0, sessionId: 's-bench'});

    const tracker = countGitSpawns();
    try {
      // Warm fileDiff must take EXACTLY 2 git spawns (1 `git diff` + 1 `git cat-file --batch`, down from ~12)!
      tracker.reset();
      const tDiff0 = performance.now();
      const diff = await call('fileDiff', {accountId: 0, sessionId: 's-bench', path: 'pkg-0/file-0.txt'});
      const diffMs = performance.now() - tDiff0;
      const diffSpawns = tracker.count;
      t.mock.timers.reset();
      assert.match(diff.diff, /bench modified/);
      assert.match(diff.before, /initial content 0/);
      assert.match(diff.after, /bench modified/);
      assert.equal(diffSpawns, 2, `warm fileDiff should take 2 git spawns (diff + cat-file --batch), got ${diffSpawns}`);

      // Benchmark incremental checkpoint after editing 1 file in a 200-file repo.
      writeFileSync(path.join(root, 'pkg-3/file-75.txt'), 'updated in turn 2\n');
      invalidateSnapshot(root);
      tracker.reset();
      const tCp0 = performance.now();
      const cp = await checkpoint(root, 's-bench', 'turn-2');
      const cpMs = performance.now() - tCp0;
      const cpSpawns = tracker.count;
      assert.ok(cp.commit);

      // Warm repeated snapshotTree hit with fingerprint + dirtyPaths -> 0 spawns!
      const dirty = ['pkg-0/file-0.txt', 'pkg-3/file-75.txt'];
      const warmSeed = await snapshotTree(root, {scope: 's-bench', fingerprint: st.fingerprint, dirtyPaths: dirty});
      tracker.reset();
      const tHit0 = performance.now();
      const hitTree = await snapshotTree(root, {scope: 's-bench', fingerprint: st.fingerprint, dirtyPaths: dirty});
      const hitMs = performance.now() - tHit0;
      assert.equal(hitTree, warmSeed);
      assert.equal(tracker.count, 0);

      console.log(`[bench:git-perf 200-file repo] warm fileDiff=${diffMs.toFixed(1)}ms (${diffSpawns} spawns), incremental checkpoint=${cpMs.toFixed(1)}ms (${cpSpawns} spawns), warm snapshotTree hit=${hitMs.toFixed(2)}ms (0 spawns)`);
    } finally {
      tracker.stop();
    }
  } finally {
    await onStopFn?.();
  }
});

test('batchReadBlobs handles mid-batch truncation non-recursively without returning partial blobs', async () => {
  const {launcher, setProcesses} = await import('./namespaces/code-git.mjs');
  const root = makeRepo('batch-trunc', 2);
  const head = plain(root, 'rev-parse', 'HEAD').trim();
  const orig = launcher();
  let batchCalls = 0;
  let singleCalls = 0;
  setProcesses({
    ...orig,
    capture(file, args, opts) {
      if (file.endsWith('/git') && args.includes('--batch')) {
        batchCalls++;
        // Simulate stdout hitting maxBytes mid-way through segments[0] (no sentinel marker present at all!).
        return Promise.resolve({exitCode: 0, stdout: '0000000000000000000000000000000000000000 blob 999999\ntruncated-prefix', stderr: ''});
      }
      if (file.endsWith('/git') && args.includes('cat-file')) singleCalls++;
      return orig.capture(file, args, opts);
    },
  });
  try {
    const blobs = await batchReadBlobs(root, [`${head}:pkg-0/file-0.txt`, `${head}:pkg-0/file-1.txt`]);
    assert.equal(batchCalls, 1, 'batchReadBlobs did not recurse back into --batch');
    assert.ok(singleCalls >= 2, 'fell back cleanly to individual cat-file -s / blob reads');
    assert.match(blobs[0].text, /initial content 0/, 'first blob recovered cleanly instead of truncated');
    assert.match(blobs[1].text, /initial content 1/, 'second blob recovered cleanly');
  } finally {
    setProcesses(orig);
  }
});
