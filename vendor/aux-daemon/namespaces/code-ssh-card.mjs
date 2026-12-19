/** The Code card for a chat in an SSH Project: its git status, changes and diffs, commit and push, the Files tree and
 * editor, all run on the host through the Project's workspace (apps/daemon/src/ssh/remote-workspace.ts), with the same
 * answers the card reads for a chat on this Mac. New branch and its worktrees are git's on the host (code-ssh-worktrees.mjs,
 * `worktreesOnHost`). `dispatch` sends a remote chat's calls here; what has no meaning on a host (checkpoints, editors on
 * this Mac, previews of this Mac's servers) answers as it does for a folder that isn't a
 * repository, and nothing runs on this Mac against the host's path. Pull requests, issues and code hosts are
 * code-ssh-hosting.mjs's: git on the host, GitHub, GitLab and Bitbucket asked from this Mac. `terminalLaunch` is the
 * chat's terminal: an `ssh -tt` login shell in the Project's folder, in the card's own terminal panel. */
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {z} from '../own-layer/packages/zod.mjs';
import {isUtf8} from 'node:buffer';
import {bytesSha, editorText, NOT_UTF8, textSha} from './code-files.mjs';
import {managerOf, mergeScripts, packageScripts, parseProjectFile} from './code-scripts.mjs';
import {parseSearchQuery, scoreFuzzyPath} from './code-fuzzy-index.mjs';
import {commitPrompt, jsonReply, sanitizeCommitSubject} from './code-pull-requests.mjs';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_FILES = 100_000, MAX_TEXT = 512 * 1024, RETRY_AFTER = 30_000, CHANGED = 'The checkout changed. Review the files and try again.';
/** Writes the working tree, untracked files included, as a tree through a scratch index (the real one is untouched):
 * `nf` the commit it's on, `nt` that tree, `nb` the branch's ref. */
const SNAPSHOT = [
  'd=$(mktemp -d "${TMPDIR:-/tmp}/aux-snapshot.XXXXXX") || exit 1', 'trap \'rm -rf "$d"\' EXIT',
  'i=$(git rev-parse --git-path index) || exit 1', 'if [ -f "$i" ]; then cp -p "$i" "$d/index" || exit 1; fi',
  'GIT_INDEX_FILE="$d/index" git add -A || exit 1', 'nt=$(GIT_INDEX_FILE="$d/index" git write-tree) || exit 1',
  `nf=$(git rev-parse -q --verify HEAD) || nf=${EMPTY_TREE}`, 'nb=$(git symbolic-ref -q HEAD) || nb=HEAD',
].join('\n');
/** A file `$2` of the folder `$1` by its real path ($f): 3 when that leads out of the folder's real path (a link), 4 when
 * it isn't a file. */
const REAL = ['r=$(cd "$1" 2>/dev/null && pwd -P) || exit 3', '[ -e "$2" ] || exit 4',
  'f=$(readlink -f -- "$2" 2>/dev/null || realpath -- "$2" 2>/dev/null) || exit 3', 'case "$f" in "$r"/*) ;; *) exit 3 ;; esac',
  '[ -f "$f" ] || exit 4'].join('\n');
/** One file's size, whether it can be written, then its bytes (REAL's 3 and 4; 5 when it's too large). */
const OPEN = [REAL, 's=$(wc -c < "$f" | tr -d " ")', `if [ "$s" -gt ${MAX_TEXT} ]; then printf "%s" "$s"; exit 5; fi`,
  'if [ -w "$f" ]; then w=1; else w=0; fi', 'printf "%s %s\\n" "$s" "$w"', 'exec cat -- "$f"'].join('\n');
const runIn = (workspace, script, args, options = {}) => workspace.access.run(`set -- ${args.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')}\n${script}`, {timeoutMs: 120_000, ...options});
/** A folder on the host as an absolute path: the workspace's own folder (which may be `~/…`) by the real path it connected
 * to, any other (a repository's top) as it is. */
const absolute = async (workspace, root) => root === workspace.folder ? (await workspace.ready()).root : root;
const refusal = (result, relative) => new Error(result.stderr.toString('utf8').trim() || `Couldn’t read ${relative}.`);

/** A file of `root` (a folder on the host) as the Files editor opens it, its bytes read raw (code-files.mjs `editorText`):
 * `refused` when its real path leaves `root` (a link out of the folder, as `repoFilePath` refuses one on this Mac). The
 * Code card's editor and a Project page's (projects.mjs `hostFile`) read through it. */
export async function openOnHost(workspace, folder, relative) {
  const root = await absolute(workspace, folder), result = await runIn(workspace, OPEN, [root, path.posix.join(root, relative)]);
  if (result.exitCode === 3) return {path: relative, refused: true};
  if (result.exitCode === 4) return {path: relative, missing: true, text: null};
  if (result.exitCode === 5) return {path: relative, size: Number(result.stdout.toString('utf8')), tooLarge: true, text: null};
  if (result.exitCode !== 0) throw refusal(result, relative);
  const end = result.stdout.indexOf(0x0a), [size, writable] = result.stdout.subarray(0, end).toString('utf8').split(' ');
  const shown = editorText(result.stdout.subarray(end + 1));
  return shown.binary ? {path: relative, size: Number(size), ...shown} : {path: relative, size: Number(size), writable: writable === '1', ...shown};
}

/** Saves the editor's text to a file of `root` on the host, as `writeRepoFile` does here: refused outside the folder's
 * real path and for a file that isn't UTF-8 (`notUtf8`); with `baseSha` a file changed since the editor read it comes
 * back as the conflict. `format` (format on save) runs first, and the host checks the file is still the version read
 * right before its rename (remote-workspace.ts `files.write`), so the agent's write meanwhile is a conflict too. */
