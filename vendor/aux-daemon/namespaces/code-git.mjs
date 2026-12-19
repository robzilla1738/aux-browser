/* See THIRD_PARTY.md for applicable source credits. */
import {execFile, spawn} from 'node:child_process';
import {accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir, userInfo} from 'node:os';
import path from 'node:path';

// GIT_OPTIONAL_LOCKS=0: Aux's background reads (status above all) never take .git/index.lock, so the user's
// and the agent's own git commands don't fail for it.
// The agent can write a repository's config, hooks and attributes from inside its sandbox, and Aux's own git runs outside
// it, as the user. So none of it runs a program the repository names (the rules are with `git` below). These settings go
// in at command scope, above the repository's, and reach the git that git itself starts inside a nested repository.
const OWN_CONFIG = Object.entries({'core.hooksPath': '/dev/null', 'core.fsmonitor': 'false', 'diff.submodule': 'short', 'log.showSignature': 'false'});
const GIT_ENV = {GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Aux', GIT_AUTHOR_EMAIL: 'checkpoints@aux.local',
  GIT_COMMITTER_NAME: 'Aux', GIT_COMMITTER_EMAIL: 'checkpoints@aux.local', GIT_CONFIG_COUNT: String(OWN_CONFIG.length),
  ...Object.fromEntries(OWN_CONFIG.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]]))};
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** The user's own tools: their login shell's PATH, then the usual install folders, so git credential
 * helpers, gh, node and package managers resolve as they do in a terminal. Commands run without a shell,
 * so no user text is ever shell-parsed. The login shell is asked on first use, not when the daemon starts,
 * and asked again later if it couldn't answer. */
let loginLookup = () => null, toolPath = null, envMemo = null;
export const setLoginPath = lookup => { loginLookup = lookup ?? (() => null); toolPath = null; envMemo = null; };
const pathFrom = login => [...new Set([...(login ?? process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', path.join(homedir(), '.local/bin'),
  path.join(homedir(), '.bun/bin'), path.join(homedir(), 'Library/pnpm'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].filter(Boolean).join(':');
const resolvePath = () => {
  if (!toolPath || (toolPath.failed && Date.now() - toolPath.at > 300_000)) {
    const entry = {at: Date.now(), failed: false};
    entry.value = Promise.resolve().then(loginLookup).catch(() => null).then(login => { entry.failed = !login; return pathFrom(login); });
    toolPath = entry;
  }
  return toolPath.value;
};
/** A child's environment, as the provider CLIs get theirs: the daemon starts with a cleared one, so the
 * account's HOME, USER and SHELL go back in, and Aux's own AUX_ variables stay out. Built once per PATH. */
export const toolEnv = async () => {
  const PATH = await resolvePath();
  if (envMemo?.PATH !== PATH) {
    const account = (() => { try { return userInfo(); } catch { return {}; } })(), env = {};
    for (const [key, value] of Object.entries(process.env)) if (!/^AUX_/.test(key)) env[key] = value;
    envMemo = Object.freeze({...env, HOME: env.HOME || account.homedir, USER: env.USER || account.username, LOGNAME: env.LOGNAME || account.username,
      SHELL: env.SHELL || account.shell, PATH});
  }
  return envMemo;
};
/** A command's absolute path on `PATH`, or null: the supervised launcher runs programs by absolute path.
 * Answers are kept a minute, so a poll doesn't stat every PATH folder again. */
const located = new Map();
export function which(command, PATH = '') {
  const runnable = file => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } };
  if (command.includes('/')) return runnable(command) ? command : null;
  const id = `${PATH}\0${command}`, hit = located.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.file;
  let file = null;
  for (const folder of PATH.split(':')) if (folder.startsWith('/') && runnable(path.join(folder, command))) { file = path.join(folder, command); break; }
  located.set(id, {file, at: Date.now()});
  return file;
}

/** How commands start. In the daemon, the provider CLIs' supervised launcher (setProcesses): the native
 * policy refuses the daemon a direct spawn, and its watchdog ends a child's group when the daemon goes.
 * Outside it (tests), plain child processes in their own group. */
// Only a real pid: a child that never started has none, and -0 or -1 would signal Aux's own group or every process it may.
const signalGroup = (child, signal) => { if (Number.isSafeInteger(child.pid) && child.pid > 0) try { process.kill(-child.pid, signal); } catch {} };
const direct = {
  capture: (file, args, {cwd, env, timeoutMs, input}) => new Promise(resolve => {
    const child = execFile(file, args, {cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024},
      (error, stdout, stderr) => resolve({exitCode: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error}));
    if (input !== undefined) {
      child.stdin.on('error', error => resolve({exitCode: -1, stdout: '', stderr: error.message, error}));
      child.stdin.end(input);
    }
  }),
  launch: (file, args, {cwd, env, stdin = 'ignore'}) => spawn(file, args, {cwd, env, detached: true, stdio: [stdin, 'pipe', 'pipe']}),
  // TERM the group, then KILL whatever of it is left, even once its leader is gone.
  terminate: child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) { signalGroup(child, 'SIGKILL'); return resolve(); }
    const timer = setTimeout(() => signalGroup(child, 'SIGKILL'), 2000);
    child.once('exit', () => { clearTimeout(timer); signalGroup(child, 'SIGKILL'); resolve(); });
    signalGroup(child, 'SIGTERM');
  }),
};
let processes = direct;
export const setProcesses = supervised => { processes = supervised?.capture ? supervised : direct; };
/** The launcher in use now: script runs and terminals read it when they start something. */
export const launcher = () => processes;
/** Whether programs start through a supervised launcher (where a raw spawn of the daemon's own is refused). */
export const supervised = () => processes !== direct;

