/* See THIRD_PARTY.md for applicable source credits. */
import {createHash, randomBytes} from 'node:crypto';
import {existsSync, lstatSync, realpathSync, statSync} from 'node:fs';
import {copyFile, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, utimes, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {commitComparison} from './code-commit-diff.mjs';
import {EMPTY_TREE, baseOf, baseRef, git, ok, repositoryView, safeRef, settingOf} from './code-git.mjs';
import {readIndexEntries} from './code-index-stat.mjs';

const MAX_DIFF = 400_000;
const MAX_VERSION = 512 * 1024;
const SCRATCH_INDEX_MAX = 32;
const SCRATCH_INDEX_IDLE_MS = 14 * 86_400_000;
const SCRATCH_SWEEP_INTERVAL_MS = 3_600_000;
const SNAPSHOT_CACHE_MAX = 64;
const MODE_GITLINK = 0o160000;

const indexLocks = new Map();
const lastSweptByDir = new Map();
const snapshotCache = new Map();

function withIndexLock(lockKey, work) {
  const previous = indexLocks.get(lockKey) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  indexLocks.set(lockKey, next);
  return next.finally(() => { if (indexLocks.get(lockKey) === next) indexLocks.delete(lockKey); });
}

function canonicalOf(root) {
  try { return realpathSync(root); } catch { return path.resolve(root); }
}

function lstatStamp(file) {
  try {
    const st = lstatSync(file, {bigint: true});
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return '-';
  }
}

function statStamp(file) {
  try {
    const st = statSync(file, {bigint: true});
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return '-';
  }
}

/** Invalidate cached `snapshotTree(root)` entries (called when `code-watch.mjs` or Aux changes files). */
export function invalidateSnapshot(root) {
  if (!root) return;
  snapshotCache.delete(canonicalOf(root));
  snapshotCache.delete(path.resolve(root));
}

function resolveUserPath(filePath, baseDir) {
  if (!filePath) return null;
  if (filePath.startsWith('~/')) return path.join(homedir(), filePath.slice(2));
  return path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath);
}

/** Stat fingerprint of config and attribute files affecting how Git indexes/filters the working tree. */
function scratchIndexFingerprint(root, view) {
  const attrsSetting = settingOf(view.settings ?? [], 'core.attributesfile').trim();
  const autocrlf = settingOf(view.settings ?? [], 'core.autocrlf');
  const eol = settingOf(view.settings ?? [], 'core.eol');
  const symlinks = settingOf(view.settings ?? [], 'core.symlinks');
  const filemode = settingOf(view.settings ?? [], 'core.filemode');
  const precompose = settingOf(view.settings ?? [], 'core.precomposeunicode');
  const globalConfig = process.env.GIT_CONFIG_GLOBAL || path.join(homedir(), '.gitconfig');
  const xdgConfig = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'git', 'config');
  const xdgAttrs = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'git', 'attributes');
  const files = [
    path.join(view.commonDir, 'config'),
    path.join(view.gitDir, 'config.worktree'),
    path.join(view.commonDir, 'info', 'attributes'),
    path.join(root, '.gitattributes'),
    globalConfig,
    xdgConfig,
    xdgAttrs,
    ...(attrsSetting ? [resolveUserPath(attrsSetting, root)] : []),
  ];
  const raw = `${files.map(statStamp).join('|')}#${autocrlf}|${eol}|${symlinks}|${filemode}|${precompose}`;
  return createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

async function sweepScratchIndexes(indexDir, activeBase) {
  const now = Date.now();
  const last = lastSweptByDir.get(indexDir) ?? 0;
  let names;
  try {
    names = await readdir(indexDir);
  } catch {
    return;
  }
  const indexNames = names.filter(name => !name.endsWith('.meta.json') && !name.endsWith('.lock') && !name.includes('.tmp'));
  if (indexNames.length <= SCRATCH_INDEX_MAX && now - last < SCRATCH_SWEEP_INTERVAL_MS) return;
  lastSweptByDir.set(indexDir, now);

  const items = await Promise.all(indexNames.map(async name => {
    const file = path.join(indexDir, name);
    const metaFile = `${file}.meta.json`;
    let lastUsedAt = 0;
    try {
      const meta = JSON.parse(await readFile(metaFile, 'utf8'));
      lastUsedAt = Number(meta?.lastUsedAt) || 0;
    } catch {}
    if (!lastUsedAt) {
      lastUsedAt = await stat(file).then(st => st.mtimeMs, () => 0);
    }
    return {name, file, metaFile, lastUsedAt};
  }));

  items.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  const remove = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.name === activeBase || indexLocks.has(item.file)) continue;
    if (i >= SCRATCH_INDEX_MAX || (item.lastUsedAt > 0 && now - item.lastUsedAt > SCRATCH_INDEX_IDLE_MS)) {
      remove.push(item);
    }
  }
  await Promise.all(remove.flatMap(item => [
    unlink(item.file).catch(() => {}),
    unlink(item.metaFile).catch(() => {}),
  ]));
}

async function readMeta(metaFile) {
  try {
    return JSON.parse(await readFile(metaFile, 'utf8'));
  } catch {
    return null;
  }
}

