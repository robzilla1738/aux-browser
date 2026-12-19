import {watch as fsWatch} from 'node:fs';
import path from 'node:path';
import type {ManagedProducers} from '../lifecycle/producers.ts';
import {
  isPositiveEventId, maxEventId, nativeWatchFs, relativePosixPath,
  type FsWatcherHandle, type WatchCursor, type WatchFs,
} from '../open-apps.ts';
import {isDeviceLocal} from './agent-files.ts';
import {projectFiles, PROJECT_FILE_NAMES, type ProjectWorkspace} from './project-files.ts';

export const POLL_MS = 60_000;

/** Whether a path in the task folder (`/`-separated) is one agent sync carries. */
export function isWatchedAgentFile(file: string): boolean {
  const parts = file.split('/');
  if (parts.some(part => !part || part.startsWith('.') || part.endsWith('~') || part.endsWith('.swp') || part.endsWith('.tmp'))) return false;
  if (file === 'AGENTS.md' || file === 'SOUL.md') return true;
  if (parts[0] === 'skills' && parts[1] === 'user') return parts.length > 2;
  if (parts[0] === 'agents' || parts[0] === 'commands') return parts.length > 1 && file.endsWith('.md');
  if (parts[0] === 'memory') return file.endsWith('.md') && !isDeviceLocal(file);
  return parts[0] === 'projects' && parts.length === 3 && (parts[2] === 'AGENTS.md' || parts[2] === 'MEMORY.md');
}

export interface AgentWatchCheckpoint {
  read(accountId: number): WatchCursor | undefined;
  write(accountId: number, cursor: WatchCursor): void;
}

export interface AgentTriggerDeps {
  producers: Pick<ManagedProducers, 'subscribe' | 'timer'> & Partial<Pick<ManagedProducers, 'closing'>>;
  /** The accounts there are, and whether each has sync on now. */
  accounts(): number[];
  enabled(accountId: number): boolean;
  taskRoot(accountId: number): string;
  projectWorkspaces?(accountId: number): readonly ProjectWorkspace[];
  /** A pass after a change (debounced by the caller); `0` for the poll's. */
  schedule(accountId: number, ms?: number): void;
  /** The account's records pushed and pulled (routines), each minute; its failures are the caller's to report. */
  records?(accountId: number): Promise<unknown>;
  watch?: typeof fsWatch;
  watchFs?: WatchFs | undefined;
  checkpoint?: AgentWatchCheckpoint | undefined;
  pollMs?: number;
  warn?(message: string, fields?: Record<string, unknown>): void;
}