const finishedListeners = new Set();
/** `listener(command, env, result)` hears every command `run` finishes, with the env its caller gave; `run` never waits on
 * it. Answers the function that stops it. */
export const onRunFinished = listener => (finishedListeners.add(listener), () => finishedListeners.delete(listener));

/** Runs a command to completion; resolves {stdout, stderr, code}, never rejects. */
export async function run(command, args, {cwd, env, timeout = 60_000, input} = {}) {
  const childEnv = {...await toolEnv(), ...env}, file = which(command, childEnv.PATH);
  if (!file) return {stdout: '', stderr: `${command} isn’t installed on this Mac.`, code: 127};
  const result = await processes.capture(file, args, {cwd, env: childEnv, timeoutMs: timeout, ...(input !== undefined && {input}), maxBytes: 32 * 1024 * 1024});
  const answer = {stdout: result.stdout, stderr: result.stderr || result.error?.message || '', code: result.exitCode === 0 ? 0 : (result.exitCode || 1)};
  for (const listener of finishedListeners) try { listener(command, env, answer); } catch {}
  return answer;
}
// A missing object in a partial clone is fetched from its remote, through the transport, helpers and credential programs
// the repository's config names. Aux's own git stays off the network: no protocol is allowed (every git), and none is
// tried (git 2.44 on). The commands that are for a remote or a new checkout, each on the user's click, keep it.
const OFFLINE = {GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'}, REMOTE_COMMANDS = new Set(['fetch', 'submodule', 'worktree']);

/** The commands that apply a driver `.gitattributes` picks under whatever name the repository's config defines it: the
 * working-tree commands their filters (and they work wherever `core.worktree` points), `log` a merge driver when it
 * redoes a merge. No command-scope setting covers a name not known beforehand. */
const VIEW_COMMANDS = new Set(['status', 'add', 'update-index', 'checkout-index', 'ls-files', 'log']);
/** What those commands must not take from the repository: its drivers (the user's own, from their global config, still
 * apply), anything that reads more config, and where the working tree is. */
const NOT_THE_REPOSITORYS = /^(?:filter\.|(?:merge|diff)\..+\.(?:driver|command|textconv)$|include\.|includeif\.|core\.(?:fsmonitor|hookspath|worktree)$|extensions\.worktreeconfig$)/;
export const settingsIn = listed => listed.split('\0').filter(Boolean).map(entry => {
  const at = entry.indexOf('\n');
  return at < 0 ? [entry, null] : [entry.slice(0, at), entry.slice(at + 1)];
});
/** A setting as a config file states it, its subsection and value quoted. */
function settingLine([key, value]) {
  const first = key.indexOf('.'), last = key.lastIndexOf('.'), quoted = text => text.replace(/[\\"]/g, '\\$&');
  return `[${key.slice(0, first)}${first === last ? '' : ` "${quoted(key.slice(first + 1, last))}"`}]\n\t${key.slice(last + 1)}`
    + `${value === null ? '' : ` = "${quoted(value).replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\x08/g, '\\b')}"`}\n`;
}
/** What `repositoryView` asks git for a folder (its git folders, index and config), kept while nothing it came from has
 * changed, so a poll runs one git and not three. Before each use the files and folders git read are stated again, and the
 * facts are used only if every one is as it was: each folder from the folder up to the one with the repository's `.git`
 * (a folder's change time moves when an entry in it is added, removed or renamed, so a `.git` or a bare repository
 * appearing on the way is seen), that `.git`, the git folder, its `commondir` and the config files. A change time is set by
 * the kernel on every write and can't be set back, so the same stats are the same files. Never kept: a config that
 * includes other files (they could change unseen), facts that disagree with the `.git` found, and any whose files changed
 * too close to the read to be told from a change just after it (git's racy-index rule: within the second where the
 * filesystem keeps whole seconds, within a millisecond where it keeps nanoseconds). */
const viewFacts = new Map(), VIEW_FACTS_KEPT = 500;
const statOf = file => { try { return statSync(file, {bigint: true}); } catch { return null; } };
const stampOf = stats => stats.map(stats => stats && `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`).join('|');
/** Native macOS utilities addon (`aux_macos_utilities_builtin`), when running inside Aux or injected in tests. */
let macUtilitiesOverride;
export function setMacUtilities(override) { macUtilitiesOverride = override; }
export function macUtilities() {
  if (macUtilitiesOverride !== undefined) return macUtilitiesOverride;
  try {
    return process._linkedBinding?.('aux_macos_utilities_builtin') ?? null;
  } catch {
    return null;
  }
}

/** The folders git looks through from `cwd` for its repository, up to the first `.git`, with that `.git`. */
function discovery(cwd) {
  const stats = [];
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    const dotGit = path.join(folder, '.git'), found = statOf(dotGit);
    stats.push(statOf(folder), found);
    if (found) return {dotGit, stats};
    if (folder === path.dirname(folder)) return null;
  }
}
const readFiles = ({gitDir, commonDir}) => [
  gitDir,
  path.join(gitDir, 'commondir'),
  path.join(commonDir, 'config'),
  path.join(gitDir, 'config.worktree'),
  ...(gitDir === commonDir ? [] : [commonDir]),
  path.join(commonDir, 'info'),
].map(statOf);
/** The folder a `.git` file or a `commondir` file names, from `from`; null when there is none. */
const named = (file, from) => { try { return path.resolve(from, readFileSync(file, 'utf8').replace(/^gitdir: /, '').trim()); } catch { return null; } };
const settled = (stats, startedAt) => {
  // Detect filesystem timestamp granularity across the whole stat set so a single APFS timestamp ending in
  // 000 ns (1-in-1000 chance) does not falsely trigger the 1-second whole-second-filesystem window.
  const subsecond = stats.some(s => s && s.ctimeNs % 1_000_000_000n !== 0n);
  const windowNs = subsecond ? 1_000_000n : 1_000_000_000n;
  const cutoff = BigInt(startedAt) * 1_000_000n - windowNs;
  return stats.every(s => !s || s.ctimeNs < cutoff);
};

/** git's answers for a view of `cwd`: its git folders and index, and its config's settings, with the stats of the files
 * they came from (taken before the config is read) and whether they may be kept. */
async function readFacts(cwd) {
  const found = await run('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--git-path', 'index'], {cwd, env: {...GIT_ENV, ...OFFLINE}});
  if (found.code !== 0) return {failed: found};
  const [gitDir, commonDir, indexPath] = found.stdout.replace(/\n$/, '').split('\n'), read = file => run('git', ['config', '--file', file, '--includes', '--list', '-z'], {cwd, env: {...GIT_ENV, ...OFFLINE}});
  const stats = readFiles({gitDir, commonDir}), shared = await read(path.join(commonDir, 'config'));
  if (shared.code !== 0) return {failed: shared};
  const settings = settingsIn(shared.stdout);
  // A worktree's own config counts only when the shared one says so, and then it counts last.
  if (settings.some(([key, value]) => key === 'extensions.worktreeconfig' && /^(?:true|yes|on|1)$/i.test(value ?? 'true'))) settings.push(...settingsIn((await read(path.join(gitDir, 'config.worktree'))).stdout));
  const cacheable = (named(path.join(gitDir, 'commondir'), gitDir) ?? gitDir) === commonDir && !settings.some(([key]) => /^include(?:if)?\./.test(key));
  return {gitDir, commonDir, indexPath, settings, stats, cacheable};
}
/** readFacts for `cwd`, or the ones kept for it while every stat they were kept with holds (viewFacts). */
async function factsOf(cwd) {
  const {PATH} = await toolEnv(), startedAt = Date.now();
  let real = null;
  try { real = realpathSync(cwd); } catch {}
  const before = real && discovery(real), kept = before && viewFacts.get(real);
  if (kept?.PATH === PATH && kept.stamp === stampOf([...before.stats, ...readFiles(kept)])) return kept;
  const facts = await readFacts(cwd);
  if (!before) return facts;
  viewFacts.delete(real);
  // Kept only when git found the repository where Aux looked, and nothing on the way changed while it read.
  const stats = [...before.stats, ...facts.stats ?? []];
  if (facts.cacheable && (named(before.dotGit, path.dirname(before.dotGit)) ?? before.dotGit) === facts.gitDir
    && stampOf(discovery(real)?.stats ?? []) === stampOf(before.stats) && settled(stats, startedAt)) {
    if (viewFacts.size >= VIEW_FACTS_KEPT) viewFacts.delete(viewFacts.keys().next().value);
    const entry = {...facts, PATH, stamp: stampOf(stats)};
    viewFacts.set(real, entry);
    return entry;
  }
  return facts;
}

const VIEW_CACHE_MAX = 64;
const VIEW_SKIP_ENTRIES = ['config', 'hooks', 'info', 'aux-checkpoint-indexes', 'aux-worktree-cache'];
const cachedViews = new Map();
let exitCleanupRegistered = false;

function removeViewDir(view) {
  try { rmSync(view, {recursive: true, force: true}); } catch {}
}

function materializeViewDir(commonDir, settings) {
  const view = mkdtempSync(path.join(tmpdir(), 'aux-git-'));
  const link = (from, to, except) => {
    let names = [];
    try { names = readdirSync(from); } catch {}
    for (const name of names) if (!except.includes(name.toLowerCase())) try { symlinkSync(path.join(from, name), path.join(to, name)); } catch {}
  };
  try {
    // The config first and only if nothing is there: no name in the real folder can stand in for it.
    writeFileSync(path.join(view, 'config'), settings.filter(([key]) => !NOT_THE_REPOSITORYS.test(key)).map(settingLine).join(''), {flag: 'wx'});
    mkdirSync(path.join(view, 'info'));
    link(commonDir, view, VIEW_SKIP_ENTRIES);
    link(path.join(commonDir, 'info'), path.join(view, 'info'), []);
  } catch (error) {
    removeViewDir(view);
    throw error;
  }
  return view;
}

function evictViewEntry(cacheKey, entry) {
  cachedViews.delete(cacheKey);
  entry.stale = true;
  if (entry.refs === 0) removeViewDir(entry.view);
}

/** Removes all cached materialized repository views (called on daemon shutdown and process exit). */
export function clearRepositoryViews() {
  for (const [cacheKey, entry] of [...cachedViews]) evictViewEntry(cacheKey, entry);
}

/** A view of `cwd`'s repository for those commands, as the environment that selects it: git's common folder
 * (GIT_COMMON_DIR) is a folder of Aux's own that links to everything in the real one but its hooks and its config, and
 * holds a copy of that config without NOT_THE_REPOSITORYS, read once so a later edit of the real file changes nothing.
 * With the variable set git also ignores `core.worktree`. `indexPath` is the real checkout's index, including in linked
 * worktrees. Cacheable views are reused per `(commonDir, facts.stamp)` via a ref-counted LRU so git calls avoid per-call
 * `/tmp/aux-git-*` symlink forest churn. `close` releases the reference (or removes an uncached/stale folder). */
export async function repositoryView(cwd) {
  const facts = await factsOf(cwd);
  if (facts.failed) return facts;
  const {commonDir, gitDir, indexPath, settings, stamp} = facts;

  const tmp = tmpdir();
  // Retire any older cached view for this gitDir whenever its stamp moved or facts became uncacheable.
  // Scoped by gitDir (not commonDir) so sibling linked worktrees don't evict each other.
  for (const [oldKey, oldEntry] of [...cachedViews]) {
    if (oldEntry.gitDir === gitDir && oldEntry.tmp === tmp && (!facts.cacheable || !stamp || oldEntry.stamp !== stamp)) {
      evictViewEntry(oldKey, oldEntry);
    }
  }

  if (facts.cacheable && stamp) {
    const cacheKey = `${tmp}\0${gitDir}\0${stamp}`;
    let entry = cachedViews.get(cacheKey);
    if (entry && !existsSync(entry.view)) {
      cachedViews.delete(cacheKey);
      entry = undefined;
    }
    if (!entry) {
      while (cachedViews.size >= VIEW_CACHE_MAX) {
        const oldestKey = cachedViews.keys().next().value;
        evictViewEntry(oldestKey, cachedViews.get(oldestKey));
      }
      const view = materializeViewDir(commonDir, settings);
      entry = {
        view,
        tmp,
        gitDir,
        commonDir,
        stamp,
        env: Object.freeze({GIT_COMMON_DIR: view, GIT_OBJECT_DIRECTORY: path.join(commonDir, 'objects')}),
        refs: 0,
        stale: false,
      };
      cachedViews.set(cacheKey, entry);
      if (!exitCleanupRegistered) {
        exitCleanupRegistered = true;
        process.once('exit', clearRepositoryViews);
      }
    } else {
      // Refresh LRU position.
      cachedViews.delete(cacheKey);
      cachedViews.set(cacheKey, entry);
    }
    entry.refs += 1;
    let released = false;
    const close = () => {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.stale && entry.refs === 0) removeViewDir(entry.view);
    };
    return {env: entry.env, indexPath, commonDir, gitDir, settings, stamp, cached: true, close};
  }

  const view = materializeViewDir(commonDir, settings);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    removeViewDir(view);
  };
  return {env: {GIT_COMMON_DIR: view, GIT_OBJECT_DIRECTORY: path.join(commonDir, 'objects')}, indexPath, commonDir, gitDir, settings, stamp: null, cached: false, close};
}