async function writeMeta(metaFile, meta) {
  const temporary = `${metaFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(meta));
  await rename(temporary, metaFile).catch(async error => {
    await unlink(temporary).catch(() => {});
    throw error;
  });
}

async function seedScratchIndex(root, indexPath, view, env) {
  await unlink(indexPath).catch(() => {});
  const copied = await stat(view.indexPath).then(async written => {
    await copyFile(view.indexPath, indexPath);
    await utimes(indexPath, written.atime, written.mtime);
    return true;
  }).catch(() => false);
  if (!copied) {
    const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (head.code === 0) await ok(root, ['read-tree', 'HEAD'], {env});
  }
}

async function listTrackedAndGitlinks(root, indexPath, env) {
  const parsed = readIndexEntries(indexPath);
  if (parsed) {
    const tracked = new Set();
    const gitlinks = new Set();
    for (const entry of parsed.entries) {
      tracked.add(entry.path);
      if (entry.mode === MODE_GITLINK) gitlinks.add(entry.path);
    }
    return {tracked, gitlinks};
  }
  const out = await git(root, ['ls-files', '-s', '-z'], {env});
  const tracked = new Set();
  const gitlinks = new Set();
  if (out.code === 0) {
    for (const entry of out.stdout.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const filePath = entry.slice(tab + 1);
      tracked.add(filePath);
      if (entry.startsWith('160000 ')) gitlinks.add(filePath);
    }
  }
  return {tracked, gitlinks};
}

/** Detects untracked nested `.git` directories (without running git inside them) so `git add -A` never
 * invokes an untrusted nested repository's own config/hooks. */
async function detectUntrackedNestedRepos(root, viewEnv) {
  const others = await git(root, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard', '--directory'], {env: viewEnv});
  if (others.code !== 0 || !others.stdout) return [];
  const nested = [];
  for (const entry of others.stdout.split('\0')) {
    if (!entry || !entry.endsWith('/')) continue;
    const folder = entry.slice(0, -1);
    if (existsSync(path.join(root, folder, '.git'))) nested.push(folder);
  }
  return nested;
}

function diskStampFor(canonicalRoot, view, dirtyPaths) {
  if (!dirtyPaths) return null;
  const targets = [
    canonicalRoot,
    view?.indexPath ?? path.join(canonicalRoot, '.git', 'index'),
    view?.gitDir ? path.join(view.gitDir, 'HEAD') : path.join(canonicalRoot, '.git', 'HEAD'),
    ...dirtyPaths.map(rel => path.join(canonicalRoot, rel)),
  ];
  return targets.map(lstatStamp).join('|');
}

/** Batches Git ref updates/deletions in a single `git update-ref --stdin -z` transaction. */
export async function batchUpdateRefs(root, commands) {
  if (!commands.length) return;
  const payload = commands.map(command => command.type === 'delete'
    ? `delete ${command.ref}\0${command.oldOid ?? ''}\0`
    : `update ${command.ref}\0${command.oid}\0${command.oldOid ?? ''}\0`).join('');
  await ok(root, ['update-ref', '--stdin', '-z'], {input: payload});
}

async function readSingleBlob(root, spec, maxBytes) {
  const size = await git(root, ['cat-file', '-s', spec]);
  if (size.code !== 0) return {missing: true, binary: false, text: null};
  if (Number(size.stdout) > maxBytes) return {missing: false, binary: false, tooLarge: true, text: null};
  const out = await git(root, ['cat-file', 'blob', spec]);
  if (out.code !== 0) return {missing: true, binary: false, text: null};
  const binary = out.stdout.includes('\0');
  return {missing: false, binary, text: binary ? null : out.stdout};
}

/** Reads multiple Git blob specs in a single `git cat-file --batch` spawn using a unique missing-object
 * sentinel so multi-byte UTF-8 and binary blobs can never desynchronize frame boundaries. */
export async function batchReadBlobs(root, specs, maxBytes = MAX_VERSION) {
  if (!specs.length) return [];
  if (specs.some(spec => /[\r\n]/.test(spec))) {
    return Promise.all(specs.map(spec => readSingleBlob(root, spec, maxBytes)));
  }

  const sentinel = `__AUX_BATCH_END_${randomBytes(12).toString('hex')}__`;
  const input = `${specs.map(spec => `${spec}\n${sentinel}\n`).join('')}`;
  const result = await git(root, ['cat-file', '--batch'], {input});
  if (result.code !== 0) return specs.map(() => ({missing: true, binary: false, text: null}));

  const marker = `${sentinel} missing\n`;
  const segments = result.stdout.split(marker);
  const parsed = [];
  for (let i = 0; i < specs.length; i++) {
    const segment = segments[i];
    if (segment === undefined || i >= segments.length - 1) {
      // Output hit the capture buffer limit before the closing sentinel; fall back non-recursively to per-blob size check.
      const remaining = await Promise.all(specs.slice(i).map(spec => readSingleBlob(root, spec, maxBytes)));
      parsed.push(...remaining);
      break;
    }
    const nl = segment.indexOf('\n');
    const header = nl < 0 ? segment.trim() : segment.slice(0, nl);
    if (!header || header.endsWith(' missing') || header.endsWith(' ambiguous')) {
      parsed.push({missing: true, binary: false, text: null});
      continue;
    }
    const parts = header.split(' ');
    const type = parts[1];
    const byteSize = Number(parts[2]);
    if (type !== 'blob' || !Number.isFinite(byteSize)) {
      parsed.push({missing: true, binary: false, text: null});
      continue;
    }
    if (byteSize > maxBytes) {
      parsed.push({missing: false, binary: false, tooLarge: true, text: null});
      continue;
    }
    // Strip the single trailing LF appended by `cat-file --batch` after blob content.
    const rawBody = nl < 0 ? '' : segment.slice(nl + 1);
    const content = rawBody.endsWith('\n') ? rawBody.slice(0, -1) : rawBody;
    const binary = content.includes('\0');
    parsed.push({missing: false, binary, text: binary ? null : content});
  }
  return parsed;
}

/** The working tree as a tree object, written through a persistent per-scope scratch index under
 * `<gitCommonDir>/aux-checkpoint-indexes/<scopeHash>-<cwdHash>` (falling back to a temp index if
 * `commonDir` is read-only). When `fingerprint` and `dirtyPaths` are supplied and still match disk
 * state, returns the cached tree SHA with zero git spawns. */
export async function snapshotTree(root, {scope = 'default', fingerprint = null, dirtyPaths = null, bypassCache = false} = {}) {
  const canonicalRoot = canonicalOf(root);
  const view = await repositoryView(root);
  if (view.failed) throw new Error(view.failed.stderr.trim() || 'git could not read the repository');

  const currentDiskStamp = !bypassCache && fingerprint && dirtyPaths ? diskStampFor(canonicalRoot, view, dirtyPaths) : null;
  if (currentDiskStamp) {
    const cached = snapshotCache.get(canonicalRoot);
    if (cached && cached.fingerprint === fingerprint && cached.diskStamp === currentDiskStamp) {
      snapshotCache.delete(canonicalRoot);
      snapshotCache.set(canonicalRoot, cached);
      view.close();
      return cached.tree;
    }
  }

  const indexDir = path.join(view.commonDir, 'aux-checkpoint-indexes');
  const scopeHash = createHash('sha256').update(String(scope)).digest('hex').slice(0, 16);
  const cwdHash = createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 16);
  const persistentBase = `${scopeHash}-${cwdHash}`;
  let persistent = false;
  let indexPath;
  try {
    await mkdir(indexDir, {recursive: true});
    indexPath = path.join(indexDir, persistentBase);
    persistent = true;
  } catch {
    indexPath = path.join(tmpdir(), `aux-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  }

  const runSnapshot = async () => {
    const env = {GIT_INDEX_FILE: indexPath, ...view.env};
    const metaFile = `${indexPath}.meta.json`;
    const fp = persistent ? scratchIndexFingerprint(root, view) : null;

    if (persistent) {
      const meta = await readMeta(metaFile);
      const valid = meta?.version === 1 && meta.fingerprint === fp && existsSync(indexPath);
      if (!valid) {
        await seedScratchIndex(root, indexPath, view, env);
      }
    } else {
      await seedScratchIndex(root, indexPath, view, env);
    }

    const scratchInfo = await listTrackedAndGitlinks(root, indexPath, env);
    const nested = new Set(scratchInfo.gitlinks);

    if (persistent) {
      // Strip paths in the persistent scratch index that are not tracked in the user's real index and
      // have become ignored (e.g. after editing `.gitignore`).
      const realInfo = await listTrackedAndGitlinks(root, view.indexPath, view.env);
      for (const link of realInfo.gitlinks) nested.add(link);
      const scratchOnly = [];
      for (const filePath of scratchInfo.tracked) {
        if (!realInfo.tracked.has(filePath) && !nested.has(filePath)) scratchOnly.push(filePath);
      }
      if (scratchOnly.length) {
        const checked = await git(root, ['check-ignore', '--no-index', '-z', '--stdin'], {env: view.env, input: `${scratchOnly.join('\0')}\0`});
        if (checked.code === 0 && checked.stdout) {
          const ignored = checked.stdout.split('\0').filter(Boolean);
          if (ignored.length) {
            await ok(root, ['update-index', '--force-remove', '-z', '--stdin'], {env, input: `${ignored.join('\0')}\0`});
          }
        }
      }
    }

    // Also catch newly created untracked nested `.git` directories so `git add -A` never runs inside them.
    for (const folder of await detectUntrackedNestedRepos(root, view.env)) nested.add(folder);

    const nestedList = [...nested];
    await ok(root, ['add', '-A', ...(nestedList.length ? ['--', '.', ...nestedList.map(folder => `:(exclude,literal)${folder}`)] : [])], {env, timeout: 120_000});
    for (const folder of nestedList) {
      const inside = path.join(root, folder);
      const head = existsSync(path.join(inside, '.git')) ? await git(inside, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']) : null;
      if (!existsSync(inside)) await ok(root, ['update-index', '--force-remove', '--', folder], {env});
      else if (head?.code === 0) await ok(root, ['update-index', '--add', '--cacheinfo', `160000,${head.stdout.trim()},${folder}`], {env});
    }

    const tree = (await ok(root, ['write-tree'], {env})).trim();
    if (persistent) {
      await writeMeta(metaFile, {version: 1, fingerprint: fp, lastUsedAt: Date.now(), cwd: canonicalRoot, scope: String(scope)}).catch(() => {});
      void sweepScratchIndexes(indexDir, persistentBase).catch(() => {});
    }
    return tree;
  };

  try {
    const tree = persistent ? await withIndexLock(indexPath, runSnapshot) : await runSnapshot();
    if (fingerprint && dirtyPaths) {
      const freshDiskStamp = diskStampFor(canonicalRoot, view, dirtyPaths);
      if (snapshotCache.size >= SNAPSHOT_CACHE_MAX) snapshotCache.delete(snapshotCache.keys().next().value);
      snapshotCache.set(canonicalRoot, {fingerprint, diskStamp: freshDiskStamp, tree, at: Date.now()});
    }
    return tree;
  } finally {
    if (!persistent) await unlink(indexPath).catch(() => {});
    view.close();
  }
}

