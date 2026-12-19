/** New branch and the worktrees it makes for a chat in an SSH Project, with git on the host by the
 * rules a chat on this Mac has (code-worktrees.mjs): the worktree at `<git common dir>/aux-worktrees/<chat>` there, its
 * branch `aux/<title>-<id>` unless named, its base kept as `branch.<name>.auxBase`, the same setup stages (fetch, checkout,
 * submodules, the project file's layout and setup scripts, run on the host), the chat moved there keyed as that folder on
 * its host (ssh/identity.ts), and a worktree that can go removed, never forced, its chat moved back to the repository's
 * checkout. The APFS clone cache is this Mac's; on a host git checks out. A pull request task's worktree (`input.review`:
 * its fetched head and base) starts at that revision with the repository's hooks off and none of the project's setup. */
import path from 'node:path';
import {baseRef, safeRef, settingOf, settingsIn} from './code-git.mjs';
import {fetchGitHubTaskHead} from './code-github.mjs';
import {gitHubPullRequestLink} from './code-pr-links.mjs';
import {parseProjectFile} from './code-scripts.mjs';
import {DEFAULT_BRANCHES, FETCH_BG_MIN_AGE_MS, FETCH_FRESH_MS, SETUP_STAGES, slug, WORKTREE_REFUSALS} from './code-worktrees.mjs';

const POSIX = path.posix;
/** Copies and links the project file's `worktreeLayout` from the checkout ($1) into the new worktree ($2): `$3` is `copy` or
 * `symlink`, each pattern after it relative with single-segment `*` wildcards (as `matchRelativePattern` reads them here).
 * Nothing leaves either folder, `.git` is never touched, and nothing already there is replaced. */
const LAYOUT = [
  'm=$(cd "$1" && pwd -P) || exit 0; t=$(cd "$2" && pwd -P) || exit 0; mode=$3; shift 3',
  'within() { case "$2" in "$1"/*) return 0;; esac; return 1; }',
  'place() { rel=$1; src="$m/$rel"; dst="$t/$rel"; [ -e "$dst" ] || [ -L "$dst" ] && return 0; d=$(dirname -- "$dst"); mkdir -p -- "$d" || return 0;',
  '  rd=$(cd "$d" && pwd -P) || return 0; within "$t" "$rd/x" || return 0',
  '  if [ "$mode" = symlink ]; then r=$(cd "$(dirname -- "$src")" && pwd -P)/$(basename -- "$src"); [ -L "$src" ] && r=$(readlink -f -- "$src"); within "$m" "$r" || return 0; ln -s -- "$r" "$rd/$(basename -- "$dst")";',
  '  else cp -R -- "$src" "$rd/$(basename -- "$dst")"; fi; }',
  // One segment at a time: a wildcard segment matches every name in that folder (dot names too), never `.git`.
  'walk() { dir=$1; rel=$2; seg=$3; shift 3; case "$seg" in "."|".."|".git") return 0;; esac',
  '  for e in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do [ -e "$e" ] || [ -L "$e" ] || continue; n=${e##*/}; [ "$n" = .git ] && continue',
  '    case "$n" in $seg) ;; *) continue;; esac',
  '    if [ $# -eq 0 ]; then place "${rel:+$rel/}$n"; elif [ -d "$e" ] && [ ! -L "$e" ]; then (walk "$e" "${rel:+$rel/}$n" "$@"); fi; done; }',
  'for pattern in "$@"; do (IFS=/; set -f; set -- $pattern; set +f; walk "$m" "" "$@"); done; exit 0',
].join('\n');
/** The seconds since `$1/FETCH_HEAD` changed; fails when there is none. */
const FETCH_AGE = 'f="$1/FETCH_HEAD"; [ -f "$f" ] || exit 1; m=$(stat -c %Y -- "$f" 2>/dev/null || stat -f %m -- "$f") || exit 1; echo $(( $(date +%s) - m ))';
/** Each worktree folder named after it: `1` when it is there, then `1` when it has changes git would lose. */
const STATES = 'for w in "$@"; do if [ -d "$w" ]; then if [ -n "$(git -C "$w" -c status.showUntrackedFiles=normal status --porcelain --ignore-submodules=none 2>/dev/null)" ]; then printf "1 1\\n"; else printf "1 0\\n"; fi; else printf "0 0\\n"; fi; done';

