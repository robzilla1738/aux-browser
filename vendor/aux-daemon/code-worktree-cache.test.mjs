// Verification & micro-benchmark suite for Deliverable 2:
// - Binary Git index v2/v3 parser & in-memory stat rewriter (`restatIndex`)
// - APFS `clonefile(2)` worktree cache (cold -> exact hit -> <=500 delta via read-tree -m -u -> LRU max 3)
// - Auto-fallback on sparse checkout, relative attributesfile, LFS/smudge filters, EXDEV/ENOTSUP
// - Real 500-file cold vs cached APFS worktree creation benchmark
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import test, {after} from 'node:test';
import {parseGitIndex, readIndexEntries, restatIndex, restatIndexBuffer} from './namespaces/code-index-stat.mjs';
import {onRunFinished, setMacUtilities} from './namespaces/code-git.mjs';
import {addWorktreeFast, ensureWorktreeCacheEntry, worktreeCacheEligibility} from './namespaces/code-worktrees.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-wt-cache-')));
after(() => {
  setMacUtilities(undefined);
  rmSync(scratch, {recursive: true, force: true});
});

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const plain = (cwd, ...args) => execFileSync('git', args, {cwd, env: {...process.env, ...IDENTITY}, stdio: ['ignore', 'pipe', 'ignore']}).toString();

function makeMultiFileRepo(name, fileCount = 50, {withSymlink = false, withExec = false} = {}) {
  const root = path.join(scratch, name);
  mkdirSync(root, {recursive: true});
  plain(root, 'init', '-q', '-b', 'main');
  for (let i = 0; i < fileCount; i++) {
    const dir = path.join(root, `src/mod-${Math.floor(i / 25)}`);
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, `f-${i}.ts`), `export const n${i} = ${i};\nexport const payload${i} = "${'a'.repeat(128)}";\n`);
  }
  if (withExec) {
    const script = path.join(root, 'bin/run.sh');
    mkdirSync(path.dirname(script), {recursive: true});
    writeFileSync(script, '#!/bin/sh\necho ok\n', {mode: 0o755});
    chmodSync(script, 0o755);
  }
  if (withSymlink) {
    symlinkSync('src/mod-0/f-0.ts', path.join(root, 'latest.ts'));
  }
  plain(root, 'add', '-A');
  plain(root, 'commit', '-q', '-m', 'initial');
  return root;
}

test('parseGitIndex and restatIndex rewrite stat fields + SHA-1 on real v2/v3 Git index so git trusts every cloned file without re-hashing', async () => {
  const root = makeMultiFileRepo('index-stat', 24, {withSymlink: true, withExec: true});
  const indexPath = path.join(root, '.git/index');
  const sourceIndex = readFileSync(indexPath);
  const parsed = parseGitIndex(sourceIndex);
  assert.ok(parsed, 'parseGitIndex succeeded');
  assert.ok(parsed.version === 2 || parsed.version === 3);
  assert.equal(parsed.entries.length, 26); // 24 files + bin/run.sh + latest.ts symlink

  // Clone the cached checkout, never the live .git directory with its transient maintenance locks.
  const cloned = path.join(scratch, 'index-stat-cloned');
  const result = await addWorktreeFast({
    root, commonDir: path.join(root, '.git'), target: cloned, branch: null,
    start: plain(root, 'rev-parse', 'HEAD').trim(), startTree: plain(root, 'rev-parse', 'HEAD^{tree}').trim(),
  });
  assert.equal(result.mode, 'clonefile');
  assert.equal(result.restatted, true);

  // Seed the linked worktree's own index with real stat fields from the original inodes.
  const clonedIndex = path.join(plain(cloned, 'rev-parse', '--absolute-git-dir').trim(), 'index');
  assert.notEqual(clonedIndex, indexPath);
  writeFileSync(clonedIndex, sourceIndex);
  const beforeEntries = readIndexEntries(clonedIndex);
  const diskStat0 = lstatSync(path.join(cloned, 'src/mod-0/f-0.ts'), {bigint: true});
  assert.notEqual(beforeEntries.entries.find(e => e.path === 'src/mod-0/f-0.ts').ino, Number(diskStat0.ino & 0xffffffffn), 'cloned file has a new inode');

  const res = restatIndex(clonedIndex, cloned);
  assert.equal(res.ok, true);
  assert.equal(res.updated, 26);
  assert.equal(res.skipped, 0);

  // Verify updated index matches disk inodes and passes git's own SHA-1 integrity + clean status!
  const afterEntries = readIndexEntries(clonedIndex);
  const updated0 = afterEntries.entries.find(e => e.path === 'src/mod-0/f-0.ts');
  assert.equal(updated0.ino, Number(diskStat0.ino & 0xffffffffn), 'inode updated in index');
  assert.equal(updated0.size, Number(diskStat0.size & 0xffffffffn), 'size updated in index');
  assert.equal(plain(cloned, 'status', '--porcelain').trim(), '', 'git status clean after restatIndex');

  // Verify size-mismatch safety: if a file is edited to a different length before restat, restatIndex skips it so git still sees the dirty file!
  writeFileSync(path.join(cloned, 'src/mod-0/f-1.ts'), 'changed to a different length!\n');
  const res2 = restatIndex(clonedIndex, cloned);
  assert.equal(res2.ok, true);
  assert.equal(res2.skipped, 1, 'size-mismatched file skipped');
  assert.match(plain(cloned, 'status', '--porcelain'), /M src\/mod-0\/f-1\.ts/, 'git still detects the modified file');

  // Verify clean rejection of corrupt checksum & unsupported v4 index.
  const corrupt = Buffer.from(readFileSync(clonedIndex));
  corrupt[corrupt.length - 1] ^= 0xff;
  assert.equal(restatIndexBuffer(corrupt, cloned).ok, false);
  const v4 = Buffer.from(readFileSync(clonedIndex));
  v4.writeUInt32BE(4, 4);
  assert.equal(parseGitIndex(v4), null);
});

