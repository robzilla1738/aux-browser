import {existsSync, readFileSync, statSync} from 'node:fs';
import {cp, lstat, mkdir, readFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {isHostIdentity} from '../ssh/identity.ts';

/** Runs git in `cwd` (through the daemon's launcher in the product); never rejects. */
export type GitResult = {code: number | null; stdout?: string; stderr: string};
export type Git = (cwd: string, args: string[]) => Promise<GitResult>;

/** What a copy leaves out, as the original did: installed packages, build output, caches and the repository's own folder. */
const LEFT_OUT = /[\\/](node_modules|\.git|dist|build|\.cache)$/;

// A folder named target can be source. Only omit Cargo's explicitly marked
// cache from the non-Git copy, never follow symlinks or filter a nested repo.
const CARGO_TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';
async function cargoCache(folder: string) {
  try {
    if (!(await lstat(folder)).isDirectory() || !(await lstat(path.join(folder, '..', 'Cargo.toml'))).isFile()) return false;
    const tag = path.join(folder, 'CACHEDIR.TAG');
    const file = await lstat(tag);
    if (!file.isFile() || file.size > 4096) return false;
    for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
      try {
        await lstat(path.join(dir, '.git'));
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      if (path.dirname(dir) === dir) break;
    }
    return (await readFile(tag, 'utf8')).startsWith(CARGO_TAG);
  } catch {
    return false;
  }
}

const MAX_CHANGED_FILES = 50;
const DEFAULT_DIFF_BYTES = 24_000;

/** Walks up from `folder` to locate its `.git` directory (following a linked worktree's `gitdir:` file). */
function findGitDir(folder: string): string | undefined {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    const dotGit = path.join(current, '.git');
    try {
      const stat = statSync(dotGit);
      if (stat.isDirectory()) return dotGit;
      if (stat.isFile()) {
        const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
        return named ? path.resolve(current, named) : undefined;
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return undefined;
  }
}

/** The branch a checkout is on, from its own files (`.git` a folder, or a worktree's file naming one), or none when it is
 * detached or no checkout. */
export function branchOf(folder: string): string | undefined {
  try {
    const gitDir = findGitDir(folder);
    if (!gitDir) return undefined;
    return /^ref:\s*refs\/heads\/(.+)$/m.exec(readFileSync(path.join(gitDir, 'HEAD'), 'utf8'))?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function prepareWorkspace(git: Git, input: {from: string; at: string; mode: 'share' | 'branch'}): Promise<{cwd: string} | {worktree: true}> {
  const remote = isHostIdentity(input.from);
  const inRepository = (await git(input.from, ['rev-parse', '--is-inside-work-tree'])).code === 0;
  if (inRepository && (input.mode === 'branch' || remote)) return {worktree: true};
  if (remote) throw new Error(`Remote workspace ${input.from} is not a Git repository; isolated copies require a Git repo on the SSH host.`);
  await mkdir(path.dirname(input.at), {recursive: true});
  if (!inRepository) {
    const root = path.resolve(input.from);
    await cp(root, input.at, {recursive: true, filter: source => {
      if (LEFT_OUT.test(source)) return false;
      if (source === root || path.basename(source) !== 'target') return true;
      return cargoCache(source).then(cache => !cache);
    }});
    return {cwd: input.at};
  }
  const added = await git(input.from, ['worktree', 'add', '--detach', input.at, 'HEAD']);
  if (added.code !== 0) throw new Error(`The worker's worktree could not be made: ${added.stderr.trim() || `git exited with ${added.code}`}`);
  return {cwd: input.at};
}

/** Remove a detached `share` worktree (or copied non-Git workspace directory) and prune its git admin metadata. */
export async function pruneWorkspace(git: Git, workspacePath: string, repoRoot?: string): Promise<boolean> {
  if (!workspacePath) return false;
  const resolved = path.resolve(workspacePath);
  const exists = existsSync(resolved);
  // Find the main checkout so `git worktree remove` + `prune` cleans up `.git/worktrees/<name>` even if the folder is already gone.
  let mainCheckout = repoRoot ? path.resolve(repoRoot) : undefined;
  if (exists) {
    const dotGit = path.join(resolved, '.git');
    try {
      const stat = statSync(dotGit);
      if (stat.isFile()) {
        const parsed = await git(resolved, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
        const commonDir = parsed.code === 0 ? nonEmptyLines(parsed.stdout)[0] : undefined;
        if (commonDir && path.basename(commonDir) === '.git') mainCheckout = path.dirname(commonDir);
      }
    } catch {}
  }
  let removed = false;
  if (mainCheckout && existsSync(mainCheckout)) {
    if (exists) {
      const rmResult = await git(mainCheckout, ['worktree', 'remove', '--force', resolved]);
      if (rmResult.code === 0) removed = true;
    }
    await git(mainCheckout, ['worktree', 'prune']);
  }
  if (existsSync(resolved)) {
    await rm(resolved, {recursive: true, force: true});
    removed = true;
  }
  return removed;
}

export interface PrunableSwarmBoard {
  dir: string;
  meta: {folder?: string | undefined; cwd?: string | undefined; stopped?: boolean | undefined; archivedAt?: unknown};
  members: Record<string, {state?: string | undefined; workspace?: {mode?: string | undefined; path?: string | undefined} | undefined}>;
}

/** Prune detached `workspace: "share"` directories under `<board.dir>/workspaces/` for killed members, or all `share`
 * members once the swarm is stopped or archived. Never touches `inherit` or `branch` checkouts. */
export async function pruneSwarmShareWorkspaces(git: Git, board: PrunableSwarmBoard): Promise<string[]> {
  const workspacesRoot = path.resolve(board.dir, 'workspaces');
  const swarmEnded = board.meta.stopped === true || Boolean(board.meta.archivedAt);
  const repoRoot = board.meta.folder || board.meta.cwd || undefined;
  const pruned: string[] = [];
  for (const member of Object.values(board.members)) {
    if (member.workspace?.mode !== 'share' || !member.workspace.path) continue;
    if (!swarmEnded && member.state !== 'killed') continue;
    const target = path.resolve(member.workspace.path);
    if (!target.startsWith(`${workspacesRoot}${path.sep}`)) continue;
    if (await pruneWorkspace(git, target, repoRoot)) pruned.push(target);
  }
  return pruned;
}

export interface WorkspaceInspection {
  exists: boolean;
  path: string;
  isGit: boolean;
  repoRoot?: string;
  mainCheckout?: string;
  branch?: string | null;
  head?: string;
  headShort?: string;
  headSubject?: string;
  headAt?: string;
  base?: string | null;
  commitsAhead?: string[];
  dirty?: boolean;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  changedFiles?: string[];
  changedCount?: number;
  diffStat?: string;
  workingDiffStat?: string;
  diff?: string;
  verifyHint?: string;
  error?: string;
}

const clipBytes = (text: string, limit: number) => {
  const buf = Buffer.from(text);
  return buf.length <= limit ? text : `${buf.subarray(0, limit).toString('utf8').replace(/\uFFFD$/, '')}\n… [truncated at ${limit} bytes]`;
};

const nonEmptyLines = (text: string | undefined) => (text ?? '').split('\n').map(line => line.trimEnd()).filter(Boolean);

/** Live git state of a worker's folder (HEAD, branch, commits ahead, uncommitted files, diff stat, optional patch). */
export async function inspectWorkspace(git: Git, folder: string, options?: {includeDiff?: boolean; diffBytes?: number}): Promise<WorkspaceInspection> {
  const remote = isHostIdentity(folder);
  if (!folder || (!remote && !existsSync(folder))) return {exists: false, path: folder, isGit: false};
  const parsed = await git(folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  if (parsed.code !== 0) {
    if (remote && /no such file|cannot change to|not a directory/i.test(parsed.stderr)) return {exists: false, path: folder, isGit: false};
    return {exists: true, path: folder, isGit: false};
  }
  const [repoRoot = folder, commonDir = ''] = nonEmptyLines(parsed.stdout);
  const mainCheckout = commonDir && path.basename(commonDir) === '.git' ? path.dirname(commonDir) : repoRoot;

  const [headOut, branchOut, statusOut, workingStatOut] = await Promise.all([
    git(folder, ['log', '-1', '--format=%H%x00%h%x00%s%x00%cI']),
    git(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    git(folder, ['status', '--porcelain=v1']),
    git(folder, ['diff', '--stat', 'HEAD']),
  ]);

  const [head, headShort, headSubject, headAt] = headOut.code === 0 ? (headOut.stdout ?? '').trimEnd().split('\0') : [];
  const branch = branchOut.code === 0 ? (branchOut.stdout ?? '').trim() || null : null;

  let staged = 0, unstaged = 0, untracked = 0;
  const changedFiles: string[] = [];
  const statusLines = statusOut.code === 0 ? nonEmptyLines(statusOut.stdout) : [];
  for (const line of statusLines) {
    const x = line[0] ?? ' ', y = line[1] ?? ' ';
    if (x === '?' && y === '?') untracked++;
    else {
      if (x !== ' ' && x !== '?') staged++;
      if (y !== ' ' && y !== '?') unstaged++;
    }
    if (changedFiles.length < MAX_CHANGED_FILES) changedFiles.push(line.slice(3));
  }
  const changedCount = statusLines.length;
  const dirty = changedCount > 0;
  const workingDiffStat = workingStatOut.code === 0 ? (workingStatOut.stdout ?? '').trim() || undefined : undefined;

  let base: string | null = null;
  if (branch) {
    const configured = await git(folder, ['config', '--get', `branch.${branch}.auxBase`]);
    const candidate = configured.code === 0 ? (configured.stdout ?? '').trim() : '';
    if (candidate && candidate !== branch && (await git(folder, ['rev-parse', '--verify', '--quiet', candidate])).code === 0) {
      base = candidate;
    }
  }
  if (!base) {
    for (const candidate of ['main', 'master']) {
      if (candidate === branch) continue;
      if ((await git(folder, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`])).code === 0) {
        base = candidate;
        break;
      }
    }
  }

  let commitsAhead: string[] = [];
  let diffStat: string | undefined;
  let diff: string | undefined;
  const diffBytes = options?.diffBytes ?? DEFAULT_DIFF_BYTES;

  if (base && head) {
    const [aheadOut, branchStatOut] = await Promise.all([
      git(folder, ['log', '--oneline', '-n', '20', `${base}..HEAD`]),
      git(folder, ['diff', '--stat', `${base}...HEAD`]),
    ]);
    if (aheadOut.code === 0) commitsAhead = nonEmptyLines(aheadOut.stdout);
    if (branchStatOut.code === 0) diffStat = (branchStatOut.stdout ?? '').trim() || undefined;
    if (options?.includeDiff) {
      const parts: string[] = [];
      if (commitsAhead.length) {
        const committed = await git(folder, ['diff', `${base}...HEAD`]);
        if (committed.code === 0 && committed.stdout?.trim()) parts.push(`--- committed (${base}...HEAD) ---\n${committed.stdout.trimEnd()}`);
      }
      if (dirty) {
        const uncommitted = await git(folder, ['diff', 'HEAD']);
        if (uncommitted.code === 0 && uncommitted.stdout?.trim()) parts.push(`--- uncommitted (HEAD) ---\n${uncommitted.stdout.trimEnd()}`);
      }
      if (parts.length) diff = clipBytes(parts.join('\n\n'), diffBytes);
    }
  } else if (options?.includeDiff && dirty) {
    const uncommitted = await git(folder, ['diff', 'HEAD']);
    if (uncommitted.code === 0 && uncommitted.stdout?.trim()) diff = clipBytes(uncommitted.stdout.trimEnd(), diffBytes);
  }

  const verifyHint = headShort
    ? branch
      ? `Commits are in the shared repo (${mainCheckout}). Inspect via \`git -C "${mainCheckout}" diff ${base ?? 'HEAD~1'}...${branch}\` or \`git -C "${mainCheckout}" show ${headShort}\`, run tests in your own worktree with \`git checkout --detach ${headShort}\` (never \`git checkout ${branch}\` while checked out here), or inspect "${folder}" directly.`
      : `Inspect via \`git -C "${mainCheckout}" show ${headShort}\`, run tests with \`git checkout --detach ${headShort}\`, or inspect "${folder}" directly.`
    : undefined;

  return {
    exists: true,
    path: folder,
    isGit: true,
    repoRoot,
    mainCheckout,
    branch,
    ...(head ? {head, headShort, headSubject, headAt} : {}),
    base,
    commitsAhead,
    dirty,
    staged,
    unstaged,
    untracked,
    changedFiles,
    changedCount,
    ...(diffStat ? {diffStat} : {}),
    ...(workingDiffStat ? {workingDiffStat} : {}),
    ...(diff ? {diff} : {}),
    ...(verifyHint ? {verifyHint} : {}),
  };
}