let lastStamp = 0;

/** Records the working tree as a checkpoint for a chat; returns {commit, at, messageId}. Its parent is HEAD, so
 * a later read can tell how HEAD moved during the turn. A turn's checkpoint is named
 * refs/aux/checkpoints/<chat>/<at>-<message id>, after the user message that started it. Every one is kept while
 * its message is: a cut or a clear takes the checkpoints of the messages it removed
 * (`messagesMoved`), and deleting the chat takes all of its refs (code.mjs `prune`). Their objects are the files'
 * own blobs, shared with the repository wherever a file didn't change.
 * Optional `{tree, head}` short-circuits `snapshotTree` (used immediately after `worktree add` with `${start}^{tree}`). */
export async function checkpoint(root, sessionId, label, kind = 'checkpoints', messageId = null, {tree: presetTree, head: presetHead} = {}) {
  const tree = presetTree ?? await snapshotTree(root, {scope: sessionId, bypassCache: true});
  let headOid = presetHead;
  if (headOid === undefined) {
    const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    headOid = head.code === 0 ? head.stdout.trim() : null;
  }
  const commit = (await ok(root, ['commit-tree', tree, ...(headOid ? ['-p', headOid] : []), '-m', `Aux checkpoint: ${label}`])).trim();
  const prefix = `refs/aux/${kind}/${safeRef(sessionId)}`, at = lastStamp = Math.max(Date.now(), lastStamp + 1);
  const name = messageId === null || messageId === undefined ? `${at}` : `${at}-${safeRef(messageId)}`;
  await ok(root, ['update-ref', `${prefix}/${name}`, commit]);
  return {commit, at, messageId: name.includes('-') ? safeRef(messageId) : null};
}

/** A checkpoint ref's time and user message id (null for one no message started, as New branch's). */
export function parseCheckpointRef(ref) {
  const match = /^(\d+)(?:-(.+))?$/.exec(String(ref).split('/').at(-1));
  return match ? {at: Number(match[1]), messageId: match[2] ?? null} : null;
}

/** A chat's latest checkpoint: {commit, at, messageId}, or null. */
export async function latestCheckpoint(root, sessionId) {
  const out = await git(root, ['for-each-ref', '--count=1', '--sort=-refname', '--format=%(refname) %(objectname)', `refs/aux/checkpoints/${safeRef(sessionId)}`]);
  const [ref, commit] = out.stdout.trim().split(' ');
  return commit ? {commit, ...parseCheckpointRef(ref)} : null;
}

/** Where a chat's last turn ended: the working tree as it was then, so "This turn" shows what the turn did and not
 * what changed after it. One per chat, under refs/aux/ended/<chat>/<at>; `prune` takes it with the chat. */
const endedPrefix = sessionId => `refs/aux/ended/${safeRef(sessionId)}`;
export async function latestTurnEnd(root, sessionId) {
  const out = await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', endedPrefix(sessionId)]);
  const ends = out.stdout.split('\n').filter(Boolean).map(line => line.split(' ')).map(([ref, commit]) => ({ref, commit, ...parseCheckpointRef(ref)}));
  return ends.sort((a, b) => b.at - a.at)[0] ?? null;
}

/** Every checkpoint a chat has kept, newest first: {commit, at, messageId}. */
export async function listCheckpoints(root, sessionId) {
  const out = await git(root, ['for-each-ref', '--sort=-refname', '--format=%(refname) %(objectname)', `refs/aux/checkpoints/${safeRef(sessionId)}`]);
  return out.stdout.split('\n').filter(Boolean).map(line => {
    const [ref, commit] = line.split(' ');
    return {commit, ...parseCheckpointRef(ref)};
  }).filter(entry => entry.at);
}

/** Files changed from `from` to `to` (trees or commits): path, status, added, removed, and a rename's `from`.
 * Collapsed into a single `git diff --raw --numstat -z -M` spawn. */
export async function changedFiles(root, from, to) {
  const output = await ok(root, ['diff', '--raw', '--numstat', '-z', '-M', from, to]);
  const parts = output.split('\0');
  const statusByPath = new Map();
  let i = 0;

  // `--raw -z` records always start with `:<srcmode> <dstmode> <srcsha> <dstsha> <status>`.
  while (i < parts.length && parts[i].startsWith(':')) {
    const header = parts[i++];
    const code = header.slice(header.lastIndexOf(' ') + 1);
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = parts[i++];
      const newPath = parts[i++];
      statusByPath.set(newPath, {status: 'renamed', from: oldPath});
    } else {
      const filePath = parts[i++];
      statusByPath.set(filePath, {status: {A: 'added', D: 'deleted', M: 'modified', T: 'modified'}[code[0]] ?? 'modified'});
    }
  }

  const files = [];
  for (; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    const firstTab = line.indexOf('\t'), secondTab = line.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) continue;
    const added = line.slice(0, firstTab), removed = line.slice(firstTab + 1, secondTab), name = line.slice(secondTab + 1);
    let file = name;
    if (name === '') { i += 1; file = parts[++i]; }
    const known = statusByPath.get(file) ?? {status: 'modified'};
    files.push({path: file, status: known.status, ...(known.from ? {from: known.from} : {}), added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed)});
  }
  return files;
}

