/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {checkOf, checksState} from './code-pull-requests.mjs';
import {baseOf, baseRef, git, isDefaultBranch, macUtilities, ok, repoRoot, run} from './code-git.mjs';
import {findGitHubPullRequests, githubBranch, repositorySelector} from './code-github.mjs';

function parsePorcelainV2Path(line) {
  const kind = line[0];
  if (kind === '?') return line.slice(2) || null;
  if (kind === '1') {
    let pos = 0;
    for (let spaces = 0; spaces < 8; spaces++) {
      pos = line.indexOf(' ', pos);
      if (pos < 0) return null;
      pos += 1;
    }
    return line.slice(pos) || null;
  }
  if (kind === '2') {
    let pos = 0;
    for (let spaces = 0; spaces < 9; spaces++) {
      pos = line.indexOf(' ', pos);
      if (pos < 0) return null;
      pos += 1;
    }
    const rest = line.slice(pos);
    const tab = rest.indexOf('\t');
    return (tab >= 0 ? rest.slice(0, tab) : rest) || null;
  }
  if (kind === 'u') {
    let pos = 0;
    for (let spaces = 0; spaces < 10; spaces++) {
      pos = line.indexOf(' ', pos);
      if (pos < 0) return null;
      pos += 1;
    }
    return line.slice(pos) || null;
  }
  return null;
}

/** A repository's working state from one `git status --porcelain=v2 --branch`: the branch (HEAD when
 * detached), its upstream, how far ahead and behind, how many entries are changed, the changed paths,
 * and a fingerprint that changes whenever any of that, or any entry's state, does. */
export function parseStatus(stdout) {
  const dirtyPaths = [];
  const status = {branch: 'HEAD', oid: null, upstream: null, ahead: 0, behind: 0, dirty: 0, dirtyPaths, fingerprint: createHash('sha1').update(stdout).digest('hex').slice(0, 16)};
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    if (!line.startsWith('# ')) {
      status.dirty += 1;
      const dirtyPath = parsePorcelainV2Path(line);
      if (dirtyPath) dirtyPaths.push(dirtyPath);
      continue;
    }
    const space = line.indexOf(' ', 2), name = line.slice(2, space), value = line.slice(space + 1);
    if (name === 'branch.oid') status.oid = value === '(initial)' ? null : value;
    else if (name === 'branch.head') status.branch = value === '(detached)' ? 'HEAD' : value;
    else if (name === 'branch.upstream') status.upstream = value;
    else if (name === 'branch.ab') {
      const counts = /^\+(\d+) -(\d+)$/.exec(value);
      if (counts) [status.ahead, status.behind] = [Number(counts[1]), Number(counts[2])];
    }
  }
  return status;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function sharedRefresh(load, maxAge = 0) {
  const entries = new Map();
  const get = id => {
    const entry = entries.get(id) ?? entries.set(id, {clock: 0, floor: 0, done: null, running: null}).get(id);
    if (entry.done && entry.done.started >= entry.floor && Date.now() - entry.done.at < maxAge) return Promise.resolve(entry.done.value);
    if (!entry.running || entry.running.started < entry.floor) {
      const running = {started: entry.clock, promise: Promise.resolve().then(() => load(id))};
      entry.running = running;
      running.promise.then(value => { if (!(entry.done?.started > running.started)) entry.done = {value, started: running.started, at: Date.now()}; }, () => {})
        .finally(() => { if (entry.running === running) entry.running = null; });
    }
    return entry.running.promise;
  };
  const peek = id => {
    const entry = entries.get(id);
    return entry?.done && entry.done.started >= entry.floor && Date.now() - entry.done.at < maxAge ? entry.done.value : null;
  };
  const forget = id => { const entry = entries.get(id); if (entry) entry.floor = ++entry.clock; };
  return {get, peek, forget, drop: id => entries.delete(id)};
}

const LOOPBACK_OR_WILDCARD = new Set(['*', '127.0.0.1', 'localhost', '0.0.0.0', '::1', '::', '[::1]', '[::]']);

