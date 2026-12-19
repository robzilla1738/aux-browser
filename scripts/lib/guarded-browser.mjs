import {execFile, spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {constants, tmpdir} from 'node:os';
import path from 'node:path';

/** No browser outlives a run, which is minutes. */
const BROWSER_LIMIT_S = 20 * 60;
const live = new Map();

function end(pid) {
  const root = live.get(pid);
  if (root === undefined) return;
  live.delete(pid);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
  // A helper the kill has not reaped yet can still be writing its last file: try the removal again briefly.
  rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 50});
}
const endAll = () => [...live.keys()].forEach(end);

let isGuarded = false;
function guardExits() {
  if (isGuarded) return;
  isGuarded = true;
  // 'exit' also follows an uncaught error or rejection, so those need no handler of their own.
  process.on('exit', endAll);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => (endAll(), process.exit(128 + constants.signals[signal])));
  const check = 'ObjC.import("CoreGraphics"); const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))) || []; '
    + 'list.some(w => w.kCGWindowOwnerName === "SecurityAgent") ? "prompt" : "none"';
  setInterval(() => {
    if (!live.size) return;
    execFile('osascript', ['-l', 'JavaScript', '-e', check], {timeout: 5000}, (error, stdout) => {
      if (error || stdout.trim() !== 'prompt' || !live.size) return;
      endAll();
      console.error('A SecurityAgent prompt showed while a headless browser ran: every browser was ended (the prompt left unanswered) and the run stopped.');
      process.exit(3);
    });
  }, 500).unref();
}

/** Ends the browser's group and removes its folder once this process is gone or the limit passes, whichever is first. */
function watchdog(pid, root) {
  const script = `end=$(( $(date +%s) + ${BROWSER_LIMIT_S} )); while kill -0 ${process.pid} 2>/dev/null && kill -0 ${pid} 2>/dev/null && [ $(date +%s) -lt $end ]; do sleep 1; done; `
    + `kill -KILL -${pid} 2>/dev/null; rm -rf '${root.replace(/'/g, `'\\''`)}'`;
  spawn('/bin/sh', ['-c', script], {detached: true, stdio: 'ignore'}).unref();
}

/**
 * Starts `binary` with `args` and its own profile (`--user-data-dir`, which the caller does not pass), home, mock
 * Keychain and basic password store. Returns the child, its profile folder (DevToolsActivePort is written there) and
 * close(), which ends it at once; nothing it leaves survives this process.
 */
export function launchGuardedBrowser(binary, args, {prefix = 'aux-browser-', stdio = ['ignore', 'ignore', 'pipe']} = {}) {
  guardExits();
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  mkdirSync(home);
  const child = spawn(binary, [`--user-data-dir=${profile}`, '--use-mock-keychain', '--password-store=basic', ...args], {stdio, detached: true, env: {...process.env, HOME: home, CFFIXED_USER_HOME: home}});
  live.set(child.pid, root);
  watchdog(child.pid, root);
  child.once('exit', () => end(child.pid));
  return {child, profile, close: () => end(child.pid)};
}
