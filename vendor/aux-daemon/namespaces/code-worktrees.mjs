/* See THIRD_PARTY.md for applicable source credits. */
import {createHash, randomBytes} from 'node:crypto';
import {existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {copyFile, cp, mkdir, readdir, readFile, rename, rm, rmdir, symlink, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {baseRef, git, macUtilities, ok, repositoryView, run, safeRef, settingOf, settingsIn, toolEnv} from './code-git.mjs';
import {restatIndex} from './code-index-stat.mjs';
import {projectFile} from './code-scripts.mjs';

/* See THIRD_PARTY.md for applicable source credits. */
export const SETUP_STAGES = Object.freeze(['fetch', 'checkout', 'submodules', 'setup-script', 'agent']);

const WORKTREE_CACHE_MAX = 3;
const WORKTREE_DELTA_MAX_FILES = 500;
export const FETCH_FRESH_MS = 60_000;
export const FETCH_BG_MIN_AGE_MS = 15_000;
export const DEFAULT_BRANCHES = ['main', 'master', 'trunk', 'develop'];

export const slug = text => String(text ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'chat';
export const WORKTREE_REFUSALS = {current: 'This chat works in that worktree.', running: 'Its chat is working. Stop it first.', locked: 'That worktree is locked.',
  dirty: 'That worktree has changes that aren’t committed.'};

function statStamp(file) {
  try {
    const st = statSync(file, {bigint: true});
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return '-';
  }
}

function isTruthyGitBool(value) {
  return /^(?:true|yes|on|1)$/i.test(String(value ?? '').trim());
}

/** Matches relative patterns (exact paths or single-segment `*` wildcards such as `.env*` or `apps/*\/.env.local`)
 * strictly inside `root`, never touching `.git` or escaping `root`. */
function matchRelativePattern(root, realRoot, rawPattern) {
  const pattern = String(rawPattern ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!pattern) return [];
  const segments = pattern.split('/').filter(Boolean);
  if (!segments.length || segments.some(seg => seg === '.' || seg === '..' || seg === '.git')) return [];

  const matches = [];
  const walk = (dir, relParts, index) => {
    const seg = segments[index];
    const isLast = index === segments.length - 1;
    if (seg.includes('*')) {
      const escaped = seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
      const regex = new RegExp(`^${escaped}$`);
      let entries;
      try { entries = readdirSync(dir, {withFileTypes: true}); } catch { return; }
      for (const entry of entries) {
        if (entry.name === '.git' || !regex.test(entry.name)) continue;
        const nextPath = path.join(dir, entry.name);
        const nextRel = [...relParts, entry.name];
        if (isLast) matches.push({abs: nextPath, rel: nextRel.join('/')});
        else if (entry.isDirectory()) walk(nextPath, nextRel, index + 1);
      }
      return;
    }
    const nextPath = path.join(dir, seg);
    const stat = lstatSync(nextPath, {throwIfNoEntry: false});
    if (!stat) return;
    const nextRel = [...relParts, seg];
    if (isLast) matches.push({abs: nextPath, rel: nextRel.join('/')});
    else if (stat.isDirectory()) walk(nextPath, nextRel, index + 1);
  };

  walk(root, [], 0);
  return matches.filter(item => {
    const insideRoot = path.relative(root, item.abs);
    if (!insideRoot || insideRoot.startsWith('..') || path.isAbsolute(insideRoot)) return false;
    try {
      const real = realpathSync(item.abs);
      const relReal = path.relative(realRoot, real);
      return !!relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal);
    } catch {
      return false;
    }
  });
}

function isWithinRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSameOrWithinRoot(root, candidate) {
  return candidate === root || isWithinRoot(root, candidate);
}

/** Verifies the deepest existing ancestor of `dir` resolves inside `realRoot` (prevents `mkdir`
 * or file writes from following a committed symlink directory outside the worktree). */
function existingAncestorWithin(realRoot, dir) {
  let probe = dir;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
  try {
    return isSameOrWithinRoot(realRoot, realpathSync(probe));
  } catch {
    return false;
  }
}

/** Applies `aux.json`'s `worktreeLayout` (`copy` for `.env*` files, `symlink` for shared caches) from
 * `mainRoot` into a freshly created worktree `target`. Never overwrites existing tracked files and
 * refuses any path outside `mainRoot`/`target` or touching `.git`. */
export async function applyWorktreeLayout(mainRoot, target, layout) {
  const result = {copied: [], linked: [], skipped: []};
  if (!layout || (!layout.copy?.length && !layout.symlink?.length)) return result;
  if (!existsSync(mainRoot) || !existsSync(target)) return result;
  const realMain = realpathSync(mainRoot);
  const realTarget = realpathSync(target);
  if (realMain === realTarget) return result;

  const resolveContainedDst = async rel => {
    const dst = path.resolve(realTarget, rel);
    if (!isWithinRoot(realTarget, dst)) return null;
    const dstDir = path.dirname(dst);
    if (!existingAncestorWithin(realTarget, dstDir)) return null;
    if (lstatSync(dst, {throwIfNoEntry: false})) return null;
    await mkdir(dstDir, {recursive: true});
    let realDstDir;
    try {
      realDstDir = realpathSync(dstDir);
    } catch {
      return null;
    }
    if (!isSameOrWithinRoot(realTarget, realDstDir)) return null;
    const safeDst = path.join(realDstDir, path.basename(dst));
    if (!isWithinRoot(realTarget, safeDst) || lstatSync(safeDst, {throwIfNoEntry: false})) return null;
    return safeDst;
  };

  for (const pattern of layout.copy ?? []) {
    const items = matchRelativePattern(mainRoot, realMain, pattern);
    for (const item of items) {
      const safeDst = await resolveContainedDst(item.rel);
      if (!safeDst) { result.skipped.push(item.rel); continue; }
      const st = statSync(item.abs, {throwIfNoEntry: false});
      if (!st) continue;
      if (st.isDirectory()) await cp(item.abs, safeDst, {recursive: true, force: false, errorOnExist: false});
      else if (st.isFile()) await copyFile(item.abs, safeDst);
      else continue;
      result.copied.push(item.rel);
    }
  }

  for (const pattern of layout.symlink ?? []) {
    const items = matchRelativePattern(mainRoot, realMain, pattern);
    for (const item of items) {
      const safeDst = await resolveContainedDst(item.rel);
      if (!safeDst) { result.skipped.push(item.rel); continue; }
      const realSrc = realpathSync(item.abs);
      if (!isWithinRoot(realMain, realSrc)) { result.skipped.push(item.rel); continue; }
      await symlink(realSrc, safeDst);
      result.linked.push(item.rel);
    }
  }
  return result;
}

/** Clones `src` directory to non-existent `dst` using APFS `clonefile(2)` via `aux-macos-utilities.node`,
 * falling back to macOS `/bin/cp -cR` (which also uses `clonefile(2)`). Rejects with `{code}` on
 * cross-volume (`EXDEV`) or unsupported filesystem (`ENOTSUP`) so callers fall back to ordinary git. */
export async function cloneDirectory(src, dst, customClonefile) {
  const nativeClone = customClonefile ?? macUtilities()?.clonefile;
  if (typeof nativeClone === 'function') {
    await nativeClone(src, dst);
    return 'native';
  }
  const result = await run('/bin/cp', ['-cR', src, dst], {timeout: 120_000});
  if (result.code === 0) return 'cp-c';
  const stderr = result.stderr || `cp -cR failed (${result.code})`;
  const code = /cross-device|EXDEV/i.test(stderr) ? 'EXDEV' : /not supported|ENOTSUP|EOPNOTSUPP/i.test(stderr) ? 'ENOTSUP' : 'CLONE_FAILED';
  throw Object.assign(new Error(stderr), {code});
}

function attributesUseFilters(filePath) {
  try {
    const text = readFileSync(filePath, 'utf8');
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (/(?:^|\s)filter=/.test(line)) return true;
    }
  } catch {}
  return false;
}

/** Determines whether APFS `clonefile` worktree caching is safe for `(root, commonDir, targetParent)`.
 * Automatically falls back to ordinary git on sparse checkout, relative `core.attributesfile`,
 * LFS/smudge/clean/process filters, or cross-volume targets. */
export async function worktreeCacheEligibility(root, commonDir, targetParent) {
  const commonStat = statSync(commonDir, {bigint: true, throwIfNoEntry: false});
  const parentStat = statSync(targetParent, {bigint: true, throwIfNoEntry: false});
  if (!commonStat || !parentStat || commonStat.dev !== parentStat.dev) {
    return {eligible: false, reason: 'cross-volume'};
  }
  if (existsSync(path.join(commonDir, 'info', 'sparse-checkout'))) {
    return {eligible: false, reason: 'sparse-checkout'};
  }

  const [listed, localListed, trackedAttrs] = await Promise.all([
    git(root, ['config', '--list', '--includes', '-z']),
    git(root, ['config', '--local', '--list', '-z']),
    git(root, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--', '.gitattributes', '*/.gitattributes']),
  ]);
  if (listed.code !== 0) return {eligible: false, reason: 'config-unreadable'};
  const settings = settingsIn(listed.stdout);
  const localSettings = localListed.code === 0 ? settingsIn(localListed.stdout) : [];

  if (isTruthyGitBool(settingOf(settings, 'core.sparseCheckout'))) {
    return {eligible: false, reason: 'sparse-checkout'};
  }
  const attrsFile = settingOf(settings, 'core.attributesfile').trim();
  if (attrsFile && !path.isAbsolute(attrsFile) && !attrsFile.startsWith('~/')) {
    return {eligible: false, reason: 'relative-attributesfile'};
  }
  // Repo-local filter definitions (smudge/clean/process) always fall back to ordinary git.
  // Global definitions (e.g. Homebrew git-lfs in ~/.gitconfig) only activate when an attribute file uses `filter=`.
  for (const [key, value] of localSettings) {
    if (/^filter\..+\.(?:smudge|process|clean)$/.test(key) && String(value ?? '').trim()) {
      return {eligible: false, reason: 'filter-configured'};
    }
  }
  const repoAttrPaths = trackedAttrs.code === 0
    ? trackedAttrs.stdout.split('\0').filter(Boolean).map(rel => path.join(root, rel))
    : [];
  const attrsPaths = [...new Set([
    path.join(root, '.gitattributes'),
    ...repoAttrPaths,
    path.join(commonDir, 'info', 'attributes'),
    ...(attrsFile ? [attrsFile.startsWith('~/') ? path.join(homedir(), attrsFile.slice(2)) : attrsFile] : []),
  ])];
  for (const file of attrsPaths) {
    if (attributesUseFilters(file)) return {eligible: false, reason: 'filter-attribute'};
  }

  const checkoutKeys = ['core.autocrlf', 'core.eol', 'core.symlinks', 'core.filemode', 'core.ignorecase', 'core.precomposeunicode', 'core.safecrlf', 'core.protecthfs', 'core.protectntfs'];
  const configSig = checkoutKeys.map(k => `${k}=${settingOf(settings, k)}`).join('|');
  const attrSig = attrsPaths.map(statStamp).join('|');
  const fingerprint = createHash('sha256').update(`${configSig}#${attrSig}`).digest('hex').slice(0, 16);
  return {eligible: true, fingerprint};
}

function worktreeGitDirFromPointer(worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  const text = readFileSync(dotGit, 'utf8').trim();
  const match = /^gitdir:\s*(.+)$/.exec(text);
  if (!match) return null;
  return path.resolve(worktreePath, match[1].trim());
}

async function listCacheEntries(cacheRoot) {
  let names;
  try {
    names = await readdir(cacheRoot);
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const dir = path.join(cacheRoot, name);
    const metaPath = path.join(dir, 'meta.json');
    try {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      const treeDir = path.join(dir, 'tree');
      const indexFile = path.join(dir, 'index');
      if (meta?.version === 1 && typeof meta.treeSha === 'string' && typeof meta.fingerprint === 'string' && existsSync(treeDir) && existsSync(indexFile)) {
        entries.push({name, dir, treeDir, indexFile, metaPath, ...meta});
      }
    } catch {}
  }
  return entries.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
}

async function enforceCacheLimit(cacheRoot, keepName) {
  const entries = await listCacheEntries(cacheRoot);
  for (let i = 0; i < entries.length; i++) {
    if (i >= WORKTREE_CACHE_MAX && entries[i].name !== keepName) {
      await rm(entries[i].dir, {recursive: true, force: true}).catch(() => {});
    }
  }
}

async function commitStagedCacheEntry(stageDir, finalDir, meta) {
  await writeFile(path.join(stageDir, 'meta.json'), JSON.stringify(meta));
  try {
    await rename(stageDir, finalDir);
  } catch {
    // Another caller populated the exact same immutable cache key first.
    await rm(stageDir, {recursive: true, force: true}).catch(() => {});
  }
}

/** Ensures `<commonDir>/aux-worktree-cache/<treeSha>-<fingerprint>` holds a materialized working tree + index,
 * either reusing an exact hit, updating a cached neighbor via `git read-tree -m -u` (<=500 changed files),
 * or populating a fresh entry via `read-tree` + `checkout-index` under Aux's sanitized `repositoryView`. */
export async function ensureWorktreeCacheEntry({root, commonDir, treeSha, fingerprint, cloneFn}) {
  const cacheRoot = path.join(commonDir, 'aux-worktree-cache');
  await mkdir(cacheRoot, {recursive: true});
  const cacheName = `${treeSha}-${fingerprint}`;
  const finalDir = path.join(cacheRoot, cacheName);
  const existingEntries = await listCacheEntries(cacheRoot);

  const exact = existingEntries.find(entry => entry.name === cacheName);
  if (exact) {
    await writeFile(exact.metaPath, JSON.stringify({version: 1, key: cacheName, treeSha, fingerprint, lastUsedAt: Date.now()})).catch(() => {});
    return {treeDir: exact.treeDir, indexFile: exact.indexFile, hit: 'exact'};
  }

  const stageDir = path.join(cacheRoot, `.stage-${process.pid}-${randomBytes(4).toString('hex')}`);
  const stageTree = path.join(stageDir, 'tree');
  const stageIndex = path.join(stageDir, 'index');
  const view = await repositoryView(root);
  if (view.failed) throw new Error(view.failed.stderr.trim() || 'git could not read the repository');

  try {
    await mkdir(stageDir, {recursive: true});
    const baseEnv = {...view.env, GIT_DIR: view.gitDir, GIT_WORK_TREE: stageTree, GIT_INDEX_FILE: stageIndex};

    // Try incremental delta update from the most recent cache entry with the same fingerprint.
    const neighbor = existingEntries.find(entry => entry.fingerprint === fingerprint && entry.treeSha !== treeSha);
    let hit = 'cold';
    if (neighbor) {
      const diff = await git(root, ['diff-tree', '-r', '--name-only', '-z', neighbor.treeSha, treeSha]);
      const changedCount = diff.code === 0 ? diff.stdout.split('\0').filter(Boolean).length : Infinity;
      if (changedCount <= WORKTREE_DELTA_MAX_FILES) {
        try {
          await cloneDirectory(neighbor.treeDir, stageTree, cloneFn);
          await copyFile(neighbor.indexFile, stageIndex);
          restatIndex(stageIndex, stageTree);
          await ok(stageTree, ['-c', 'core.sparseCheckout=false', 'read-tree', '-m', '-u', neighbor.treeSha, treeSha], {env: baseEnv});
          hit = 'delta';
        } catch {
          await rm(stageTree, {recursive: true, force: true}).catch(() => {});
          await unlink(stageIndex).catch(() => {});
          hit = 'cold';
        }
      }
    }

    if (hit === 'cold') {
      await mkdir(stageTree, {recursive: true});
      await ok(stageTree, ['-c', 'core.sparseCheckout=false', 'read-tree', treeSha], {env: baseEnv});
      await ok(stageTree, ['checkout-index', '-a', '-f'], {env: baseEnv});
    }

    await commitStagedCacheEntry(stageDir, finalDir, {version: 1, key: cacheName, treeSha, fingerprint, lastUsedAt: Date.now()});
    await enforceCacheLimit(cacheRoot, cacheName);
    return {treeDir: path.join(finalDir, 'tree'), indexFile: path.join(finalDir, 'index'), hit};
  } catch (error) {
    await rm(stageDir, {recursive: true, force: true}).catch(() => {});
    throw error;
  } finally {
    view.close();
  }
}

/** Creates a registered Git worktree at `target` for branch `branch` at commit `start` (tree `startTree`)
 * using APFS `clonefile` + binary `restatIndex`, automatically falling back to ordinary `git worktree add`
 * if ineligible or if cloning fails (e.g. EXDEV/ENOTSUP). With no `branch` its HEAD is detached at `start`. */
export async function addWorktreeFast({root, commonDir, target, branch, start, startTree, review = false, cloneFn, safeOnly = false}) {
  const parent = path.dirname(target);
  await mkdir(parent, {recursive: true});

  const eligibility = await worktreeCacheEligibility(root, commonDir, parent);
  const onBranch = branch ? ['-b', branch] : ['--detach'];
  if (eligibility.eligible) {
    const stagingTarget = path.join(parent, `.aux-clone-${safeRef(branch ?? path.basename(target))}-${randomBytes(4).toString('hex')}`);
    let registered = false;
    try {
      const entry = await ensureWorktreeCacheEntry({root, commonDir, treeSha: startTree, fingerprint: eligibility.fingerprint, cloneFn});
      await cloneDirectory(entry.treeDir, stagingTarget, cloneFn);
      await ok(root, [...(review ? ['-c', 'core.hooksPath=/dev/null'] : []), 'worktree', 'add', '--no-checkout', ...onBranch, target, start],
        safeOnly ? {env: {GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'}} : {});
      registered = true;
      await rename(path.join(target, '.git'), path.join(stagingTarget, '.git'));
      await rmdir(target);
      await rename(stagingTarget, target);

      const wtGitDir = worktreeGitDirFromPointer(target);
      if (!wtGitDir) throw new Error('Worktree .git pointer is unreadable');
      const wtIndex = path.join(wtGitDir, 'index');
      await copyFile(entry.indexFile, wtIndex);
      const restatted = restatIndex(wtIndex, target);
      if (!restatted.ok) await git(target, ['update-index', '-q', '--refresh']);
      return {mode: 'clonefile', hit: entry.hit, restatted: restatted.ok};
    } catch (error) {
      await rm(stagingTarget, {recursive: true, force: true}).catch(() => {});
      if (registered) {
        await git(root, ['worktree', 'remove', '--force', target]).catch(() => {});
        if (branch) await git(root, ['branch', '-D', branch]).catch(() => {});
      }
      // Cross-volume, unsupported filesystem, or unexpected clone error: fall through cleanly to ordinary git.
    }
  }

  if (safeOnly) {
    await ok(root, ['worktree', 'add', '--no-checkout', ...onBranch, target, start],
      {env: {GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'}});
    return {mode: 'git-safe', hit: 'none', restatted: false};
  }

  await ok(root, [...(review ? ['-c', 'core.hooksPath=/dev/null'] : []), 'worktree', 'add', ...onBranch, target, start]);
  return {mode: 'git', hit: 'none', restatted: false};
}

/** `repo` is the repository side (code-status.mjs), `turns` the checkpoints (code-checkpoints.mjs), `scriptRuns`
 * the runs (code-scripts.mjs); `followFolder(id, cwd)` moves the chat's terminal. */
export function createWorktrees({services, logger, key, notify, refuse, agentBusy, repo, turns, scriptRuns, followFolder, cloneFn = null}) {
  /** `shell` is where its shell starts: the folder, or for a chat in an SSH Project its path on the host (`target` its key). */
  const moveChat = async (accountId, chat, target, shell = target) => {
    const permission = services.mergePermissionConfig(services.settings(accountId).get('permission') ?? {}, services.permissionForMode(chat.permissionMode, target,
      services.getSessionTaskDir(chat, accountId), services.getAccountRoot(accountId), chat.runtimeConfig?.workingDirs));
    const toolState = {...chat.toolState, bash: {...chat.toolState?.bash, cwd: shell}, skills: {}};
    services.SessionStore.update(accountId, chat.id, {cwd: target, permission, toolState, systemPrompt: ''});
    repo.roots.delete(target);
    followFolder(key(accountId, chat.id), target);
    const server = services.GlobalAgentSessionServer;
    if (server.getLoadedAgent(accountId, chat.id))
      await server.reloadLoadedAgentSession(accountId, chat.id).catch(error => logger?.warn?.('[code] the agent keeps its folder until it reloads', {error: error.message}));
  };

  const setups = new Map(), branching = new Set();
  const writing = new Map();
  const lastFetched = new Map();

  const oneAtATime = (common, work) => {
    const turn = (writing.get(common) ?? Promise.resolve()).then(work, work);
    writing.set(common, turn);
    return turn.finally(() => { if (writing.get(common) === turn) writing.delete(common); });
  };

  // The ready worktree: one per repository, kept for the next New-worktree chat so its start isn't a
  // cold checkout. It sits where that chat's worktree goes (`aux-worktrees/<id>`, the id the chat takes), detached at its
  // checkout's HEAD with its setup done, and is marked by a note in its own git folder until a chat takes it.
  const spareWork = new Map(), claimed = new Set(), spareRepos = new Map();
  const mainOf = common => (path.basename(common) === '.git' ? path.dirname(common) : common);
  const setupOf = (target, main) => (projectFile(target).file ? projectFile(target) : projectFile(main));
  // Two questions: asked with `--show-toplevel`, git answers through Aux's view of the repository (code-git.mjs), whose
  // common folder isn't the real one.
  const repositoryOf = async folder => {
    const [top, common] = await Promise.all([git(folder, ['rev-parse', '--show-toplevel']), git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir'])]);
    if (top.code !== 0 || common.code !== 0) return null;
    return {root: realpathSync(top.stdout.trim()), common: realpathSync(common.stdout.trim())};
  };
  const noteOf = target => {
    try {
      const note = path.join(worktreeGitDirFromPointer(target), 'aux-spare.json');
      return {file: note, ...JSON.parse(readFileSync(note, 'utf8'))};
    } catch {
      return null;
    }
  };
  const sparesIn = async common => (await readdir(path.join(common, 'aux-worktrees')).catch(() => []))
    .map(id => ({id, target: path.join(common, 'aux-worktrees', id)})).map(each => ({...each, note: noteOf(each.target)})).filter(each => each.note);
  const tracked = async target => (await git(target, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
  /** A spare no chat will take goes: removed when only its setup's output is in it (nothing else writes there); one with
   * tracked changes is kept as an ordinary worktree, its note gone and moved off the chat's path, so no one's work is lost. */
  const dropSpare = async (common, {id, target, note}) => {
    scriptRuns.forget(key(note.accountId, id));
    const main = mainOf(common);
    if (!await tracked(target) && (await git(main, ['worktree', 'remove', '--force', target])).code === 0) return;
    await git(main, ['worktree', 'move', target, `${target}-kept`]);
    await rm(note.file, {force: true});
  };
  const projectLive = (accountId, projectId) => {
    const project = services.ProjectStore?.get?.(accountId, projectId);
    return !!project && !project.archivedAt;
  };
  /** The spare's setup, as New branch's: submodules, aux.json's layout, then its setup scripts that finish (the ones that
   * keep running start with the chat that takes it). Its runs are kept under the id the chat will have. */
  const setUpSpare = async (accountId, id, target, main) => {
    const project = setupOf(target, main);
    if (existsSync(path.join(target, '.gitmodules')) && project.submodules !== 'none')
      await ok(target, ['submodule', 'update', '--init', ...(project.submodules === 'recursive' ? ['--recursive'] : [])], {timeout: 300_000});
    await applyWorktreeLayout(main, target, project.worktreeLayout).catch(error => logger?.warn?.('[code] worktreeLayout copy/symlink had an issue', {error: error?.message ?? String(error)}));
    const legacy = project.scripts.find(entry => entry.runOnWorktreeCreate);
    for (const script of [...project.worktreeLayout.setup ?? [], ...(legacy ? [legacy] : [])].filter(entry => !entry.async)) {
      const {entry} = await scriptRuns.startRun(accountId, id, target, script, {setup: true});
      if (await entry.exited !== 0) throw new Error(`${script.name} didn’t finish.`);
    }
  };
  /** Keeps one ready worktree in `folder`'s repository for Project `projectId`: made from the APFS checkout cache at its
   * checkout's HEAD, or, when it waits at an older one, brought to it with its setup run again. Spares of Projects that are
   * gone go first. Answers whether one is ready; outside git there is none. */
  const warmSpare = async (accountId, projectId, folder) => {
    const where = await repositoryOf(folder);
    if (!where) return {ready: false};
    const {root, common} = where, main = mainOf(common);
    const projectKey = key(accountId, projectId);
    spareRepos.set(projectKey, new Set([...spareRepos.get(projectKey) ?? [], common]));
    const work = async () => {
      const start = (await ok(root, ['rev-parse', 'HEAD^{commit}'])).trim();
      const waiting = [];
      for (const spare of (await sparesIn(common)).filter(each => !claimed.has(each.id))) {
        if (projectLive(spare.note.accountId, spare.note.projectId) && spare.note.ready) waiting.push(spare);
        else await dropSpare(common, spare);
      }
      for (const extra of waiting.splice(1)) await dropSpare(common, extra);
      const [spare] = waiting;
      if (spare?.note.start === start) return {ready: true};
      if (spare) {
        const {file, ...note} = spare.note;
        if (!await tracked(spare.target) && (await git(spare.target, ['checkout', '--detach', '--quiet', start])).code === 0) {
          await writeFile(file, JSON.stringify({...note, start, ready: false}));
          try {
            await setUpSpare(note.accountId, spare.id, spare.target, main);
          } catch (error) {
            await dropSpare(common, spare);
            throw error;
          }
          await writeFile(file, JSON.stringify({...note, start, ready: true}));
          return {ready: true};
        }
        await dropSpare(common, spare);
      }
      const id = randomBytes(15).toString('base64url'), target = path.join(common, 'aux-worktrees', id);
      const startTree = (await ok(root, ['rev-parse', `${start}^{tree}`])).trim();
      await oneAtATime(common, () => addWorktreeFast({root, commonDir: common, target, branch: null, start, startTree, cloneFn}));
      const note = {version: 1, accountId, projectId, start, createdAt: Date.now(), ready: false}, file = path.join(worktreeGitDirFromPointer(target), 'aux-spare.json');
      await writeFile(file, JSON.stringify(note));
      try {
        await setUpSpare(accountId, id, target, main);
      } catch (error) {
        await dropSpare(common, {id, target, note: {...note, file}});
        throw error;
      }
      await writeFile(file, JSON.stringify({...note, ready: true}));
      return {ready: true};
    };
    const turn = (spareWork.get(common) ?? Promise.resolve()).then(work, work);
    spareWork.set(common, turn);
    return turn.finally(() => { if (spareWork.get(common) === turn) spareWork.delete(common); });
  };
  /** The id of the ready worktree in `folder`'s repository, taken for the chat about to be made with that id (`branch`
   * then puts it on its branch), or null when there is none; one still being made is waited for. */
  const claimSpare = async (accountId, folder) => {
    const where = await repositoryOf(folder);
    if (!where) return null;
    await spareWork.get(where.common)?.catch(() => {});
    const spare = (await sparesIn(where.common)).find(each => each.note.ready && each.note.accountId === accountId && !claimed.has(each.id));
    if (spare) claimed.add(spare.id);
    return spare?.id ?? null;
  };
  /** A claim whose chat was never made is let go: the spare waits for the next. */
  const releaseSpare = id => void claimed.delete(id);
  /** A Project archived or deleted: its spares go. */
  const dropProjectSpares = async (accountId, projectId) => {
    for (const common of spareRepos.get(key(accountId, projectId)) ?? []) {
      await spareWork.get(common)?.catch(() => {});
      for (const spare of await sparesIn(common)) if (spare.note.accountId === accountId && spare.note.projectId === projectId && !claimed.has(spare.id)) await dropSpare(common, spare);
    }
    spareRepos.delete(key(accountId, projectId));
  };
  /** Puts the claimed spare at `target` on branch `name` at `start`: 'ready' when it was made there, 'moved' when it was
   * brought there (its setup runs again), null when it can't be used (then it's dropped, and the path is free). */
  const adoptSpare = async (common, target, name, start) => {
    const note = noteOf(target), head = await git(target, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (!note?.ready || head.code !== 0 || await tracked(target)) {
      if (note) await dropSpare(common, {id: path.basename(target), target, note});
      return null;
    }
    const moved = head.stdout.trim() !== start;
    if (moved && (await git(target, ['checkout', '--detach', '--quiet', start])).code !== 0) return (await dropSpare(common, {id: path.basename(target), target, note}), null);
    await ok(target, ['switch', '--quiet', '-c', name]);
    await rm(note.file, {force: true});
    return {state: moved ? 'moved' : 'ready', projectId: note.projectId};
  };

  const fetchAgeMs = (common, base) => {
    const mem = lastFetched.get(`${common}\0${base}`);
    if (mem) return Date.now() - mem;
    const fh = statSync(path.join(common, 'FETCH_HEAD'), {throwIfNoEntry: false});
    return fh ? Math.max(0, Date.now() - fh.mtimeMs) : Infinity;
  };

  const sameProjectWorktree = async ({common, identity, target, branch}) => {
    if (!existsSync(target) || realpathSync(target) !== target) return false;
    const directory = statSync(common, {bigint: true, throwIfNoEntry: false});
    if (!directory || `${directory.dev}:${directory.ino}` !== identity) return false;
    const [parsed, registered] = await Promise.all([
      git(target, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--symbolic-full-name', 'HEAD']),
      git(target, ['worktree', 'list', '--porcelain', '-z']),
    ]);
    if (parsed.code !== 0 || registered.code !== 0) return false;
    const [treeCommon = '', headRef = ''] = parsed.stdout.replace(/\n$/, '').split('\n');
    const ref = `refs/heads/${branch}`;
    return !!treeCommon && realpathSync(treeCommon) === common &&
      headRef.trim() === ref &&
      registered.stdout.split('\0\0').some(block => {
        const fields = block.split('\0');
        return fields[0] === `worktree ${target}` && fields.includes(`branch ${ref}`);
      });
  };

  // A worktree is registered first, without a checkout (or cloned via APFS clonefile under safe view).
  // Repository-local filters, hooks, submodules and setup scripts never run in the daemon.
  const prepareProjectWorktree = (root, intent) => oneAtATime(intent.common, async () => {
    const {common, target, branch, start, base, identity} = intent, parent = path.dirname(target);
    const directory = statSync(common, {bigint: true, throwIfNoEntry: false});
    const [currentCommon, startTreeOut] = (await ok(root, ['rev-parse', '--path-format=absolute', '--git-common-dir', `${start}^{tree}`])).replace(/\n$/, '').split('\n');
    if (!directory || `${directory.dev}:${directory.ino}` !== identity || realpathSync(currentCommon) !== common)
      throw refuse('CONFLICT', 'The Project worktree’s repository moved.');
    await mkdir(parent, {recursive: true});
    if (realpathSync(parent) !== parent) throw refuse('CONFLICT', 'The Project worktree folder moved.');

    const existed = !!lstatSync(target, {throwIfNoEntry: false});
    let clonedClean = false;
    if (!existed) {
      const added = await addWorktreeFast({root, commonDir: common, target, branch, start, startTree: startTreeOut.trim(), review: true, cloneFn, safeOnly: true});
      clonedClean = added.mode === 'clonefile';
    }

    // Verify worktree identity, HEAD commit, and index path in a single rev-parse + worktree list.
    const [check, registered] = await Promise.all([
      git(target, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-path', 'index', 'HEAD', '--symbolic-full-name', 'HEAD']),
      git(target, ['worktree', 'list', '--porcelain', '-z']),
    ]);
    if (check.code !== 0 || registered.code !== 0)
      throw refuse('CONFLICT', 'The Project worktree changed before its chat could open.');
    const [wtCommon = '', indexPath = '', headOid = '', headRef = ''] = check.stdout.replace(/\n$/, '').split('\n');
    const ref = `refs/heads/${branch}`;
    const isRegistered = existsSync(target) && realpathSync(target) === target && realpathSync(wtCommon) === common && headRef === ref &&
      registered.stdout.split('\0\0').some(block => {
        const fields = block.split('\0');
        return fields[0] === `worktree ${target}` && fields.includes(`branch ${ref}`);
      });
    if (!isRegistered || headOid !== start)
      throw refuse('CONFLICT', 'The Project worktree changed before its chat could open.');

    if (!clonedClean) {
      if (!existsSync(indexPath)) await ok(target, ['-c', 'core.sparseCheckout=false', 'read-tree', start]);
      if ((await ok(target, ['write-tree'])).trim() !== startTreeOut.trim())
        throw refuse('CONFLICT', 'The Project worktree has staged changes. Open it from the repository’s worktree list.');
      // On retry this fills only missing paths. Existing edits are never overwritten.
      await ok(target, ['checkout-index', '--all', '--quiet']);
      if ((await ok(target, ['status', '--porcelain', '--untracked-files=all'])).trim())
        throw refuse('CONFLICT', 'The Project worktree has changes. Open it from the repository’s worktree list.');
    }

    if (base) await ok(root, ['config', `branch.${branch}.auxBase`, base]);
    repo.changed(root);
  });

  const newSetup = (branch, base) => ({phase: 'running', startedAt: Date.now(), endedAt: null, branch, base, worktreePath: null, error: null, sequence: 0,
    cancelled: false, runId: null, stages: SETUP_STAGES.map(id => ({id, status: 'pending', detail: null, startedAt: null, endedAt: null}))});
  const publicSetup = setup => setup && {phase: setup.phase, branch: setup.branch, base: setup.base, startedAt: setup.startedAt, endedAt: setup.endedAt, error: setup.error,
    runId: setup.runId, sequence: setup.sequence, stages: setup.stages.map(({id, status, detail}) => ({id, status, detail}))};
  const cancelled = () => refuse('CLIENT_CLOSED_REQUEST', 'New branch was cancelled.');

  // Only an outbox setup needs proof after a daemon restart. Keep its identity beside
  // Git's own worktree record, which goes away with that checkout.
  const setupFile = target => path.join(worktreeGitDirFromPointer(target), 'aux-setup.json');
  const completedSetup = async (accountId, chat, root, status, commandId, request) => {
    if (!status.worktree || root !== path.join(status.commonDir, 'aux-worktrees', safeRef(chat.id))) return;
    const cwd = path.resolve(chat.cwd);
    if (cwd !== root && !cwd.startsWith(root + path.sep)) return;
    let note;
    try {
      note = JSON.parse(await readFile(setupFile(root), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.warn?.('[code] worktree setup metadata unavailable', {code: error.code});
      return;
    }
    if (note?.accountId !== accountId || note.sessionId !== chat.id || note.commandId !== commandId
      || note.branch !== status.branch) return;
    // A detached start has no recorded base. The card's inferred default branch is for display only.
    const recorded = await git(root, ['config', '--get', `branch.${status.branch}.auxBase`]);
    if (recorded.code !== 0 && recorded.code !== 1) return;
    if (note.base !== (recorded.stdout.trim() || null)) return;
    if (request && (note.runSetup !== (request.setup ?? true) || note.requestedBase !== request.base)) return;
    return {worktreePath: root, worktreeCommandId: commandId, branch: note.branch, base: note.base};
  };

  // Prompt admission needs live Git identity, without scanning the working tree or populating the card.
  const verifySetup = async (accountId, chat, root, commandId, request) => {
    const result = await git(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--symbolic-full-name', 'HEAD']);
    if (result.code !== 0) return;
    const [dir, commonDir, ref] = result.stdout.trimEnd().split('\n');
    if (!dir || !commonDir || dir === commonDir || !ref?.startsWith('refs/heads/')) return;
    const branch = ref.slice('refs/heads/'.length);
    return completedSetup(accountId, chat, root, {worktree: true, commonDir, branch}, commandId, request);
  };

  /** Moves the chat onto a new branch in its own worktree (code.mjs's `branch`): whole or not at all (D-11). */
  const branch = async (accountId, sessionId, input, repoOf) => {
    const id = key(accountId, sessionId);
    if (branching.has(id)) throw refuse('BAD_REQUEST', 'This chat is already moving to a branch.');
    branching.add(id);
    let setup;
    const stage = (name, status, detail) => {
      const entry = setup.stages.find(item => item.id === name);
      Object.assign(entry, {status, ...(detail !== undefined ? {detail: String(detail).slice(0, 200)} : {})}, status === 'running' ? {startedAt: Date.now()} : {endedAt: Date.now()});
      setup.sequence += 1;
      notify(accountId, sessionId);
    };
    const finish = (phase, error) => {
      Object.assign(setup, {phase, endedAt: Date.now(), error: error ? String(error).slice(0, 1000) : null});
      for (const entry of setup.stages) if (entry.status === 'running' || (entry.status === 'pending' && phase !== 'done')) entry.status = phase === 'cancelled' ? 'skipped' : entry.status === 'running' ? 'failed' : 'skipped';
      setup.sequence += 1;
      notify(accountId, sessionId);
    };
    try {
      const {session: chat, root} = await repoOf(accountId, sessionId);
      if (agentBusy(accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before moving this chat to a branch.');
      const name = (input.name?.trim() || `aux/${slug(chat.title)}-${sessionId.slice(0, 6)}`).replace(/\s+/g, '-');
      const commandId = input.commandId?.startsWith('worktree-setup:') ? input.commandId : undefined;
      if (commandId && path.basename(root) === safeRef(sessionId) && path.basename(path.dirname(root)) === 'aux-worktrees') {
        const current = await verifySetup(accountId, chat, root, commandId, input);
        if (current?.branch === name && (!input.base || current.base === input.base)) {
          return {branch: name, cwd: chat.cwd, base: current.base, worktreePath: root, runsLeft: scriptRuns.runningIn(id, root)};
        }
        throw refuse('CONFLICT', 'The current worktree doesn’t match this setup.');
      }
      const valid = await git(root, ['check-ref-format', '--branch', name]);
      if (valid.code !== 0 || name.startsWith('-')) throw refuse('BAD_REQUEST', `“${name}” isn’t a valid branch name.`);
      if (input.base && !await baseRef(root, input.base)) throw refuse('BAD_REQUEST', `There is no branch named “${input.base}”.`);
      const [headRef, commonOut] = (await ok(root, ['rev-parse', '--path-format=absolute', '--symbolic-full-name', 'HEAD', '--git-common-dir'])).trim().split('\n');
      const common = commonOut.trim();
      const base = input.review?.base ?? input.base ?? (headRef.startsWith('refs/heads/') ? headRef.slice('refs/heads/'.length) : null);
      setup = newSetup(name, base && base !== 'HEAD' ? base : null);
      setups.set(id, setup);
      notify(accountId, sessionId);

      // Fetch: non-blocking when the local remote ref is fresh (or skipped when requested), so New branch
      // doesn't stall behind network latency on repeated worktree creation.
      stage('fetch', 'running');
      const hasRemoteBase = !input.review && input.base && input.fetch !== false
        && (await git(root, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${input.base}`])).code === 0;
      if (hasRemoteBase) {
        const ageMs = fetchAgeMs(common, input.base);
        if (input.fetch !== true && ageMs < FETCH_FRESH_MS) {
          stage('fetch', 'skipped', `${input.base} (fresh)`);
          if (ageMs >= FETCH_BG_MIN_AGE_MS) {
            void git(root, ['fetch', '--no-tags', '--quiet', 'origin', input.base], {timeout: 30_000, env: {GIT_TERMINAL_PROMPT: '0'}})
              .then(res => { if (res.code === 0) lastFetched.set(`${common}\0${input.base}`, Date.now()); })
              .catch(() => {});
          }
        } else {
          const fetched = await git(root, ['fetch', '--no-tags', '--quiet', 'origin', input.base], {timeout: 60_000, env: {GIT_TERMINAL_PROMPT: '0'}});
          if (fetched.code === 0) lastFetched.set(`${common}\0${input.base}`, Date.now());
          stage('fetch', fetched.code === 0 ? 'done' : 'warning', fetched.code === 0 ? input.base : (fetched.stderr.trim().split('\n').at(-1) || 'The fetch failed.'));
        }
      } else stage('fetch', 'skipped');
      if (setup.cancelled) throw cancelled();

      // Check out: APFS clonefile cache + binary restatIndex (auto-fallback to ordinary git worktree add).
      stage('checkout', 'running');
      const startRef = input.review?.revision ?? (input.base ? await baseRef(root, input.base) : 'HEAD');
      const resolved = startRef && !startRef.startsWith('-') ? await git(root, ['rev-parse', '-q', `${startRef}^{commit}`, `${startRef}^{tree}`]) : {code: 1, stdout: ''};
      const [start = '', startTree = ''] = resolved.code === 0 ? resolved.stdout.trim().split('\n') : [];
      if (!start || !startTree) throw refuse('BAD_REQUEST', `There is no branch named “${input.base}”.`);
      const target = path.join(common, 'aux-worktrees', safeRef(sessionId));
      await mkdir(path.dirname(target), {recursive: true});
      // The repository's ready worktree, when this chat claimed it (`claimSpare`); otherwise one is made.
      const adopted = claimed.delete(sessionId) ? await oneAtATime(common, () => adoptSpare(common, target, name, start)).catch(error =>
        (logger?.warn?.('[code] the ready worktree wasn’t taken', {error: error.message}), null)) : null;
      if (!adopted) await oneAtATime(common, () => addWorktreeFast({root, commonDir: common, target, branch: name, start, startTree, review: !!input.review, cloneFn}));
      const ready = adopted?.state === 'ready';
      setup.worktreePath = target;
      // A chat working in a folder inside its checkout works in the same folder of the new one (its nearest one there).
      const inside = path.relative(realpathSync(root), realpathSync(chat.cwd));
      let cwd = inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? path.join(target, inside) : target;
      while (cwd !== target && !existsSync(cwd)) cwd = path.dirname(cwd);
      try {
        if (setup.cancelled) throw cancelled();
        if (setup.base) await oneAtATime(common, () => ok(root, ['config', `branch.${name}.auxBase`, setup.base]));
        await moveChat(accountId, chat, cwd);
      } catch (error) {
        await git(root, ['worktree', 'remove', '--force', target]);
        await git(root, ['branch', '-D', name]);
        throw error;
      }
      stage('checkout', 'done', name);
      repo.changed(root);
      turns.forgetMark(root, sessionId);
      // Short-circuit takeCheckpoint right after worktree add using `${start}^{tree}` (zero index re-scan).
      await turns.takeCheckpoint(target, sessionId, 'new branch', null, {tree: startTree, head: start});

      const mainCheckout = path.basename(common) === '.git' ? path.dirname(common) : root;
      const targetProject = projectFile(target);
      const project = targetProject.file ? targetProject : projectFile(mainCheckout);
      if (setup.cancelled) throw cancelled();
      if (ready) stage('submodules', existsSync(path.join(target, '.gitmodules')) && project.submodules !== 'none' ? 'done' : 'skipped');
      else if (!input.review && existsSync(path.join(target, '.gitmodules')) && project.submodules !== 'none') {
        stage('submodules', 'running');
        const filled = await git(target, ['submodule', 'update', '--init', ...(project.submodules === 'recursive' ? ['--recursive'] : [])], {timeout: 300_000});
        stage('submodules', filled.code === 0 ? 'done' : 'warning', filled.code === 0 ? undefined : (filled.stderr.trim().split('\n').at(-1) || 'Submodules didn’t update.'));
      } else stage('submodules', 'skipped');

      if (!ready && !input.review && input.setup !== false && (project.worktreeLayout.copy.length || project.worktreeLayout.symlink.length)) {
        await applyWorktreeLayout(mainCheckout, target, project.worktreeLayout).catch(error =>
          logger?.warn?.('[code] worktreeLayout copy/symlink had an issue', {error: error?.message ?? String(error)}),
        );
      }

      const layoutSetup = project.worktreeLayout.setup ?? [];
      const legacyScript = project.scripts.find(entry => entry.runOnWorktreeCreate);
      // A ready worktree ran its setup scripts that finish when it was made; the ones that keep running start now.
      const setupQueue = [...layoutSetup, ...(legacyScript ? [legacyScript] : [])].filter(script => !ready || script.async);
      if (setup.cancelled) throw cancelled();
      if (setupQueue.length && !input.review && input.setup !== false) {
        let failedName = null;
        for (const script of setupQueue) {
          if (setup.cancelled) throw cancelled();
          stage('setup-script', 'running', script.name);
          const {entry} = await scriptRuns.startRun(accountId, sessionId, target, script, {setup: true});
          setup.runId = entry.id;
          if (!script.async) {
            const exitCode = await entry.exited;
            if (exitCode !== 0) { failedName = script.name; break; }
          }
        }
        stage('setup-script', failedName ? 'failed' : 'done', failedName ?? setupQueue.at(-1).name);
      } else stage('setup-script', ready && layoutSetup.length + (legacyScript ? 1 : 0) ? 'done' : 'skipped');

      if (!input.review && input.setup !== false && project.runOnCreate.length) {
        for (const hook of project.runOnCreate) {
          if (setup.cancelled) throw cancelled();
          await scriptRuns.startRun(accountId, sessionId, target, hook, {server: hook.server !== false}).catch(error =>
            logger?.warn?.('[code] runOnCreate hook failed to start', {hook: hook.name, error: error?.message ?? String(error)}),
          );
        }
      }
      stage('agent', services.GlobalAgentSessionServer.getLoadedAgent(accountId, sessionId) ? 'done' : 'skipped');
      if (commandId) {
        const note = {accountId, sessionId, commandId, branch: name, base: setup.base, requestedBase: input.base, runSetup: input.setup ?? true};
        await writeFile(setupFile(target), JSON.stringify(note), {mode: 0o600, flag: 'wx'});
      }
      finish('done');
      // A New-worktree start keeps the next one ready (`keepReady`: its Project).
      if (input.keepReady) void warmSpare(accountId, input.keepReady, root).catch(error => logger?.warn?.('[code] the next worktree wasn’t made ready', {error: error.message}));
      return {branch: name, cwd, ...(commandId ? {base: setup.base, worktreePath: target} : {}), runsLeft: scriptRuns.runningIn(id, root)};
    } catch (error) {
      if (setup) {
        if (setup.cancelled && setup.runId) scriptRuns.stopById(id, setup.runId);
        finish(setup.cancelled ? 'cancelled' : 'failed', setup.cancelled ? null : error.message);
      }
      throw error;
    } finally {
      branching.delete(id);
    }
  };

  const cancelSetup = id => {
    const setup = setups.get(id);
    if (setup?.phase !== 'running') return {cancelled: false};
    setup.cancelled = true;
    return {cancelled: true};
  };

  const discard = async (accountId, sessionId) => {
    const id = key(accountId, sessionId), setup = setups.get(id);
    if (!setup?.worktreePath || !existsSync(setup.worktreePath)) return {discarded: false};
    const common = (await ok(setup.worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim(), main = path.dirname(common);
    const removed = await oneAtATime(common, () => git(main, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', setup.worktreePath]));
    if (removed.code !== 0) return {discarded: false};
    await oneAtATime(common, () => git(main, ['branch', '-d', setup.branch]));
    setups.delete(id);
    repo.changed(main);
    return {discarded: true};
  };

  const dismissSetup = id => {
    const setup = setups.get(id);
    if (setup && setup.phase !== 'running') setups.delete(id);
    return {dismissed: !!setup && setup.phase !== 'running'};
  };

  /** The worktrees New branch made in a repository, and whether each can go. Preloads shared config,
   * refs, and default branch once per call instead of spawning sequential per-worktree config/ref lookups. */
  const auxWorktrees = async (accountId, root, here) => {
    const [porcelain, configOut, originHeadOut, refsOut] = await Promise.all([
      ok(root, ['worktree', 'list', '--porcelain']),
      git(root, ['config', '--list', '-z']),
      git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
      git(root, ['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/heads', 'refs/remotes/origin']),
    ]);
    const blocks = porcelain.split('\n\n').map(block => block.split('\n'));
    const main = blocks[0]?.find(line => line.startsWith('worktree '))?.slice(9) ?? root;
    const entries = blocks.map(lines => ({path: lines.find(line => line.startsWith('worktree '))?.slice(9),
      branch: lines.find(line => line.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? null, locked: lines.some(line => line.startsWith('locked'))}))
      .filter(entry => entry.path && path.basename(path.dirname(entry.path)) === 'aux-worktrees' && !noteOf(entry.path));
    if (!entries.length) return {main, worktrees: []};

    const settings = configOut.code === 0 ? settingsIn(configOut.stdout) : null;
    const refOids = new Map();
    if (refsOut.code === 0) {
      for (const line of refsOut.stdout.split('\n')) {
        const tab = line.indexOf('\t');
        if (tab > 0) refOids.set(line.slice(0, tab), line.slice(tab + 1));
      }
    }
    const defaultBranch = (originHeadOut.code === 0 && originHeadOut.stdout.trim() ? originHeadOut.stdout.trim().replace(/^origin\//, '') : null)
      ?? DEFAULT_BRANCHES.find(name => refOids.has(`refs/heads/${name}`) || refOids.has(`refs/remotes/origin/${name}`))
      ?? null;
    const baseRefMemo = new Map();
    const resolveBaseRef = async base => {
      if (!base) return null;
      if (baseRefMemo.has(base)) return baseRefMemo.get(base);
      const localRef = `refs/heads/${base}`, remoteRef = `refs/remotes/origin/${base}`;
      const localOid = refOids.get(localRef), remoteOid = refOids.get(remoteRef);
      const promise = (async () => {
        if (localOid && remoteOid && localOid !== remoteOid
          && (await git(root, ['merge-base', '--is-ancestor', localOid, remoteOid])).code === 0) return remoteRef;
        return localOid ? localRef : remoteOid ? remoteRef : await baseRef(root, base);
      })();
      baseRefMemo.set(base, promise);
      return promise;
    };

    const worktrees = await Promise.all(entries.map(async entry => {
      const owner = services.SessionStore.get(accountId, path.basename(entry.path)), exists = existsSync(entry.path);
      const recorded = entry.branch && settings ? settingOf(settings, `branch.${entry.branch}.auxBase`).trim() : '';
      const base = entry.branch && entry.branch !== 'HEAD'
        ? ((recorded || defaultBranch) && (recorded || defaultBranch) !== entry.branch ? (recorded || defaultBranch) : null)
        : null;
      const [dirty, ref] = await Promise.all([
        exists ? git(entry.path, ['-c', 'status.showUntrackedFiles=normal', 'status', '--porcelain', '--ignore-submodules=none']).then(r => r.stdout.trim() !== '') : false,
        resolveBaseRef(base),
      ]);
      const branchOid = entry.branch ? refOids.get(`refs/heads/${entry.branch}`) : null;
      const refOid = ref ? refOids.get(ref) : null;
      const merged = !!entry.branch && (
        (!!ref && ((branchOid && refOid && branchOid === refOid)
          || (await git(root, ['merge-base', '--is-ancestor', branchOid ?? `refs/heads/${entry.branch}`, refOid ?? ref])).code === 0))
        || repo.prOf(entry.path, entry.branch)?.state === 'merged'
      );
      const running = !!owner && agentBusy(accountId, owner), current = !!here && path.resolve(here) === path.resolve(entry.path);
      const updated = owner?.updatedAt ? new Date(owner.updatedAt).getTime() : null;
      const reason = current ? 'current' : running ? 'running' : entry.locked ? 'locked' : dirty ? 'dirty' : null;
      return {path: entry.path, branch: entry.branch, base, sessionId: owner?.id ?? null, title: owner?.title ?? null, archived: !!owner?.archivedAt, deleted: !owner,
        merged, dirty, running, locked: entry.locked, current, missing: !exists, idleDays: updated ? Math.floor((Date.now() - updated) / 86_400_000) : null, removable: !reason, reason};
    }));
    return {main, worktrees};
  };

  const removeWorktree = async (accountId, chat, root, target) => {
    const {main, worktrees} = await auxWorktrees(accountId, root, chat.cwd), entry = worktrees.find(item => item.path === path.resolve(target));
    if (!entry) throw refuse('NOT_FOUND', 'That isn’t one of this repository’s worktrees.');
    if (!entry.removable) throw refuse('PRECONDITION_FAILED', WORKTREE_REFUSALS[entry.reason]);
    const result = entry.missing ? await git(root, ['worktree', 'prune']) : await git(root, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', entry.path]);
    if (result.code !== 0) throw refuse('PRECONDITION_FAILED', (result.stderr || result.stdout).trim().replace(/^fatal: /, '') || 'Git didn’t remove the worktree.');
    const owner = entry.sessionId && services.SessionStore.get(accountId, entry.sessionId);
    if (owner && !owner.archivedAt && path.resolve(owner.cwd ?? '') === entry.path) await moveChat(accountId, owner, main);
    repo.changed(root);
    return {removed: true};
  };

  const relocate = async (accountId, chat, cwd) => {
    const target = path.resolve(cwd);
    if (agentBusy(accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before moving this chat.');
    if (!existsSync(target) || !statSync(target).isDirectory()) throw refuse('BAD_REQUEST', 'That folder doesn’t exist.');
    await moveChat(accountId, chat, target);
    return {cwd: target};
  };

  /** The worktree New branch made that `cwd` is in (its root, `…/aux-worktrees/<id>`), when it's in one: a chat may work in a
   * folder inside it. */
  const auxWorktreeOf = cwd => {
    const parts = (cwd ?? '').split(path.sep), at = parts.lastIndexOf('aux-worktrees');
    return at > 0 && parts.length > at + 1 ? parts.slice(0, at + 2).join(path.sep) : null;
  };

  const checkoutFromWorktreePath = (cwd, accountId, chat) => {
    const parts = (cwd ?? '').split(path.sep), at = parts.lastIndexOf('aux-worktrees');
    const derived = at > 1 && parts[at - 1] === '.git' ? parts.slice(0, at - 1).join(path.sep) : null;
    if (derived && existsSync(derived)) return derived;
    const project = chat?.projectId ? services.ProjectStore?.get?.(accountId, chat.projectId) : null;
    if (project?.workspacePath && existsSync(project.workspacePath)) return project.workspacePath;
    return null;
  };

  const missingFolder = (accountId, chat) => {
    if (!chat.cwd || repo.ownFolder(accountId, chat) || existsSync(chat.cwd)) return null;
    const checkout = checkoutFromWorktreePath(chat.cwd, accountId, chat);
    return {cwd: chat.cwd, checkout};
  };

  /** Rich inspection for missing worktree folder or externally deleted branch. */
  const missingFolderInfo = async (accountId, chat) => {
    if (!chat?.cwd || repo.ownFolder(accountId, chat)) return null;
    const exists = existsSync(chat.cwd);
    const isAuxWorktree = !!auxWorktreeOf(chat.cwd);
    let reason = exists ? null : 'folder-missing';
    let checkout = checkoutFromWorktreePath(chat.cwd, accountId, chat);

    if (exists && isAuxWorktree) {
      // Detect broken `.git` worktree pointer or externally deleted branch ref.
      const headCheck = await git(chat.cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
      if (headCheck.code !== 0) {
        const sym = await git(chat.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        reason = sym.code === 0 ? 'branch-deleted' : 'worktree-pruned';
      }
    }
    if (!reason) return null;

    let originalBranch = null;
    let branchExists = false;
    let remoteBranchExists = false;
    let baseBranch = null;
    let prunable = false;

    if (checkout) {
      const [porcelain, refsOut, originHead] = await Promise.all([
        git(checkout, ['worktree', 'list', '--porcelain']),
        git(checkout, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin']),
        git(checkout, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
      ]);
      const refs = new Set(refsOut.code === 0 ? refsOut.stdout.split('\n').filter(Boolean) : []);
      if (porcelain.code === 0) {
        for (const block of porcelain.stdout.split('\n\n')) {
          const lines = block.split('\n');
          const wtPath = lines.find(l => l.startsWith('worktree '))?.slice(9);
          if (wtPath && path.resolve(wtPath) === path.resolve(auxWorktreeOf(chat.cwd) ?? chat.cwd)) {
            originalBranch = lines.find(l => l.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? null;
            prunable = lines.some(l => l.startsWith('prunable'));
          }
        }
      }
      if (!originalBranch && exists) {
        const sym = await git(chat.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (sym.code === 0 && sym.stdout.trim()) originalBranch = sym.stdout.trim();
      }
      if (originalBranch) {
        branchExists = refs.has(`refs/heads/${originalBranch}`);
        remoteBranchExists = refs.has(`refs/remotes/origin/${originalBranch}`);
        const recordedBase = await git(checkout, ['config', '--get', `branch.${originalBranch}.auxBase`]);
        if (recordedBase.code === 0 && recordedBase.stdout.trim()) baseBranch = recordedBase.stdout.trim();
      }
      if (!baseBranch) {
        const originDefault = originHead.code === 0 ? originHead.stdout.trim().replace(/^origin\//, '') : '';
        baseBranch = originDefault
          || DEFAULT_BRANCHES.find(name => refs.has(`refs/heads/${name}`) || refs.has(`refs/remotes/origin/${name}`))
          || (await git(checkout, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
          || null;
      }
    }

    return {
      cwd: chat.cwd,
      checkout,
      reason,
      originalBranch,
      branchExists,
      remoteBranchExists,
      baseBranch,
      prunable,
    };
  };

  /** Recovers a chat whose worktree folder or branch was deleted externally (`recreate` | `checkout` | `relocate`). */
  const recoverWorktree = async (accountId, chat, {mode, branch: requestedBranch, cwd: requestedCwd}) => {
    if (agentBusy(accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before recovering this worktree.');
    if (mode === 'relocate') {
      if (!requestedCwd) throw refuse('BAD_REQUEST', 'Choose a folder to move this chat to.');
      return relocate(accountId, chat, requestedCwd);
    }

    const info = await missingFolderInfo(accountId, chat);
    const checkout = info?.checkout ?? checkoutFromWorktreePath(chat.cwd, accountId, chat);
    if (!checkout || !existsSync(checkout)) {
      throw refuse('PRECONDITION_FAILED', 'The main repository checkout is no longer available. Choose a folder instead.');
    }

    const commonRes = await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (commonRes.code !== 0) {
      if (mode === 'checkout') return relocate(accountId, chat, checkout);
      throw refuse('PRECONDITION_FAILED', 'The main checkout is no longer a Git repository.');
    }
    const common = commonRes.stdout.trim();

    if (mode === 'checkout') {
      await oneAtATime(common, () => git(checkout, ['worktree', 'prune']));
      await moveChat(accountId, chat, checkout);
      repo.changed(checkout);
      return {cwd: checkout, recreated: false};
    }

    // mode === 'recreate'
    const branchName = (requestedBranch?.trim() || info?.originalBranch || `aux/recovered-${chat.id.slice(0, 6)}`).replace(/\s+/g, '-');
    const valid = await git(checkout, ['check-ref-format', '--branch', branchName]);
    if (valid.code !== 0 || branchName.startsWith('-')) {
      throw refuse('BAD_REQUEST', `“${branchName}” isn’t a valid branch name.`);
    }

    const realCommon = realpathSync(common);
    const worktreesRoot = path.join(realCommon, 'aux-worktrees');
    let target = path.join(worktreesRoot, safeRef(chat.id));
    if (chat.cwd) {
      const candidate = path.resolve(chat.cwd);
      const candidateParent = path.dirname(candidate);
      let resolvedParent = candidateParent;
      try {
        if (existsSync(candidateParent)) resolvedParent = realpathSync(candidateParent);
      } catch {
        resolvedParent = '';
      }
      const leaf = path.basename(candidate);
      if (resolvedParent === worktreesRoot && leaf && leaf !== '.' && leaf !== '..') {
        target = path.join(worktreesRoot, leaf);
      }
    }

    await oneAtATime(common, async () => {
      // Remove broken leftover directory ONLY inside this repo's `aux-worktrees` root before recreating.
      const existingStat = lstatSync(target, {throwIfNoEntry: false});
      if (existingStat && isWithinRoot(worktreesRoot, target) && path.dirname(target) === worktreesRoot) {
        const parentReal = existsSync(worktreesRoot) ? realpathSync(worktreesRoot) : null;
        if (parentReal === worktreesRoot) {
          if (existingStat.isSymbolicLink()) {
            await unlink(target);
          } else {
            const check = await git(target, ['rev-parse', '--verify', '-q', 'HEAD']);
            if (check.code !== 0) await rm(target, {recursive: true, force: true});
          }
        }
      }
      await git(checkout, ['worktree', 'prune']);
      await mkdir(worktreesRoot, {recursive: true});

      const localRef = await git(checkout, ['rev-parse', '--verify', '-q', `refs/heads/${branchName}`]);
      const remoteRef = await git(checkout, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branchName}`]);

      if (localRef.code === 0) {
        const attached = await git(checkout, ['worktree', 'add', target, branchName]);
        if (attached.code !== 0) {
          throw refuse('CONFLICT', (attached.stderr || attached.stdout).trim().replace(/^fatal: /, '') || 'Could not reattach that branch.');
        }
      } else if (remoteRef.code === 0) {
        await ok(checkout, ['worktree', 'add', '-b', branchName, target, `refs/remotes/origin/${branchName}`]);
      } else {
        const start = (info?.baseBranch && await baseRef(checkout, info.baseBranch)) || 'HEAD';
        await ok(checkout, ['worktree', 'add', '-b', branchName, target, start]);
        if (info?.baseBranch) await git(checkout, ['config', `branch.${branchName}.auxBase`, info.baseBranch]);
      }
    });

    const project = projectFile(target).file ? projectFile(target) : projectFile(checkout);
    if (project.worktreeLayout.copy.length || project.worktreeLayout.symlink.length) {
      await applyWorktreeLayout(checkout, target, project.worktreeLayout).catch(() => {});
    }

    await moveChat(accountId, chat, target);
    repo.changed(checkout);
    return {cwd: target, branch: branchName, recreated: true};
  };

  /** Runs `aux.json` lifecycle actions when a thread settles: stop dev servers (`stopOnSettle`), run
   * `runOnSettle` hooks, and remove clean merged `aux-worktrees` worktrees when configured. */
  const onThreadSettled = async (accountId, sessionId) => {
    const id = key(accountId, sessionId);
    const chat = services.SessionStore.get(accountId, sessionId);
    if (!chat) return {stoppedServers: false, hooksRun: 0, removedWorktree: null};

    const checkout = checkoutFromWorktreePath(chat.cwd, accountId, chat);
    const cwdExists = Boolean(chat.cwd && existsSync(chat.cwd));
    const rootForConfig = cwdExists ? (await git(chat.cwd, ['rev-parse', '--show-toplevel']).then(r => (r.code === 0 ? r.stdout.trim() : null)).catch(() => null)) ?? chat.cwd : checkout;
    const project = rootForConfig ? (projectFile(rootForConfig).file ? projectFile(rootForConfig) : (checkout ? projectFile(checkout) : projectFile(rootForConfig))) : null;

    let stoppedServers = false;
    if (project?.stopOnSettle !== false && scriptRuns.isRunning(id)) {
      await scriptRuns.stopChat(id);
      stoppedServers = true;
    }

    let hooksRun = 0;
    if (cwdExists && project?.runOnSettle?.length) {
      const env = {...await toolEnv(), FORCE_COLOR: '0'};
      for (const hook of project.runOnSettle) {
        const res = await run('/bin/sh', ['-c', hook.command], {cwd: chat.cwd, env, timeout: hook.timeoutMs ?? 30_000}).catch(error => ({code: -1, stderr: error?.message ?? ''}));
        hooksRun += 1;
        if (res.code !== 0) {
          logger?.warn?.('[code] runOnSettle hook returned non-zero', {hook: hook.name, code: res.code});
        }
      }
    }

    let removedWorktree = null;
    const ownWorktree = auxWorktreeOf(chat.cwd);
    if (ownWorktree && checkout && project?.worktreeCleanup?.removeMergedOnSettle) {
      const {main, worktrees} = await auxWorktrees(accountId, checkout, null).catch(() => ({main: checkout, worktrees: []}));
      const entry = worktrees.find(item => path.resolve(item.path) === path.resolve(ownWorktree));
      if (entry && entry.merged && !entry.dirty && !entry.running && !entry.locked) {
        await moveChat(accountId, chat, main);
        const removed = entry.missing
          ? await git(main, ['worktree', 'prune'])
          : await git(main, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', entry.path]);
        if (removed.code === 0) {
          removedWorktree = entry.path;
          if (project.worktreeCleanup.deleteMergedBranch && entry.branch) {
            await git(main, ['branch', '-d', entry.branch]).catch(() => {});
          }
          repo.changed(main);
        }
      }
    }

    return {stoppedServers, hooksRun, removedWorktree};
  };

  /** Applies `aux.json` `worktreeCleanup` policy (missing, merged, or archived-idle clean worktrees). */
  const cleanupWorktrees = async (accountId, chat, root) => {
    const {main, worktrees} = await auxWorktrees(accountId, root, chat.cwd);
    const policy = projectFile(main).worktreeCleanup;
    const removed = [];
    const kept = [];

    for (const entry of worktrees) {
      if (!entry.removable) {
        kept.push({path: entry.path, branch: entry.branch, reason: entry.reason ?? 'protected'});
        continue;
      }
      const idleMatch = Boolean(policy.idleDays && entry.archived && entry.idleDays !== null && entry.idleDays >= policy.idleDays);
      const cleanupReason = entry.missing ? 'missing' : entry.merged ? 'merged' : idleMatch ? 'idle' : null;
      if (!cleanupReason) {
        kept.push({path: entry.path, branch: entry.branch, reason: 'active'});
        continue;
      }
      const res = entry.missing
        ? await git(main, ['worktree', 'prune'])
        : await git(main, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', entry.path]);
      if (res.code !== 0) {
        kept.push({path: entry.path, branch: entry.branch, reason: 'remove-failed'});
        continue;
      }
      const owner = entry.sessionId && services.SessionStore.get(accountId, entry.sessionId);
      if (owner && !owner.archivedAt && path.resolve(owner.cwd ?? '') === path.resolve(entry.path)) {
        await moveChat(accountId, owner, main);
      }
      if (entry.merged && policy.deleteMergedBranch && entry.branch) {
        await git(main, ['branch', '-d', entry.branch]).catch(() => {});
      }
      removed.push({path: entry.path, branch: entry.branch, reason: cleanupReason});
    }

    if (removed.length) repo.changed(main);
    return {removed, kept};
  };

  // Merge into base: a worktree's branch goes into the branch it started from, by a merge commit,
  // one squashed commit or a rebase, then the worktree can go. The result is built without touching any working tree
  // (`merge-tree --write-tree`, `commit-tree`), so a conflict leaves both sides as they were; the base then moves
  // forward where it is checked out (fast-forward only) or as a ref. Commits are the person's: their own identity, and
  // no program the repository names runs.
  const undoable = new Map();
  const asPerson = (cwd, args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], {cwd, timeout: 120_000,
    env: {GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'}});
  const lines = text => text.split('\n').map(line => line.trim()).filter(Boolean);
  /** The paths `git status --porcelain -z` names, a rename's or copy's source left out. */
  const statusPaths = listed => {
    const fields = listed.split('\0'), paths = [];
    for (let at = 0; fields[at]; at += 1) {
      paths.push(fields[at].slice(3));
      if (/^[RC]|^.[RC]/.test(fields[at])) at += 1;
    }
    return paths;
  };
  const revision = async (root, ref) => {
    const result = await git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
    return result.code === 0 ? result.stdout.trim() : null;
  };
  /** Where each branch is checked out, from `git worktree list`. */
  const checkouts = async root => {
    const listed = await ok(root, ['worktree', 'list', '--porcelain', '-z']), found = new Map();
    for (const block of listed.split('\0\0')) {
      const fields = block.split('\0'), tree = fields.find(field => field.startsWith('worktree '))?.slice(9);
      const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice(18);
      if (tree && branch) found.set(branch, tree);
    }
    return found;
  };
  /** What stops a checkout taking a fast-forward: a Git operation half done, or changes to tracked files. */
  const checkoutBlock = async checkout => {
    const operations = (await ok(checkout, ['rev-parse', '--path-format=absolute', ...['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
      .flatMap(name => ['--git-path', name])])).trimEnd().split('\n');
    const operation = operations.find(file => existsSync(file));
    if (operation) return {reason: 'busy', checkout, operation: path.basename(operation) === 'MERGE_HEAD' ? 'merge' : /rebase/.test(operation) ? 'rebase' : 'cherry-pick'};
    const changed = statusPaths((await git(checkout, ['status', '--porcelain', '-z', '--untracked-files=no'])).stdout);
    return changed.length ? {reason: 'dirty', checkout, count: changed.length, files: changed.slice(0, 20)} : null;
  };
  /** The project file's word on removing a worktree once it is merged; on when it says nothing. */
  const removeAfterMerge = main => {
    const {file} = projectFile(main);
    let cleanup = null;
    try { cleanup = file && JSON.parse(readFileSync(path.join(main, file), 'utf8'))?.worktreeCleanup; } catch {}
    return typeof cleanup?.removeAfterMerge === 'boolean' ? cleanup.removeAfterMerge
      : typeof cleanup?.removeMergedOnSettle === 'boolean' ? cleanup.removeMergedOnSettle : true;
  };

  const mergeState = async (accountId, chat, root, target) => {
    const {main, worktrees} = await auxWorktrees(accountId, root, chat.cwd), wanted = path.resolve(target ?? chat.cwd ?? '');
    const entry = worktrees.find(item => item.path === wanted);
    if (!entry) throw refuse('NOT_FOUND', 'That isn’t one of this repository’s worktrees.');
    if (!entry.branch || entry.branch === 'HEAD') throw refuse('PRECONDITION_FAILED', 'That worktree isn’t on a branch.');
    if (!entry.base) throw refuse('PRECONDITION_FAILED', 'This branch has no base to merge into.');
    if (entry.missing) throw refuse('PRECONDITION_FAILED', 'That worktree’s folder is gone.');
    const [where, local, branchHead] = await Promise.all([checkouts(root), revision(root, `refs/heads/${entry.base}`), revision(root, `refs/heads/${entry.branch}`)]);
    const baseHead = local ?? await revision(root, await baseRef(root, entry.base) ?? entry.base);
    if (!baseHead || !branchHead) throw refuse('PRECONDITION_FAILED', `Aux can’t find ${entry.base} in this repository.`);
    const checkout = local ? where.get(entry.base) ?? null : null;
    const [ahead, behind, changes] = await Promise.all([
      ok(root, ['rev-list', '--count', `${baseHead}..${branchHead}`]).then(Number),
      ok(root, ['rev-list', '--count', `${branchHead}..${baseHead}`]).then(Number),
      git(entry.path, ['-c', 'status.showUntrackedFiles=normal', 'status', '--porcelain', '-z']).then(result => statusPaths(result.stdout).length),
    ]);
    const blocked = entry.running ? {reason: 'running'} : checkout ? await checkoutBlock(checkout) : null;
    return {entry, main, checkout, baseHead, branchHead, hasLocalBase: !!local, ahead, behind, changes, blocked};
  };

  /** What merging the worktree at `target` (the chat's own when none) would do, and what stands in its way. */
  const mergePlan = async (accountId, chat, root, target) => {
    const {entry, main, checkout, ahead, behind, changes, blocked} = await mergeState(accountId, chat, root, target);
    return {worktree: entry.path, branch: entry.branch, base: entry.base, main, checkout, own: entry.current, ahead, behind, changes, blocked,
      locked: entry.locked, removeAfter: removeAfterMerge(main)};
  };

  /** The squashed change, as the commit dialog's message writer reads a change: from the base to the merged tree. */
  const squashPreview = async (accountId, chat, root, target) => {
    const {entry, baseHead, branchHead} = await mergeState(accountId, chat, root, target);
    const merged = await git(root, ['merge-tree', '--write-tree', '--no-messages', baseHead, branchHead]);
    const tree = merged.code === 0 ? merged.stdout.split('\n')[0].trim() : (await ok(root, ['rev-parse', `${branchHead}^{tree}`])).trim();
    return {from: baseHead, tree, branch: `refs/heads/${entry.base}`, files: []};
  };
  /** A squash message without a model: the one commit's own, or the first commit's subject with each commit listed. */
  const squashFallback = async (root, baseHead, branchHead) => {
    const log = await ok(root, ['log', '--reverse', '--format=%H', `${baseHead}..${branchHead}`]), commits = lines(log);
    if (commits.length === 1) return (await ok(root, ['log', '-1', '--format=%B', commits[0]])).trim();
    const subjects = lines(await ok(root, ['log', '--reverse', '--format=%s', `${baseHead}..${branchHead}`]));
    return [subjects[0], subjects.map(subject => `- ${subject}`).join('\n')].join('\n\n');
  };
  const mergeMessage = async (accountId, chat, root, target, write) => {
    const preview = await squashPreview(accountId, chat, root, target);
    try {
      if (write) return await write(preview);
    } catch (error) {
      logger?.warn?.('[code] the squash message couldn’t be written', {error: error.message});
    }
    const {baseHead, branchHead} = await mergeState(accountId, chat, root, target);
    return {message: await squashFallback(root, baseHead, branchHead)};
  };

  const mergeWorktree = async (accountId, chat, root, {worktree: target, strategy, message, remove}) => {
    const common = (await ok(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    return oneAtATime(common, async () => {
      const state = await mergeState(accountId, chat, root, target), {entry, main, checkout, baseHead} = state;
      if (state.blocked) return {status: 'blocked', blocked: state.blocked};
      if (state.changes) throw refuse('PRECONDITION_FAILED', 'Commit the worktree’s changes first.');
      if (remove && entry.locked) throw refuse('PRECONDITION_FAILED', WORKTREE_REFUSALS.locked);
      let branchHead = state.branchHead, next = null;
      if (state.ahead && strategy === 'rebase') {
        if (state.behind) {
          const rebased = await asPerson(entry.path, ['rebase', '--no-autostash', baseHead]);
          if (rebased.code !== 0) {
            const files = lines((await git(entry.path, ['diff', '--name-only', '--diff-filter=U'])).stdout);
            await asPerson(entry.path, ['rebase', '--abort']);
            return {status: 'conflict', files};
          }
          branchHead = (await ok(entry.path, ['rev-parse', 'HEAD'])).trim();
        }
        next = branchHead;
      } else if (state.ahead) {
        const merged = await git(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', baseHead, branchHead]);
        if (merged.code === 1) return {status: 'conflict', files: [...new Set(lines(merged.stdout).slice(1))]};
        if (merged.code !== 0) throw refuse('PRECONDITION_FAILED', (merged.stderr || merged.stdout).trim() || 'Git couldn’t merge these branches.');
        const text = message?.trim() || (strategy === 'squash' ? await squashFallback(root, baseHead, branchHead) : `Merge branch '${entry.branch}' into ${entry.base}`);
        const parents = strategy === 'squash' ? [baseHead] : [baseHead, branchHead];
        const made = await asPerson(root, ['commit-tree', lines(merged.stdout)[0], ...parents.flatMap(parent => ['-p', parent]), '-m', text]);
        if (made.code !== 0) throw refuse('PRECONDITION_FAILED', made.stderr.trim() || 'Git couldn’t write the merge commit.');
        next = made.stdout.trim();
      }
      if (next) {
        const moved = checkout ? await git(checkout, ['merge', '--ff-only', '--no-stat', next])
          : await git(root, ['update-ref', '-m', `aux: ${strategy} ${entry.branch}`, `refs/heads/${entry.base}`, next, state.hasLocalBase ? baseHead : '']);
        if (moved.code !== 0) return {status: 'blocked', blocked: {reason: 'git', checkout, message: (moved.stderr || moved.stdout).trim().replace(/^(?:fatal|error): /, '')}};
      }
      const id = next ? randomBytes(9).toString('hex') : null;
      if (id) undoable.set(id, {accountId, base: entry.base, before: state.hasLocalBase ? baseHead : null, after: next, checkout, branch: entry.branch, branchHead});
      let removed = false, deletedBranch = false;
      if (remove) {
        if (entry.current) await moveChat(accountId, chat, main);
        ({removed} = await removeWorktree(accountId, {...chat, cwd: entry.current ? main : chat.cwd}, main, entry.path));
        if (strategy !== 'squash' && projectFile(main).worktreeCleanup.deleteMergedBranch)
          deletedBranch = (await git(main, ['branch', '-d', entry.branch])).code === 0;
      }
      repo.changed(entry.current && removed ? main : root);
      if (checkout) repo.changed(checkout);
      return {status: next ? 'merged' : 'up-to-date', strategy, base: entry.base, branch: entry.branch, commit: next, removed, deletedBranch,
        moved: remove && entry.current ? main : null, undo: id};
    });
  };

  /** Puts the base back where it was before a merge, when nothing has moved it since; a branch the merge deleted
   * comes back too. The worktree, if it went, stays gone: its branch still holds the work. */
  const undoMerge = async (accountId, root, id) => {
    const record = undoable.get(id);
    if (!record || record.accountId !== accountId) throw refuse('NOT_FOUND', 'There’s nothing to undo.');
    if (await revision(root, `refs/heads/${record.base}`) !== record.after) throw refuse('CONFLICT', `${record.base} has moved since. Aux left it as it is.`);
    const checkout = (await checkouts(root)).get(record.base);
    const reset = !record.before ? await git(root, ['update-ref', '-d', `refs/heads/${record.base}`, record.after])
      : checkout ? await git(checkout, ['reset', '--keep', record.before])
      : await git(root, ['update-ref', '-m', 'aux: undo merge', `refs/heads/${record.base}`, record.before, record.after]);
    if (reset.code !== 0) throw refuse('PRECONDITION_FAILED', (reset.stderr || reset.stdout).trim().replace(/^(?:fatal|error): /, '') || 'Git couldn’t undo the merge.');
    if (!await revision(root, `refs/heads/${record.branch}`)) await git(root, ['branch', record.branch, record.branchHead]);
    undoable.delete(id);
    repo.changed(root);
    if (checkout) repo.changed(checkout);
    return {undone: true};
  };

  return {completedSetup, verifySetup, setupOf: id => publicSetup(setups.get(id)) ?? null, branch, warmSpare, claimSpare, releaseSpare, dropProjectSpares, discard, cancelSetup, dismissSetup, worktrees: async (accountId, chat, root) =>
    ({worktrees: (await auxWorktrees(accountId, root, chat.cwd)).worktrees}), removeWorktree, cleanupWorktrees, relocate, missingFolder, missingFolderInfo, recoverWorktree, onThreadSettled, prepareProjectWorktree, sameProjectWorktree,
    mergePlan, mergeMessage, mergeWorktree, undoMerge,
    // SSH Projects: a chat moved to a worktree on its host (code-ssh-worktrees.mjs), keyed as that folder there.
    moveChat};
}