/** Every process of this account on this machine: its parent, its group and its command. Uses native
 * `libproc` via `aux-macos-utilities.node` (<2ms, zero forks) when available, falling back to `lsof`. */
export async function processTable() {
  const native = macUtilities();
  if (typeof native?.processTable === 'function') {
    try {
      const rows = native.processTable();
      if (Array.isArray(rows) && rows.length > 0) {
        const processes = new Map();
        for (const row of rows) {
          if (Number.isSafeInteger(row?.pid) && row.pid > 0) {
            processes.set(row.pid, {ppid: Number(row.ppid) || 0, pgid: Number(row.pgid) || 0, command: String(row.command ?? '')});
          }
        }
        if (processes.size) return processes;
      }
    } catch {}
  }

  const table = await run('lsof', ['-nP', '-w', '+c', '0', '-u', String(process.getuid()), '-d', 'cwd', '-FpgRc'], {timeout: 5000});
  const processes = new Map();
  let row;
  for (const line of table.stdout.split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') processes.set(Number(value), row = {ppid: 0, pgid: 0, command: ''});
    else if (!row) continue;
    else if (line[0] === 'g') row.pgid = Number(value);
    else if (line[0] === 'R') row.ppid = Number(value);
    else if (line[0] === 'c') row.command = value;
  }
  // An empty table would read as every group gone. lsof may end 1 over a process it could not read and still list the rest.
  if (!processes.size) throw new Error(`lsof listed no processes: ${table.stderr || `exit ${table.code}`}`);
  return processes;
}

/** One scan of this machine: every listening TCP socket by process (`byPid`: pid → {command, ports, sockets: port →
 * the socket's kernel id, which a new listener on the same port and pid does not share}), and every process
 * (`processes`, processTable's). Uses native `libproc` (`listListeners` + `processTable`) when available
 * (<2ms, zero forks), falling back cleanly to `lsof`. */
export async function listeners() {
  const native = macUtilities();
  if (typeof native?.listListeners === 'function' && typeof native?.processTable === 'function') {
    try {
      const rawProcesses = native.processTable();
      const rawListeners = native.listListeners();
      if (Array.isArray(rawProcesses) && rawProcesses.length > 0 && Array.isArray(rawListeners)) {
        const processes = new Map();
        const cwds = new Map();
        for (const row of rawProcesses) {
          if (Number.isSafeInteger(row?.pid) && row.pid > 0) {
            processes.set(row.pid, {ppid: Number(row.ppid) || 0, pgid: Number(row.pgid) || 0, command: String(row.command ?? '')});
            if (typeof row.cwd === 'string' && row.cwd) cwds.set(row.pid, row.cwd);
          }
        }
        const byPid = new Map();
        for (const entry of rawListeners) {
          if (!Number.isSafeInteger(entry?.pid) || entry.pid <= 0 || !Number.isSafeInteger(entry?.port)) continue;
          const addr = String(entry.address ?? '');
          if (!LOOPBACK_OR_WILDCARD.has(addr)) continue;
          const listener = byPid.get(entry.pid) ?? {command: String(entry.command ?? ''), ports: new Set(), ipv4Loopback: new Set(), sockets: new Map()};
          listener.ports.add(entry.port);
          const isIpv4 = entry.ipv4Loopback === true || addr === '127.0.0.1' || addr === '0.0.0.0' || addr === '*';
          if (isIpv4) {
            listener.ipv4Loopback.add(entry.port);
            if (typeof entry.socket === 'string' && entry.socket) listener.sockets.set(entry.port, entry.socket);
          }
          if (typeof entry.cwd === 'string' && entry.cwd) cwds.set(entry.pid, entry.cwd);
          byPid.set(entry.pid, listener);
        }
        if (processes.size) return {byPid, processes, cwds};
      }
    } catch {}
  }

  const [listening, processes] = await Promise.all([run('lsof', ['-nP', '-w', '-iTCP', '-sTCP:LISTEN', '-Fpctdn'], {timeout: 5000}), processTable()]);
  const byPid = new Map();
  let pid, command, type, device;
  for (const line of listening.stdout.split('\n')) {
    if (line.startsWith('p')) { pid = Number(line.slice(1)); type = undefined; }
    else if (line.startsWith('c')) command = line.slice(1);
    else if (line.startsWith('f')) { type = undefined; device = undefined; }
    else if (line.startsWith('t')) type = line.slice(1);
    else if (line.startsWith('d')) device = line.slice(1);
    else if (line.startsWith('n') && pid) {
      const match = /^(\*|127\.0\.0\.1|localhost|\[::1\]|\[::\]|0\.0\.0\.0):(\d+)$/.exec(line.slice(1));
      if (!match) continue;
      const port = Number(match[2]), listener = byPid.get(pid) ?? {command, ports: new Set(), ipv4Loopback: new Set(), sockets: new Map()};
      listener.ports.add(port);
      // A dual-stack listener (`::`, which Node's listen() and so `next dev` bind by default) answers on 127.0.0.1 too; lsof
      // calls it IPv6 at `*`.
      if ((type === 'IPv4' && ['127.0.0.1', 'localhost', '*', '0.0.0.0'].includes(match[1])) || (type === 'IPv6' && ['*', '[::]'].includes(match[1]))) {
        listener.ipv4Loopback.add(port);
        if (device) listener.sockets.set(port, device);
      }
      byPid.set(pid, listener);
    }
  }
  return {byPid, processes};
}