/** Aux's own git. Whatever the repository's config, hooks and attributes name, it runs no program for them:
 * - hooks, the file-system monitor, signature checks and a nested repository's diff are off at command scope (GIT_ENV);
 * - nothing is fetched (OFFLINE);
 * - `diff` takes no external diff and no textconv, whose drivers the config can define under any name;
 * - VIEW_COMMANDS run in a `repositoryView` (one made for the call, or the caller's, passed as `env`), as does the
 *   question where the working tree is;
 * - `status` judges a nested repository by its commit alone: looking inside is git run there, under that repository's own
 *   config. `add` does the same and has no such option: the scratch-index snapshot (code-checkpoints) leaves them out.
 * Not covered, each on the user's click: commit, push and pull (code-git-actions runs them with the user's hooks and
 * helpers), the `add` before that commit inside a nested repository, and what REMOTE_COMMANDS start for a remote or a
 * checkout. */
export async function git(cwd, args, options = {}) {
  let at = 0;
  while (args[at] === '-c') at += 2;
  const command = args[at], env = {...GIT_ENV, ...REMOTE_COMMANDS.has(command) ? {} : OFFLINE, ...options.env};
  let own = args;
  if (command === 'diff') own = args.toSpliced(at + 1, 0, '--no-ext-diff', '--no-textconv');
  if (command === 'status') own = [...args.slice(0, at + 1), '--ignore-submodules=dirty', ...args.slice(at + 1).filter(arg => !arg.startsWith('--ignore-submodules'))];
  if (env.GIT_COMMON_DIR || !(VIEW_COMMANDS.has(command) || (command === 'rev-parse' && args.includes('--show-toplevel')))) return run('git', own, {cwd, ...options, env});
  const view = await repositoryView(cwd);
  if (view.failed) return view.failed;
  try {
    return await run('git', own, {cwd, ...options, env: {...env, ...view.env}});
  } finally {
    view.close();
  }
}
/** git that must succeed: its output, or an Error with what git said. */
export const ok = async (cwd, args, options) => {
  const result = await git(cwd, args, options);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `git ${args[0]} failed`);
  return result.stdout;
};