/* See THIRD_PARTY.md for applicable source credits. */
export async function authoredPaths(root, checkpointCommit, now, endHead) {
  const heads = await ok(root, ['log', '--no-walk=unsorted', '--format=%P %ct', `${checkpointCommit}^{commit}`]);
  const [startHead = '', capturedAt = ''] = heads.trim().split(' ');
  endHead ??= (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  if (!startHead || !endHead || startHead === endHead) return null;
  // log.showSignature would print verification text into the path list.
  const list = args => ok(root, ['-c', 'diff.relative=false', '-c', 'log.showSignature=false', ...args, '--name-only', '-z', '--no-renames', '--no-ext-diff'])
    .then(out => out.split('\0'));
  // Remerge diffs keep a merge's conflict fixes and leave out the clean upstream changes it brought.
  const lists = await Promise.all([list(['diff', startHead, checkpointCommit]), list(['diff', endHead, now]),
    list(['log', '--format=', '--diff-merges=remerge', `${endHead}..${startHead}`]),
    list(['log', '--format=', '--diff-merges=remerge', `--since=@${capturedAt}`, `${startHead}..${endHead}`])]);
  return new Set(lists.flat().filter(Boolean));
}

/* See THIRD_PARTY.md for applicable source credits. */
export const isGitImport = (file, authored) => authored !== null && !authored.has(file.path) && (!file.from || !authored.has(file.from));

/** Puts the working tree back to a checkpoint: files added since go, the rest return to their content. With
 * `files` (a turn's own changes, when git also brought some in), only those. What it replaced is kept under
 * refs/aux/restored/, so even a Restore can be recovered with git. */
export async function restore(root, sessionId, commit, files = null) {
  const {commit: now} = await checkpoint(root, sessionId, 'before restore', 'restored');
  return {restored: true, ...await putBack(root, commit, files, now)};
}

/** Puts files back to how `commit` has them: `files` (changes from `commit` to what's there, as changedFiles
 * lists them), or with none every file, `current` (a commit of what's there) naming the ones added since. */
export async function putBack(root, commit, files, current) {
  const remove = [], put = [];
  if (files) {
    for (const file of files) {
      if (file.status === 'added') remove.push(file.path);
      else if (file.status === 'renamed') remove.push(file.path), put.push(file.from);
      else put.push(file.path);
    }
  } else remove.push(...(await ok(root, ['diff', '--name-only', '-z', '--diff-filter=A', commit, current])).split('\0').filter(Boolean));
  for (const file of remove) await rm(path.join(root, file), {force: true});
  await dropEmptiedFolders(root, commit, remove);
  const index = path.join(tmpdir(), `aux-restore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`), env = {GIT_INDEX_FILE: index};
  try {
    await ok(root, ['read-tree', commit], {env});
    if (!files) await ok(root, ['checkout-index', '-a', '-f'], {env});
    else for (let at = 0; at < put.length; at += 200) await ok(root, ['checkout-index', '-f', '--', ...put.slice(at, at + 200)], {env});
  } finally {
    await unlink(index).catch(() => {});
  }
  await git(root, ['update-index', '-q', '--refresh']);
  invalidateSnapshot(root);
  return {removed: remove.length};
}

/** The folders that removing `removed` left empty, deepest first, taken too when `commit` doesn't have them: the turn
 * made them for its files. One `commit` has stays, and so does one that still holds anything (an ignored or untracked
 * file), or that is older than `commit` (an empty folder git can't record, there before it). */
async function dropEmptiedFolders(root, commit, removed) {
  const folders = new Set();
  for (const file of removed) for (let folder = path.posix.dirname(file); folder !== '.'; folder = path.posix.dirname(folder)) folders.add(folder);
  if (!folders.size) return;
  const deepest = [...folders].sort((a, b) => b.split('/').length - a.split('/').length);
  const [kept, made] = await Promise.all([ok(root, ['cat-file', '--batch-check=%(objecttype)'], {input: deepest.map(folder => `${commit}:${folder}`).join('\n') + '\n'}),
    ok(root, ['log', '-1', '--format=%ct', commit])]);
  const types = kept.split('\n'), since = Number(made.trim()) * 1000;
  for (const [at, folder] of deepest.entries()) {
    if (types[at] === 'tree') continue;
    const where = path.join(root, folder), born = await stat(where).then(info => info.birthtimeMs || info.ctimeMs, () => null);
    if (born === null || born < since) continue;
    await rmdir(where).catch(error => { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw error; });
  }
}

/** Changes from A to B as changes from B to A: what undoing them takes. */
export const invertChanges = files => files.map(file => file.status === 'added' ? {...file, status: 'deleted'} : file.status === 'deleted' ? {...file, status: 'added'}
  : file.status === 'renamed' ? {...file, path: file.from, from: file.path} : file);

/* See THIRD_PARTY.md for applicable source credits. */
export function overlaps(a, b) {
  const real = target => { try { return realpathSync(target); } catch { return path.resolve(target); } };
  const contains = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  };
  const [x, y] = [real(a), real(b)];
  return contains(x, y) || contains(y, x);
}

/** What a branch adds over its base: the commits since they parted, newest first, and the files that
 * differ, the uncommitted ones included. */
export async function compareWithBase(root, base, snapshotOptions = {}) {
  const ref = await baseRef(root, base), mergeBase = ref && (await git(root, ['merge-base', ref, 'HEAD'])).stdout.trim();
  if (!mergeBase) return {base, mergeBase: null, to: null, files: [], commits: []};
  const to = await snapshotTree(root, snapshotOptions);
  const [files, log] = await Promise.all([changedFiles(root, mergeBase, to),
    git(root, ['log', '--no-color', '-n', '50', '--format=%h%x1f%s%x1f%an%x1f%at', `${mergeBase}..HEAD`])]);
  const commits = log.stdout.split('\n').filter(Boolean).map(line => {
    const [hash, subject, author, at] = line.split('\x1f');
    return {hash, subject, author, at: Number(at) * 1000};
  });
  return {base, mergeBase, to, files, commits};
}

/** How many rewinds are staged at and under this one. */
const depthOf = step => (step ? 1 + depthOf(step.below) : 0);
const chainOf = step => (step ? [step, ...chainOf(step.below)] : []);
/** Where a chat's staged rewind is kept in its repository (createTurns `keepStaged`); `prune` takes it with the chat. */
const STAGED_VERSION = 1, STAGED_FILE = 'rewind.json';
export const stagedRef = sessionId => `refs/aux/staged/${safeRef(sessionId)}/rewind`;
const LOST = 'The files this Undo put back are no longer where Aux kept them, so only the conversation comes back.';
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** A kept staged rewind (rewind.json) as the chain createTurns holds, or undefined when it isn't one for `root`. */
function stepsFrom(text, root) {
  let kept;
  try { kept = JSON.parse(text); } catch { return undefined; }
  if (kept?.version !== STAGED_VERSION || kept.root !== canonicalOf(root) || !Array.isArray(kept.steps) || !kept.steps.length) return undefined;
  const valid = step => step && typeof step.messageId === 'string' && Number.isFinite(step.at) && OID.test(step.target) && OID.test(step.undo) && Array.isArray(step.files)
    && step.files.every(file => file && typeof file.path === 'string' && typeof file.status === 'string');
  if (!kept.steps.every(valid)) return undefined;
  return kept.steps.reduceRight((below, {messageId, at, target, undo, files}) => ({root, messageId, at, target, undo, files, ...below ? {below} : {}}), undefined);
}
export const isSideChat = chat => chat?.trigger?.type === 'sidechat' && !!chat.parentId;
// The tools that can change files, by any agent's name for them: Aux's own and the coding CLIs'.
const WRITES = /write|edit|patch|bash|shell|exec|command|repl|bg_start|notebook/i;
const wroteSince = (messages, at) => messages.some(message => message?.role === 'assistant' && Number(new Date(message.timestamp ?? message.createdAt ?? 0)) > at
  && (Array.isArray(message.content) ? message.content : []).some(part => (part?.type === 'toolCall' || part?.type === 'tool-call' || part?.type === 'tool_use') && WRITES.test(part.name ?? part.toolName ?? '')));

/** A chat's turns: the checkpoint each takes when it starts, its changes and diffs, Restore and Rewind.
 * `rootOf(accountId, chat)` is the chat's repository (or null), `changed(root)` marks a change Aux made there,
 * `statusOf(root)` optionally supplies the cached status fingerprint & dirtyPaths for `snapshotTree` reuse,
 * `key` names a chat. */
