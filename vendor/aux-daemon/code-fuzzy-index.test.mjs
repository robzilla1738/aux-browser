// Verification & micro-benchmark suite for Deliverable 4:
// - Daemon-side watched fuzzy file + symbol search index (`code-fuzzy-index.mjs` + `code-files.mjs`)
// - Query parsing (`:line`, `:line:col`, `@symbol`, `file@symbol`)
// - 100,000-path fuzzy ranking latency benchmark
// - Incremental watcher updates without full `git ls-files` rescan + `.gitignore` filtering + 15m idle eviction
// - Optional `@symbol` merge with `globalThis.__auxLsp.workspaceSymbols`
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import test, {after} from 'node:test';
import {createFuzzyFileIndex, parseSearchQuery, scoreFuzzyPath} from './namespaces/code-fuzzy-index.mjs';
import {createQuickOpen} from './namespaces/code-files.mjs';
import {onRunFinished} from './namespaces/code-git.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-fuzzy-idx-')));
after(() => {
  delete globalThis.__auxLsp;
  rmSync(scratch, {recursive: true, force: true});
});

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const plain = (cwd, ...args) => execFileSync('git', args, {cwd, env: {...process.env, ...IDENTITY}, stdio: ['ignore', 'pipe', 'ignore']}).toString();

test('parseSearchQuery parses plain file queries, :line, :line:col, @symbol, and file@symbol', () => {
  assert.deepEqual(parseSearchQuery('src/foo.ts'), {mode: 'file', fileQuery: 'src/foo.ts', symbolQuery: '', line: undefined, column: undefined});
  assert.deepEqual(parseSearchQuery('src/foo.ts:42'), {mode: 'file', fileQuery: 'src/foo.ts', symbolQuery: '', line: 42, column: undefined});
  assert.deepEqual(parseSearchQuery('src/foo.ts:42:10'), {mode: 'file', fileQuery: 'src/foo.ts', symbolQuery: '', line: 42, column: 10});
  assert.deepEqual(parseSearchQuery('@createServer'), {mode: 'symbol', fileQuery: '', symbolQuery: 'createServer', line: undefined, column: undefined});
  assert.deepEqual(parseSearchQuery('routes/ws@handleMsg:12'), {mode: 'file-symbol', fileQuery: 'routes/ws', symbolQuery: 'handleMsg', line: 12, column: undefined});
});

test('scoreFuzzyPath ranks basename, word-boundary, camelCase, and returns exact highlight ranges', () => {
  const exact = scoreFuzzyPath('src/routes/terminal-socket.ts', 'terminal-socket.ts');
  const boundary = scoreFuzzyPath('src/routes/terminal-socket.ts', 'tsock');
  const loose = scoreFuzzyPath('src/tests/unrelated/my_super_long_nested_file.ts', 'tsock');
  assert.ok(exact && boundary);
  assert.ok(exact.score > boundary.score, 'exact filename beats abbreviation');
  assert.equal(loose, null, 'non-matching path returns null');
  assert.ok(boundary.ranges.length > 0 && boundary.ranges.every(([s, e]) => s < e));

  const camel = scoreFuzzyPath('apps/daemon/src/TerminalSocketHandler.ts', 'TSH');
  assert.ok(camel && camel.score > 0, 'camelCase initials match with high score');
});

