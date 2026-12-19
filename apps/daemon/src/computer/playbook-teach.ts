// Live "Teach" recorder session manager (browser tabs + Mac apps) that records real user actions
// into the exact same parameterized CompiledPlaybook format as chat compilation.
import {randomUUID} from 'node:crypto';
import type {Daemon} from '../daemon.ts';
import {parameterizeSteps} from './playbook-compiler.ts';
import {
  computerPlaybooks,
  inferPlaybookKind,
  summarizePlaybookTarget,
  type CompiledPlaybook,
  type CompiledStep,
  type MacStep,
} from './playbooks.ts';

export interface TeachStatus {
  active: boolean;
  sessionId?: string | undefined;
  startedAt?: number | undefined;
  space?: string | undefined;
  stepCount: number;
  steps: CompiledStep[];
}

interface ActiveTeachSession {
  sessionId: string;
  space: string;
  startedAt: number;
  steps: CompiledStep[];
  stopMacWatch?: (() => void) | undefined;
}

export interface MacPollAdapter {
  snapshotFrontmost(): Promise<{
    bundleId: string;
    app?: string | undefined;
    windowTitle?: string | undefined;
    elements: Array<{id?: string; role?: string; title?: string; description?: string; value?: string; identifier?: string; focused?: boolean; secure?: boolean}>;
  } | null>;
}

function sameBrowserTarget(a: CompiledStep, b: CompiledStep): boolean {
  if (a.domain !== 'browser' || b.domain !== 'browser') return false;
  if (a.action !== b.action || a.url !== b.url) return false;
  return a.target?.role === b.target?.role && a.target?.name === b.target?.name && a.target?.within?.text === b.target?.within?.text;
}

function sameMacTarget(a: CompiledStep, b: CompiledStep): boolean {
  if (a.domain !== 'mac' || b.domain !== 'mac') return false;
  if (a.action !== b.action || a.bundleId !== b.bundleId) return false;
  if (a.elementId && b.elementId) return a.elementId === b.elementId;
  return a.name === b.name && a.role === b.role;
}

/** Merges consecutive typing/value edits on the same control into one clean step and skips redundant navigations. */
export function appendRecordedStep(steps: CompiledStep[], next: CompiledStep): CompiledStep[] {
  const previous = steps.at(-1);
  if (previous) {
    if (previous.domain === 'browser' && next.domain === 'browser') {
      if ((previous.action === 'open' || previous.action === 'navigate') && (next.action === 'open' || next.action === 'navigate') && previous.url === next.url) {
        return steps;
      }
      if (previous.action === 'type' && next.action === 'type' && sameBrowserTarget(previous, next)) {
        steps[steps.length - 1] = {...previous, text: next.text, intent: next.intent};
        return steps;
      }
    }
    if (previous.domain === 'mac' && next.domain === 'mac') {
      if ((previous.action === 'setValue' || previous.action === 'replaceText') && next.action === previous.action && sameMacTarget(previous, next)) {
        steps[steps.length - 1] = {...previous, value: next.value, text: next.text, intent: next.intent};
        return steps;
      }
      if (previous.action === 'open' && next.action === 'open' && previous.bundleId === next.bundleId) {
        return steps;
      }
    }
  }
  steps.push(structuredClone(next));
  return steps;
}

