/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {launcher, run, toolEnv, which} from './code-git.mjs';
import {processTable} from './code-status.mjs';

const MAX_OUTPUT = 200_000;
/** How often a server whose command backgrounded itself is looked at, until its group is empty. */
const GROUP_WATCH_MS = 1000;
/** How often the running servers' processes are read again for the list kept on disk (written only when one changed). */
const MEMBERS_MS = 5000;
/** How long to wait for a stopped process or group to exit. */
const EMPTY_WAIT_MS = 3000;

/** A positive pid probes one process, a negative pid its group. EPERM still means it exists. */
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
export const groupAlive = pid => Number.isSafeInteger(pid) && pid > 1 && alive(-pid);

/** The boot this Mac is in: `kern.boottime`'s seconds, which a list of processes kept on disk belongs to (pids mean
 * nothing after a restart). Null when it could not be read. */
export async function bootSession(read = () => run('/usr/sbin/sysctl', ['-n', 'kern.boottime'], {timeout: 5000})) {
  const answer = await read();
  const seconds = answer.code === 0 && /\bsec = (\d+)/.exec(answer.stdout)?.[1];
  return seconds ? Number(seconds) : null;
}

/** The processes of dev servers a daemon that ended without its stop left running, in `processes` (code-status.mjs
 * processTable): only a process the list (`kept`: `{boot, servers: [{group, members: [{pid, command}]}]}`) recorded, in
 * the same boot (`boot`), still in its server's group and running the same command. A group whose id a process the list
 * doesn't name holds (its leader) is another program's now, and nothing in it is named. A list from another boot, or none,
 * names nothing, and so does a member recorded without its command (an earlier daemon's, by start time). A process group
 * is never signalled as a whole: its id may since be another program's. */
export function leftoverProcesses(kept, boot, processes) {
  if (!kept || boot === null || kept.boot !== boot) return [];
  return (kept.servers ?? []).flatMap(({group, members = []}) => {
    const same = ({pid, command}) => Number.isSafeInteger(pid) && pid > 1 && typeof command === 'string' && processes.get(pid)?.pgid === group && processes.get(pid).command === command;
    if (processes.has(group) && !members.some(member => member.pid === group && same(member))) return [];
    return members.filter(same).map(({pid}) => pid);
  });
}

/** A successful signal can return before the process exits and releases its listening port. */
async function waitForExit(stillRunning) {
  for (const deadline = Date.now() + EMPTY_WAIT_MS; stillRunning();) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return true;
}

/** The package manager a project's lockfile names: `has(file)` tells whether the project has that file. */
export const managerOf = has => has('pnpm-lock.yaml') ? 'pnpm' : has('bun.lockb') || has('bun.lock') ? 'bun' : has('yarn.lock') ? 'yarn' : 'npm';
const packageManager = root => managerOf(file => existsSync(path.join(root, file)));

/** The project's package.json scripts, most useful first. */
export function scripts(root) {
  let text;
  try { text = readFileSync(path.join(root, 'package.json'), 'utf8'); } catch { return []; }
  return packageScripts(text, packageManager(root));
}

/** package.json's text (read here or on an SSH host) as `scripts` reads it, run through `runner`. */
export function packageScripts(text, runner) {
  let pkg;
  try { pkg = JSON.parse(text); } catch { return []; }
  const order = ['dev', 'start', 'test', 'lint', 'build', 'typecheck', 'check', 'format'];
  return Object.entries(pkg?.scripts ?? {}).filter(([, command]) => typeof command === 'string')
    .sort(([a], [b]) => ((order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99)) || a.localeCompare(b))
    .map(([name, command]) => ({name, command, runner}));
}

/** A project's scripts: its project file's, then package.json's that it doesn't name. */
export const mergeScripts = (own, fromPackage) => {
  const names = new Set(own.map(script => script.name));
  return [...own, ...fromPackage.filter(script => !names.has(script.name))];
};

function normalizePatternList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/^\/+/, '');
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