export function startAgentTriggers({
  producers, accounts, enabled, taskRoot, projectWorkspaces, schedule, records,
  watch = fsWatch, watchFs = watch === fsWatch ? nativeWatchFs() : undefined, checkpoint, pollMs = POLL_MS, warn,
}: AgentTriggerDeps) {
  const useWatchFs = typeof watchFs === 'function' ? watchFs : undefined;
  const watched = new Set<number>();
  type ProjectWatch = {watcher: {close(): void}; binding: string};
  const projectWatches = new Map<number, Map<string, ProjectWatch>>();
  const accountCursors = new Map<number, {handle: FsWatcherHandle | undefined; seen: WatchCursor | undefined; saved: WatchCursor | undefined}>();
  const refreshProjects = (accountId: number) => {
    if (!projectWorkspaces || producers.closing) return;
    const owned = enabled(accountId) ? projectFiles(projectWorkspaces(accountId), taskRoot(accountId)) : [];
    const folders = new Map(Array.from(owned, ([, file]) => [path.dirname(file.path), file.binding]));
    const active = projectWatches.get(accountId) ?? new Map<string, ProjectWatch>();
    for (const [folder, {watcher, binding}] of active) if (folders.get(folder) !== binding) {
      active.delete(folder);
      watcher.close();
    }
    for (const [folder, binding] of folders) if (!active.has(folder)) {
      try {
        if (useWatchFs) {
          let watcher: {close(): void};
          const handle = useWatchFs([folder], {latencyMs: 100, fileEvents: true, watchRoot: true, persistent: false}, batch => {
            if (active.get(folder)?.watcher !== watcher || !enabled(accountId)) return;
            const root = handle.paths[0] ?? folder;
            const hit = batch.mustRescan || batch.events.some(ev => {
              if (ev.mustScanSubDirs || ev.rootChanged) return true;
              const rel = relativePosixPath(root, ev.path);
              return rel !== undefined && !rel.includes('/') && PROJECT_FILE_NAMES.some(name => name === rel);
            });
            if (hit) schedule(accountId);
          });
          watcher = {close: () => handle.stop()};
          active.set(folder, {watcher, binding});
        } else {
          const watcher = watch(folder, {persistent: false}, (_event, file) => {
            if (active.get(folder)?.watcher === watcher && enabled(accountId) && (!file || PROJECT_FILE_NAMES.some(name => name === String(file)))) schedule(accountId);
          });
          watcher.on('error', () => {
            if (active.get(folder)?.watcher === watcher) active.delete(folder);
            watcher.close();
          });
          active.set(folder, {watcher, binding});
        }
      } catch {
        // A disconnected workspace is retried on the next pass.
      }
    }
    if (active.size) projectWatches.set(accountId, active);
    else projectWatches.delete(accountId);
  };
  producers.subscribe(() => () => {
    for (const active of projectWatches.values()) {
      for (const {watcher} of active.values()) watcher.close();
      active.clear();
    }
    projectWatches.clear();
  }, () => {});
  const follow = (accountId: number) => {
    if (watched.has(accountId)) return;
    watched.add(accountId);
    if (useWatchFs) {
      producers.subscribe<{file?: string; rescan?: true}>(listener => {
        const root = taskRoot(accountId);
        const saved = checkpoint?.read(accountId);
        let handle: FsWatcherHandle | undefined, stopped = false;
        const state: {handle: FsWatcherHandle | undefined; seen: WatchCursor | undefined; saved: WatchCursor | undefined} = {handle: undefined, seen: undefined, saved};
        try {
          handle = useWatchFs([root], {
            ...saved ? {sinceWhen: saved.eventId, ...saved.deviceUuid ? {expectedDeviceUuid: saved.deviceUuid} : {}} : {},
            latencyMs: 100, fileEvents: true, watchRoot: true, persistent: false,
          }, batch => {
            if (stopped) return;
            if (isPositiveEventId(batch.lastEventId)) {
              const nextId = maxEventId(state.seen?.eventId, batch.lastEventId) ?? batch.lastEventId;
              state.seen = {eventId: nextId, deviceUuid: batch.deviceUuid ?? handle?.deviceUuid ?? null};
            }
            if (batch.mustRescan) {
              listener({rescan: true});
              return;
            }
            const canonicalRoot = handle?.paths?.[0] ?? root;
            for (const ev of batch.events) {
              if (ev.mustScanSubDirs || ev.rootChanged) {
                listener({rescan: true});
                return;
              }
              const rel = relativePosixPath(canonicalRoot, ev.path);
              if (rel && isWatchedAgentFile(rel)) listener({file: rel});
            }
          });
        } catch (error) {
          warn?.('[AgentSync] The agent files are not watched; the minute poll still passes', {accountId, error: (error as Error).message});
          return () => {};
        }
        state.handle = handle;
        const initialId = handle.currentEventId();
        if (isPositiveEventId(initialId)) {
          state.seen = {eventId: maxEventId(state.seen?.eventId, initialId) ?? initialId, deviceUuid: handle.deviceUuid};
        }
        accountCursors.set(accountId, state);
        if (handle.deviceUuidMismatch) schedule(accountId, 0);
        // Dedicated watchFs.stop() tears down asynchronously on its private queue without blocking shutdown.
        const activeHandle = handle;
        return () => {
          stopped = true;
          if (accountCursors.get(accountId) === state) accountCursors.delete(accountId);
          activeHandle.stop();
        };
      }, event => {
        if (event.rescan) schedule(accountId, 0);
        else if (event.file && isWatchedAgentFile(event.file)) schedule(accountId);
      });
      return;
    }
    producers.subscribe<string>(listener => {
      let watcher: ReturnType<typeof fsWatch>, stopped = false;
      try {
        watcher = watch(taskRoot(accountId), {recursive: true}, (_event, file) => {
          if (file && !stopped) listener(String(file).split(path.sep).join('/'));
        });
      } catch (error) {
        // No folder yet, or the system refused: the poll still passes every minute.
        warn?.('[AgentSync] The agent files are not watched; the minute poll still passes', {accountId, error: (error as Error).message});
        return () => {};
      }
      watcher.on('error', () => {});
      return () => {
        stopped = true;
        watcher.unref?.();
      };
    }, file => {
      if (isWatchedAgentFile(file)) schedule(accountId);
    });
  };
  const snapshotCheckpoint = (accountId: number): WatchCursor | undefined => {
    const state = accountCursors.get(accountId);
    return state?.seen ? {...state.seen} : undefined;
  };
  const commitCheckpoint = (accountId: number, cursor: WatchCursor | undefined) => {
    if (!checkpoint || !cursor || !isPositiveEventId(cursor.eventId)) return;
    const state = accountCursors.get(accountId);
    if (!state) return;
    if (state.saved && state.saved.deviceUuid === cursor.deviceUuid && BigInt(cursor.eventId) <= BigInt(state.saved.eventId)) return;
    checkpoint.write(accountId, cursor);
    state.saved = {...cursor};
  };
  const sweep = () => {
    for (const accountId of accounts()) {
      refreshProjects(accountId);
      if (!enabled(accountId)) continue;
      follow(accountId);
      schedule(accountId, 0);
      void records?.(accountId);
    }
  };
  for (const accountId of accounts()) if (enabled(accountId)) {
    follow(accountId);
    refreshProjects(accountId);
  }
  producers.timer(sweep, pollMs, true);
  return {watched: () => [...watched], refreshProjects, snapshotCheckpoint, commitCheckpoint};
}