export function createTeachManager(deps: {
  store: (accountId: number) => ReturnType<typeof computerPlaybooks>;
  emitChanged: (accountId: number, status: TeachStatus) => void;
  macPoller?: ((accountId: number) => MacPollAdapter | null) | undefined;
  pollIntervalMs?: number | undefined;
}) {
  const sessions = new Map<number, ActiveTeachSession>();

  const statusOf = (session: ActiveTeachSession | undefined): TeachStatus =>
    session
      ? {active: true, sessionId: session.sessionId, startedAt: session.startedAt, space: session.space, stepCount: session.steps.length, steps: structuredClone(session.steps)}
      : {active: false, stepCount: 0, steps: []};

  function startMacWatcher(accountId: number, session: ActiveTeachSession) {
    const poller = deps.macPoller?.(accountId);
    if (!poller) return;
    let lastBundleId: string | undefined;
    const lastValues = new Map<string, string>();
    let stopped = false;
    let busy = false;
    const timer = setInterval(async () => {
      if (stopped || busy || sessions.get(accountId) !== session) return;
      busy = true;
      try {
        const snap = await poller.snapshotFrontmost();
        if (!snap || stopped || sessions.get(accountId) !== session) return;
        // Skip Aux's own browser bundle so browser events come strictly from the tab recorder.
        if (snap.bundleId.startsWith('dev.aux.')) return;
        let mutated = false;
        if (snap.bundleId !== lastBundleId) {
          lastBundleId = snap.bundleId;
          const openStep: MacStep = {
            domain: 'mac',
            action: 'open',
            bundleId: snap.bundleId,
            ...(snap.app ? {app: snap.app} : {}),
            ...(snap.windowTitle ? {windowTitle: snap.windowTitle} : {}),
            intent: `Open ${snap.app || snap.bundleId}`,
          };
          appendRecordedStep(session.steps, openStep);
          mutated = true;
        }
        for (const el of snap.elements) {
          if (el.secure) continue;
          const key = `${snap.bundleId}:${el.id ?? el.identifier ?? el.title ?? ''}`;
          if (!key.endsWith(':') && typeof el.value === 'string') {
            const prior = lastValues.get(key);
            lastValues.set(key, el.value);
            if (prior !== undefined && prior !== el.value && el.value.trim()) {
              const label = el.title || el.description || el.identifier || el.role || 'field';
              const step: MacStep = {
                domain: 'mac',
                action: 'setValue',
                bundleId: snap.bundleId,
                ...(snap.app ? {app: snap.app} : {}),
                ...(el.id && /^u\d+$/.test(el.id) ? {elementId: el.id} : {}),
                ...(el.title || el.description ? {name: el.title || el.description} : {}),
                ...(el.role ? {role: el.role} : {}),
                ...(el.identifier ? {identifier: el.identifier} : {}),
                value: el.value,
                intent: `Set "${label}" in ${snap.app || snap.bundleId}`,
              };
              appendRecordedStep(session.steps, step);
              mutated = true;
            }
          }
        }
        if (mutated) deps.emitChanged(accountId, statusOf(session));
      } catch {
        // Non-fatal while polling Mac app state.
      } finally {
        busy = false;
      }
    }, deps.pollIntervalMs ?? 750);
    timer.unref?.();
    session.stopMacWatch = () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  return {
    status(accountId: number): TeachStatus {
      return statusOf(sessions.get(accountId));
    },

    start(accountId: number, space = 'home'): TeachStatus {
      const existing = sessions.get(accountId);
      existing?.stopMacWatch?.();
      const session: ActiveTeachSession = {
        sessionId: randomUUID(),
        space: space.trim() || 'home',
        startedAt: Date.now(),
        steps: [],
      };
      sessions.set(accountId, session);
      startMacWatcher(accountId, session);
      const current = statusOf(session);
      deps.emitChanged(accountId, current);
      return current;
    },

    record(accountId: number, step: CompiledStep): {active: boolean; sessionId?: string | undefined; stepCount: number} {
      const session = sessions.get(accountId);
      if (!session) return {active: false, stepCount: 0};
      appendRecordedStep(session.steps, step);
      const current = statusOf(session);
      deps.emitChanged(accountId, current);
      return {active: true, sessionId: session.sessionId, stepCount: session.steps.length};
    },

    async stop(
      accountId: number,
      options: {name?: string | undefined; description?: string | undefined} = {},
    ): Promise<{saved: boolean; playbook?: CompiledPlaybook | undefined}> {
      const session = sessions.get(accountId);
      if (!session) return {saved: false};
      session.stopMacWatch?.();
      sessions.delete(accountId);
      deps.emitChanged(accountId, statusOf(undefined));
      if (!session.steps.length) return {saved: false};
      const {steps, params} = parameterizeSteps(session.steps);
      const target = summarizePlaybookTarget(steps);
      const name = options.name?.trim() || `Taught: ${target}`;
      const description = options.description?.trim() || `${steps.length} recorded ${steps.length === 1 ? 'step' : 'steps'} on ${target}`;
      const playbook = await deps.store(accountId).save({
        name,
        description,
        kind: inferPlaybookKind(steps),
        space: session.space,
        target,
        params,
        steps,
        source: {type: 'teach', compiledAt: Date.now()},
      });
      return {saved: true, playbook};
    },

    cancel(accountId: number): {cancelled: boolean} {
      const session = sessions.get(accountId);
      if (!session) return {cancelled: false};
      session.stopMacWatch?.();
      sessions.delete(accountId);
      deps.emitChanged(accountId, statusOf(undefined));
      return {cancelled: true};
    },

    closeAll() {
      for (const session of sessions.values()) session.stopMacWatch?.();
      sessions.clear();
    },
  };
}

const managers = new WeakMap<Daemon, ReturnType<typeof createTeachManager>>();

/** Daemon-scoped Teach recorder manager (one per daemon). */
export function teachManager(daemon: Daemon) {
  let manager = managers.get(daemon);
  if (!manager) {
    manager = createTeachManager({
      store: accountId => computerPlaybooks(daemon, accountId),
      emitChanged: (accountId, status) => {
        void daemon.bus.emit('playbooks:teach-changed' as never, {accountId, ...status} as never).catch(() => {});
      },
      macPoller: accountId => {
        if (process.platform !== 'darwin') return null;
        return {
          async snapshotFrontmost() {
            const [{computerUseFactory}, {macClient}, modules] = await Promise.all([
              import('./bridge.ts'),
              import('./index.ts'),
              import('../aux-modules.ts'),
            ]);
            if (computerUseFactory() === null) return null;
            const client = macClient(daemon, accountId, modules) as {
              request(command: string, fields: Record<string, unknown>): Promise<Record<string, unknown>>;
            };
            const list = await client.request('act.windows', {}).catch(() => null);
            const windows = Array.isArray(list?.windows) ? list.windows as {windowId: number; pid: number; bundleId?: string; app?: string; title?: string; active?: boolean}[] : [];
            const front = windows.find(win => win.active) ?? windows[0];
            if (!front?.bundleId || front.bundleId.startsWith('dev.aux.')) return null;
            const snap = await client.request('act.snapshot', {bundleId: front.bundleId, windowId: front.windowId, pid: front.pid, values: 'hash'}).catch(() => null);
            const elements = Array.isArray(snap?.elements) ? snap.elements as {id?: string; role?: string; title?: string; description?: string; value?: string; identifier?: string; focused?: boolean; secure?: boolean}[] : [];
            return {bundleId: front.bundleId, app: front.app, windowTitle: front.title, elements};
          },
        };
      },
    });
    daemon.onStop('computer-use', () => manager!.closeAll());
    managers.set(daemon, manager);
  }
  return manager;
}
