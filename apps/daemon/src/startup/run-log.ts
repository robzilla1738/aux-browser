// One small log per launch (`~/Library/Logs/Aux/daemon-runs/<start>-<pid>.log`), so a slow quit can be put down to a stage:
// the ready timings, then every shutdown stage with the time since the shutdown began. The native host's own start-up log
// is rewritten on each launch, and the daemon's log can't take lines once the write boundary has closed, so neither can
// say afterwards what a quit waited on. The last 32 runs are kept. Written where the start-up log is (src/startup/log.ts),
// outside Aux's state roots, and only inside Aux or a harness that names its folder. Loaded after ready.
import {closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync} from 'node:fs';
import path from 'node:path';
import {startupLogFolder} from './log.ts';

export const KEPT_RUNS = 32;
const RUN = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-\d+\.log$/;

// Fixed event names only. No URLs, accounts, request bodies, keys or errors.
export type RunEvent = 'quiet' | 'memory.begin' | 'memory.end' | 'namespaces.ready' |
  'refresh.begin' | 'refresh.request' | 'refresh.proof' | 'refresh.reply' | 'refresh.error' |
  'session.saving' | 'session.saved' | 'session.pending' | 'session.refused';
export type RunLog = ((line: string) => void) & {close(): void; progress(event: RunEvent): void};

/** Opens this launch's log (the oldest beyond the retention window go) and writes the ready line; undefined outside Aux.
 * Keeps one open append descriptor for the launch so shutdown stage lines write synchronously with a single `writeSync`
 * (crash-safe and immediately readable, without 60x open/close overhead). */
export function openRunLog(ready: {listeningMs: number; readyMs: number}, now = () => new Date()): RunLog | undefined {
  const folder = startupLogFolder();
  if (!folder) return undefined;
  const dir = path.join(folder, 'daemon-runs'), file = path.join(dir, `${now().toISOString().replace(/[:.]/g, '-')}-${process.pid}.log`);
  let began: number | undefined, fd: number | undefined;
  const ensureFd = () => fd ??= openSync(file, 'a', 0o600);
  const close = () => {
    if (fd === undefined) return;
    const handle = fd;
    fd = undefined;
    try { closeSync(handle); } catch {}
  };
  const write = (text: string) => {
    const line = `${now().toISOString()} ${text}\n`;
    try {
      writeSync(ensureFd(), line);
    } catch {
      close();
      try {
        writeSync(ensureFd(), line);
      } catch {
        close();
      }
    }
  };
  try {
    mkdirSync(dir, {recursive: true, mode: 0o700});
    const runs = readdirSync(dir).filter(name => RUN.test(name)).sort();
    for (const name of runs.slice(0, Math.max(0, runs.length - (KEPT_RUNS - 1)))) rmSync(path.join(dir, name), {force: true});
    ensureFd();
  } catch {
    close();
    return undefined;
  }
  write(`ready pid=${process.pid} listeningMs=${ready.listeningMs} readyMs=${ready.readyMs}`);
  /** A shutdown stage line, with the milliseconds since the first one. */
  let progressLines = 0;
  const stage: RunLog = Object.assign((line: string) => {
    const at = performance.now();
    began ??= at;
    write(`+${Math.round(at - began)}ms ${line}`);
    if (line === 'daemon.exit' || line === 'budget.exhausted') close();
  }, {close, progress(event: RunEvent) {
    if (began === undefined && progressLines < 512) {
      progressLines++;
      write(`progress ${event} uptimeMs=${Math.round(performance.now())}`);
    }
  }});
  return stage;
}