export function createTurns({services, logger, key, rootOf, knownRoot, ownFolder, changed, statusOf, agentBusy, refuse}) {
  // Each chat's latest checkpoint, kept in memory: Aux writes every one, so git is read only once per chat.
  // A turn's checkpoint is recorded before it is made, so a read during it waits for it (D-7), and
  // checkpoints in one repository are made one at a time.
  const marks = new Map(), queues = new Map();
  const pendingCheckpoints = new Map();
  const markId = (root, sessionId) => `${root}\0${sessionId}`;

  const snapshotHints = async root => {
    const status = await statusOf?.(root)?.catch?.(() => null);
    return status?.fingerprint && Array.isArray(status.dirtyPaths)
      ? {fingerprint: status.fingerprint, dirtyPaths: status.dirtyPaths, oid: status.oid ?? null}
      : {};
  };

  const trackPending = (id, promise) => {
    const tracked = Promise.resolve(promise).catch(() => null);
    pendingCheckpoints.set(id, tracked);
    tracked.finally(() => { if (pendingCheckpoints.get(id) === tracked) pendingCheckpoints.delete(id); });
    return tracked;
  };

  const checkpointOf = (root, sessionId) => {
    const id = markId(root, sessionId);
    if (!marks.has(id)) marks.set(id, latestCheckpoint(root, sessionId));
    return marks.get(id).catch(() => (marks.delete(id), latestCheckpoint(root, sessionId)));
  };
  const takeCheckpoint = (root, sessionId, label, messageId = null, preset = undefined) => {
    const id = markId(root, sessionId), before = marks.get(id) ?? Promise.resolve(null);
    const made = (queues.get(root) ?? Promise.resolve()).catch(() => {}).then(() => checkpoint(root, sessionId, label, 'checkpoints', messageId, preset));
    queues.set(root, made.catch(() => {}));
    const mark = made.catch(error => { logger?.warn?.('[code] checkpoint failed', {root, error: error.message}); return before.catch(() => null); });
    marks.set(id, mark);
    made.then(() => changed(root), () => {});
    // This attempt's own checkpoint, or null: the mark falls back to the one before when it fails.
    mark.made = made.catch(() => null);
    return mark;
  };
  /** A chat's checkpoint in `root` is no longer known (the chat moved, or went). */
  const forgetMark = (root, sessionId) => marks.delete(markId(root, sessionId));

  // A rewind waiting to be committed, per chat: the chat's next user message commits it (OC-03). Rewinding further
  // back keeps the one before as `below`, so undoRewind (Redo) walks forward a step at a time.
  // It is kept beside the checkpoints, so a daemon restart keeps it (`keepStaged`), and read once per chat (`stagedOf`).
  const staged = new Map(), loaded = new Set(), loading = new Map(), writes = new Map();
  /** Writes the chat's staged rewind to its repository, or deletes it with none; one write at a time per chat, in order.
   * The ref (`stagedRef`) names a commit whose tree holds rewind.json, {version, root, steps: [{messageId, at, target,
   * undo, files}]} with the top step first, and whose parents are every step's `undo` and `target`: git's reachability,
   * not a list beside it, keeps what Redo puts back and what the turn's changes start from, so gc never prunes them. */
  const keepStaged = (id, root, sessionId) => {
    const step = staged.get(id);
    const write = (writes.get(id) ?? Promise.resolve()).then(async () => {
      if (!step) return void await ok(root, ['update-ref', '-d', stagedRef(sessionId)]);
      const steps = chainOf(step).map(({messageId, at, target, undo, files}) => ({messageId, at, target, undo, files}));
      const blob = (await ok(root, ['hash-object', '-w', '--stdin'], {input: JSON.stringify({version: STAGED_VERSION, root: canonicalOf(root), steps})})).trim();
      const tree = (await ok(root, ['mktree'], {input: `100644 blob ${blob}\t${STAGED_FILE}\n`})).trim();
      const parents = [...new Set(steps.flatMap(kept => [kept.undo, kept.target]))].flatMap(oid => ['-p', oid]);
      await ok(root, ['update-ref', stagedRef(sessionId), (await ok(root, ['commit-tree', tree, ...parents, '-m', 'Aux staged rewind'])).trim()]);
    });
    writes.set(id, write.catch(error => logger?.warn?.('[code] keeping the staged rewind failed', {root, error: error.message})));
    return write;
  };
  /** The chat's next message commits its staged rewind: nothing is left to Redo, here or in the repository. */
  const commitStaged = (accountId, sessionId, root) => {
    const id = key(accountId, sessionId), known = loaded.has(id);
    if (known && !staged.has(id)) return;
    staged.delete(id);
    loaded.add(id);
    void keepStaged(id, root, sessionId).catch(() => {});
  };
  /** The chat's staged rewind in `root`, read from the repository on the chat's first use after a start. One that isn't
   * this chat's any more is deleted: written for another folder (the chat moved), damaged, or left after the chat's own
   * staged rewind was committed or dropped (the conversation's half, stores/rewind.mjs, is the one that counts). */
  const stagedOf = (accountId, sessionId, root) => {
    const id = key(accountId, sessionId);
    if (loaded.has(id) || !root) return Promise.resolve(staged.get(id));
    if (!loading.has(id)) {
      const load = (async () => {
        const read = await git(root, ['cat-file', 'blob', `${stagedRef(sessionId)}:${STAGED_FILE}`]);
        if (loaded.has(id)) return staged.get(id);
        const step = read.code === 0 ? stepsFrom(read.stdout, root) : undefined;
        // Without the conversation's half to go by (a host whose store keeps none), what the repository keeps stands.
        const known = typeof services.SessionStore.rewindState === 'function', conversation = known ? services.SessionStore.rewindState(accountId, sessionId)?.rewind : undefined;
        loaded.add(id);
        if (step && (!known || conversation)) return staged.set(id, step), step;
        if (read.code === 0) {
          staged.delete(id);
          await keepStaged(id, root, sessionId).catch(() => {});
        }
        return undefined;
      })().finally(() => loading.delete(id));
      loading.set(id, load);
    }
    return loading.get(id);
  };
  /** A turn ended (its chat stopped running): the working tree then is where its changes stop. The chat's one end is
   * replaced; reads of its changes wait for it. */
  const endings = new Map();
  const turnEnds = ({accountId, sessionId}) => {
    const chat = services.SessionStore.get(accountId, sessionId);
    if (!chat?.cwd || isSideChat(chat) || ownFolder(accountId, chat)) return Promise.resolve(null);
    const id = key(accountId, sessionId), work = (async () => {
      const root = await rootOf(accountId, chat);
      return root ? endAt(root, sessionId) : null;
    })();
    endings.set(id, work);
    work.catch(error => logger?.warn?.('[code] recording the turn’s end failed', {sessionId, error: error.message}))
      .finally(() => { if (endings.get(id) === work) endings.delete(id); });
    return work;
  };
  /** Records the chat's turn end: the working tree now, or `commit` (a turn Restore undid ends where it started). */
  const endAt = (root, sessionId, commit = null) => {
    const work = (queues.get(root) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const before = await latestTurnEnd(root, sessionId);
      let end;
      if (commit) {
        const at = lastStamp = Math.max(Date.now(), lastStamp + 1);
        await ok(root, ['update-ref', `${endedPrefix(sessionId)}/${at}`, commit]);
        end = {commit, at, messageId: null};
      } else end = await checkpoint(root, sessionId, 'turn end', 'ended');
      if (before) await ok(root, ['update-ref', '-d', before.ref, before.commit]);
      return end;
    });
    queues.set(root, work.catch(() => {}));
    return work;
  };
  const hooked = new Map();
  const turnStarts = ({accountId, sessionId, messageId}) => {
    if (messageId === undefined || messageId === null) return undefined;
    const chat = services.SessionStore.get(accountId, sessionId);
    if (!chat?.cwd || isSideChat(chat) || ownFolder(accountId, chat) || (knownRoot.has(chat.cwd) && !knownRoot.get(chat.cwd))) return undefined;
    const id = key(accountId, sessionId);
    const work = (async () => {
      const root = await rootOf(accountId, chat);
      if (!root) return null;
      commitStaged(accountId, sessionId, root);
      const mark = takeCheckpoint(root, sessionId, `turn ${new Date().toISOString()}`);
      hooked.set(id, {root, mark, at: Date.now()});
      return await mark;
    })();
    return trackPending(id, work);
  };
  /** Names a checkpoint taken before its message existed: the same commit, under the message's id,
   * in a single atomic `update-ref --stdin -z` transaction. */
  const nameCheckpoint = async (root, sessionId, mark, messageId) => {
    const point = await (mark.made ?? mark);
    if (!point?.commit || point.messageId) return point;
    const prefix = `refs/aux/checkpoints/${safeRef(sessionId)}`, named = {...point, messageId: safeRef(messageId)};
    const renamed = (queues.get(root) ?? Promise.resolve()).catch(() => {}).then(() => batchUpdateRefs(root, [
      {type: 'update', ref: `${prefix}/${point.at}-${named.messageId}`, oid: point.commit},
      {type: 'delete', ref: `${prefix}/${point.at}`, oldOid: point.commit},
    ]));
    queues.set(root, renamed.catch(() => {}));
    await renamed;
    const id = markId(root, sessionId);
    if ((await marks.get(id)?.catch(() => null))?.commit === point.commit) marks.set(id, Promise.resolve(named));
    return named;
  };
  const captures = new Map();
  const capture = ({accountId, sessionId, messageId, messageRole}) => {
    if (messageRole !== 'user' || messageId === undefined || messageId === null) return Promise.resolve(null);
    const id = key(accountId, sessionId), capId = `${id}\0${messageId}`;
    if (captures.has(capId)) return captures.get(capId);
    const pending = hooked.get(id), fresh = pending && Date.now() - pending.at < 60_000;
    if (pending) hooked.delete(id);
    const work = fresh ? nameCheckpoint(pending.root, sessionId, pending.mark, String(messageId)) : (async () => {
      const chat = services.SessionStore.get(accountId, sessionId), root = chat && !isSideChat(chat) && await rootOf(accountId, chat);
      if (root) commitStaged(accountId, sessionId, root);
      else staged.delete(id);
      return root ? takeCheckpoint(root, sessionId, `turn ${new Date().toISOString()}`, String(messageId)) : null;
    })();
    captures.set(capId, work);
    trackPending(id, work);
    work.catch(() => {}).finally(() => setTimeout(() => captures.delete(capId), 60_000).unref?.());
    return work;
  };

  /** Non-blocking turn checkpoint start so the engine can overlap checkpoint capture with LLM TTFT.
   * Deduplicates cleanly with `turnReady`, `turnCaptured`, and `message:added`. */
  const startTurnCheckpoint = ({accountId, sessionId, messageId = null, trigger = 'user', messageRole = 'user'} = {}) => {
    if (accountId === undefined || accountId === null || !sessionId) return {started: false, promise: Promise.resolve(null)};
    if (trigger && trigger !== 'user' && messageRole !== 'user') return {started: false, promise: Promise.resolve(null)};
    const chat = services.SessionStore.get(accountId, sessionId);
    if (!chat?.cwd || isSideChat(chat) || ownFolder(accountId, chat) || (knownRoot.has(chat.cwd) && !knownRoot.get(chat.cwd))) {
      return {started: false, promise: Promise.resolve(null)};
    }
    const promise = messageId !== null && messageId !== undefined
      ? capture({accountId, sessionId, messageId: String(messageId), messageRole: 'user'})
      : (turnStarts({accountId, sessionId, messageId: `turn-${Date.now()}`}) ?? Promise.resolve(null));
    return {started: true, promise};
  };

  /** Joins any in-flight turn checkpoint before a local mutating tool executes. Never throws. */
  const awaitTurnCheckpoint = async (accountId, sessionId, {timeoutMs = 10_000} = {}) => {
    const id = key(accountId, sessionId);
    const pending = pendingCheckpoints.get(id);
    if (!pending) return {ready: true, waited: false};
    if (!(timeoutMs > 0)) {
      await pending;
      return {ready: true, waited: true};
    }
    let timer;
    const timedOut = await Promise.race([
      pending.then(() => false),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(true), timeoutMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    return {ready: !timedOut, waited: true, ...(timedOut ? {timedOut: true} : {})};
  };

  const changesBetween = async (root, base, to = null, scope = 'default') => {
    const target = to?.commit ?? await snapshotTree(root, {scope, ...await snapshotHints(root)});
    const endHead = to ? (await ok(root, ['log', '--no-walk', '--format=%P', to.commit])).trim().split(' ')[0] : undefined;
    const files = await changedFiles(root, base.commit, target);
    const authored = await authoredPaths(root, base.commit, target, endHead).catch(error => (logger?.warn?.('[code] the turn’s own paths are unknown', {root, error: error.message}), null));
    return {target, files: authored ? files.filter(file => !isGitImport(file, authored)) : files, authored: !!authored};
  };
  /** Where this turn's changes start: a staged rewind's checkpoint, else the turn's own, else the last commit. */
  const turnBase = async (accountId, root, sessionId) => {
    const rewound = await stagedOf(accountId, sessionId, root);
    return rewound?.root === root ? {commit: rewound.target, at: rewound.at, messageId: rewound.messageId} : checkpointOf(root, sessionId);
  };
  /** Where the turn that started at `since` ended, or null while it runs (or for a staged rewind, whose files are put back
   * now): its changes stop there, so what is edited after the turn isn't counted as the turn's. */
  const turnEnd = async (accountId, root, sessionId, since) => {
    await endings.get(key(accountId, sessionId))?.catch(() => {});
    if (await stagedOf(accountId, sessionId, root)) return null;
    const end = await latestTurnEnd(root, sessionId);
    return end && end.at > since.at ? end : null;
  };
  /** `against`: 'turn', since the turn's base (the last commit without one) to where it ended; 'head', the uncommitted
   * changes, since the last commit even once the chat has a checkpoint. */
  const turnChanges = async (accountId, root, sessionId, against = 'turn') => {
    if (against === 'turn') {
      const pending = pendingCheckpoints.get(key(accountId, sessionId));
      if (pending) await pending.catch(() => {});
      const since = await turnBase(accountId, root, sessionId);
      if (since) {
        const end = await turnEnd(accountId, root, sessionId, since);
        return {since, from: since.commit, ended: !!end, ...await changesBetween(root, since, end, sessionId)};
      }
    }
    const [head, hints] = await Promise.all([git(root, ['rev-parse', '--verify', '-q', 'HEAD']), snapshotHints(root)]);
    const target = await snapshotTree(root, {scope: sessionId, ...hints});
    const from = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
    return {since: null, from, target, files: await changedFiles(root, from, target), authored: false};
  };
  /** One file's patch, and its text at both ends (null when binary, missing or too large), for the diff views.
   * Collapsed from 6 spawns into 1 `git cat-file --batch` + 1 `git diff` running in parallel. */
  const versions = async (root, from, to, file) => {
    const binary = file.added === null;
    const wantBefore = !binary && file.status !== 'added';
    const wantAfter = !binary && file.status !== 'deleted';
    const specs = [];
    if (wantBefore) specs.push(`${from}:${file.from ?? file.path}`);
    if (wantAfter) specs.push(`${to}:${file.path}`);

    const [patch, blobs] = await Promise.all([
      ok(root, ['diff', '-M', '--no-color', from, to, '--', `:(literal)${file.path}`, ...(file.from ? [`:(literal)${file.from}`] : [])]),
      specs.length ? batchReadBlobs(root, specs, MAX_VERSION) : Promise.resolve([]),
    ]);
    let idx = 0;
    const beforeBlob = wantBefore ? blobs[idx++] : null;
    const afterBlob = wantAfter ? blobs[idx++] : null;
    return {
      binary,
      patch: patch.length > MAX_DIFF ? `${patch.slice(0, MAX_DIFF)}\n… (diff truncated)` : patch,
      before: beforeBlob?.text ?? null,
      after: afterBlob?.text ?? null,
    };
  };

  const startedBy = (accountId, other, sessionId) => {
    for (let at = other, depth = 0; at?.trigger?.type === 'subagent' && at.parentId && depth < 32; at = services.SessionStore.get(accountId, at.parentId), depth++)
      if (at.parentId === sessionId) return true;
    return false;
  };
  const restoreConflict = async (accountId, sessionId, cwd, root, since) => {
    const live = services.SessionStore.listFull?.(accountId, {statuses: ['running', 'suspended'], parent: 'all', archived: 'include', ephemeral: 'include', routines: 'include'}) ?? [];
    if (live.some(other => other.id !== sessionId && other.cwd && overlaps(cwd, other.cwd))) return 'Another chat is working in this folder. Restore when it’s done.';
    const latest = new Map();
    for (const ref of (await git(root, ['for-each-ref', '--format=%(refname)', 'refs/aux/checkpoints/'])).stdout.split('\n').filter(Boolean)) {
      const chat = ref.split('/').at(-2), at = parseCheckpointRef(ref)?.at ?? 0;
      if (at > (latest.get(chat) ?? 0)) latest.set(chat, at);
    }
    for (const [chat, at] of latest) {
      if (chat === safeRef(sessionId) || at <= since.at) continue;
      const other = services.SessionStore.get(accountId, chat);
      if (other?.cwd && overlaps(cwd, other.cwd) && !startedBy(accountId, other, sessionId)) return 'Another chat changed files in this folder after this turn started, so Restore could undo its work.';
    }
    // An idle side chat that only answered questions never touched the folder.
    for (const side of (services.SessionStore.listByParentId?.(accountId, sessionId) ?? []).filter(other => isSideChat(other) && other.cwd && overlaps(cwd, other.cwd))) {
      const messages = await services.SessionStore.listAllMessages?.(accountId, side.id).catch(() => []) ?? [];
      if (wroteSince(messages, since.at)) return 'A side chat changed files in this folder after this turn started, so Restore could undo its work.';
    }
    return null;
  };
  /** A rewind's target and what it would put back, or why it can't run. */
  const rewindFor = async (accountId, chat, root, messageId) => {
    await awaitTurnCheckpoint(accountId, chat.id);
    await globalThis.__auxSettleCheckpointMoves?.(accountId, chat.id)?.catch(() => {});
    await globalThis.__auxCheckpointMoves?.get(JSON.stringify([accountId, chat.id]))?.catch(() => {});
    if (agentBusy(accountId, chat)) return {reason: 'Stop the agent before rewinding.'};
    const point = (await listCheckpoints(root, chat.id)).find(entry => entry.messageId === safeRef(messageId));
    if (!point) return {reason: 'This message has no checkpoint to rewind to.'};
    const reason = await restoreConflict(accountId, chat.id, chat.cwd, root, point);
    if (reason) return {reason, point};
    return {point, ...await changesBetween(root, point, null, chat.id)};
  };

  // The procedures' work, for code.mjs's router: each takes the account, the chat and its repository.
  const changes = async (accountId, sessionId, root, against = 'turn') => {
    const {since, files} = await turnChanges(accountId, root, sessionId, against);
    return {since: since ? 'turn' : 'commit', files};
  };
  const checkpointsOf = async (root, sessionId) =>
    ({checkpoints: (await listCheckpoints(root, sessionId)).filter(entry => entry.messageId).map(({messageId, at}) => ({messageId, at}))});
  const diff = async (root, sessionId, input) => {
    const list = await listCheckpoints(root, sessionId), named = id => list.find(entry => entry.messageId === safeRef(id));
    const start = named(input.from);
    if (!start) throw refuse('NOT_FOUND', 'This message has no checkpoint.');
    const end = input.to ? named(input.to) : list.filter(entry => entry.messageId && entry.at > start.at).at(-1) ?? null;
    if (input.to && !end) throw refuse('NOT_FOUND', 'This message has no checkpoint.');
    const {target, files, authored} = await changesBetween(root, start, end, sessionId), wanted = new Set(input.paths ?? []);
    return {from: {messageId: start.messageId, at: start.at}, to: end ? {messageId: end.messageId, at: end.at} : {messageId: null, at: null}, authored,
      files: await Promise.all(files.map(async file => ({...file, binary: file.added === null, ...(wanted.has(file.path) ? await versions(root, start.commit, target, file) : {})})))};
  };
  const comparisonOf = async (accountId, sessionId, root, input, withFiles = false) => {
    if (input.commit) return commitComparison(root, input.commit, refuse);
    if (withFiles && input.against !== 'base') {
      const {from, target, files} = await turnChanges(accountId, root, sessionId, input.against === 'head' ? 'head' : 'turn');
      return {from, to: target, files};
    }
    const hints = await snapshotHints(root);
    if (input.path && Array.isArray(hints.dirtyPaths) && !hints.dirtyPaths.includes(input.path)) {
      hints.dirtyPaths = [...hints.dirtyPaths, input.path];
    }
    let now = await snapshotTree(root, {scope: sessionId, ...hints});
    let from;
    if (input.against === 'base') {
      const base = await baseOf(root, (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()), ref = base && await baseRef(root, base);
      from = ref && (await git(root, ['merge-base', ref, 'HEAD'])).stdout.trim();
      if (!from) throw refuse('PRECONDITION_FAILED', 'This branch has no base to compare with.');
    } else {
      const since = input.against === 'head' ? null : await turnBase(accountId, root, sessionId);
      if (since) {
        from = since.commit;
        now = (await turnEnd(accountId, root, sessionId, since))?.commit ?? now;
      } else if (hints.oid) from = hints.oid;
      else {
        const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
        from = head.code === 0 ? head.stdout.trim() : EMPTY_TREE;
      }
    }
    return {from, to: now};
  };
  /** One changed file on the Code card: its patch and both versions' text, for the diff renderer (OC-06).
   * Runs only 1 `git diff` + 1 `git cat-file --batch` (reusing cached `snapshotTree` when valid). */
  const fileDiff = async (accountId, sessionId, root, input) => {
    const {from, to: now} = await comparisonOf(accountId, sessionId, root, input);
    const beforePath = input.previous ?? input.path;
    const [patch, [beforeBlob, afterBlob]] = await Promise.all([
      ok(root, ['diff', '-M', '--no-color', from, now, '--', `:(literal)${input.path}`, ...(input.previous ? [`:(literal)${input.previous}`] : [])]),
      batchReadBlobs(root, [`${from}:${beforePath}`, `${now}:${input.path}`], MAX_VERSION),
    ]);
    const binary = /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch) || !!beforeBlob?.binary || !!afterBlob?.binary;
    return {
      diff: patch.length > MAX_DIFF ? `${patch.slice(0, MAX_DIFF)}\n… (diff truncated)` : patch,
      before: binary ? null : (beforeBlob?.text ?? null),
      after: binary ? null : (afterBlob?.text ?? null),
      binary,
      ...(input.includeRevisions ? {beforeRevision: from, afterRevision: now} : {}),
    };
  };
  /** Restore: this turn's files back to how they were when it started. */
  const restoreTurn = async (accountId, chat, root) => {
    await awaitTurnCheckpoint(accountId, chat.id);
    if (agentBusy(accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before restoring.');
    const since = await turnBase(accountId, root, chat.id);
    if (!since) throw refuse('PRECONDITION_FAILED', 'There is no checkpoint for this chat yet.');
    const conflict = await restoreConflict(accountId, chat.id, chat.cwd, root, since);
    if (conflict) throw refuse('PRECONDITION_FAILED', conflict);
    const turn = await turnChanges(accountId, root, chat.id);
    try {
      // Only the turn's files go back once it has ended: what was changed after it stays.
      const restored = await restore(root, chat.id, since.commit, turn.authored || turn.ended ? turn.files : null);
      // The turn now ends where it started: nothing of it is left to show.
      await endAt(root, chat.id, since.commit).catch(error => logger?.warn?.('[code] recording the turn’s end failed', {root, error: error.message}));
      return restored;
    } finally {
      changed(root);
    }
  };
  const rewindPlan = async (accountId, chat, root, messageId) => {
    const rewound = await stagedOf(accountId, chat.id, root), plan = await rewindFor(accountId, chat, root, messageId);
    return {available: !plan.reason, reason: plan.reason ?? null, files: plan.files ?? [], checkpoint: plan.point !== undefined,
      staged: rewound ? {messageId: rewound.messageId, steps: depthOf(rewound)} : null};
  };
  const rewind = async (accountId, chat, root, messageId) => {
    const below = await stagedOf(accountId, chat.id, root), plan = await rewindFor(accountId, chat, root, messageId);
    if (plan.reason) throw refuse('PRECONDITION_FAILED', plan.reason);
    try {
      const {commit: undo} = await checkpoint(root, chat.id, 'before rewind', 'rewound');
      const {removed} = await putBack(root, plan.point.commit, plan.authored ? plan.files : null, undo);
      const files = plan.authored ? plan.files : await changedFiles(root, plan.point.commit, undo), id = key(accountId, chat.id);
      staged.set(id, {root, messageId: plan.point.messageId, target: plan.point.commit, at: plan.point.at, undo, files, ...below?.root === root ? {below} : {}});
      await keepStaged(id, root, chat.id);
      return {rewound: true, messageId: plan.point.messageId, files: files.length, removed};
    } finally {
      changed(root);
    }
  };
  const undoRewind = async (accountId, chat, root) => {
    const id = key(accountId, chat.id), rewound = await stagedOf(accountId, chat.id, root);
    if (!rewound || rewound.root !== root) {
      // The conversation's half put files back, but they can't come back here (what the repository kept is gone,
      // damaged or another folder's): that step is the conversation's alone now, so Redo brings back its turn.
      if (!services.SessionStore.rewindState?.(accountId, chat.id)?.rewind?.files) throw refuse('PRECONDITION_FAILED', 'There is no rewind to undo.');
      services.SessionStore.forgetRewindFiles?.(accountId, chat.id);
      return {undone: false, staged: null, reason: LOST};
    }
    if (agentBusy(accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before undoing the rewind.');
    try {
      // What is there now is kept under refs/aux/restored/ first, so files changed since the Undo can be recovered with git.
      await restore(root, chat.id, rewound.undo, invertChanges(rewound.files));
      if (rewound.below) staged.set(id, rewound.below);
      else staged.delete(id);
      await keepStaged(id, root, chat.id);
      return {undone: true, staged: rewound.below ? {messageId: rewound.below.messageId, steps: depthOf(rewound.below)} : null};
    } finally {
      changed(root);
    }
  };

  /** A chat's transcript was written anew: its checkpoints follow their messages, executed in a single
   * batched `update-ref --stdin -z` transaction. */
  const messagesMoved = async (accountId, sessionId, {moved, present, dropped, before, plan, onPlan}) => {
    await awaitTurnCheckpoint(accountId, sessionId);
    const fate = (messageId, at) => !(at < before) ? messageId : dropped.has(messageId) ? null : moved.get(messageId) ?? (present.has(messageId) ? messageId : null);
    const id = key(accountId, sessionId), chat = services.SessionStore.get(accountId, sessionId), root = chat && !isSideChat(chat) && await rootOf(accountId, chat);
    const rewound = await stagedOf(accountId, sessionId, root || null);
    if (rewound && !plan) {
      // Each step follows its message; a step whose message went goes, and so do the ones under it.
      const follow = step => {
        const to = step && fate(String(step.messageId), step.at);
        return to === null || to === undefined ? undefined : {...step, messageId: to, ...step.below ? {below: follow(step.below)} : {}};
      };
      const kept = follow(rewound);
      if (kept) staged.set(id, kept);
      else staged.delete(id);
      if (root && rewound.root === root) await keepStaged(id, root, sessionId).catch(() => {});
    }
    if (!root) return;
    const prefix = `refs/aux/checkpoints/${safeRef(sessionId)}`;
    const renamed = (queues.get(root) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const refs = (await ok(root, ['for-each-ref', '--format=%(refname) %(objectname)', prefix])).split('\n').filter(Boolean)
        .map(line => line.split(' ')).map(([ref, commit]) => ({ref, commit, ...parseCheckpointRef(ref)})).filter(ref => ref.messageId);
      let steps = plan;
      if (!steps) {
        steps = refs.map(({at, messageId}) => [at, fate(messageId, at)]).filter(([at, to], index) => to !== refs[index].messageId);
        await onPlan?.(steps);
      }
      const byTime = new Map();
      for (const ref of refs) byTime.set(ref.at, [...byTime.get(ref.at) ?? [], ref]);
      const commands = [];
      for (const [at, to] of steps) {
        const held = byTime.get(at) ?? [], target = to === null ? null : `${prefix}/${at}-${safeRef(to)}`;
        if (!held.length) continue;
        if (target && !held.some(ref => ref.ref === target)) commands.push({type: 'update', ref: target, oid: held[0].commit});
        for (const ref of held) if (ref.ref !== target) commands.push({type: 'delete', ref: ref.ref});
      }
      if (commands.length) await batchUpdateRefs(root, commands);
    });
    queues.set(root, renamed.catch(() => {}));
    await renamed;
    marks.delete(markId(root, sessionId));
  };
  /** The chat moved out of `root`'s repository: its staged rewind there is let go, the ref with it, so nothing of it is
   * left behind in a repository the chat no longer works in; the conversation's half keeps its turns (code.mjs). */
  const leaveStaged = (accountId, sessionId, root) => {
    const id = key(accountId, sessionId);
    staged.delete(id);
    loaded.add(id);
    return keepStaged(id, root, sessionId).catch(() => {});
  };
  /** The chat goes out of use (archived or deleted): what is known of its staged rewind is read again when it's next used;
   * the repository keeps it until the chat is deleted (code.mjs `prune`). */
  const forgetStaged = (accountId, sessionId) => {
    const id = key(accountId, sessionId);
    staged.delete(id);
    loaded.delete(id);
  };
  return {checkpointOf, takeCheckpoint, forgetMark, staged, stagedOf, forgetStaged, leaveStaged, depthOf, turnStarts, turnEnds, capture, startTurnCheckpoint, awaitTurnCheckpoint,
    changes, checkpoints: checkpointsOf, diff, comparisonOf, fileDiff, restoreTurn, rewindPlan, rewind, undoRewind, messagesMoved, versions};
}
