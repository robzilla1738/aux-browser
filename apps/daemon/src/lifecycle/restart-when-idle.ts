// Restart-When-Idle graceful drain controller for Sparkle / daemon updates.
// Lets active turns, subagents, and watched processes finish cleanly before restarting.
import type {Daemon} from '../daemon.ts';
import {backgroundPolicyOf} from './background-policy.ts';

export type DrainState = 'idle' | 'draining' | 'ready-to-restart';

export interface ActiveWorkCounts {
  activeTurns: number;
  activeSubagents: number;
  activeWatchedProcesses: number;
}

export interface DrainStatus extends ActiveWorkCounts {
  state: DrainState;
  totalActive: number;
  reason?: string;
  requestedBy?: string;
  requestedAt?: string;
  readyAt?: string;
}

export interface RestartWhenIdleOptions {
  inspectActive: () => ActiveWorkCounts;
  onDrainChanged?: (status: DrainStatus) => void;
  onReadyToRestart?: (status: DrainStatus) => void | Promise<void>;
  pollMs?: number;
  now?: () => number;
}

export interface RestartWhenIdleController {
  request(options?: {reason?: string; requestedBy?: string}): DrainStatus;
  cancel(): {cancelled: boolean; status: DrainStatus};
  status(): DrainStatus;
  acquireLease(kind: 'turn' | 'subagent' | 'watched-process', id: string): () => void;
  recheck(): DrainStatus;
  dispose(): void;
}

export function createRestartWhenIdle(options: RestartWhenIdleOptions): RestartWhenIdleController {
  const nowFn = options.now ?? (() => Date.now());
  const pollMs = options.pollMs ?? 1_500;
  let state: DrainState = 'idle';
  let reason: string | undefined;
  let requestedBy: string | undefined;
  let requestedAt: string | undefined;
  let readyAt: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const leases = {
    turn: new Set<string>(),
    subagent: new Set<string>(),
    'watched-process': new Set<string>(),
  };

  const counts = (): ActiveWorkCounts => {
    const observed = options.inspectActive();
    return {
      activeTurns: Math.max(0, observed.activeTurns) + leases.turn.size,
      activeSubagents: Math.max(0, observed.activeSubagents) + leases.subagent.size,
      activeWatchedProcesses: Math.max(0, observed.activeWatchedProcesses) + leases['watched-process'].size,
    };
  };

  const snapshot = (): DrainStatus => {
    const c = counts();
    return {
      state,
      ...c,
      totalActive: c.activeTurns + c.activeSubagents + c.activeWatchedProcesses,
      ...(reason ? {reason} : {}),
      ...(requestedBy ? {requestedBy} : {}),
      ...(requestedAt ? {requestedAt} : {}),
      ...(readyAt ? {readyAt} : {}),
    };
  };

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const checkReady = (): DrainStatus => {
    const current = snapshot();
    if (state === 'draining' && current.totalActive === 0) {
      state = 'ready-to-restart';
      readyAt = new Date(nowFn()).toISOString();
      stopTimer();
      const readyStatus = snapshot();
      options.onDrainChanged?.(readyStatus);
      void Promise.resolve(options.onReadyToRestart?.(readyStatus)).catch(() => undefined);
      return readyStatus;
    }
    return current;
  };

  return {
    request(req = {}) {
      if (state === 'idle') {
        state = 'draining';
        reason = req.reason || 'update';
        requestedBy = req.requestedBy || 'sparkle';
        requestedAt = new Date(nowFn()).toISOString();
        readyAt = undefined;
        options.onDrainChanged?.(snapshot());
        const checked = checkReady();
        if (state === 'draining' && !timer) {
          timer = setInterval(() => { checkReady(); }, pollMs);
          timer.unref?.();
        }
        return checked;
      }
      return checkReady();
    },
    cancel() {
      const wasDraining = state === 'draining';
      if (wasDraining) {
        state = 'idle';
        reason = undefined;
        requestedBy = undefined;
        requestedAt = undefined;
        readyAt = undefined;
        stopTimer();
        const st = snapshot();
        options.onDrainChanged?.(st);
        return {cancelled: true, status: st};
      }
      return {cancelled: false, status: snapshot()};
    },
    status() {
      return checkReady();
    },
    acquireLease(kind, id) {
      leases[kind].add(id);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        leases[kind].delete(id);
        if (state === 'draining') checkReady();
      };
    },
    recheck() {
      return checkReady();
    },
    dispose() {
      stopTimer();
    },
  };
}

const controllers = new WeakMap<Daemon, RestartWhenIdleController>();

export function restartWhenIdleOf(daemon: Daemon, inspectActive?: () => ActiveWorkCounts): RestartWhenIdleController {
  let controller = controllers.get(daemon);
  if (!controller) {
    const policy = backgroundPolicyOf(daemon);
    controller = createRestartWhenIdle({
      inspectActive: inspectActive ?? (() => ({activeTurns: 0, activeSubagents: 0, activeWatchedProcesses: 0})),
      onDrainChanged: st => {
        policy.setDraining(st.state === 'draining' || st.state === 'ready-to-restart');
        void daemon.bus.emit('milestone:custom', {
          accountId: 0,
          sessionId: null,
          kind: st.state === 'ready-to-restart' ? 'drain.ready' : st.state === 'draining' ? 'drain.requested' : 'drain.cancelled',
          summary: st.state === 'ready-to-restart'
            ? 'Daemon drained and ready to restart'
            : st.state === 'draining'
              ? `Restart-When-Idle draining (${st.totalActive} active)`
              : 'Restart-When-Idle cancelled',
          data: st,
        });
      },
      onReadyToRestart: () => {
        void daemon.shutdown('restart-when-idle').catch(() => undefined);
      },
    });
    const unsubscribe = daemon.bus.on('session:updated', () => {
      controller?.recheck();
    });
    daemon.onStop('background', () => {
      unsubscribe();
      controller?.dispose();
    });
    controllers.set(daemon, controller);
  }
  return controller;
}