test('APFS clonefile worktree cache handles cold -> exact hit -> <=500 delta read-tree -> LRU max 3 -> native clonefile hook & EXDEV fallback', async () => {
  const root = makeMultiFileRepo('wt-lifecycle', 30);
  const commonDir = path.join(root, '.git');
  const head1 = plain(root, 'rev-parse', 'HEAD').trim();
  const tree1 = plain(root, 'rev-parse', 'HEAD^{tree}').trim();

  // 1. Cold worktree creation seeds cache under <commonDir>/aux-worktree-cache/.
  const wt1 = path.join(scratch, 'wt-1');
  const r1 = await addWorktreeFast({root, commonDir, target: wt1, branch: 'feat-1', start: head1, startTree: tree1});
  assert.equal(r1.mode, 'clonefile');
  assert.equal(r1.hit, 'cold');
  assert.equal(r1.restatted, true);
  assert.equal(plain(wt1, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat-1');
  assert.equal(plain(wt1, 'status', '--porcelain').trim(), '');

  // 2. Exact hit reuses cached checkout via clonefile + restatIndex (verify native macosUtilities.clonefile hook is called!).
  let nativeCloneCalls = 0;
  setMacUtilities({
    async clonefile(src, dst) {
      nativeCloneCalls++;
      execFileSync('/bin/cp', ['-cR', src, dst]);
    },
  });
  const wt2 = path.join(scratch, 'wt-2');
  const r2 = await addWorktreeFast({root, commonDir, target: wt2, branch: 'feat-2', start: head1, startTree: tree1});
  assert.equal(r2.mode, 'clonefile');
  assert.equal(r2.hit, 'exact');
  assert.equal(r2.restatted, true);
  assert.ok(nativeCloneCalls >= 1, 'native macosUtilities.clonefile binding was invoked');
  assert.equal(plain(wt2, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat-2');
  assert.equal(plain(wt2, 'status', '--porcelain').trim(), '');
  setMacUtilities(null);

  // 3. Advance main by 3 commits -> incremental delta update (<=500 changed files) via read-tree -m -u AND LRU max 3!
  const cacheDir = path.join(commonDir, 'aux-worktree-cache');
  for (let c = 1; c <= 3; c++) {
    writeFileSync(path.join(root, `src/mod-0/f-${c}.ts`), `export const changed${c} = ${c};\n`);
    plain(root, 'add', '-A');
    plain(root, 'commit', '-q', '-m', `commit ${c}`);
    const headN = plain(root, 'rev-parse', 'HEAD').trim();
    const treeN = plain(root, 'rev-parse', 'HEAD^{tree}').trim();
    const wtN = path.join(scratch, `wt-delta-${c}`);
    const rN = await addWorktreeFast({root, commonDir, target: wtN, branch: `feat-delta-${c}`, start: headN, startTree: treeN});
    assert.equal(rN.mode, 'clonefile');
    assert.equal(rN.hit, 'delta', `commit ${c} updated cached checkout incrementally via read-tree -m -u`);
    assert.equal(readFileSync(path.join(wtN, `src/mod-0/f-${c}.ts`), 'utf8'), `export const changed${c} = ${c};\n`);
    assert.equal(plain(wtN, 'status', '--porcelain').trim(), '');
  }
  const cacheEntries = readdirSync(cacheDir).filter(name => !name.startsWith('.'));
  assert.ok(cacheEntries.length <= 3, `worktree cache LRU bounded to 3 entries, got ${cacheEntries.length}`);

  // 4. Cross-volume EXDEV error from clonefile cleanly falls back to ordinary git worktree add!
  const wtExdev = path.join(scratch, 'wt-exdev');
  const headLatest = plain(root, 'rev-parse', 'HEAD').trim();
  const treeLatest = plain(root, 'rev-parse', 'HEAD^{tree}').trim();
  const rExdev = await addWorktreeFast({
    root,
    commonDir,
    target: wtExdev,
    branch: 'feat-exdev',
    start: headLatest,
    startTree: treeLatest,
    cloneFn: async () => {
      const err = new Error('Cross-device link');
      err.code = 'EXDEV';
      throw err;
    },
  });
  assert.equal(rExdev.mode, 'git', 'EXDEV falls back to ordinary git worktree add');
  assert.equal(plain(wtExdev, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat-exdev');
  assert.equal(plain(wtExdev, 'status', '--porcelain').trim(), '');
});

test('worktreeCacheEligibility auto-falls back on sparse checkout, relative attributesfile, and LFS/smudge filters', async () => {
  // 1. Sparse checkout -> ineligible.
  const sparse = makeMultiFileRepo('elig-sparse', 4);
  plain(sparse, 'config', 'core.sparseCheckout', 'true');
  assert.equal((await worktreeCacheEligibility(sparse, path.join(sparse, '.git'), scratch)).eligible, false);

  // 2. Relative core.attributesfile -> ineligible.
  const relAttr = makeMultiFileRepo('elig-relattr', 4);
  plain(relAttr, 'config', 'core.attributesfile', '.gitattributes.custom');
  assert.equal((await worktreeCacheEligibility(relAttr, path.join(relAttr, '.git'), scratch)).eligible, false);

  // 3. Repo-local smudge/clean/LFS filter -> ineligible.
  const filtered = makeMultiFileRepo('elig-filter', 4);
  plain(filtered, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f');
  assert.equal((await worktreeCacheEligibility(filtered, path.join(filtered, '.git'), scratch)).eligible, false);

  // 4. Clean repo -> eligible with stable fingerprint.
  const clean = makeMultiFileRepo('elig-clean', 4);
  const elig = await worktreeCacheEligibility(clean, path.join(clean, '.git'), scratch);
  assert.equal(elig.eligible, true);
  assert.ok(elig.fingerprint && elig.fingerprint.length === 16);
  const ensured = await ensureWorktreeCacheEntry({
    root: clean,
    commonDir: path.join(clean, '.git'),
    treeSha: plain(clean, 'rev-parse', 'HEAD^{tree}').trim(),
    fingerprint: elig.fingerprint,
  });
  assert.equal(ensured.hit, 'cold');
  assert.ok(existsSync(ensured.treeDir) && existsSync(ensured.indexFile));
});

test('benchmark: 500-file repo ordinary git worktree add vs cached APFS clonefile + restatIndex', async () => {
  const root = makeMultiFileRepo('bench-500', 500);
  const commonDir = path.join(root, '.git');
  const head = plain(root, 'rev-parse', 'HEAD').trim();
  const tree = plain(root, 'rev-parse', 'HEAD^{tree}').trim();

  // Baseline: ordinary git worktree add + initial git status.
  const wtPlain = path.join(scratch, 'bench-plain');
  const tPlain0 = performance.now();
  plain(root, 'worktree', 'add', '-q', '-b', 'bench-plain', wtPlain, head);
  const plainAddMs = performance.now() - tPlain0;
  const tPlainStatus0 = performance.now();
  assert.equal(plain(wtPlain, 'status', '--porcelain').trim(), '');
  const plainStatusMs = performance.now() - tPlainStatus0;

  // Seed cache once (first worktree), then measure warm cached APFS clonefile + restatIndex + first git status!
  await addWorktreeFast({root, commonDir, target: path.join(scratch, 'bench-seed'), branch: 'bench-seed', start: head, startTree: tree});

  const wtFast = path.join(scratch, 'bench-fast');
  const tFast0 = performance.now();
  const fast = await addWorktreeFast({root, commonDir, target: wtFast, branch: 'bench-fast', start: head, startTree: tree});
  const fastAddMs = performance.now() - tFast0;
  assert.equal(fast.mode, 'clonefile');
  assert.equal(fast.hit, 'exact');
  assert.equal(fast.restatted, true);

  const tFastStatus0 = performance.now();
  assert.equal(plain(wtFast, 'status', '--porcelain').trim(), '');
  const fastStatusMs = performance.now() - tFastStatus0;

  // Verify zero git spawns during restatIndex itself, and clean git status!
  const tracker = [];
  const stop = onRunFinished(cmd => { if (cmd === 'git') tracker.push(cmd); });
  try {
    const res = restatIndex(path.join(commonDir, 'worktrees/bench-fast/index'), wtFast);
    assert.equal(res.ok, true);
    assert.equal(tracker.length, 0);
  } finally {
    stop();
  }

  console.log(`[bench:worktree 500-file repo] ordinary worktree add=${plainAddMs.toFixed(1)}ms (+status ${plainStatusMs.toFixed(1)}ms) | APFS clonefile+restatIndex=${fastAddMs.toFixed(1)}ms (+status ${fastStatusMs.toFixed(1)}ms)`);
});