export async function saveOnHost(workspace, folder, relative, text, {baseSha, format}) {
  const root = await absolute(workspace, folder), file = path.posix.join(root, relative), conflict = async () => {
    const now = await openOnHost(workspace, root, relative);
    return {path: relative, conflict: true, sha: now.sha ?? null, text: now.text ?? null, ...now.missing ? {missing: true} : {}};
  };
  const current = await runIn(workspace, `${REAL}\nexec cat -- "$f"`, [root, file]);
  if (current.exitCode === 3) return {path: relative, refused: true};
  if (current.exitCode !== 0 && current.exitCode !== 4) throw refusal(current, relative);
  const before = current.exitCode === 0 ? current.stdout : null;
  if (before && !isUtf8(before)) return {path: relative, notUtf8: true};
  const read = before && bytesSha(before);
  if (baseSha !== undefined && read !== baseSha) return conflict();
  const saved = await format(root, file, text);
  try {
    await workspace.files.write(file, Buffer.from(saved.text, 'utf8'), {within: root, expect: read});
  } catch (error) {
    if (error?.reason === 'conflict') return conflict();
    if (error?.reason === 'outside') return {path: relative, refused: true};
    throw error;
  }
  return {path: relative, sha: textSha(saved.text), ...saved.text !== text ? {text: saved.text, formatter: saved.formatter} : {}};
}
/** Commits the chosen paths transactionally through an alternate index, after locking the real index and checking
 * the checkout is still the one reviewed ($1 commit, $2 tree, $3 branch; 7 conflict, 8 index locked).
 * A rejected hook or concurrent branch change leaves the real index, HEAD and working tree untouched. */
const COMMIT = [
  'i=$(git rev-parse --git-path index) || exit 1',
  'case "$i" in /*) ;; *) i="$(pwd -P)/$i" ;; esac',
  'lock="$i.lock"',
  '(set -C; : > "$lock") 2>/dev/null || { echo "Git is already updating this checkout. Try again when it finishes." >&2; exit 8; }',
  'd=$(mktemp -d "${i%/*}/aux-commit.XXXXXX") || { rm -f "$lock"; exit 1; }',
  'trap \'rm -f "$lock"; rm -rf "$d"\' EXIT',
  // Let Git decide whether --only is valid in an ongoing operation. In
  // particular, an interactive rebase stopped for edits permits a commit.
  'if [ -f "$i" ]; then cp -p "$i" "$d/snap" || exit 1; fi',
  'GIT_INDEX_FILE="$d/snap" git add -A || exit 1',
  'nt=$(GIT_INDEX_FILE="$d/snap" git write-tree) || exit 1',
  `nf=$(git rev-parse -q --verify HEAD) || nf=${EMPTY_TREE}`,
  'nb=$(git symbolic-ref -q HEAD) || nb=HEAD',
  '[ "$nf" = "$1" ] && [ "$nt" = "$2" ] && [ "$nb" = "$3" ] || { echo "The checkout changed." >&2; exit 7; }',
  'from="$1"; branch="$3"; shift 3',
  'next="$d/index"',
  'if [ -f "$i" ]; then cp -p "$i" "$next" || exit 1; fi',
  'cat > "$d/msg" || exit 1',
  'for f in "$@"; do printf ":(top,literal)%s\\0" "$f"; done > "$d/paths" || exit 1',
  'git --literal-pathspecs ls-files --others --exclude-standard -z -- "$@" > "$d/untracked" || exit 1',
  'if [ -s "$d/untracked" ]; then GIT_INDEX_FILE="$next" git --literal-pathspecs add -N --pathspec-from-file="$d/untracked" --pathspec-file-nul || exit 1; fi',
  'hooks="$d/hooks"',
  'mkdir -p "$hooks" || exit 1',
  'local_hooks=$(GIT_INDEX_FILE="$next" git rev-parse --git-path hooks) || exit 1',
  'case "$local_hooks" in /*) ;; *) local_hooks="$(pwd -P)/$local_hooks" ;; esac',
  'if [ -d "$local_hooks" ]; then',
  '  for h in "$local_hooks"/*; do',
  '    [ -e "$h" ] || [ -L "$h" ] || continue',
  '    bn=${h##*/}',
  '    [ "$bn" = "reference-transaction" ] && continue',
  '    ln -s "$h" "$hooks/$bn" || exit 1',
  '  done',
  'fi',
  'cat > "$hooks/reference-transaction" <<\'EOF\'',
  '#!/bin/sh',
  'input=$(mktemp "$AUX_SCRATCH/ref.XXXXXX") || exit 1',
  'trap \'rm -f "$input"\' EXIT',
  'cat > "$input" || exit 1',
  'if [ "$1" = "prepared" ]; then',
  '  while read -r old new ref || [ -n "$ref" ]; do',
  '    case "$ref" in HEAD|"$AUX_COMMIT_BRANCH") ;; *) continue ;; esac',
  '    case "$new" in \'\'|*[!0-9a-f]*) continue ;; esac',
  '    case "$new" in *[!0]*) ;; *) continue ;; esac',
  '    case "$old" in \'\'|*[!0]*) at="$old" ;; *) at="$AUX_COMMIT_FROM" ;; esac',
  '    if [ "$at" != "$AUX_COMMIT_FROM" ]; then',
  '      echo \'The branch changed. Review the files and try again.\' >&2',
  '      exit 1',
  '    fi',
  '  done < "$input"',
  'fi',
  'if [ -x "$AUX_ORIG_REF_HOOK" ]; then',
  '  "$AUX_ORIG_REF_HOOK" "$@" < "$input"',
  'fi',
  'EOF',
  'chmod 700 "$hooks/reference-transaction" || exit 1',
  'GIT_INDEX_FILE="$next" GIT_TERMINAL_PROMPT=0 AUX_COMMIT_FROM="$from" AUX_COMMIT_BRANCH="$branch" AUX_ORIG_REF_HOOK="$local_hooks/reference-transaction" AUX_SCRATCH="$d" git -c "core.hooksPath=$hooks" commit -q --only --pathspec-from-file="$d/paths" --pathspec-file-nul -F "$d/msg" || exit 1',
  // Mirror the temporary --only index's committed delta, including hook edits.
  'committed=$(git rev-parse HEAD) || exit 1',
  'git diff-tree --name-only --no-renames -r -z "$from" "$committed" > "$d/changes" || exit 1',
  'if [ -s "$d/changes" ]; then GIT_INDEX_FILE="$next" git --literal-pathspecs reset -q "$committed" --pathspec-from-file="$d/changes" --pathspec-file-nul || exit 1; fi',
  'mv -f "$next" "$i" || exit 1',
  'echo "$committed"',
].join('\n');
const STATUS_WORDS = {A: 'added', D: 'deleted', R: 'renamed', C: 'added'};