/** The repository a folder is in, or null; `failed` gets why git couldn't tell, when it isn't simply no repository. */
export async function repoRoot(cwd, failed) {
  if (!cwd || !existsSync(cwd)) return null;
  const result = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (result.code === 0) return result.stdout.trim();
  if (!/not a git repository/i.test(result.stderr)) failed?.(result.stderr.trim() || `git exited with ${result.code}`);
  return null;
}

/** A name as a ref component: anything git or a path wouldn't take becomes _. */
export const safeRef = id => String(id).replace(/[^A-Za-z0-9_-]/g, '_');

/** A GitHub repository's owner/name from a remote's or a page's address, or null. */
export const githubRepo = remote => /github\.com[:/]([^/]+\/.+?)(?:\.git)?$/.exec(remote ?? '')?.[1] ?? null;
/** The GitHub page that opens a pull request for `branch`, from the remote's address. */
export function compareUrl(remote, branch, base) {
  const name = githubRepo(remote), range = base ? `${encodeURIComponent(base)}...${encodeURIComponent(branch)}` : encodeURIComponent(branch);
  return name ? `https://github.com/${name}/compare/${range}?expand=1` : null;
}

const DEFAULT_BRANCHES = ['main', 'master', 'trunk', 'develop'];
/** Branches nobody opens a pull request from. */
export const isDefaultBranch = branch => DEFAULT_BRANCHES.includes(branch);