test('benchmark: 100,000-path fuzzy index searches top-50 in milliseconds', async () => {
  const paths = new Array(100_000);
  const areas = ['apps', 'packages', 'services', 'vendor', 'libs'];
  const mods = ['daemon', 'renderer', 'auth', 'terminal', 'git', 'worktree', 'search', 'sync', 'billing', 'metrics'];
  const exts = ['ts', 'tsx', 'mjs', 'css', 'json'];
  for (let i = 0; i < 100_000; i++) {
    paths[i] = `${areas[i % areas.length]}/${mods[(i >> 3) % mods.length]}/mod-${Math.floor(i / 500)}/component_${i}.${exts[i % exts.length]}`;
  }
  paths[54_321] = 'apps/daemon/src/routes/terminal-socket.ts';
  paths[87_654] = 'vendor/aux-daemon/namespaces/code-fuzzy-index.mjs';

  const index = createFuzzyFileIndex({
    listFiles: async () => ({files: paths, truncated: false}),
    isWatching: () => true,
  });

  try {
    const tBuild0 = performance.now();
    const warm = await index.searchFiles('/virtual-100k', {query: 'termsock', limit: 50});
    const buildMs = performance.now() - tBuild0;
    assert.equal(warm.files[0].path, 'apps/daemon/src/routes/terminal-socket.ts', 'exact target ranked #1 out of 100,000 paths');
    assert.ok(warm.files.length <= 50);

    // Warm up JIT across every pattern before timing so cold compilation is excluded,
    // and assert process CPU time so OS scheduler preemption under parallel CI load does not flake.
    const queries = ['termsock', 'cfidx', 'routes/term:42', 'component_999', 'apps/git'];
    for (const query of queries) {
      const res = await index.searchFiles('/virtual-100k', {query, limit: 50});
      assert.ok(res.files.length > 0 && res.files.length <= 50);
    }
    const wallTimes = [];
    const cpuTimes = [];
    for (const query of queries) {
      const cpu0 = process.cpuUsage();
      const t0 = performance.now();
      const res = await index.searchFiles('/virtual-100k', {query, limit: 50});
      wallTimes.push(performance.now() - t0);
      const cpuDelta = process.cpuUsage(cpu0);
      cpuTimes.push((cpuDelta.user + cpuDelta.system) / 1000);
      assert.ok(res.files.length > 0 && res.files.length <= 50);
    }
    const avgMs = wallTimes.reduce((a, b) => a + b, 0) / wallTimes.length;
    const maxMs = Math.max(...wallTimes);
    const avgCpuMs = cpuTimes.reduce((a, b) => a + b, 0) / cpuTimes.length;
    assert.ok(avgCpuMs < 80, `expected fast 100k-path query, cpuAvg=${avgCpuMs.toFixed(2)}ms wallAvg=${avgMs.toFixed(2)}ms`);
    console.log(`[bench:fuzzy-index 100k paths] cold build+query=${buildMs.toFixed(1)}ms, hot wall avg=${avgMs.toFixed(2)}ms (max=${maxMs.toFixed(2)}ms), cpu avg=${avgCpuMs.toFixed(2)}ms (top-50 returned)`);
  } finally {
    index.stop();
  }
});

test('createQuickOpen indexes once, applies incremental watcher updates without re-running git ls-files, filters gitignored files, merges @symbol from __auxLsp, and evicts after idleMs', async () => {
  const root = path.join(scratch, 'watched-repo');
  mkdirSync(path.join(root, 'src'), {recursive: true});
  plain(root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(root, '.gitignore'), '*.ignored\n');
  writeFileSync(path.join(root, 'src/alpha.ts'), 'export const alpha = 1;\n');
  writeFileSync(path.join(root, 'src/beta.ts'), 'export const beta = 2;\n');
  plain(root, 'add', '-A');
  plain(root, 'commit', '-q', '-m', 'init');

  let watchHandler = null;
  const quickOpen = createQuickOpen({
    onChanged: fn => { watchHandler = fn; return () => { watchHandler = null; }; },
    isWatching: () => true,
    lspSymbols: async (dir, query, limit) => {
      if (!globalThis.__auxLsp?.workspaceSymbols) return [];
      return globalThis.__auxLsp.workspaceSymbols(dir, query, limit);
    },
  });

  const gitRuns = [];
  const stop = onRunFinished(cmd => { if (cmd === 'git') gitRuns.push(cmd); });
  try {
    // Initial cold query runs git ls-files once.
    const r1 = await quickOpen.searchFiles(root, {query: 'alpha', limit: 10});
    assert.equal(r1.files[0].path, 'src/alpha.ts');
    assert.ok(gitRuns.length >= 1);

    // Hot query while watched runs ZERO git commands!
    gitRuns.length = 0;
    const r2 = await quickOpen.searchFiles(root, {query: 'beta:12:4', limit: 10});
    assert.equal(r2.files[0].path, 'src/beta.ts');
    assert.equal(r2.line, 12);
    assert.equal(r2.column, 4);
    assert.equal(gitRuns.length, 0, 'warm watched search ran 0 git spawns');

    // Add a real file + a gitignored file and notify incremental watcher -> no full ls-files rescan, ignored file excluded!
    writeFileSync(path.join(root, 'src/gamma.ts'), 'export const gamma = 3;\n');
    writeFileSync(path.join(root, 'secret.ignored'), 'do not index\n');
    watchHandler(root, {renamePaths: ['src/gamma.ts', 'secret.ignored'], changedPaths: [], fullRescan: false});
    const r3 = await quickOpen.searchFiles(root, {query: 'gamma', limit: 10});
    assert.equal(r3.files[0].path, 'src/gamma.ts', 'incrementally added file indexed');
    const rIgnored = await quickOpen.searchFiles(root, {query: 'secret.ignored', limit: 10});
    assert.equal(rIgnored.files.length, 0, 'gitignored newly added file excluded via check-ignore');

    // Remove src/alpha.ts incrementally.
    rmSync(path.join(root, 'src/alpha.ts'));
    watchHandler(root, {renamePaths: ['src/alpha.ts'], changedPaths: [], fullRescan: false});
    const rRemoved = await quickOpen.searchFiles(root, {query: 'alpha', limit: 10});
    assert.equal(rRemoved.files.length, 0, 'incrementally deleted file removed from index');

    // Backwards-compatible filesOf returns sorted path array.
    const listed = await quickOpen.filesOf(root);
    assert.ok(listed.files.includes('src/beta.ts') && listed.files.includes('src/gamma.ts') && !listed.files.includes('src/alpha.ts'));

    // @symbol merge with globalThis.__auxLsp.workspaceSymbols.
    globalThis.__auxLsp = {
      async workspaceSymbols(dir, query, limit) {
        assert.equal(dir, root);
        return [{name: 'GammaService', kind: 'class', path: 'src/gamma.ts', relativePath: 'src/gamma.ts', absolutePath: path.join(root, 'src/gamma.ts'), line: 1, character: 14, containerName: 'gamma'}].slice(0, limit);
      },
    };
    const rSym = await quickOpen.searchFiles(root, {query: '@Gamma', limit: 10});
    assert.equal(rSym.symbols.length, 1);
    assert.equal(rSym.symbols[0].name, 'GammaService');
    assert.equal(rSym.symbols[0].path, 'src/gamma.ts');
  } finally {
    stop();
    quickOpen.stop();
  }

  // Verify 15-minute idle eviction deterministically via sweepIdle(futureNow).
  let builds = 0;
  const evictable = createFuzzyFileIndex({
    listFiles: async () => { builds++; return {files: ['a.ts', 'b.ts'], truncated: false}; },
    isWatching: () => true,
    idleMs: 15 * 60_000,
  });
  try {
    await evictable.searchFiles('/evict-root', {query: 'a'});
    assert.equal(builds, 1);
    assert.equal(evictable.size(), 1);
    assert.equal(evictable.sweepIdle(Date.now() + 14 * 60_000), 0, 'not evicted before 15m idle');
    assert.equal(evictable.sweepIdle(Date.now() + 16 * 60_000), 1, 'evicted after 15m idle');
    assert.equal(evictable.size(), 0);
    await evictable.searchFiles('/evict-root', {query: 'b'});
    assert.equal(builds, 2, 'rebuilt cleanly after idle eviction');
  } finally {
    evictable.stop();
  }
});