function normalizeHookCommands(raw, {file, prefix, defaultAsync = false, defaultServer = false, defaultTimeoutMs = 30_000}) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = [];
  for (let i = 0; i < Math.min(list.length, 25); i += 1) {
    const item = list[i];
    if (typeof item === 'string') {
      const command = item.trim();
      if (!command) continue;
      out.push({
        name: `${prefix}${list.length > 1 ? ` ${i + 1}` : ''}`,
        command,
        runner: 'shell',
        source: file,
        async: defaultAsync,
        server: defaultServer,
        timeoutMs: defaultTimeoutMs,
      });
    } else if (item && typeof item === 'object') {
      const command = typeof item.command === 'string' ? item.command.trim() : '';
      if (!command) continue;
      const name = (typeof item.name === 'string' && item.name.trim()) || `${prefix}${list.length > 1 ? ` ${i + 1}` : ''}`;
      const timeoutMs = Number.isInteger(item.timeoutMs) && item.timeoutMs >= 1000 && item.timeoutMs <= 300_000
        ? item.timeoutMs : defaultTimeoutMs;
      out.push({
        name,
        command,
        runner: 'shell',
        source: file,
        async: item.async === undefined ? defaultAsync : item.async === true,
        server: item.server === undefined ? defaultServer : item.server !== false,
        timeoutMs,
      });
    }
  }
  return out;
}

const EMPTY_WORKTREE_LAYOUT = Object.freeze({copy: [], symlink: [], setup: []});
const DEFAULT_WORKTREE_CLEANUP = Object.freeze({
  removeMergedOnSettle: false,
  autoCleanupMerged: false,
  idleDays: null,
  deleteMergedBranch: false,
});

/** A repository's project file: aux.json (with legacy fallback) at its root.
 * Supports scripts, worktreeLayout (copy/symlink/setup), runOnCreate, runOnSettle, stopOnSettle,
 * worktreeCleanup policies, and worktreeSubmodules. */
export function projectFile(root) {
  for (const file of ['aux.json', 't3.json']) {
    let text;
    try { text = readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    const read = parseProjectFile(file, text);
    if (read) return read;
  }
  return parseProjectFile(null, null);
}

/** A project file's text (`aux.json` or `t3.json`, read here or on an SSH host) as `projectFile` reads it: null for text that
 * isn't JSON, and the empty project file for none (`file` null). */
export function parseProjectFile(file, text) {
  if (file) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return null; }
    const scripts = (Array.isArray(parsed?.scripts) ? parsed.scripts : []).slice(0, 50).flatMap(script => {
      const name = typeof script?.name === 'string' ? script.name.trim() : '', command = typeof script?.command === 'string' ? script.command.trim() : '';
      return name && command ? [{name, command, runner: 'shell', source: file, runOnWorktreeCreate: script.runOnWorktreeCreate === true, async: script.async !== false}] : [];
    });
    const rawLayout = parsed?.worktreeLayout && typeof parsed.worktreeLayout === 'object' ? parsed.worktreeLayout : null;
    const worktreeLayout = rawLayout ? {
      copy: normalizePatternList(rawLayout.copy),
      symlink: normalizePatternList(rawLayout.symlink),
      setup: normalizeHookCommands(rawLayout.setup, {file, prefix: 'setup', defaultAsync: false, defaultServer: false}),
    } : {copy: [], symlink: [], setup: []};
    const runOnCreate = normalizeHookCommands(parsed?.runOnCreate, {file, prefix: 'dev', defaultAsync: true, defaultServer: true});
    const runOnSettle = normalizeHookCommands(parsed?.runOnSettle, {file, prefix: 'settle', defaultAsync: false, defaultServer: false});
    const stopOnSettle = parsed?.stopOnSettle !== false;
    const rawCleanup = parsed?.worktreeCleanup && typeof parsed.worktreeCleanup === 'object' ? parsed.worktreeCleanup : null;
    const worktreeCleanup = rawCleanup ? {
      removeMergedOnSettle: rawCleanup.removeMergedOnSettle === true || rawCleanup.autoCleanupMerged === true,
      autoCleanupMerged: rawCleanup.autoCleanupMerged === true,
      idleDays: Number.isInteger(rawCleanup.idleDays) && rawCleanup.idleDays > 0 && rawCleanup.idleDays <= 365 ? rawCleanup.idleDays : null,
      deleteMergedBranch: rawCleanup.deleteMergedBranch === true,
    } : {...DEFAULT_WORKTREE_CLEANUP};
    return {
      file,
      scripts,
      submodules: ['recursive', 'top-level', 'none'].includes(parsed?.worktreeSubmodules) ? parsed.worktreeSubmodules : 'recursive',
      worktreeLayout,
      runOnCreate,
      runOnSettle,
      stopOnSettle,
      worktreeCleanup,
    };
  }
  return {
    file: null,
    scripts: [],
    submodules: 'recursive',
    worktreeLayout: {...EMPTY_WORKTREE_LAYOUT, copy: [], symlink: [], setup: []},
    runOnCreate: [],
    runOnSettle: [],
    stopOnSettle: true,
    worktreeCleanup: {...DEFAULT_WORKTREE_CLEANUP},
  };
}

