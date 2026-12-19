import {accessSync, constants, existsSync, readFileSync, renameSync, rmSync} from 'node:fs';
import path from 'node:path';

export const RUNTIME_REQUIRED_FILES = Object.freeze(['bin/node', 'bin/npm', 'bin/npx', 'bin/python', 'bin/python3', 'bin/pip', 'bin/rg', 'bin/pdfinfo', 'bin/pdftoppm', 'bin/pdftotext']);
export const RUNTIME_MISSING = 'The agent runtime that ships with Aux is missing or damaged. Reinstall Aux to restore it.';

export type RuntimeJob = {state: 'idle' | 'running' | 'succeeded' | 'failed'; percent?: number; error?: string; status?: RuntimeStatus};
export type RuntimeStatus = {installed: boolean; version?: string; latestVersion?: string; updateAvailable?: boolean};

export function createAgentRuntime({runtimeDir, bundledVersion, write = work => work(), assertOwner = () => {}}: {runtimeDir: string; bundledVersion?: string; write?: <R>(work: () => R) => R; assertOwner?: () => void}) {
  let job: RuntimeJob = {state: 'idle'}, uses = 0, waiting: (() => void)[] = [];
  const version = () => {
    try {
      return readFileSync(path.join(runtimeDir, 'version.txt'), 'utf8').trim() || undefined;
    } catch {
      return undefined;
    }
  };
  /** The required files that are missing or not executable. */
  const missing = () => RUNTIME_REQUIRED_FILES.filter(file => {
    try {
      accessSync(path.join(runtimeDir, file), constants.X_OK);
      return false;
    } catch {
      return true;
    }
  });
  /** A replacement that was cut short leaves the old copy in `.backup`: put it back. */
  const recover = () => {
    const backup = `${runtimeDir}.backup`;
    if (!existsSync(backup)) return;
    write(() => {
      if (existsSync(runtimeDir) && !missing().length) rmSync(backup, {recursive: true, force: true});
      else {
        rmSync(runtimeDir, {recursive: true, force: true});
        renameSync(backup, runtimeDir);
      }
    });
  };
  const status = (): RuntimeStatus => {
    recover();
    const installed = !missing().length, found = installed ? version() : undefined, latest = bundledVersion ?? found;
    return {installed, ...found ? {version: found} : {}, ...latest ? {latestVersion: latest} : {}, updateAvailable: !!(installed && latest && found && latest !== found)};
  };
  return {
    status,
    job: () => job,
    /** Verifies the bundled runtime (`force` verifies again even after a success). */
    install({force = false}: {force?: boolean} = {}): RuntimeJob {
      if (job.state === 'running' || (job.state === 'succeeded' && !force)) return job;
      job = {state: 'running', percent: 0};
      const found = status();
      job = found.installed ? {state: 'succeeded', percent: 100, status: found} : {state: 'failed', error: RUNTIME_MISSING, status: found};
      return job;
    },
    /** Counts a use of the runtime; the returned function ends it. */
    acquireUse(): () => void {
      uses++;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        if (--uses === 0) for (const resolve of waiting.splice(0)) resolve();
      };
    },
    /** Runs `replace` once no use is in progress, keeping the old copy in `.backup` until it succeeds. */
    async replace(replace: () => Promise<void> | void): Promise<void> {
      assertOwner();
      if (uses > 0) await new Promise<void>(resolve => waiting.push(resolve));
      const backup = `${runtimeDir}.backup`;
      if (existsSync(runtimeDir)) write(() => renameSync(runtimeDir, backup));
      await replace();
      if (missing().length) throw new Error(RUNTIME_MISSING);
      write(() => rmSync(backup, {recursive: true, force: true}));
    },
  };
}