test('scoreFuzzyPath has zero false negatives on literal substrings and arbitrary subsequences', () => {
  // Exact regression case: greedy boundary jumping to 'a.ts' must not hide literal substring 'axb'.
  const hit = scoreFuzzyPath('zaxb/c/a.ts', 'axb');
  assert.ok(hit, 'literal substring "axb" must match "zaxb/c/a.ts"');
  assert.deepEqual(hit.ranges, [[1, 4]], 'highlights contiguous literal substring');

  // Non-contiguous subsequence where greedy boundary jump also overshoots.
  const hit2 = scoreFuzzyPath('x_ab_c/d/a.ts', 'ac');
  assert.ok(hit2, 'subsequence "ac" must match "x_ab_c/d/a.ts"');

  // Differential check against an exhaustive subsequence oracle across 300 paths & queries.
  const isSubsequence = (hay, needle) => {
    let j = 0;
    for (let i = 0; i < hay.length && j < needle.length; i++) if (hay[i] === needle[j]) j++;
    return j === needle.length;
  };
  const alphabet = 'abcxyz/_-';
  let seed = 0x1234567;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000;
  for (let t = 0; t < 300; t++) {
    let p = '';
    const pLen = 6 + Math.floor(next() * 18);
    for (let i = 0; i < pLen; i++) p += alphabet[Math.floor(next() * alphabet.length)];
    let q = '';
    const qLen = 2 + Math.floor(next() * 4);
    for (let i = 0; i < qLen; i++) q += 'abcxyz'[Math.floor(next() * 6)];
    const expected = isSubsequence(p, q);
    const actual = scoreFuzzyPath(p, q) !== null;
    assert.equal(actual, expected, `oracle mismatch for path=${JSON.stringify(p)} query=${JSON.stringify(q)}`);
  }
});

test('an @symbol search passes on which language servers answered, so an empty list can say there was none', async () => {
  const languageServers = {running: [], unavailable: [{server: 'typescript', reason: 'Could not find a valid TypeScript installation.'}]};
  const index = createFuzzyFileIndex({
    listFiles: async () => ({files: [], truncated: false}),
    checkIgnored: async () => new Set(),
    onChanged: () => () => {},
    idleMs: 0,
    lspSymbols: async () => ({symbols: [], languageServers}),
  });
  try {
    const reply = await index.searchFiles(scratch, {query: '@Missing'});
    assert.deepEqual(reply.symbols, []);
    assert.deepEqual(reply.languageServers, languageServers);
    assert.equal((await index.searchFiles(scratch, {query: 'file'})).languageServers, undefined, 'a file search asks no server');
  } finally {
    index.stop();
  }
});
