/* See THIRD_PARTY.md for applicable source credits. */
import {AsyncLocalStorage} from 'node:async_hooks';
import {spawn} from 'node:child_process';

const live = new Set();
const DRAIN_MS = 1000, GONE_MS = 2000, POLL_MS = 25;
// What terminate() gives a group between SIGTERM and SIGKILL. A test whose stand-in ignores SIGTERM shortens it, so the
// suite doesn't sit out the 2 s a real CLI's descendants get; killGrace returns the grace it replaces.
let killGraceMs = 2000;
export const killGrace = ms => { const was = killGraceMs; killGraceMs = ms; return was; };
/** A line longer than this is dropped, not buffered: a CLI can't exhaust the daemon's memory. */
export const MAX_LINE = 16 << 20;
// Closed at Quit: a detection still in flight would otherwise go on to its next CLI.
let admitting = true;
export const admitChildren = open => { admitting = open; };

const exited = child => child.exitCode !== null || child.signalCode !== null;
/** Whether any process is left in the child's group. The group keeps its id while a member lives,
 * so this never reaches an unrelated process. */
export function groupAlive(child) {
  if (!child?.pid) return false;
  try { process.kill(-child.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
function signalGroup(child, signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch { if (!exited(child)) try { child.kill(signal); } catch {} }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const leaderExit = child => exited(child) ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve));
async function untilGone(child, ms) {
  for (const deadline = Date.now() + ms; groupAlive(child) && Date.now() < deadline;) await sleep(POLL_MS);
  return !groupAlive(child);
}

const ending = new WeakMap();
/** SIGTERM the group, give it the grace period, then SIGKILL whatever is left of it, the leader
 * gone or not. Resolves once the group is empty (or KILL could not empty it in GONE_MS). */
export function terminate(child, graceMs = killGraceMs) {
  if (!child?.pid || (exited(child) && !groupAlive(child))) { live.delete(child); return Promise.resolve(); }
  if (ending.has(child)) return ending.get(child);
  const done = (async () => {
    const deadline = Date.now() + graceMs;
    signalGroup(child, 'SIGTERM');
    await Promise.race([leaderExit(child), sleep(graceMs)]);
    if (!await untilGone(child, Math.max(0, deadline - Date.now()))) {
      signalGroup(child, 'SIGKILL');
      await untilGone(child, GONE_MS);
    }
    await leaderExit(child);
    live.delete(child);
  })();
  ending.set(child, done);
  return done;
}

/** Stop every provider child (daemon Quit). */
export const terminateAll = graceMs => Promise.all([...live].map(child => terminate(child, graceMs)));
export const liveChildren = () => [...live].map(child => child.pid);

let exitHook = false;
/** Last-resort cleanup if the daemon exits without awaiting terminateAll(). */
export function installExitCleanup() {
  if (exitHook) return;
  exitHook = true;
  process.once('exit', () => { for (const child of live) signalGroup(child, 'SIGKILL'); });
}

export const WATCHDOG = 'trap : TERM INT HUP; (read _ <&3; kill -KILL 0) & watch=$!; '
  + '"$@" 3<&-; code=$?; kill "$watch" 2>/dev/null; exit "$code"';

/** The watchdog's $0 for a program the person gave full access (AuxNativeExecProviderPolicy.h): inside Aux the native
 * launcher starts it with no sandbox profile, so it can use its own; `aux-cli` keeps the launcher's profile. */
export const UNCONFINED = 'aux-cli-unconfined';

// ── SSH Projects: begin ──
// A turn whose chat works on an SSH host (drivers.mjs `onHost`) starts every program it launches there: `wrap` turns
// the program into the host's ssh client, `input` goes in first on its stdin (what the host needs before the program
// starts), and `started` hears the client. Set for the turn's async work only, so nothing else Aux runs goes there.
const hostTurns = new AsyncLocalStorage();
/** Runs `work` with every launch in it going to `host` ({wrap(file, args, options), started?(child, wrapped)}). */
export const onHostTurn = (host, work) => hostTurns.run(host, work);
// ── SSH Projects: end ──

/** Starts `file` under the watchdog. `unconfined`: a Full access chat command or CLI turn, or a command the person let run
 * outside the chat's sandbox (the native launcher adds no profile; outside Aux nothing differs). */
export function launch(file, args, options = {}) {
  if (!admitting) throw Error('Aux is shutting down.');
  const host = hostTurns.getStore(), wrapped = host?.wrap(file, args, options);
  const {cwd, env, stdin = 'ignore', unconfined = false} = wrapped ?? options;
  const child = spawn('/bin/sh', ['-c', WATCHDOG, unconfined ? UNCONFINED : 'aux-cli', ...wrapped ? [wrapped.file, ...wrapped.args] : [file, ...args]],
    {cwd, env, detached: true, stdio: [stdin, 'pipe', 'pipe', 'pipe']});
  if (wrapped) host.started?.(child, wrapped);
  live.add(child);
  // An exited leader stays tracked while anything is left in its group (a member that just died
  // counts until it is reaped); terminate() or Quit empties a group that stays.
  child.once('exit', () => {
    if (!groupAlive(child)) { live.delete(child); return; }
    untilGone(child, GONE_MS).then(gone => { if (gone && !ending.has(child)) live.delete(child); });
  });
  child.once('error', () => live.delete(child));
  return child;
}

/** The child has ended: its exit status is known and its output has ended, or a second has passed
 * since it exited while a descendant still holds the pipes (which are then closed, so nothing waits
 * on them). Resolves {exitCode, signal}; a spawn error resolves exitCode -1 with `error`. */
export function settled(child, drainMs = DRAIN_MS) {
  const streams = [child.stdout, child.stderr].filter(Boolean);
  const ended = Promise.all(streams.map(stream => stream.readableEnded || stream.destroyed ? null : new Promise(resolve => { stream.once('close', resolve); stream.once('end', resolve); })));
  return new Promise(resolve => {
    child.once('error', error => resolve({exitCode: -1, signal: null, error}));
    const status = () => ({exitCode: child.exitCode ?? (child.signalCode ? 128 : -1), signal: child.signalCode ?? null});
    leaderExit(child).then(() => Promise.race([ended, sleep(drainMs)])).then(() => {
      for (const stream of streams) if (!stream.destroyed) stream.destroy();
      resolve(status());
    });
  });
}

/** Run a short command to completion (version and status probes). Never throws. */
export function capture(file, args, {cwd, env, input, timeoutMs = 10000, maxBytes = 256 * 1024} = {}) {
  return new Promise(resolve => {
    let child;
    try { child = launch(file, args, {cwd, env, stdin: input === undefined ? 'ignore' : 'pipe'}); } catch (error) { resolve({exitCode: -1, stdout: '', stderr: '', error}); return; }
    let inputError;
    if (child.stdin) {
      child.stdin.on('error', error => { inputError = error; });
      child.stdin.end(input);
    }
    const out = [], err = [];
    let size = 0, timedOut = false;
    const collect = sink => chunk => { if ((size += chunk.length) <= maxBytes) sink.push(chunk); };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    const timer = setTimeout(() => { timedOut = true; terminate(child, 500); }, timeoutMs);
    settled(child).then(async ({exitCode, error}) => {
      clearTimeout(timer);
      // Whatever the probe left running in its group goes with it.
      await terminate(child, 500);
      resolve({exitCode, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, ...(error || inputError ? {error: error ?? inputError} : {})});
    });
  });
}

/** Async iterator over newline-delimited lines of a stream. A line longer than `maxLine` is
 * skipped through its newline and reported to `onOversize`. */
export async function* lines(stream, {maxLine = MAX_LINE, onOversize} = {}) {
  let buffer = '', skipping = false;
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    // Only the new chunk can hold the next newline; rescanning the buffer made long lines quadratic.
    let start = 0, index = buffer.length;
    buffer += chunk;
    while ((index = buffer.indexOf('\n', index)) >= 0) {
      const line = buffer.slice(start, index).replace(/\r$/, '');
      start = ++index;
      if (skipping) { skipping = false; continue; }
      if (line.length > maxLine) { onOversize?.(); continue; }
      if (line.trim()) yield line;
    }
    buffer = buffer.slice(start);
    if (buffer.length > maxLine) {
      if (!skipping) onOversize?.();
      skipping = true;
      buffer = '';
    }
  }
  if (buffer.trim() && !skipping && buffer.length <= maxLine) yield buffer;
}