export function createScriptRuns({key, notify, refuse, ownProcess, records}) {
  const runs = new Map();
  let boot = null, observer;
  const servers = () => [...runs.values()].flatMap(chatRuns => [...chatRuns.values()]).filter(entry => entry.server && entry.child?.pid && entry.phase !== 'exited');
  /** The list on disk: the boot, and each running server's group and members as last seen. */
  const keep = () => records?.write({boot, servers: servers().map(entry => ({group: entry.child.pid, members: [...entry.members ?? []].map(([pid, command]) => ({pid, command}))}))});
  /** The running servers' members read again; the list is written when one changed. A server's group is read whole: what
   * its server started since is in it too. */
  const observe = async () => {
    const running = servers();
    if (!running.length) return void (clearInterval(observer), observer = undefined);
    const processes = await processTable().catch(() => null);
    if (!processes) return;
    let changed = false;
    for (const entry of running) {
      const members = new Map([...processes].filter(([, row]) => row.pgid === entry.child.pid).map(([pid, row]) => [pid, row.command]));
      if (members.size && JSON.stringify([...members]) !== JSON.stringify([...entry.members ?? []])) [entry.members, changed] = [members, true];
    }
    if (changed && servers().length) keep();
  };
  /** What a daemon that ended without its stop left running ends now, and the list starts empty in this one. Every
   * server's start waits for it, so none of them is in the list it reads. */
  const ready = records ? (async () => {
    boot = await bootSession().catch(() => null);
    const left = leftoverProcesses(records.read(), boot, await processTable().catch(() => new Map()));
    const ended = await Promise.all(left.map(async pid => {
      try { process.kill(pid, 'SIGKILL'); } catch { return false; }
      return waitForExit(() => alive(pid));
    }));
    keep();
    return ended.filter(Boolean).length;
  })() : Promise.resolve(0);
  const scriptMemo = new Map();
  const scriptsOf = root => {
    const stamp = ['package.json', 'aux.json', 't3.json'].map(file => { try { const stat = statSync(path.join(root, file)); return `${stat.mtimeMs}:${stat.size}`; } catch { return '-'; } }).join('|')
      + packageManager(root);
    const cached = scriptMemo.get(root);
    if (cached?.stamp === stamp) return cached.value;
    const own = projectFile(root);
    const value = {
      scripts: mergeScripts(own.scripts, scripts(root)),
      submodules: own.submodules,
      file: own.file,
      worktreeLayout: own.worktreeLayout,
      runOnCreate: own.runOnCreate,
      runOnSettle: own.runOnSettle,
      stopOnSettle: own.stopOnSettle,
      worktreeCleanup: own.worktreeCleanup,
    };
    scriptMemo.set(root, {stamp, value});
    return value;
  };
  /** A chat's runs, each with how much output it has written so far (`outputLength`): its output itself is read with
   * `runOutput`, only for the run shown and only when that moved. */
  const runsFor = id => [...(runs.get(id)?.values() ?? [])].map(({id: runId, name, root, phase, exitCode, outputLength, startedAt, setup}) =>
    ({id: runId, name, root, running: phase !== 'exited', exitCode, startedAt, setup: !!setup, outputLength}));
  /** A run's output after `from` (a count `outputLength` gave), as far as it is still kept: `{from, to, text}`, `from`
   * later than asked when the start was let go. Null for a run that is not there. */
  const runOutput = (id, runId, from) => {
    const entry = runs.get(id)?.get(runId);
    if (!entry) return null;
    const kept = entry.outputLength - entry.output.length, start = Math.min(Math.max(from, kept), entry.outputLength);
    return {from: start, to: entry.outputLength, text: entry.output.slice(start - kept)};
  };
  /** Ends a run's group; once the group is empty the run has ended and its record is gone. Answers when it is. */
  const stopRun = entry => {
    if (entry.phase === 'starting') entry.stopRequested = true;
    else if (entry.phase === 'running') {
      entry.phase = 'stopping';
      entry.stopped = Promise.resolve(launcher().terminate(entry.child)).catch(() => {})
        .then(() => waitForExit(() => groupAlive(entry.child.pid))).then(() => entry.finish?.(entry.exitCode));
    }
    return entry.stopped ?? entry.exited;
  };
  const liveRun = (id, name, root) => [...(runs.get(id)?.values() ?? [])].find(entry => entry.name === name && entry.root === root && entry.phase !== 'exited');
  /** `sandboxed(file, args)`, where given, is the command line that runs the program as the chat's approved command (a dev
   * server: engine/toolset.ts); `unconfined` there starts it with no launcher profile, in Aux's Tasks root too. `remote`, for
   * a chat in an SSH Project (code-ssh-runs.mjs), runs it on the host instead: `argv(file, args)` is the ssh client's command
   * line, started in `cwd` here, and the program is the one the host finds. */
  const startRun = async (accountId, sessionId, root, script, {setup = false, server = false, sandboxed, remote} = {}) => {
    const id = key(accountId, sessionId), chatRuns = runs.get(id) ?? runs.set(id, new Map()).get(id);
    const existing = liveRun(id, script.name, root);
    if (existing) return {entry: existing, existing: true};
    const entry = {id: globalThis.crypto.randomUUID(), name: script.name, root, phase: 'starting', exitCode: null, output: '', outputLength: 0, startedAt: Date.now(), child: null,
      stopRequested: false, setup, server, exited: null};
    entry.exited = new Promise(resolve => { entry.settle = resolve; });
    chatRuns.set(entry.id, entry);
    try {
      // Its own process group, so Stop ends the whole tree (a dev server's watchers too).
      const env = {...await toolEnv(), FORCE_COLOR: '0'}, shell = script.runner === 'shell';
      const runner = shell ? '/bin/sh' : remote ? script.runner : which(script.runner, env.PATH);
      if (!runner) throw refuse('PRECONDITION_FAILED', `${script.runner} isn’t installed on this Mac.`);
      if (server) await ready;
      if (entry.stopRequested) return (Object.assign(entry, {phase: 'exited'}), entry.settle(null), {entry});
      const args = shell ? ['-c', script.command] : ['run', script.name];
      const command = remote ? {...remote.argv(runner, args), unconfined: true} : sandboxed ? sandboxed(runner, args) : {file: runner, args};
      const child = launcher().launch(command.file, command.args, {cwd: remote?.cwd ?? root, env, stdin: 'pipe', ...command.unconfined ? {unconfined: true} : {}});
      Object.assign(entry, {child, phase: 'running'});
      ownProcess(accountId, sessionId, child.pid);
      if (server) {
        void observe();
        observer ??= setInterval(observe, MEMBERS_MS);
        observer.unref?.();
      }
      const append = text => {
        entry.output = (entry.output + text).slice(-MAX_OUTPUT);
        entry.outputLength += text.length;
      };
      const finish = entry.finish = exitCode => {
        if (entry.phase === 'exited') return;
        clearInterval(entry.watch);
        child.stdin.destroy();
        Object.assign(entry, {phase: 'exited', exitCode});
        entry.settle(exitCode);
        if (server) {
          chatRuns.delete(entry.id);
          keep();
        }
        notify(accountId, sessionId);
      };
      // A server's shell ended, but what it started in the background is still in its group: the run goes on until the
      // group is empty.
      const end = exitCode => {
        if (entry.phase === 'exited') return;
        if (!server || !groupAlive(child.pid)) return finish(exitCode);
        Object.assign(entry, {exitCode, detached: true});
        entry.watch = setInterval(() => (groupAlive(child.pid) ? undefined : finish(exitCode)), GROUP_WATCH_MS);
        entry.watch.unref?.();
      };
      child.stdin.on('error', () => {});
      // Decoded as a stream, so a character split between two reads stays whole.
      child.stdout.setEncoding('utf8').on('data', append);
      child.stderr.setEncoding('utf8').on('data', append);
      child.on('exit', end);
      child.on('error', error => { append(`\n${error.message}\n`); end(-1); });
      return {entry};
    } catch (error) {
      chatRuns.delete(entry.id);
      entry.settle(-1);
      throw error;
    }
  };
  /** The user's press on a script: the run there is, or a new one. */
  const runScript = async (accountId, sessionId, root, name) => {
    const existing = root && liveRun(key(accountId, sessionId), name, root);
    if (existing) return {id: existing.id, existing: true};
    const script = root && scriptsOf(root).scripts.find(entry => entry.name === name);
    if (!script) throw refuse('NOT_FOUND', `No script named ${name}.`);
    const {entry, existing: joined} = await startRun(accountId, sessionId, root, script);
    return joined ? {id: entry.id, existing: true} : {id: entry.id};
  };
  const stopScript = (id, runId) => {
    const entry = runs.get(id)?.get(runId);
    if (entry) stopRun(entry);
    return {stopped: !!entry};
  };
  const clearScript = (id, runId) => {
    const chatRuns = runs.get(id), entry = chatRuns?.get(runId);
    if (entry) stopRun(entry);
    return {cleared: !!chatRuns?.delete(runId)};
  };
  /** The runs still going in `root` (a checkout the chat just left), by name. */
  const runningIn = (id, root) => [...(runs.get(id)?.values() ?? [])].filter(entry => entry.phase !== 'exited' && entry.root === root).map(entry => entry.name);
  /** A chat that went: its runs stop. */
  const forget = id => { for (const entry of runs.get(id)?.values() ?? []) stopRun(entry); runs.delete(id); };
  /** At shutdown: every run still going ends, this waits until each has, and the list on disk is left empty. */
  const stopAll = async () => {
    await Promise.all([...runs.values()].flatMap(chatRuns => [...chatRuns.values()]).map(stopRun));
    clearInterval(observer);
    if (records) records.write({boot, servers: []});
  };
  const stopById = (id, runId) => { for (const entry of runs.get(id)?.values() ?? []) if (entry.id === runId) stopRun(entry); };
  /** Stops one run by id and waits until its process group exits; returns true when a matching run existed. */
  const stopRunById = async (id, runId) => {
    const entry = runs.get(id)?.get(runId);
    if (!entry) return false;
    await stopRun(entry);
    return true;
  };
  /** The dev servers a chat's agent started that still run, with the process group each leads. */
  const serversFor = id => [...(runs.get(id)?.values() ?? [])].filter(entry => entry.server && entry.phase !== 'exited' && entry.child?.pid)
    .map(entry => ({id: entry.id, command: entry.name, startedAt: entry.startedAt, group: entry.child.pid}));
  /** Detailed live dev server entries for a chat, including buffered output and root. */
  const serverEntriesFor = id => [...(runs.get(id)?.values() ?? [])].filter(entry => entry.server && entry.phase !== 'exited')
    .map(entry => ({id: entry.id, command: entry.name, root: entry.root, startedAt: entry.startedAt, group: entry.child?.pid ?? null, running: entry.phase !== 'exited', exitCode: entry.exitCode, output: entry.output, outputLength: entry.outputLength}));
  /** Finds a live dev server by id or command, or returns the most recently started live server when neither is given. */
  const findServer = (id, {runId, command} = {}) => {
    const live = [...(runs.get(id)?.values() ?? [])].filter(entry => entry.server && entry.phase !== 'exited');
    if (runId) return live.find(entry => entry.id === runId) ?? null;
    if (command) return live.find(entry => entry.name === command) ?? null;
    return live.at(-1) ?? null;
  };
  /** A chat's runs stop, and this waits until each has ended and its whole group is gone (its folder is about to go). */
  const stopChat = id => Promise.all([...(runs.get(id)?.values() ?? [])].map(stopRun));
  const isRunning = id => [...(runs.get(id)?.values() ?? [])].some(entry => entry.phase !== 'exited');
  return {scriptsOf, runsFor, runOutput, serversFor, serverEntriesFor, findServer, isRunning, startRun, runScript, stopScript, clearScript, runningIn, forget, stopById, stopRunById, stopChat, stopAll,
    /** Resolves once what an earlier daemon left is ended, with how many processes that was. */
    ready: () => ready};
}