export function createSshWorktrees({services, ssh, refuse, notify, key, agentBusy, moveChat, runs, logger}) {
  const setups = new Map(), branching = new Set(), writing = new Map(), lastFetched = new Map();
  /** One change at a time to a repository's worktrees on a host. */
  const oneAtATime = (common, work) => {
    const turn = (writing.get(common) ?? Promise.resolve()).then(work, work);
    writing.set(common, turn);
    return turn.finally(() => { if (writing.get(common) === turn) writing.delete(common); });
  };
  const newSetup = (branch, base) => ({phase: 'running', startedAt: Date.now(), endedAt: null, branch, base, worktreePath: null, error: null, sequence: 0,
    cancelled: false, runId: null, stages: SETUP_STAGES.map(id => ({id, status: 'pending', detail: null, startedAt: null, endedAt: null}))});
  const publicSetup = setup => setup && {phase: setup.phase, branch: setup.branch, base: setup.base, startedAt: setup.startedAt, endedAt: setup.endedAt, error: setup.error,
    runId: setup.runId, sequence: setup.sequence, stages: setup.stages.map(({id, status, detail}) => ({id, status, detail}))};
  const cancelled = () => refuse('CLIENT_CLOSED_REQUEST', 'New branch was cancelled.');
  /** A folder on the chat's host, as Aux keys it. */
  const onHost = (found, folder) => ssh.hostIdentity(found.workspace.hostId, folder);
  const failedText = (result, fallback) => (result.stderr || result.stdout).trim().replace(/^(?:fatal|error): /, '') || fallback;
  /** The project file (aux.json, else t3.json) in `folder` on the host, as `projectFile` reads one here. */
  const projectIn = async (tools, folder) => {
    for (const file of ['aux.json', 't3.json']) {
      const read = await tools.sh(folder, '[ -f "$1" ] || exit 4; exec cat -- "$1"', [file]);
      const parsed = read.exitCode === 0 ? parseProjectFile(file, read.stdout) : null;
      if (parsed) return parsed;
    }
    return parseProjectFile(null, null);
  };

  // Store the completion marker only in the linked checkout's Git metadata. A branch name alone
  // cannot distinguish a finished setup from a checkout created before a failed hook or disconnect.
  const completedSetup = async (ctx, found, tools, commandId, request) => {
    const {root, folder, chat, workspace} = found;
    if (!commandId || !root || (folder !== root && !folder.startsWith(root + '/'))) return;
    const read = await tools.sh(root, [
      'set -e',
      'common=$(git rev-parse --path-format=absolute --git-common-dir)',
      'dir=$(git rev-parse --absolute-git-dir)',
      '[ "$common" != "$dir" ] && [ "$common/aux-worktrees/$1" = "$(pwd -P)" ] || exit 1',
      // --short can turn feature into heads/feature when there's also a tag named feature.
      'ref=$(git symbolic-ref --quiet HEAD)',
      'case "$ref" in refs/heads/*) branch=${ref#refs/heads/};; *) exit 1;; esac',
      'base=$(git config --get "branch.$branch.auxBase" || :)',
      'printf "%s\\n" "$branch" "$base"',
      'cat "$dir/aux-setup.json"',
    ].join('\n'), [safeRef(chat.id)]);
    if (read.exitCode !== 0) return;
    const [branch, base, encoded] = read.stdout.split('\n');
    let note;
    try { note = JSON.parse(encoded); } catch { return; }
    if (note?.hostId !== workspace.hostId || note.accountId !== ctx.accountId || note.sessionId !== chat.id ||
        note.commandId !== commandId || note.branch !== branch || note.base !== (base || null)) return;
    if (request && (note.runSetup !== (request.setup ?? true) || note.requestedBase !== request.base)) return;
    return {branch, base: note.base, worktreeCommandId: commandId, worktreePath: root};
  };

  /** Moves the chat onto a new branch in its own worktree on the host: whole or not at all (D-11). `tools` runs git and the
   * shell there, a host that can't be reached answered as the chat's refusal (code-ssh-card.mjs). */
  const branch = async (ctx, found, input, tools) => {
    const {accountId} = ctx, {chat, root, workspace} = found, sessionId = chat.id, id = key(accountId, sessionId);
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
    const git = (args, options) => tools.git(root, args, options);
    const using = async (cwd, args) => (result => ({code: result.exitCode, stdout: result.stdout}))(await tools.git(cwd, args));
    const ok = async (args, options) => {
      const result = await git(args, options);
      if (result.exitCode !== 0) throw refuse('BAD_REQUEST', failedText(result, `git ${args[0]} failed on ${workspace.label}.`));
      return result.stdout;
    };
    try {
      if (agentBusy(accountId, chat)) throw refuse('BAD_REQUEST', 'Stop the agent before moving this chat to a branch.');
      const name = (input.name?.trim() || `aux/${slug(chat.title)}-${sessionId.slice(0, 6)}`).replace(/\s+/g, '-');
      const commandId = input.commandId?.startsWith('worktree-setup:') ? input.commandId : undefined;
      if (commandId && POSIX.basename(root) === safeRef(sessionId) && POSIX.basename(POSIX.dirname(root)) === 'aux-worktrees') {
        const completed = await completedSetup(ctx, found, tools, commandId, input);
        if (completed?.branch === name && (!input.base || completed.base === input.base))
          return {branch: name, cwd: onHost(found, root), base: completed.base, worktreePath: root, runsLeft: []};
        throw refuse('CONFLICT', 'The current worktree doesn’t match this setup.');
      }
      if ((await git(['check-ref-format', '--branch', name])).exitCode !== 0 || name.startsWith('-')) throw refuse('BAD_REQUEST', `“${name}” isn’t a valid branch name.`);
      if (input.base && !await baseRef(root, input.base, using)) throw refuse('BAD_REQUEST', `There is no branch named “${input.base}”.`);
      const [headRef, common] = (await ok(['rev-parse', '--path-format=absolute', '--symbolic-full-name', 'HEAD', '--git-common-dir'])).trimEnd().split('\n');
      const headBranch = headRef.startsWith('refs/heads/') ? headRef.slice('refs/heads/'.length) : null;
      const base = input.review?.base ?? input.base ?? headBranch, place = `${workspace.hostId}\0${common}`;
      setup = newSetup(name, base && base !== 'HEAD' ? base : null);
      setups.set(id, setup);
      notify(accountId, sessionId);

      // Fetch: skipped while the base's remote ref is fresh (refreshed in the background once it is a little old).
      stage('fetch', 'running');
      const fetch = () => tools.sh(root, 'GIT_TERMINAL_PROMPT=0 exec git fetch --no-tags --quiet origin "$1"', [input.base], {timeoutMs: 60_000});
      const hasRemoteBase = !input.review && input.base && input.fetch !== false && (await git(['rev-parse', '--verify', '-q', `refs/remotes/origin/${input.base}`])).exitCode === 0;
      if (hasRemoteBase) {
        const remembered = lastFetched.get(`${place}\0${input.base}`), age = await tools.sh(root, FETCH_AGE, [common]);
        const ageMs = remembered ? Date.now() - remembered : age.exitCode === 0 ? Math.max(0, Number(age.stdout.trim()) * 1000) : Infinity;
        if (input.fetch !== true && ageMs < FETCH_FRESH_MS) {
          stage('fetch', 'skipped', `${input.base} (fresh)`);
          if (ageMs >= FETCH_BG_MIN_AGE_MS) void fetch().then(result => { if (result.exitCode === 0) lastFetched.set(`${place}\0${input.base}`, Date.now()); }, () => {});
        } else {
          const fetched = await fetch();
          if (fetched.exitCode === 0) lastFetched.set(`${place}\0${input.base}`, Date.now());
          stage('fetch', fetched.exitCode === 0 ? 'done' : 'warning', fetched.exitCode === 0 ? input.base : (fetched.stderr.trim().split('\n').at(-1) || 'The fetch failed.'));
        }
      } else stage('fetch', 'skipped');
      if (setup.cancelled) throw cancelled();

      stage('checkout', 'running');
      const startRef = input.review?.revision ?? (input.base ? await baseRef(root, input.base, using) : 'HEAD');
      const resolved = startRef && !startRef.startsWith('-') ? await git(['rev-parse', '-q', `${startRef}^{commit}`]) : {exitCode: 1, stdout: ''};
      const start = resolved.exitCode === 0 ? resolved.stdout.trim() : '';
      if (!start) throw refuse('BAD_REQUEST', `There is no branch named “${input.base}”.`);
      const target = POSIX.join(common, 'aux-worktrees', safeRef(sessionId));
      const added = await oneAtATime(place, () => git([...input.review ? ['-c', 'core.hooksPath=/dev/null'] : [], 'worktree', 'add', '-b', name, target, start], {timeoutMs: 300_000}));
      if (added.exitCode !== 0) throw refuse('BAD_REQUEST', failedText(added, 'Git didn’t make the worktree.'));
      setup.worktreePath = target;
      try {
        if (setup.cancelled) throw cancelled();
        if (setup.base) await oneAtATime(place, () => ok(['config', `branch.${name}.auxBase`, setup.base]));
        await moveChat(accountId, chat, onHost(found, target), target);
      } catch (error) {
        await git(['worktree', 'remove', '--force', target]);
        await git(['branch', '-D', name]);
        throw error;
      }
      stage('checkout', 'done', name);

      // The project file in the worktree, else the repository's checkout's: its submodules, layout and setup.
      const mainCheckout = POSIX.basename(common) === '.git' ? POSIX.dirname(common) : root;
      const targetProject = await projectIn(tools, target), project = targetProject.file ? targetProject : await projectIn(tools, mainCheckout);
      if (setup.cancelled) throw cancelled();
      const hasModules = (await tools.sh(target, '[ -f .gitmodules ]', [])).exitCode === 0;
      if (!input.review && hasModules && project.submodules !== 'none') {
        stage('submodules', 'running');
        const filled = await tools.git(target, ['submodule', 'update', '--init', ...(project.submodules === 'recursive' ? ['--recursive'] : [])], {timeoutMs: 300_000});
        stage('submodules', filled.exitCode === 0 ? 'done' : 'warning', filled.exitCode === 0 ? undefined : (filled.stderr.trim().split('\n').at(-1) || 'Submodules didn’t update.'));
      } else stage('submodules', 'skipped');

      const setsUp = !input.review && input.setup !== false;
      if (setsUp) for (const mode of ['copy', 'symlink']) {
        if (!project.worktreeLayout[mode].length) continue;
        const laid = await tools.sh(target, LAYOUT, [mainCheckout, target, mode, ...project.worktreeLayout[mode]], {timeoutMs: 300_000});
        if (laid.exitCode !== 0) logger?.warn?.('[code] worktreeLayout copy/symlink had an issue on the host', {error: laid.stderr.trim()});
      }

      // Setup scripts and runOnCreate run on the host in the worktree, as the chat's runs.
      const moved = {...chat, cwd: onHost(found, target)}, worktreePlace = {workspace, folder: target};
      const legacyScript = project.scripts.find(entry => entry.runOnWorktreeCreate);
      const setupQueue = [...project.worktreeLayout.setup ?? [], ...(legacyScript ? [legacyScript] : [])];
      if (setup.cancelled) throw cancelled();
      if (setupQueue.length && setsUp) {
        let failedName = null;
        for (const script of setupQueue) {
          if (setup.cancelled) throw cancelled();
          stage('setup-script', 'running', script.name);
          const {entry} = await runs.start(accountId, sessionId, moved.cwd, worktreePlace, script, {setup: true});
          setup.runId = entry.id;
          if (!script.async && await entry.exited !== 0) { failedName = script.name; break; }
        }
        stage('setup-script', failedName ? 'failed' : 'done', failedName ?? setupQueue.at(-1).name);
      } else stage('setup-script', 'skipped');
      if (setsUp) for (const hook of project.runOnCreate) {
        if (setup.cancelled) throw cancelled();
        await runs.start(accountId, sessionId, moved.cwd, worktreePlace, hook, {server: hook.server !== false}).catch(error =>
          logger?.warn?.('[code] runOnCreate hook failed to start on the host', {hook: hook.name, error: error?.message ?? String(error)}));
      }
      stage('agent', services.GlobalAgentSessionServer?.getLoadedAgent?.(accountId, sessionId) ? 'done' : 'skipped');
      if (commandId) {
        const note = {hostId: workspace.hostId, accountId, sessionId, commandId, branch: name, base: setup.base,
          requestedBase: input.base, runSetup: input.setup ?? true};
        const written = await tools.sh(target, 'set -eC; umask 077; dir=$(git rev-parse --absolute-git-dir); printf "%s" "$1" > "$dir/aux-setup.json"', [JSON.stringify(note)]);
        if (written.exitCode !== 0) throw refuse('CONFLICT', failedText(written, 'Could not record the completed worktree setup.'));
      }
      finish('done');
      return {branch: name, cwd: moved.cwd, ...commandId ? {base: setup.base, worktreePath: target} : {}, runsLeft: []};
    } catch (error) {
      if (setup) finish(setup.cancelled ? 'cancelled' : 'failed', setup.cancelled ? null : error.message);
      throw error;
    } finally {
      branching.delete(id);
    }
  };

  /** The worktrees New branch made in the chat's repository on the host, and whether each can go (code-worktrees.mjs rules;
   * merged is by git there). */
  const list = async (ctx, found, tools) => {
    const {accountId} = ctx, {root, chat, workspace} = found, git = (args, options) => tools.git(root, args, options);
    const [porcelain, config, originHead, refs] = await Promise.all([git(['worktree', 'list', '--porcelain']), git(['config', '--list', '-z']),
      git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']), git(['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/heads', 'refs/remotes/origin'])]);
    if (porcelain.exitCode !== 0) throw refuse('BAD_REQUEST', failedText(porcelain, `git couldn’t list the worktrees on ${workspace.label}.`));
    const blocks = porcelain.stdout.split('\n\n').map(block => block.split('\n'));
    const main = blocks[0]?.find(line => line.startsWith('worktree '))?.slice(9) ?? root;
    const entries = blocks.map(lines => ({path: lines.find(line => line.startsWith('worktree '))?.slice(9),
      branch: lines.find(line => line.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? null, locked: lines.some(line => line.startsWith('locked'))}))
      .filter(entry => entry.path && POSIX.basename(POSIX.dirname(entry.path)) === 'aux-worktrees');
    if (!entries.length) return {main, worktrees: []};
    const settings = config.exitCode === 0 ? settingsIn(config.stdout) : null, refOids = new Map();
    for (const line of refs.exitCode === 0 ? refs.stdout.split('\n') : []) {
      const tab = line.indexOf('\t');
      if (tab > 0) refOids.set(line.slice(0, tab), line.slice(tab + 1));
    }
    const defaultBranch = (originHead.exitCode === 0 && originHead.stdout.trim() ? originHead.stdout.trim().replace(/^origin\//, '') : null)
      ?? DEFAULT_BRANCHES.find(name => refOids.has(`refs/heads/${name}`) || refOids.has(`refs/remotes/origin/${name}`)) ?? null;
    const states = (await tools.sh(root, STATES, entries.map(entry => entry.path))).stdout.trim().split('\n').map(line => line.split(' '));
    const here = ssh.parseHostIdentity(chat.cwd)?.folder ?? found.folder, using = async (cwd, args) => (result => ({code: result.exitCode, stdout: result.stdout}))(await tools.git(cwd, args));
    const worktrees = await Promise.all(entries.map(async (entry, index) => {
      const owner = services.SessionStore.get(accountId, POSIX.basename(entry.path)), [exists, dirty] = (states[index] ?? ['0', '0']).map(flag => flag === '1');
      const recorded = entry.branch && settings ? settingOf(settings, `branch.${entry.branch}.auxBase`).trim() : '';
      const chosen = recorded || defaultBranch, base = entry.branch && entry.branch !== 'HEAD' && chosen && chosen !== entry.branch ? chosen : null;
      const ref = base ? await baseRef(root, base, using) : null, branchOid = entry.branch ? refOids.get(`refs/heads/${entry.branch}`) : null, refOid = ref ? refOids.get(ref) : null;
      const merged = !!entry.branch && !!ref && ((branchOid && refOid && branchOid === refOid)
        || (await git(['merge-base', '--is-ancestor', branchOid ?? `refs/heads/${entry.branch}`, refOid ?? ref])).exitCode === 0);
      const running = !!owner && agentBusy(accountId, owner), current = POSIX.resolve(here) === POSIX.resolve(entry.path);
      const updated = owner?.updatedAt ? new Date(owner.updatedAt).getTime() : null;
      const reason = current ? 'current' : running ? 'running' : entry.locked ? 'locked' : dirty ? 'dirty' : null;
      return {path: entry.path, branch: entry.branch, base, sessionId: owner?.id ?? null, title: owner?.title ?? null, archived: !!owner?.archivedAt, deleted: !owner,
        merged, dirty, running, locked: entry.locked, current, missing: !exists, idleDays: updated ? Math.floor((Date.now() - updated) / 86_400_000) : null, removable: !reason, reason};
    }));
    return {main, worktrees};
  };

  /** Removes one on the user's click, never forced; a chat still there goes back to the repository's checkout, the branch stays. */
  const remove = async (ctx, found, target, tools) => {
    const {main, worktrees} = await list(ctx, found, tools), entry = worktrees.find(item => item.path === POSIX.resolve(target));
    if (!entry) throw refuse('NOT_FOUND', 'That isn’t one of this repository’s worktrees.');
    if (!entry.removable) throw refuse('PRECONDITION_FAILED', WORKTREE_REFUSALS[entry.reason]);
    const result = entry.missing ? await tools.git(found.root, ['worktree', 'prune'])
      : await tools.git(found.root, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', entry.path]);
    if (result.exitCode !== 0) throw refuse('PRECONDITION_FAILED', failedText(result, 'Git didn’t remove the worktree.'));
    const owner = entry.sessionId && services.SessionStore.get(ctx.accountId, entry.sessionId);
    if (owner && !owner.archivedAt && ssh.parseHostIdentity(owner.cwd)?.folder === entry.path) await moveChat(ctx.accountId, owner, onHost(found, main), main);
    return {removed: true};
  };

  /** Removes every worktree that can go and is merged, gone, or idle past the project file's `worktreeCleanup.idleDays`
   * (archived chats only), deleting a merged branch where it asks, as Clean up does here. */
  const cleanup = async (ctx, found, tools) => {
    const {main, worktrees} = await list(ctx, found, tools), policy = (await projectIn(tools, main)).worktreeCleanup, removed = [], kept = [];
    for (const entry of worktrees) {
      if (!entry.removable) { kept.push({path: entry.path, branch: entry.branch, reason: entry.reason ?? 'protected'}); continue; }
      const idle = !!(policy.idleDays && entry.archived && entry.idleDays !== null && entry.idleDays >= policy.idleDays);
      const reason = entry.missing ? 'missing' : entry.merged ? 'merged' : idle ? 'idle' : null;
      if (!reason) { kept.push({path: entry.path, branch: entry.branch, reason: 'active'}); continue; }
      const result = entry.missing ? await tools.git(main, ['worktree', 'prune'])
        : await tools.git(main, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', entry.path]);
      if (result.exitCode !== 0) { kept.push({path: entry.path, branch: entry.branch, reason: 'remove-failed'}); continue; }
      const owner = entry.sessionId && services.SessionStore.get(ctx.accountId, entry.sessionId);
      if (owner && !owner.archivedAt && ssh.parseHostIdentity(owner.cwd)?.folder === entry.path) await moveChat(ctx.accountId, owner, onHost(found, main), main);
      if (entry.merged && policy.deleteMergedBranch && entry.branch) await tools.git(main, ['branch', '-d', entry.branch]);
      removed.push({path: entry.path, branch: entry.branch, reason});
    }
    return {removed, kept};
  };

  /** Whether the chat's checkout on the host is a linked worktree, and how many New branch made in its repository. */
  const status = async (found, tools) => {
    const read = await tools.sh(found.root, 'g=$(git rev-parse --path-format=absolute --git-dir --git-common-dir) || exit 1; printf "%s\\n" "$g"; '
      + 'c=$(printf "%s\\n" "$g" | sed -n 2p); n=0; for e in "$c"/aux-worktrees/* "$c"/aux-worktrees/.[!.]*; do [ -e "$e" ] && n=$((n + 1)); done; echo "$n"', []);
    if (read.exitCode !== 0) return {worktree: false, worktrees: 0};
    const [gitDir, commonDir, count] = read.stdout.trim().split('\n');
    return {worktree: !!commonDir && gitDir !== commonDir, worktrees: Number(count) || 0};
  };

  /** Takes New branch back for a chat whose start failed, as far as nothing would be lost: its worktree removed, never
   * forced, and its branch deleted only when merged. */
  const discard = async (ctx, found, tools) => {
    const id = key(ctx.accountId, found.chat.id), setup = setups.get(id);
    if (!setup?.worktreePath) return {discarded: false};
    const common = await tools.git(setup.worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common.exitCode !== 0) return {discarded: false};
    const place = `${found.workspace.hostId}\0${common.stdout.trim()}`, main = POSIX.dirname(common.stdout.trim());
    const removed = await oneAtATime(place, () => tools.git(main, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', setup.worktreePath]));
    if (removed.exitCode !== 0) return {discarded: false};
    await oneAtATime(place, () => tools.git(main, ['branch', '-d', setup.branch]));
    setups.delete(id);
    return {discarded: true};
  };

  return {
    branch, list, remove, cleanup, discard, status, completedSetup,
    setupOf: (accountId, sessionId) => publicSetup(setups.get(key(accountId, sessionId))) ?? null,
    cancelSetup(accountId, sessionId) {
      const setup = setups.get(key(accountId, sessionId));
      if (setup?.phase !== 'running') return {cancelled: false};
      setup.cancelled = true;
      return {cancelled: true};
    },
    dismissSetup(accountId, sessionId) {
      const id = key(accountId, sessionId), setup = setups.get(id);
      if (setup && setup.phase !== 'running') setups.delete(id);
      return {dismissed: !!setup && setup.phase !== 'running'};
    },
  };
}

/** A GitHub pull request task in a chat on a host (code.mjs `prepareGitHubTask`): its head fetched with the host's git
 * (`place`, code-project-place.mjs) and the chat moved onto `aux/pr-<number>-<chat>` in its own worktree there
 * (`newBranch`), unless it is on that branch already; gh runs here as the Project's account, in no folder of this Mac's
 * (`place.here`), and the chat keeps a link to the pull request (`prLinks`, when links are kept). */
export async function prepareGitHubTaskOnHost({accountId, sessionId, url, task, located, place, github, prLinks, run, refuse, newBranch}) {
  const {chat, root, folder} = located, {git: hostGit, here} = place;
  const name = `aux/pr-${task.number}-${sessionId.slice(-12).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  const prepared = root === folder && (await hostGit(root, ['symbolic-ref', '-q', 'HEAD'])).stdout.trimEnd() === `refs/heads/${name}`;
  const login = github.accountOf(accountId, chat), env = await github.environment(here, login);
  if (!prepared) {
    const review = await fetchGitHubTaskHead(root, task, hostGit, (file, args, options) => run(file, args, {...options, cwd: here}), env, refuse);
    await newBranch({name, review});
    const link = prLinks ? gitHubPullRequestLink(review.pullRequest, login ?? await github.viewer(here, env)) : null;
    if (link) prLinks.remember(accountId, sessionId, link);
  } else if (prLinks && !prLinks.read(accountId, sessionId).length) {
    const link = await prLinks.resolve(here, login, url, env).catch(() => null);
    if (link) prLinks.remember(accountId, sessionId, link);
  }
}

/** Whether a Project's folder on its host is in a git repository there, by the host's git (`place`, code-project-place.mjs);
 * false for a host no longer saved. */
export const hostHasGit = async place => !!place && (await place.git(place.root, ['rev-parse', '--git-dir'])).code === 0;