export function createSshCard({accountProcedure, services, ssh, refuse, notify, receipt, setupReceipt = receipt, agentBusy, ownOf, hosting, worktreesOnHost, runs}) {
  const session = z.object({sessionId: z.string()});
  const procedure = schema => accountProcedure.input(schema);
  const filePath = z.string().min(1).max(4096), place = {line: z.number().int().min(1), character: z.number().int().min(0)};
  const commitScope = z.union([z.object({all: z.literal(true)}).strict(), z.object({paths: z.array(z.string().min(1).max(4096)).min(1)}).strict()]);
  const commitReview = {scope: commitScope, revision: z.string().regex(/^[\da-f]{64}$/)};
  const command = {commandId: z.string().max(200).optional()};

  /** A Project's folder on its host, once the Project is keyed there (ssh/index.ts `workspaceFor`; an older SSH Project
   * keeps Aux's empty folder here until code-ssh.mjs `migrateSshProjects` moves it). */
  const hostFolderOf = (accountId, projectId) => projectId ? ssh?.workspaceFor(accountId, services.ProjectStore?.get?.(accountId, projectId)) : undefined;
  /** Where a chat works on its Project's host: the path its folder's key names there (ssh/identity.ts), else the Project's. */
  const hostPathIn = (workspace, cwd) => {
    const key = ssh.parseHostIdentity(cwd);
    return key?.hostId === workspace.hostId ? key.folder : workspace.folder;
  };
  /** The chat's Project folder on its host, or undefined for a chat on this Mac. */
  const remoteOf = (accountId, sessionId) => {
    const chat = services.SessionStore?.get?.(accountId, sessionId), workspace = hostFolderOf(accountId, chat?.projectId);
    return workspace ? {chat, workspace, folder: hostPathIn(workspace, chat.cwd)} : undefined;
  };

  // How each host's connection stands, per account: a failure stays shown (and isn't tried on every read of the card)
  // until Reconnect, or until it is RETRY_AFTER old; `connected` tells a lost connection from one never made.
  const links = new Map();
  const linkOf = (accountId, workspace) => {
    const id = `${accountId}:${workspace.hostId}`;
    if (!links.has(id)) links.set(id, {connected: false, failure: null, connecting: null, waiting: new Set()});
    return links.get(id);
  };
  const settle = (accountId, link) => {
    for (const sessionId of link.waiting) notify(accountId, sessionId);
    link.waiting.clear();
  };
  const failed = (accountId, workspace, error) => {
    if (!error?.failure) return false;
    const link = linkOf(accountId, workspace), {kind, message} = error.failure;
    link.failure = {state: kind === 'unreachable' && link.connected ? 'disconnected' : kind, message, at: Date.now()};
    link.connected = false;
    return true;
  };
  const connect = (accountId, sessionId, workspace) => {
    const link = linkOf(accountId, workspace);
    link.waiting.add(sessionId);
    link.connecting ??= workspace.ready().then(() => Object.assign(link, {connected: true, failure: null}), error => {
      if (!failed(accountId, workspace, error)) link.failure = {state: 'failed', message: error.message, at: Date.now()};
    }).finally(() => {
      link.connecting = null;
      settle(accountId, link);
    });
    return link.connecting;
  };
  const hostOf = (accountId, workspace, folder) => {
    const link = linkOf(accountId, workspace);
    const state = link.failure?.state ?? (workspace.facts && !link.connecting ? 'connected' : 'connecting');
    return {state, name: workspace.label, path: folder, ...link.failure ? {message: link.failure.message} : {}};
  };

  // Git and files on the host. A failure to reach it is kept for the card and answered as the chat's own refusal.
  const run = async (remote, ctx, file, args, options = {}) => {
    try {
      return await remote.workspace.capture(file, args, {cwd: remote.root ?? remote.folder, ...options});
    } catch (error) {
      if (!failed(ctx.accountId, remote.workspace, error)) throw error;
      notify(ctx.accountId, remote.chat.id);
      throw refuse('PRECONDITION_FAILED', error.failure.message);
    }
  };
  const git = (remote, ctx, args, options) => run(remote, ctx, 'git', ['-c', 'core.quotePath=false', ...args], options);
  const ok = async (remote, ctx, args, options) => {
    const result = await git(remote, ctx, args, options);
    if (result.exitCode !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || `git ${args[0]} failed on ${remote.workspace.label}.`);
    return result.stdout;
  };
  const tops = new Map();
  /** The chat's repository on the host (its top folder), or null when its folder isn't in one. */
  const repoOf = async (ctx, input, {required = true} = {}) => {
    const remote = remoteOf(ctx.accountId, input.sessionId), id = `${remote.workspace.hostId}\0${remote.folder}`;
    if (!tops.has(id)) {
      const found = await git(remote, ctx, ['rev-parse', '--show-toplevel']);
      if (found.exitCode === 0) tops.set(id, found.stdout.trim());
    }
    remote.root = tops.get(id) ?? null;
    if (!remote.root && required) throw refuse('PRECONDITION_FAILED', 'This chat’s folder is not a git repository.');
    return remote;
  };
  /** Pull request and code host work for the chat's repository (code-ssh-hosting.mjs): a host that can't be reached is kept
   * for the card, as git's own runs are, and what failed is the chat's refusal in its own words. */
  const hosted = async (ctx, input, work) => {
    const found = await repoOf(ctx, input);
    try {
      return await work(found);
    } catch (error) {
      if (error?.name === 'TRPCError') throw error;
      if (failed(ctx.accountId, found.workspace, error)) {
        notify(ctx.accountId, found.chat.id);
        throw refuse('PRECONDITION_FAILED', error.failure.message);
      }
      throw refuse('BAD_REQUEST', error.message);
    }
  };
  const changed = (ctx, remote) => (listings.delete(remote.root), notify(ctx.accountId, remote.chat.id));
  // ── SSH Projects, worktrees on the host: begin ──
  /** git and the shell on the chat's host in a folder of its choosing, for New branch and its worktrees. */
  const toolsOf = (ctx, found) => ({
    git: (cwd, args, options = {}) => git(found, ctx, args, {...options, cwd}),
    sh: (cwd, script, args, options = {}) => run(found, ctx, '/bin/sh', ['-c', script, 'aux-sh', ...args], {...options, cwd}),
  });
  /** Worktree work in the chat's repository on its host; the card reads it again after. */
  const onWorktrees = (ctx, input, work) => hosted(ctx, input, async found => {
    try {
      return await work(found, toolsOf(ctx, found));
    } finally {
      changed(ctx, found);
    }
  });
  // ── SSH Projects, worktrees on the host: end ──

  /** The working tree as a tree, against the commit it's on (`commitPreview`'s review, as on this Mac). */
  const snapshot = async (remote, ctx) => {
    const result = await run(remote, ctx, '/bin/sh', ['-c', `${SNAPSHOT}\nprintf '%s\\0%s\\0%s\\0' "$nf" "$nt" "$nb"`]);
    if (result.exitCode !== 0) throw refuse('BAD_REQUEST', result.stderr.trim() || 'git couldn’t read the checkout.');
    const [from, tree, branch] = result.stdout.split('\0');
    return {from, tree, branch, revision: createHash('sha256').update(JSON.stringify([remote.root, branch, from, tree])).digest('hex')};
  };
  const nameStatus = text => {
    const parts = text.split('\0'), files = [];
    for (let i = 0; parts[i];) {
      const status = parts[i++][0], previous = status === 'R' || status === 'C' ? parts[i++] : undefined;
      files.push({path: parts[i++], status, ...previous === undefined ? {} : {previous}});
    }
    return files;
  };
  const numbers = text => {
    const parts = text.split('\0'), counts = new Map();
    for (let i = 0; parts[i] !== undefined && parts[i] !== '';) {
      const [added, removed, name] = parts[i++].split('\t');
      const file = name ? name : (i++, parts[i++]);
      counts.set(file, {added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed)});
    }
    return counts;
  };
  const preview = async (remote, ctx) => {
    const mark = await snapshot(remote, ctx);
    return {...mark, files: nameStatus(await ok(remote, ctx, ['diff', '--name-status', '-z', '-M', mark.from, mark.tree]))};
  };
  const selection = (review, scope) => {
    if (!scope || !Array.isArray(scope.paths) && scope.all !== true) throw refuse('BAD_REQUEST', 'Choose files to commit, or choose Commit all.');
    const files = scope.all === true ? review.files : scope.paths.map(file => review.files.find(change => change.path === file));
    if (files.includes(undefined)) throw refuse('BAD_REQUEST', 'Some selected files are no longer available to commit.');
    if (!files.length) throw refuse('BAD_REQUEST', 'Nothing to commit.');
    return [...new Set(files.flatMap(file => file.previous === undefined ? [file.path] : [file.previous, file.path]))];
  };
  const canWrite = () => typeof services.quickCompletion === 'function';
  /** A commit message by the chat's own model, from the host's diff of the chosen files. */
  const writeMessage = async (remote, ctx, review, scope) => {
    if (!canWrite()) throw refuse('PRECONDITION_FAILED', 'This chat’s model can’t write it here.');
    const paths = selection(review, scope), range = ['--literal-pathspecs', 'diff', review.from, review.tree, ...scope.all === true ? [] : ['--', ...paths]];
    const [summary, patch, recent] = await Promise.all([ok(remote, ctx, [...range.slice(0, 2), '--stat', ...range.slice(2)]),
      ok(remote, ctx, [...range.slice(0, 2), '--no-color', ...range.slice(2)]),
      review.from === EMPTY_TREE ? '' : ok(remote, ctx, ['log', '--no-color', '--format=- %s', '-12', review.from])]);
    if (!summary.trim()) throw refuse('BAD_REQUEST', 'Nothing to commit.');
    // The model is the upstream here: an answer that is late or not the JSON asked for is its failure, not Aux's.
    let timer;
    const reply = await Promise.race([services.quickCompletion({accountId: ctx.accountId, sessionId: remote.chat.id,
      prompt: commitPrompt({branch: review.branch.replace(/^refs\/heads\//, ''), summary, patch, recent})}),
    new Promise((_, reject) => { timer = setTimeout(() => reject(refuse('GATEWAY_TIMEOUT', 'Writing it took too long.')), 90_000); })])
      .finally(() => clearTimeout(timer));
    const value = jsonReply(typeof reply === 'string' ? reply : reply.text);
    if (!value) throw refuse('BAD_GATEWAY', 'The model’s answer couldn’t be read.');
    const subject = sanitizeCommitSubject(value.subject), body = typeof value.body === 'string' ? value.body.trim() : '';
    return {message: body ? `${subject}\n\n${body}` : subject, ...typeof reply === 'object' && reply.model ? {writer: reply.model} : {}};
  };
  const commit = async (remote, ctx, message, scope, revision) => {
    const review = await preview(remote, ctx);
    if (review.revision !== revision) throw refuse('CONFLICT', CHANGED);
    const result = await run(remote, ctx, '/bin/sh', ['-c', COMMIT, 'aux-commit', review.from, review.tree, review.branch, ...selection(review, scope)], {input: message, timeoutMs: 120_000});
    if (result.exitCode === 7) throw refuse('CONFLICT', CHANGED);
    if (result.exitCode === 8) throw refuse('CONFLICT', (result.stderr || result.stdout).trim() || 'Git is already updating this checkout. Try again when it finishes.');
    if (result.exitCode !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || 'Git couldn’t commit these files.');
    return result.stdout.trim();
  };
  const network = async (remote, ctx, args, what) => {
    const result = await run(remote, ctx, 'env', ['GIT_TERMINAL_PROMPT=0', 'git', ...args], {timeoutMs: 120_000});
    if (result.exitCode !== 0) throw refuse('BAD_REQUEST', (result.stderr || result.stdout).trim() || `${what} failed.`);
    return true;
  };
  /** Pushes the branch to the remote its pull request opens from (its GitHub head repository's, else origin). */
  const push = async (remote, ctx) => network(remote, ctx, hosting ? await hosting.pushArgs(remote.workspace, remote.root) : ['push', '-u', 'origin', 'HEAD'], 'Push');

  const listings = new Map();
  /** The repository's files on the host, read once a few seconds for quick open's keystrokes. */
  const filesOf = async (remote, ctx) => {
    const cached = listings.get(remote.root);
    if (cached && Date.now() - cached.at < 5_000) return cached.listing;
    const files = [...new Set((await ok(remote, ctx, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {timeoutMs: 20_000})).split('\0').filter(Boolean))];
    const listing = {files: files.slice(0, MAX_FILES).sort(), truncated: files.length > MAX_FILES};
    listings.set(remote.root, {at: Date.now(), listing});
    return listing;
  };
  /** A repository path, refused outside the repository as on this Mac. */
  const inRepo = relative => {
    const clean = path.posix.normalize(relative);
    if (path.posix.isAbsolute(clean) || clean === '..' || clean.startsWith('../') || clean === '.') throw refuse('BAD_REQUEST', 'That file isn’t in this chat’s repository.');
    return clean;
  };
  /** The host's editor services for a file of the chat's repository there; a host that can't be reached is the chat's refusal. */
  const onEditor = (ctx, input, work) => hosted(ctx, input, found => work(found.workspace.editor, found.root, path.posix.join(found.root, inRepo(input.path))));
  const show = async (remote, ctx, spec) => {
    const result = await git(remote, ctx, ['show', spec]);
    return result.exitCode === 0 && result.stdout.length <= MAX_TEXT ? result.stdout : null;
  };

  /** The repository's state on the host, in the status the card reads for a chat on this Mac. */
  const repository = async (ctx, input, folder, mine) => {
    const found = await repoOf(ctx, input, {required: false}), host = hostOf(ctx.accountId, found.workspace, found.root ?? folder);
    if (!found.root) return {repo: false, host, ...mine};
    const [state, origin, worktrees, scripts] = await Promise.all([git(found, ctx, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']), git(found, ctx, ['remote', 'get-url', 'origin']),
      worktreesOnHost?.status(found, toolsOf(ctx, found)) ?? {worktree: false, worktrees: 0}, scriptsOn(ctx, found)]);
    if (state.exitCode !== 0) return {repo: false, host, ...mine};
    const fields = {}, entries = state.stdout.split('\0').filter(Boolean);
    let dirty = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.startsWith('# ')) {
        const [name, ...value] = entry.slice(2).split(' ');
        fields[name] = value.join(' ');
      } else {
        dirty++;
        if (entry.startsWith('2 ')) i++;
      }
    }
    const [ahead, behind] = (fields['branch.ab'] ?? '+0 -0').split(' ').map(count => Math.abs(Number(count)) || 0);
    const branch = fields['branch.head'] === '(detached)' ? 'HEAD' : fields['branch.head'];
    // Its pull request, GitHub account and linked issues, as a chat on this Mac shows them (a detached HEAD has none).
    const shown = branch !== 'HEAD' && hosting ? await hosting.status(ctx.accountId, found.chat, found.workspace, found.root, branch)
      : {github: false, gh: false, base: null, aheadOfBase: 0, pr: null, prWatch: false, issues: []};
    const setup = input.worktreeCommandId && worktrees.worktree && worktreesOnHost
      ? await worktreesOnHost.completedSetup(ctx, found, toolsOf(ctx, found), input.worktreeCommandId) : undefined;
    return {repo: true, root: found.root, cwd: folder, branch, worktree: worktrees.worktree,
      upstream: fields['branch.upstream'] ?? null, ahead, behind, dirty, fingerprint: createHash('sha256').update(state.stdout).digest('hex').slice(0, 16),
      remote: origin.exitCode === 0 ? origin.stdout.trim() || null : null, worktrees: worktrees.worktrees, checkpoint: null, scripts, setupScript: scripts.find(script => script.runOnWorktreeCreate)?.name ?? null,
      servers: [], canWrite: canWrite(), watching: false, staged: null, ...shown, host, ...mine, ...setup?.branch === branch ? setup : {}};
  };

  // ── SSH Projects, scripts on the host: begin ──
  /** The repository's scripts on the host, as `scriptsOf` reads them here: its project file's (aux.json, else t3.json), then
   * package.json's through the package manager its lockfile names. One run reads them all (each file up to 1 MB). */
  const scriptsOn = async (ctx, found) => {
    const read = await run(found, ctx, '/bin/sh', ['-c', 'for f in aux.json t3.json package.json; do [ -f "$f" ] && { printf "f%s\\0" "$f"; head -c 1048576 -- "$f"; printf "\\0"; }; done; '
      + 'for f in pnpm-lock.yaml bun.lockb bun.lock yarn.lock; do [ -e "$f" ] && printf "l%s\\0" "$f"; done; exit 0']);
    const parts = read.stdout.split('\0'), files = new Map(), locks = new Set();
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].startsWith('f')) files.set(parts[i].slice(1), parts[++i] ?? '');
      else if (parts[i].startsWith('l')) locks.add(parts[i].slice(1));
    }
    const own = ['aux.json', 't3.json'].map(file => files.has(file) ? parseProjectFile(file, files.get(file)) : null).find(Boolean) ?? parseProjectFile(null, null);
    return mergeScripts(own.scripts, files.has('package.json') ? packageScripts(files.get('package.json'), managerOf(file => locks.has(file))) : []);
  };
  // ── SSH Projects, scripts on the host: end ──
  const own = async (ctx, input) => ownOf(ctx.accountId, input.sessionId);
  /** The chat's coding agent on the host when it can't run there yet (missing, or no one signed in and no key of the
   * person's sent there), with the one thing to do (ssh/host-agents.ts); undefined when it is ready or the chat's model
   * isn't a CLI. */
  const agentOf = async (ctx, sessionId) => {
    const chat = services.SessionStore.get(ctx.accountId, sessionId), provider = chat?.model?.provider;
    const cli = provider && chat.projectId ? await services.cliIdOf?.(provider) : undefined;
    const found = cli && services.hostAgents?.on(ctx.accountId, services.ProjectStore.get(ctx.accountId, chat.projectId), [cli]);
    const [agent] = found ? await found.agents : [];
    return agent && (agent.state === 'missing' || agent.state === 'signed-out') ? {...agent, projectId: chat.projectId, host: found.host.name} : undefined;
  };
  const remote = {
    /** The card's status, read on the host: connecting, the reason it can't connect, or the repository's state there. */
    status: procedure(session.extend({worktreeCommandId: z.string().optional(), setupOnly: z.literal(true).optional(), mobilePreviews: z.literal(true).optional(), previewOnly: z.literal(true).optional(), serversOnly: z.literal(true).optional()})).query(async ({ctx, input}) => {
      // The first prompt needs only the marker from this chat's checkout. Keep the card's connection and retry policy.
      const setupCommand = input.setupOnly && input.worktreeCommandId;
      const mine = setupCommand ? {} : await own(ctx, input);
      if (!setupCommand && input.serversOnly) return mine.devServers ? {devServers: mine.devServers} : {};
      const target = remoteOf(ctx.accountId, input.sessionId), {workspace, folder} = target, link = linkOf(ctx.accountId, workspace);
      const unavailable = () => {
        const host = hostOf(ctx.accountId, workspace, folder);
        return setupCommand ? {host} : {repo: false, host, ...mine};
      };
      if (link.failure && Date.now() - link.failure.at > RETRY_AFTER) void connect(ctx.accountId, input.sessionId, workspace);
      if (!workspace.facts && !link.failure) void connect(ctx.accountId, input.sessionId, workspace);
      // A setup receipt needs a live checkout. Join the existing connection without blocking ordinary card polls.
      if (input.worktreeCommandId && link.connecting) await link.connecting;
      if (!workspace.facts || link.failure || link.connecting || (!setupCommand && input.previewOnly)) return unavailable();
      try {
        if (setupCommand) {
          const found = await repoOf(ctx, input, {required: false});
          return await worktreesOnHost?.completedSetup(ctx, found, toolsOf(ctx, found), setupCommand) ?? {};
        }
        const [state, agent] = await Promise.all([repository(ctx, input, folder, mine), agentOf(ctx, input.sessionId).catch(() => undefined)]);
        return agent ? {...state, agent} : state;
      } catch (error) {
        // Lost on the way: the card shows the host's state, not a failed read.
        if (!linkOf(ctx.accountId, workspace).failure) throw error;
        return unavailable();
      }
    }),
    /** What changed since the last commit, untracked files included (a host keeps no turn checkpoints). */
    changes: procedure(session).query(async ({ctx, input}) => {
      const found = await repoOf(ctx, input), mark = await snapshot(found, ctx);
      const [counts, names] = await Promise.all([ok(found, ctx, ['diff', '--numstat', '-z', '-M', mark.from, mark.tree]), ok(found, ctx, ['diff', '--name-status', '-z', '-M', mark.from, mark.tree])]);
      const lines = numbers(counts);
      return {since: 'commit', files: nameStatus(names).map(file => ({path: file.path, ...file.previous ? {from: file.previous} : {},
        status: STATUS_WORDS[file.status] ?? 'modified', ...lines.get(file.path) ?? {added: null, removed: null}}))};
    }),
    fileDiff: procedure(session.extend({path: z.string(), previous: z.string().optional(), against: z.enum(['turn', 'base']).optional(), includeRevisions: z.literal(true).optional(), commit: z.string().max(64).optional()}))
      .query(async ({ctx, input}) => {
        const found = await repoOf(ctx, input), mark = await snapshot(found, ctx), before = input.previous ?? input.path;
        const [diff, was, now] = await Promise.all([ok(found, ctx, ['--literal-pathspecs', 'diff', '--no-color', '-M', mark.from, mark.tree, '--', ...new Set([before, input.path])]),
          mark.from === EMPTY_TREE ? null : show(found, ctx, `${mark.from}:${before}`), show(found, ctx, `${mark.tree}:${input.path}`)]);
        const binary = /^Binary files /m.test(diff);
        return {diff, before: binary ? null : was, after: binary ? null : now, ...binary ? {binary} : {}};
      }),
    files: procedure(session).query(async ({ctx, input}) => filesOf(await repoOf(ctx, input), ctx)),
    searchFiles: procedure(session.extend({query: z.string().max(500).optional(), limit: z.number().int().min(1).max(200).optional()})).query(async ({ctx, input}) => {
      const {files, truncated} = await filesOf(await repoOf(ctx, input), ctx), parsed = parseSearchQuery(input.query ?? ''), limit = input.limit ?? 50;
      const hits = parsed.mode === 'symbol' ? [] : files.flatMap(file => {
        const scored = scoreFuzzyPath(file, parsed.fileQuery);
        return scored ? [{path: file, score: scored.score, ranges: scored.ranges}] : [];
      }).sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
      return {files: hits.slice(0, limit), ...parsed.mode !== 'file' ? {symbols: []} : {}, ...parsed.line !== undefined ? {line: parsed.line} : {},
        ...parsed.column !== undefined ? {column: parsed.column} : {}, total: hits.length, truncated};
    }),
    file: procedure(session.extend({path: filePath})).query(({ctx, input}) => hosted(ctx, input, async found => {
      const file = await openOnHost(found.workspace, found.root, inRepo(input.path));
      if (file.refused) throw refuse('BAD_REQUEST', 'That file isn’t in this chat’s repository.');
      return {...file, path: input.path};
    })),
    saveFile: procedure(session.extend({path: filePath, text: z.string(), baseSha: z.string().regex(/^[\da-f]{64}$/).nullable().optional()})).mutation(({ctx, input}) => hosted(ctx, input, async found => {
      // Formatted first when the Project's editor settings there ask for it, as on this Mac.
      const saved = await saveOnHost(found.workspace, found.root, inRepo(input.path), input.text, {...input.baseSha !== undefined ? {baseSha: input.baseSha} : {},
        format: found.workspace.editor.formatOnSave});
      if (saved.refused) throw refuse('BAD_REQUEST', 'That file isn’t in this chat’s repository.');
      if (saved.notUtf8) throw refuse('BAD_REQUEST', NOT_UTF8);
      if (!saved.conflict) changed(ctx, found);
      return {...saved, path: input.path};
    })),
    // The editor's formatter and language servers are the host's (ssh/remote-editor.ts), as the agent's own tools use there.
    editorTools: procedure(session.extend({path: filePath})).query(({ctx, input}) => onEditor(ctx, input, (editor, root, file) => editor.tools(root, file))),
    formatFile: procedure(session.extend({path: filePath, text: z.string()})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.format(root, file, input.text))),
    lspDiagnostics: procedure(session.extend({path: filePath, text: z.string()})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.diagnostics(root, file, input.text))),
    lspHover: procedure(session.extend({path: filePath, text: z.string(), ...place})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.hover(root, file, input.text, input.line, input.character))),
    lspDefinition: procedure(session.extend({path: filePath, text: z.string(), ...place})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.definition(root, file, input.text, input.line, input.character))),
    lspReferences: procedure(session.extend({path: filePath, text: z.string(), ...place})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.references(root, file, input.text, input.line, input.character))),
    turnProblems: procedure(session).query(() => ({files: []})),
    commitPreview: procedure(session).query(async ({ctx, input}) => {
      const {files, revision} = await preview(await repoOf(ctx, input), ctx);
      return {files, revision};
    }),
    suggestCommit: procedure(session.extend(commitReview)).mutation(async ({ctx, input}) => {
      const found = await repoOf(ctx, input), review = await preview(found, ctx);
      if (review.revision !== input.revision) throw refuse('CONFLICT', CHANGED);
      return writeMessage(found, ctx, review, input.scope);
    }),
    gitAction: procedure(session.extend({action: z.enum(['commit', 'commit_push', 'commit_push_pr', 'push', 'create_pr', 'pull']), message: z.string().max(65_536).optional(),
      scope: commitScope.optional(), revision: commitReview.revision.optional(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const found = await repoOf(ctx, input), result = {};
      if (agentBusy(ctx.accountId, found.chat)) throw refuse('BAD_REQUEST', 'Stop the agent before committing.');
      try {
        if (input.action.startsWith('commit')) {
          if (!input.scope) throw refuse('BAD_REQUEST', 'Choose files to commit, or choose Commit all.');
          const message = input.message?.trim() || (await writeMessage(found, ctx, await preview(found, ctx), input.scope)).message;
          result.commit = await commit(found, ctx, message, input.scope, input.revision);
        }
        if (input.action === 'pull') result.pulled = await network(found, ctx, ['pull', '--ff-only'], 'Pull');
        if (['commit_push', 'commit_push_pr', 'push', 'create_pr'].includes(input.action)) result.pushed = await push(found, ctx);
        if (input.action.endsWith('_pr')) result.prDraft = await hosted(ctx, input, () => hosting.prepare(ctx.accountId, found.chat, found.workspace, found.root));
        return result;
      } finally {
        changed(ctx, found);
      }
    })),
    commit: procedure(session.extend({message: z.string().min(1).max(65_536), ...commitReview, ...command})).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const found = await repoOf(ctx, input);
      if (agentBusy(ctx.accountId, found.chat)) throw refuse('BAD_REQUEST', 'Stop the agent before committing.');
      try {
        return {commit: await commit(found, ctx, input.message, input.scope, input.revision)};
      } finally {
        changed(ctx, found);
      }
    })),
    push: procedure(session.extend(command)).mutation(({ctx, input}) => receipt(ctx, input, async () => {
      const found = await repoOf(ctx, input);
      try {
        return {pushed: await push(found, ctx)};
      } finally {
        changed(ctx, found);
      }
    })),
    branches: procedure(session).query(async ({ctx, input}) => {
      const found = await repoOf(ctx, input);
      const [current, list] = await Promise.all([ok(found, ctx, ['rev-parse', '--abbrev-ref', 'HEAD']), ok(found, ctx, ['for-each-ref', '--sort=-committerdate', '--count=40', '--format=%(refname:short)', 'refs/heads'])]);
      return {current: current.trim(), base: null, branches: list.split('\n').filter(Boolean)};
    }),
    // A host chat has no editors on this Mac to open its files in.
    compare: procedure(session).query(() => ({base: null, files: [], commits: []})),
    openTargets: procedure(session).query(() => ({targets: []})),
    // New branch and its worktrees, with git on the host (code-ssh-worktrees.mjs).
    ...worktreesOnHost ? {
      branch: procedure(session.extend({name: z.string().max(200).optional(), base: z.string().max(200).optional(), setup: z.boolean().optional(), ...command}))
        .mutation(({ctx, input}) => setupReceipt(ctx, input, () => onWorktrees(ctx, input, (found, tools) => worktreesOnHost.branch(ctx, found, input, tools)))),
      cancelSetup: procedure(session).mutation(({ctx, input}) => worktreesOnHost.cancelSetup(ctx.accountId, input.sessionId)),
      dismissSetup: procedure(session).mutation(({ctx, input}) => worktreesOnHost.dismissSetup(ctx.accountId, input.sessionId)),
      worktrees: procedure(session).query(({ctx, input}) => hosted(ctx, input, async found => ({worktrees: (await worktreesOnHost.list(ctx, found, toolsOf(ctx, found))).worktrees}))),
      removeWorktree: procedure(session.extend({path: z.string().max(4096), ...command})).mutation(({ctx, input}) => receipt(ctx, input, () =>
        onWorktrees(ctx, input, (found, tools) => worktreesOnHost.remove(ctx, found, input.path, tools)))),
      cleanupWorktrees: procedure(session.extend(command)).mutation(({ctx, input}) => receipt(ctx, input, () =>
        onWorktrees(ctx, input, (found, tools) => worktreesOnHost.cleanup(ctx, found, tools)))),
    } : {worktrees: procedure(session).query(() => ({worktrees: []}))},
    // Pull requests, issues and code hosts: the host's repository, asked from this Mac as the person (code-ssh-hosting.mjs).
    pullRequest: procedure(session.extend({title: z.string().max(300).optional(), body: z.string().max(65_536).optional(),
      head: z.string().regex(/^[a-f\d]{40}(?:[a-f\d]{24})?$/).optional(), reviewedBranch: z.string().max(4096).optional(), reviewedBase: z.string().max(4096).optional(),
      reviewedRepository: z.string().max(300).optional(), reviewedHeadRepository: z.string().max(300).optional(), reviewedLogin: z.string().max(101).nullable().optional(),
      draft: z.boolean().optional(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, () => {
      if (input.head && (!input.title?.trim() || !input.reviewedBranch || !input.reviewedBase))
        throw refuse('BAD_REQUEST', 'Review the pull request title and description before opening it.');
      return hosted(ctx, input, found => hosting.create(ctx.accountId, found.chat, found.workspace, found.root, input));
    })),
    watchPullRequest: procedure(session.extend({watch: z.boolean()})).mutation(({ctx, input}) =>
      hosted(ctx, input, found => hosting.watch(ctx.accountId, found.chat, found.workspace, found.root, input.watch))),
    githubAccounts: procedure(session).query(({ctx, input}) => hosting.githubAccounts(ctx.accountId, remoteOf(ctx.accountId, input.sessionId).chat)),
    setGithubAccount: procedure(session.extend({login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,100}$/).nullable()})).mutation(async ({ctx, input}) => {
      const setting = await hosting.setGithubAccount(ctx.accountId, remoteOf(ctx.accountId, input.sessionId).chat, input.login);
      notify(ctx.accountId, input.sessionId);
      return setting;
    }),
    codeHost: procedure(session).query(({ctx, input}) => hosted(ctx, input, found => hosting.codeHost(ctx.accountId, found.chat, found.workspace, found.root))),
    hostIssues: procedure(session.extend({query: z.string().max(200).optional(), state: z.enum(['open', 'closed', 'all']).optional()})).query(({ctx, input}) =>
      hosted(ctx, input, found => hosting.hostIssues(found.chat, found.workspace, found.root, input))),
    hostLinkIssue: procedure(session.extend({number: z.number().int().min(1), link: z.boolean(), ...command})).mutation(({ctx, input}) => receipt(ctx, input, () =>
      hosted(ctx, input, found => hosting.hostLinkIssue(ctx.accountId, found.chat, found.workspace, found.root, input)))),
    hostWatchPullRequest: procedure(session.extend({watch: z.boolean()})).mutation(({ctx, input}) =>
      hosted(ctx, input, found => hosting.hostWatch(ctx.accountId, found.chat, found.workspace, found.root, input.watch))),
    /** A script's button: it runs on the host in the repository's folder there (code-ssh-runs.mjs), as the chat's run, the
     * run there is when it is still going. Its output, Stop and Clear are the run's own, as here. */
    runScript: procedure(session.extend({name: z.string().min(1).max(200), ...command})).mutation(({ctx, input}) => receipt(ctx, input, () => hosted(ctx, input, async found => {
      const script = (await scriptsOn(ctx, found)).find(entry => entry.name === input.name);
      if (!script) throw refuse('NOT_FOUND', `No script named ${input.name}.`);
      const {entry, existing} = await runs.start(ctx.accountId, input.sessionId, found.chat.cwd, {workspace: found.workspace, folder: found.root}, script);
      return existing ? {id: entry.id, existing: true} : {id: entry.id};
    }))),
  };

  /** Connects to the chat's host again now, after it couldn't be reached or the connection was lost. */
  const sshChatReconnect = procedure(session).mutation(async ({ctx, input}) => {
    const target = remoteOf(ctx.accountId, input.sessionId);
    if (!target) throw refuse('PRECONDITION_FAILED', 'This chat isn’t on an SSH host.');
    const link = linkOf(ctx.accountId, target.workspace);
    link.failure = null;
    tops.clear();
    notify(ctx.accountId, input.sessionId);
    await connect(ctx.accountId, input.sessionId, target.workspace);
    return {host: hostOf(ctx.accountId, target.workspace, target.folder)};
  });

  // Calls a remote chat makes that run on this Mac by design: its terminal (an ssh session), the host's own procedures,
  // its saved pull request links, what has no session, and the GitHub work code.mjs hands its agent (code-agent.mjs),
  // which answers a host chat with its host's (code-ssh-hosting.mjs `routeAgent`).
  const AGENT = ['issues', 'linkIssue', 'issueDetails', 'issuePreview', 'issuePublish', 'reviewSnapshot', 'reviewGuide', 'generateReviewGuide', 'reviewStack',
    'reviewDraft', 'reviewActivity', 'reviewOperation'];
  // A run's output, Stop and Clear are its own wherever it runs (a dev server or setup on the host, code-ssh-runs.mjs).
  const local = name => /^(?:terminal|ssh|simulator)/.test(name) || ['runOutput', 'stopScript', 'clearScript', 'previewClaim', 'pullRequestLinks', 'linkPullRequest', 'unlinkPullRequest', ...AGENT].includes(name);
  const refusals = {};
  const refusal = type => refusals[type] ??= procedure(session)[type](({ctx, input}) => {
    throw refuse('PRECONDITION_FAILED', `This chat works on ${remoteOf(ctx.accountId, input.sessionId)?.workspace.label ?? 'an SSH host'}, where Aux can’t do that.`);
  });
  return {
    /** The namespace's procedures, with a remote chat's calls answered on its host. */
    dispatch(record) {
      const routed = {...record, sshChatReconnect};
      for (const [name, original] of Object.entries(record)) {
        if (typeof original !== 'function' || !original._def || local(name)) continue;
        const elsewhere = remote[name] ?? refusal(original._def.type);
        routed[name] = Object.assign(async opts => {
          const raw = await opts.getRawInput?.().catch(() => undefined);
          const isRemote = typeof raw?.sessionId === 'string' && Number.isInteger(raw?.accountId) && !!remoteOf(raw.accountId, raw.sessionId);
          return (isRemote ? elsewhere : original)(opts);
        }, {_def: original._def});
      }
      return routed;
    },
    /** A host chat's repository and the card's commit and push on it (code-ssh-hosting.mjs's agent); undefined for a chat
     * on this Mac. `lost(error)` keeps a host that can't be reached for the card, as the card's own runs do. */
    async locate(accountId, sessionId) {
      if (!remoteOf(accountId, sessionId)) return undefined;
      const ctx = {accountId}, found = await repoOf(ctx, {sessionId});
      return {...found, preview: () => preview(found, ctx), commit: (message, scope, revision) => commit(found, ctx, message, scope, revision),
        push: () => push(found, ctx), changed: () => changed(ctx, found),
        lost: error => failed(accountId, found.workspace, error) && (notify(accountId, found.chat.id), true)};
    },
    /** New branch for a host chat made by Aux, not the card (a sub-agent's own worktree, a compared chat): undefined for a
     * chat on this Mac. `discardBranch` takes it back after a failed start. */
    newBranch(accountId, sessionId, input = {}) {
      if (!worktreesOnHost || !remoteOf(accountId, sessionId)) return undefined;
      const ctx = {accountId};
      return onWorktrees(ctx, {sessionId}, (found, tools) => worktreesOnHost.branch(ctx, found, input, tools));
    },
    discardBranch(accountId, sessionId) {
      if (!worktreesOnHost || !remoteOf(accountId, sessionId)) return undefined;
      const ctx = {accountId};
      return onWorktrees(ctx, {sessionId}, (found, tools) => worktreesOnHost.discard(ctx, found, tools));
    },
    /** The chat's terminal on its host: what to run and where its folder is there; undefined for a chat on this Mac. */
    terminalLaunch(accountId, chat) {
      const workspace = hostFolderOf(accountId, chat?.projectId), profile = workspace && ssh.storeFor(accountId).get(workspace.hostId);
      if (!profile) return undefined;
      const cwd = hostPathIn(workspace, chat.cwd), {file, args} = ssh.transport.interactiveTerminalCommand(profile, cwd);
      return {file, args, folder: homedir(), cwd};
    },
  };
}