/** The branch work usually starts from: the remote's default branch, else the first of main, master,
 * trunk and develop the repository has. `using` is the git that reads it (a host's, for a chat in an SSH Project). */
export async function defaultBase(root, using = git) {
  const remote = await using(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (remote.code === 0 && remote.stdout.trim()) return remote.stdout.trim().replace(/^origin\//, '');
  for (const name of DEFAULT_BRANCHES) if (await baseRef(root, name, using)) return name;
  return null;
}

/** A branch name as a ref this repository has: the local branch, else the remote's copy, and the remote's
 * copy when the local branch is only behind it (a fetch moved it on), so a branch started there and its
 * comparison agree. */
export async function baseRef(root, name, using = git) {
  const [local, remote] = await Promise.all([`refs/heads/${name}`, `refs/remotes/origin/${name}`]
    .map(async ref => (await using(root, ['rev-parse', '--verify', '-q', ref])).code === 0 ? ref : null));
  if (local && remote && (await using(root, ['rev-parse', local])).stdout !== (await using(root, ['rev-parse', remote])).stdout
    && (await using(root, ['merge-base', '--is-ancestor', local, remote])).code === 0) return remote;
  return local ?? remote;
}

/** A setting as `git config --get` answers it, from `settingsIn(config -z --list)`: the last value set, '' for none.
 * The section and the key are matched without case, as git lists them; the subsection (a branch or remote) exactly. */
export function settingOf(settings, name) {
  const first = name.indexOf('.'), last = name.lastIndexOf('.');
  const listed = name.slice(0, first).toLowerCase() + name.slice(first, last + 1) + name.slice(last + 1).toLowerCase();
  return settings.findLast(([key]) => key === listed)?.[1] ?? '';
}

/** The branch a branch is compared with: the one New branch started it from, else the default. None for
 * the default branch itself. `settings` (settingsIn), when the caller already read them, saves a git run. */
export async function baseOf(root, branch, settings, using = git) {
  if (!branch || branch === 'HEAD') return null;
  const recorded = (settings ? settingOf(settings, `branch.${branch}.auxBase`) : (await using(root, ['config', '--get', `branch.${branch}.auxBase`])).stdout).trim();
  const base = recorded || await defaultBase(root, using);
  return base && base !== branch ? base : null;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function commandReceipts(keep = 500, ttl = 600_000) {
  const receipts = new Map();
  return (id, work) => {
    if (!id) return work();
    const hit = receipts.get(id);
    if (hit && Date.now() - hit.at < ttl) return hit.promise;
    const promise = Promise.resolve().then(work);
    receipts.set(id, {promise, at: Date.now()});
    for (const [old, receipt] of receipts) if (receipts.size > keep || Date.now() - receipt.at > ttl) receipts.delete(old); else break;
    return promise;
  };
}