/** Whether process `pid`, or one of its parents, is one of `groups` (process groups, each by its leader's pid) or in one. */
function startedIn(processes, groups, pid) {
  for (let at = pid; at > 1;) {
    const row = processes.get(at);
    if (groups.has(at) || groups.has(row?.pgid)) return true;
    at = row?.ppid;
  }
  return false;
}

/** The listening servers a chat started: those in or below one of its process groups (`groups`). Anything else
 * listening (Aux itself, another app's dev server in the same folder) is not the chat's. */
export function serversIn({byPid, processes}, groups, detached = []) {
  const own = new Set(groups), known = new Set(detached), servers = [];
  for (const [pid, {command, ports}] of byPid) if (known.has(pid) || startedIn(processes, own, pid))
    for (const port of ports) servers.push({url: `http://localhost:${port}`, port, command, pid});
  return servers.sort((a, b) => a.port - b.port);
}

/** Serve proxies to IPv4 loopback. Prove that listener belongs to this chat and decline ports with any
 * competing listener, including a separate IPv6-only process. */
export function mobileServersIn(scan, groups, detached = []) {
  const counts = new Map();
  for (const {ports} of scan.byPid.values()) for (const port of ports) counts.set(port, (counts.get(port) ?? 0) + 1);
  return serversIn(scan, groups, detached).filter(({pid, port}) => counts.get(port) === 1 && scan.byPid.get(pid)?.ipv4Loopback?.has(port))
    .map(server => ({...server, socket: scan.byPid.get(server.pid)?.sockets?.get(server.port)}));
}

async function listenerDirectories(scan) {
  const candidates = [...scan.byPid].filter(([, listener]) => listener.ipv4Loopback.size).map(([pid]) => pid);
  const directories = new Map();
  if (!candidates.length) return directories;
  if (scan.cwds instanceof Map) {
    for (const pid of candidates) {
      const cwd = scan.cwds.get(pid);
      if (cwd) directories.set(pid, cwd);
    }
    return directories;
  }
  const result = await run('lsof', ['-nP', '-a', '-p', candidates.join(','), '-d', 'cwd', '-Fpn'], {timeout: 5000});
  let pid;
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid) directories.set(pid, line.slice(1));
  }
  return directories;
}

/** A launcher-owned CLI directory still identifies its dev server after the shell double-forks. */
async function detachedListeners(folders, readDirectories) {
  if (!folders.length) return [];
  const roots = await Promise.allSettled(folders.map(async folder => {
    const canonical = await realpath(folder);
    return canonical === path.join(await realpath(path.dirname(folder)), path.basename(folder)) ? canonical : undefined;
  }));
  const directories = roots.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
  if (!directories.length) return [];
  return [...await readDirectories()].filter(([, folder]) =>
    directories.some(root => folder === root || folder.startsWith(`${root}${path.sep}`))).map(([pid]) => pid);
}

/** Whether anything of this account's is in process group `pgid`. EPERM is another account's group: never a chat's. */
const groupInUse = pgid => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The process groups each chat started, each by its leader's pid. Every launcher Aux has makes its program a group
 * leader. `adopt` is one look at the machine (processTable's): a group anything below one of a chat's is in becomes the
 * chat's too, so a server stays the chat's after the shell or CLI above it has gone. A group goes as soon as it is empty,
 * by `inUse` at each look and on a watch every `watchMs` while any group is kept. A group's
 * id can be another program's only after it emptied, and macOS hands out pids in turn, so it can't come back within the
 * watch (the table has no start times to tell a reused one by: processTable). */
export function chatGroups({inUse = groupInUse, watchMs = 1000} = {}) {
  const chats = new Map();
  let watch;
  const prune = alive => {
    for (const [chat, groups] of chats) {
      for (const pgid of groups) if (!alive(pgid)) groups.delete(pgid);
      if (!groups.size) chats.delete(chat);
    }
    if (!chats.size && watch) {
      clearInterval(watch);
      watch = undefined;
    }
  };
  const add = (chat, pgid) => {
    (chats.get(chat) ?? chats.set(chat, new Set()).get(chat)).add(pgid);
    if (!watch) (watch = setInterval(() => prune(inUse), watchMs)).unref();
  };
  // A group is gone when the kernel says so, not when a table misses it (lsof skips a process it can't read).
  const adopt = processes => {
    prune(inUse);
    for (const [chat, groups] of chats) for (const [pid, row] of processes) if (!groups.has(row.pgid) && startedIn(processes, groups, pid)) add(chat, row.pgid);
  };
  return {add, adopt, has: chat => chats.has(chat), of: chat => [...chats.get(chat) ?? []]};
}

const REVIEW_MAP = {APPROVED: 'approved', CHANGES_REQUESTED: 'changes-requested', REVIEW_REQUIRED: 'review-required'};
/** A pull request as findGitHubPullRequests reads it, in the card's model (the Library's and an SSH Project chat's too). */
export const toPr = pr => {
  const checks = (pr.statusCheckRollup ?? []).map(checkOf);
  const review = REVIEW_MAP[pr.reviewDecision] ?? null;
  return {
    number: pr.number,
    ...(typeof pr.title === 'string' && pr.title ? {title: pr.title} : {}),
    state: pr.isDraft && pr.state === 'OPEN' ? 'draft' : String(pr.state).toLowerCase(),
    url: pr.url,
    checks: checksState(checks),
    ...(review ? {review} : {}),
    ...(typeof pr.unresolvedComments === 'number' ? {unresolvedComments: pr.unresolvedComments} : {}),
  };
};

/** The repository side of every chat: `getSessionTaskDir` tells Aux's own task folders, where git isn't run;
 * `key` names a chat. */
export function createRepositoryStatus({services, logger, key, github}) {
  // Why a chat's folder couldn't be read as a repository, once per folder.
  const reported = new Set();
  const failedFor = cwd => error => { if (!reported.has(cwd)) { reported.add(cwd); logger?.warn?.('[code] git could not read the chat folder', {cwd, error}); } };
  // Which repository a folder is in, kept half a minute (a folder can become one with git init). What's known
  // so far is kept in `knownRoot` too, for the reads that can't wait (the Library's pull requests).
  const roots = new Map(), knownRoot = new Map();
  const rootIn = cwd => {
    const cached = roots.get(cwd);
    if (cached && Date.now() - cached.at < 30_000) return cached.value;
    const value = repoRoot(cwd, failedFor(cwd)).catch(() => null);
    value.then(root => knownRoot.set(cwd, root));
    roots.set(cwd, {at: Date.now(), value});
    return value;
  };
  // A chat with no folder of the user's works in Aux's task folders (<task root>/sessions/<id>, or a Project's
  // automatic folder): no repository, and git isn't run there (the native policy refuses it).
  const taskRootOf = (accountId, chat) => path.dirname(path.dirname(services.getSessionTaskDir(chat, accountId)));
  const ownFolder = (accountId, chat) => {
    const taskRoot = taskRootOf(accountId, chat);
    return !chat.cwd || chat.cwd === taskRoot || chat.cwd.startsWith(`${taskRoot}${path.sep}`);
  };
  // The root each chat was last seen in, so a deleted or archived chat's refs can be pruned there.
  const chatRoots = new Map();
  const rootOf = async (accountId, chat) => {
    const root = ownFolder(accountId, chat) ? null : await rootIn(chat.cwd);
    if (root) chatRoots.set(key(accountId, chat.id), root);
    return root;
  };

  // The parts of a root's status that change only with its branch or config: kept a minute per branch.
  const slowParts = new Map(), knownGitHub = new Map();
  const slowOf = (root, branch) => {
    const cached = slowParts.get(root);
    if (cached && cached.branch === branch && Date.now() - cached.at < 60_000) return cached.value;
    const value = Promise.all([git(root, ['remote', 'get-url', 'origin']), git(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']), baseOf(root, branch)])
      .then(async ([remote, dirs, base]) => {
        const [gitDir, commonDir] = dirs.stdout.trim().split('\n'), origin = remote.code === 0 ? remote.stdout.trim() : null;
        const target = await githubBranch(root, branch, base, git);
        knownGitHub.set(root, {branch, target});
        let worktrees = 0;
        try { worktrees = readdirSync(path.join(commonDir || gitDir, 'aux-worktrees')).length; } catch {}
        // Commits the branch has that its base doesn't: what a pull request would carry.
        const ref = base && await baseRef(root, base), aheadOfBase = ref ? Number((await git(root, ['rev-list', '--count', `${ref}..HEAD`])).stdout.trim()) || 0 : 0;
        return {worktree: !!commonDir && gitDir !== commonDir, commonDir: commonDir || gitDir, base, remote: origin, github: !!target, worktrees, aheadOfBase};
      });
    value.catch(() => slowParts.delete(root));
    slowParts.set(root, {branch, at: Date.now(), value});
    return value;
  };
  const lastBranch = new Map();
  const branchChanged = root => { try { services.EventBus?.emit?.('code:branch-changed', {root})?.catch?.(() => {}); } catch {} };
  const rootStatus = sharedRefresh(async root => {
    const status = parseStatus(await ok(root, ['status', '--porcelain=v2', '--branch']));
    if (lastBranch.has(root) && lastBranch.get(root) !== status.branch) branchChanged(root);
    lastBranch.set(root, status.branch);
    return {...status, ...await slowOf(root, status.branch)};
  }, 1500);
  const freshStatus = root => {
    rootStatus.forget(root);
    slowParts.delete(root);
    return rootStatus.get(root);
  };
  const changeListeners = new Set();
  const changed = (root, details = {}) => {
    const {metadata = true, files = true} = details;
    rootStatus.forget(root);
    if (metadata) slowParts.delete(root);
    if (files || metadata) for (const listener of changeListeners) listener(root, details);
  };

  // Listening servers change rarely and lsof is the slowest part of a status: one scan of the machine, shared by every
  // chat, kept a few seconds, and none for a chat with nothing running. Each scan is also a look for `groups`.
  const groups = chatGroups();
  // A scan that fails answers no servers; the failure is logged once for each new reason, never in silence (712's was).
  let scanFailure;
  const scanMachine = () => listeners().then(scan => (groups.adopt(scan.processes), scan)).catch(error => {
    if (scanFailure !== error.message) logger?.warn?.('[code] the machine could not be scanned for servers', {error: scanFailure = error.message});
    return {byPid: new Map(), processes: new Map()};
  });
  const scans = sharedRefresh(scanMachine, 8000);
  const mobileScans = sharedRefresh(scanMachine, 500);
  const workingDirectories = new WeakMap();
  const serversOf = chat => groups.has(chat) ? scans.get('machine').then(scan => serversIn(scan, groups.of(chat))) : Promise.resolve([]);
  /** The servers listening in or below the given process groups (a dev server run's), from a scan at most half a second
   * old. */
  const serversInGroups = groupIds => groupIds.length ? mobileScans.get('machine').then(scan => serversIn(scan, groupIds)) : Promise.resolve([]);
  const mobileServersOf = async (chat, folders = []) => {
    if (!groups.has(chat) && !folders.length) return [];
    const scan = await mobileScans.get('machine'), owned = new Set(groups.of(chat));
    const detached = await detachedListeners(folders, () => {
      if (!workingDirectories.has(scan)) workingDirectories.set(scan, listenerDirectories(scan));
      return workingDirectories.get(scan);
    });
    return mobileServersIn(scan, owned, detached);
  };
  /** A look at the machine now: a CLI turn ending, before its process group goes, so what it started stays the chat's. */
  const lookAtProcesses = () => processTable().then(groups.adopt, error => logger?.warn?.('[code] the processes could not be read', {error: error.message}));
  // Whether gh is installed; asked again after ten minutes if it wasn't.
  let ghProbe = null;
  const hasGh = () => {
    if (!ghProbe || (ghProbe.value === false && Date.now() - ghProbe.at > 600_000)) {
      const probe = {at: Date.now(), value: null};
      probe.promise = run('gh', ['--version'], {timeout: 5000}).then(result => (probe.value = result.code === 0));
      ghProbe = probe;
    }
    return ghProbe.promise;
  };

  const OPEN_MS = 60_000, PENDING_MS = 45_000, MERGED_MS = 6 * 3600_000, SETTLED_MS = 30 * 60_000, FAILED_MS = 600_000;
  const prReads = new Map(), prMade = new Map(), prBatches = new Map();
  const targetKey = (target, login) => JSON.stringify([repositorySelector(target.base), repositorySelector(target.head), target.headRef, target.baseRef, login]);
  const maxAge = (pr, visible) => pr?.state === 'open' || pr?.state === 'draft' ? (pr.checks === 'pending' ? PENDING_MS : OPEN_MS)
    : visible ? OPEN_MS : pr?.state === 'merged' ? MERGED_MS : SETTLED_MS;
  const emitPrEvents = (root, headRef, previous, current) => {
    if (!current || !services.EventBus?.emit) return;
    // Ignore stale in-flight PR polls if `root` is no longer on the polled branch.
    if (headRef) {
      if (lastBranch.has(root) && lastBranch.get(root) !== headRef) return;
      if (knownGitHub.get(root)?.branch !== headRef) return;
    }
    const transitionedToMerged = current.state === 'merged' && previous?.state !== 'merged';
    const transitionedToClosed = current.state === 'closed' && previous?.state !== 'closed';
    const kind = transitionedToMerged ? 'merged' : transitionedToClosed ? 'closed' : 'updated';
    for (const [chatKey, chatRoot] of chatRoots) {
      if (chatRoot !== root) continue;
      const sep = chatKey.indexOf(':');
      if (sep <= 0) continue;
      const accountId = Number(chatKey.slice(0, sep));
      const sessionId = chatKey.slice(sep + 1);
      if (!Number.isSafeInteger(accountId) || !sessionId) continue;
      const chat = services.SessionStore?.get?.(accountId, sessionId);
      if (chat?.cwd && knownRoot.has(chat.cwd) && knownRoot.get(chat.cwd) !== root) continue;
      try {
        services.EventBus.emit('code:pr-event', {accountId, sessionId, kind, state: current.state, number: current.number, url: current.url, ...(headRef ? {branch: headRef} : {})})?.catch?.(() => {});
      } catch {}
    }
  };
  const settle = (entry, generation, read) => {
    if (entry.generation !== generation) return;
    const previous = entry.value;
    const changed = 'value' in read && JSON.stringify(read.value) !== JSON.stringify(entry.value);
    Object.assign(entry, {pending: false, at: Date.now(), failed: !('value' in read)}, read);
    if (changed) {
      branchChanged(entry.root);
      emitPrEvents(entry.root, entry.target?.headRef ?? null, previous, read.value);
    }
  };
  const readBatch = async (batchKey) => {
    const {root, base, login, entries} = prBatches.get(batchKey), reading = [...entries].map(entry => [entry, entry.generation]);
    prBatches.delete(batchKey);
    try {
      if (!await hasGh()) return void reading.forEach(([entry, generation]) => settle(entry, generation, {}));
      const values = await findGitHubPullRequests(root, base, reading.map(([entry]) => entry.target), run, await github.environment(root, login));
      reading.forEach(([entry, generation], at) => {
        if (values[at] instanceof Error) return void settle(entry, generation, {});
        settle(entry, generation, {value: values[at] && toPr(values[at])});
      });
    } catch {
      for (const [entry, generation] of reading) settle(entry, generation, {});
    }
  };
  const prRead = (target, root, login, visible) => {
    const key = targetKey(target, login);
    const entry = prReads.get(key) ?? prReads.set(key, {target, root, value: null, at: -Infinity, failed: false, pending: false, generation: 0}).get(key);
    entry.root = root;
    if (!entry.pending && Date.now() - entry.at > (entry.failed ? FAILED_MS : maxAge(entry.value, visible))) {
      entry.pending = true;
      const batchKey = JSON.stringify([repositorySelector(target.base), login]);
      if (!prBatches.has(batchKey)) {
        prBatches.set(batchKey, {root, base: target.base, login, entries: new Set()});
        queueMicrotask(() => readBatch(batchKey));
      }
      prBatches.get(batchKey).entries.add(entry);
    }
    return entry.value;
  };
  /** A branch's pull request as last read, starting a read when it is due; `visible` when a Code card shows it. */
  const prOf = (cwd, branch, login = null, {visible = false} = {}) => {
    if (!cwd || !branch || branch === 'HEAD') return null;
    const made = prMade.get(`${cwd}\0${branch}\0${login ?? ''}`), fresh = made && Date.now() < made.until ? made.value : null;
    if (!knownRoot.has(cwd)) return (rootIn(cwd), fresh);
    const root = knownRoot.get(cwd);
    if (!root) return fresh;
    const known = knownGitHub.get(root);
    if (known?.branch !== branch) return (slowOf(root, branch).catch(() => {}), fresh);
    const target = known.target;
    const upstreamMain = target && isDefaultBranch(branch) && repositorySelector(target.head) === repositorySelector(target.base);
    const listedPr = target && !upstreamMain ? prRead(target, root, login, visible) : null;
    return listedPr && (!fresh || listedPr.number === fresh.number) ? listedPr : fresh ?? listedPr;
  };
  /** Aux changed a branch's pull request: `value` is the one it just made; either way the list is read again. */
  const setPr = (cwd, branch, value, login = null) => {
    if (value) prMade.set(`${cwd}\0${branch}\0${login ?? ''}`, {value, until: Date.now() + 120_000});
    const target = knownGitHub.get(knownRoot.get(cwd))?.target;
    if (!target) return;
    const prefix = targetKey(target, null).slice(0, -5);
    for (const [key, entry] of prReads) {
      if (key.startsWith(prefix)) Object.assign(entry, {at: -Infinity, failed: false, pending: false, generation: entry.generation + 1});
    }
  };
  /** A chat's own worktree went: its pull request entries nobody else reads go too. */
  const forgetWorktree = root => { for (const prId of prMade.keys()) if (prId.startsWith(`${root}\0`)) prMade.delete(prId); };

  return {rootIn, knownRoot, roots, taskRootOf, ownFolder, chatRoots, rootOf, rootStatus, freshStatus, changed, onChanged: listener => changeListeners.add(listener), groups, serversOf, serversInGroups, mobileServersOf, lookAtProcesses, hasGh,
    prOf, setPr, forgetWorktree};
}
