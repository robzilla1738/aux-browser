import {StringDecoder} from 'node:string_decoder';
import type {ComputerUseProcess} from './bridge.ts';
import lineSchema from './helper-lines.schema.json' with {type: 'json'};
import {fromRecorded} from '../schemas/bound.ts';

export const OBSERVER_LIMITS = Object.freeze({heartbeatMs: 10_000, healthMs: 35_000, stallMs: 300_000, invokeMs: 30_000, healthAnswerMs: 1000, idleExitMs: 300_000,
  menuDebounceMs: 1000, closeKillMs: 1000, closeGiveUpMs: 2000, restartMaxMs: 30_000});
export type ObserverState = 'stopped' | 'starting' | 'running' | 'backoff' | 'missing' | 'unsupported';
type Health = Record<string, unknown>;
type CaSettings = {enabled?: boolean; pausedUntil?: number | null; captureTypedText?: boolean; screenOcr?: boolean;
  rules?: {scope: string; behavior: string; bundleId?: string; urlDomain?: string}[]};

export interface ObserverDeps {
  available(): boolean;
  /** A new observer process for the account (the bridge, no role). */
  open(accountId: number): ComputerUseProcess;
  currentAccountId(): number;
  settings(accountId: number): {get(): CaSettings; setAsync(change: (value: CaSettings) => CaSettings): Promise<unknown>};
  /** The ledger's recent apps (`listContextAwarenessRecents`). */
  recents(accountId: number): {appName: string; bundleId: string; domains: string[]}[];
  /** Records a native event (`recordContextAwarenessEvent`); `shouldCommit` holds only while the account is current and capturing. */
  record(accountId: number, input: Record<string, unknown>, shouldCommit: () => boolean): Promise<unknown>;
  suppression(accountId: number, reason: string, at: number, count: number): void;
  clear(accountId: number, scope: 'last_ten_minutes' | 'last_hour' | 'last_day' | 'all'): Promise<unknown>;
  clearAppSession(accountId: number, bundleId: string): Promise<unknown>;
  attention(accountId: number, attention: {occurredAt: number; frontmostBundleId: string; inputAgeSeconds: number}): void;
  browserSignal(accountId: number, signal: Record<string, unknown>): void;
  /** The user browsed attended since `since` (the stall check). */
  attendedSince(accountId: number, since: number): boolean;
  openSettings(accountId: number): Promise<unknown>;
  logger: {warn(message: string, fields?: object): void; info?(message: string, fields?: object): void};
  now?(): number;
}

const SUPPRESSIONS: Readonly<Record<string, string>> = {'secure-input': 'secure-input', 'secure-target': 'secure-input', 'typed-text-disabled': 'typed-text-disabled',
  'excluded-application': 'blocked-app', 'excluded-domain': 'blocked-url', 'foreground-uncertain': 'unsupported-target'};
const SESSION_REASONS: Readonly<Record<string, string>> = {applicationChanged: 'app-activation', idle: 'idle', sleep: 'sleep', screensSleep: 'sleep', shutdown: 'shutdown'};
const PAUSES: Readonly<Record<string, number | 'midnight'>> = {thirty_minutes: 30 * 60_000, one_hour: 3_600_000, until_tomorrow: 'midnight'};
const validLine = fromRecorded(lineSchema);

/** A target as it is stored: never its plaintext value. */
const withoutValue = (target: Record<string, unknown> | undefined) => {
  if (!target) return {};
  const {value: _value, ...rest} = target;
  return rest;
};
export function eventInput(event: Record<string, unknown>): Record<string, unknown> {
  const payload = (event.payload ?? {}) as Record<string, unknown>, ax = event.ax as {mode?: string; text?: string} | undefined, kind = String(event.kind);
  const axMode = ax?.mode ? {axMode: ax.mode} : {};
  const base = {occurredAt: event.occurredAt, source: event.source, appName: event.appName, bundleId: event.bundleId, windowTitle: event.windowTitle ?? '', ...event.url ? {url: event.url} : {},
    target: withoutValue(event.target as Record<string, unknown> | undefined), kind};
  const content = (text: unknown) => typeof text === 'string' && text ? {content: text} : {};
  switch (kind) {
    case 'session.started': case 'session.ended': {
      const reason = typeof payload.reason === 'string' ? SESSION_REASONS[payload.reason] ?? 'policy' : undefined;
      return {...base, payload: {kind, ...reason ? {reason} : {}}};
    }
    case 'window.changed': return {...base, payload: {kind, ...typeof payload.reason === 'string' ? {reason: payload.reason} : {}, ...axMode}, ...content(ax?.text)};
    case 'mouse.click': return {...base, payload: {kind, ...payload.button ? {button: payload.button} : {}, ...Number(payload.clickCount) > 0 ? {clickCount: payload.clickCount} : {}, ...axMode}, ...content(ax?.text)};
    case 'mouse.context_menu': return {...base, payload: {kind, ...payload.button ? {button: payload.button} : {}, ...axMode}, ...content(ax?.text)};
    case 'mouse.drag': return {...base, payload: {kind, ...payload.button ? {button: payload.button} : {}, ...payload.origin ? {origin: withoutValue(payload.origin as Record<string, unknown>)} : {},
      ...payload.destination ? {destination: withoutValue(payload.destination as Record<string, unknown>)} : {}}, ...content(ax?.text)};
    case 'keyboard.shortcut': return {...base, payload: {kind, key: payload.keyEquivalent, modifiers: payload.modifiers ?? []}};
    case 'keyboard.text_input': {
      const text = typeof payload.value === 'string' ? payload.value : String(payload.text ?? '');
      return {...base, payload: {kind, characterCount: typeof payload.typedCharacters === 'number' ? payload.typedCharacters : String(payload.text ?? '').length, ...payload.submitted ? {submitted: true} : {draft: true}}, ...content(text)};
    }
    case 'keyboard.submit': return {...base, payload: {kind, key: 'return', ...payload.modifiers ? {modifiers: payload.modifiers} : {}, ...axMode}, ...content(ax?.text)};
    case 'selection.changed': {
      const selected = typeof payload.selectedText === 'string' ? payload.selectedText : '';
      return {...base, payload: {kind, ...selected ? {characterCount: selected.length} : {}, ...Array.isArray(payload.selectedItems) ? {itemCount: payload.selectedItems.length} : {},
        ...payload.selectedRange ? {selectedRange: payload.selectedRange} : {}}, ...content(selected)};
    }
    case 'screen.ocr': return {...base, payload: {kind, trigger: 'ax-blind', characterCount: String(payload.text ?? '').length, captureMs: Number(payload.captureMs ?? 0)}, ...content(payload.text)};
    default: return {...base, payload: {kind}};
  }
}

export function createObserverManager(deps: ObserverDeps) {
  const now = deps.now ?? Date.now;
  let child: ComputerUseProcess | undefined, accountId: number | undefined, state: ObserverState = 'stopped', health: Health = {}, restartAttempt = 0, nextRestartAt: number | null = null;
  let lastHealthAt = 0, lastCaptureAt = 0, sheetShowing = false, invokeId = 0, idleTimer: NodeJS.Timeout | undefined, restartTimer: NodeJS.Timeout | undefined, menuTimer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined, resumeTimer: NodeJS.Timeout | undefined;
  const pending = new Map<string, {resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout}>();
  const healthWaiters: ((health: Health) => void)[] = [];
  let messagesPermission: ((completed: boolean) => void) | undefined;

  const capturing = (id: number) => {
    const ca = deps.settings(id).get();
    return !!ca.enabled && id === deps.currentAccountId();
  };
  const paused = (id: number) => (deps.settings(id).get().pausedUntil ?? 0) > now();
  let statusMenu: string | undefined;
  const send = (line: Record<string, unknown>) => {
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify(line)}\n`);
    } catch {
      child.kill('SIGKILL');
    }
  };
  /** The capture policy from the account's settings and `do_not_observe` rules. */
  const policyLine = (id: number) => {
    const ca = deps.settings(id).get(), rules = (ca.rules ?? []).filter(rule => rule.behavior === 'do_not_observe');
    return {command: 'policy', excludedBundleIds: rules.filter(rule => rule.scope === 'app' && rule.bundleId).map(rule => rule.bundleId),
      excludedDomains: rules.filter(rule => rule.scope === 'url' && rule.urlDomain).map(rule => rule.urlDomain), captureTypedText: ca.captureTypedText === true, screenText: ca.screenOcr !== false};
  };
  const menuLine = (id: number) => {
    const policy = policyLine(id), apps = new Set(policy.excludedBundleIds), domains = policy.excludedDomains as string[];
    const excludedDomain = (domain: string) => domains.some(excluded => domain === excluded || domain.endsWith(`.${excluded}`));
    return {command: 'menu', recentApplications: deps.recents(id).map(app => ({name: app.appName, bundleId: app.bundleId, isExcluded: apps.has(app.bundleId),
      domains: app.domains.map(domain => ({domain, isExcluded: excludedDomain(domain)}))}))};
  };
  const sendMenuSoon = () => {
    clearTimeout(menuTimer);
    menuTimer = setTimeout(() => accountId !== undefined && send(menuLine(accountId)), OBSERVER_LIMITS.menuDebounceMs).unref();
  };
  const sendState = (id: number) => send({command: capturing(id) && !paused(id) ? 'resume' : 'pause'});
  const idleCheck = () => {
    clearTimeout(idleTimer);
    if (accountId === undefined || capturing(accountId) || pending.size) return;
    idleTimer = setTimeout(() => void stop(), OBSERVER_LIMITS.idleExitMs).unref();
  };

  function onLine(text: string) {
    let line: Record<string, unknown>;
    try {
      line = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return deps.logger.warn('Ignored invalid helper NDJSON', {line: text.slice(0, 200)});
    }
    if (!validLine.safeParse(line).success) return deps.logger.warn('Ignored invalid helper NDJSON', {type: line.type});
    const id = accountId!;
    switch (line.type) {
      case 'status-menu':
        statusMenu = String(line.items);
        return;
      case 'health': {
        const before = health;
        health = {...health, ...line};
        delete health.type;
        lastHealthAt = now();
        state = 'running';
        restartAttempt = 0;
        nextRestartAt = null;
        for (const waiter of healthWaiters.splice(0)) waiter(health);
        if (before.screenRecordingTrusted === false && line.screenRecordingTrusted === true && before.pid === line.pid) child?.kill('SIGTERM');
        if (sheetShowing && line.permissionSheetVisible !== true && (line.accessibilityTrusted === false || line.screenRecordingTrusted === false)) send({command: 'permissions', kind: 'observer'});
        sheetShowing = line.permissionSheetVisible === true;
        return;
      }
      case 'result': {
        const waiter = pending.get(String(line.id));
        if (!waiter) return deps.logger.warn('[ContextAwareness] Native helper result with no waiter', {id: line.id});
        pending.delete(String(line.id));
        clearTimeout(waiter.timer);
        if (line.ok) waiter.resolve(line.data);
        else waiter.reject(Object.assign(new Error(String((line.error as {message?: string})?.message ?? 'native helper command failed')), line.error as object));
        idleCheck();
        return;
      }
      case 'protocol-error': return deps.logger.warn('[ContextAwareness] Native helper protocol error', {message: line.message});
      case 'menu-action':
        if (line.action === 'messages-permissions') {
          messagesPermission?.(line.completed === true);
          messagesPermission = undefined;
          return;
        }
    }
    if (!capturing(id)) return;
    switch (line.type) {
      case 'suppression':
        for (const [reason, count] of Object.entries(line.counts as Record<string, number>)) deps.suppression(id, SUPPRESSIONS[reason] ?? 'policy', Number(line.bucketStartedAt), count);
        return;
      case 'browser-signal': return deps.browserSignal(id, line.signal as Record<string, unknown>);
      case 'attention': return deps.attention(id, line as never);
      case 'event':
        lastCaptureAt = now();
        void deps.record(id, eventInput(line.event as Record<string, unknown>), () => accountId === id && capturing(id))
          .catch(error => deps.logger.warn('[ContextAwareness] Native event not recorded', {error}));
        sendMenuSoon();
        return;
      case 'menu-action': return void menuAction(id, line).catch(error => deps.logger.warn('[ContextAwareness] Menu action failed', {action: line.action, error}));
    }
  }

  async function menuAction(id: number, line: Record<string, unknown>) {
    const ca = deps.settings(id);
    switch (line.action) {
      case 'pause': {
        const span = PAUSES[String(line.duration)] ?? PAUSES.thirty_minutes!, midnight = new Date(now());
        midnight.setHours(24, 0, 0, 0);
        return pause(id, span === 'midnight' ? midnight.getTime() : now() + span);
      }
      case 'resume': return resume(id);
      case 'clear':
        await deps.clear(id, (line.scope as never) ?? 'last_ten_minutes');
        return send(menuLine(id));
      case 'clear-app-session': return void await deps.clearAppSession(id, String(line.bundleId));
      case 'include-application': case 'exclude-application': case 'include-domain': case 'exclude-domain': {
        const app = String(line.action).endsWith('application'), value = String(app ? line.bundleId : line.domain), exclude = String(line.action).startsWith('exclude');
        await ca.setAsync(current => {
          const rules = (current.rules ?? []).filter(rule => !(rule.behavior === 'do_not_observe' && (app ? rule.scope === 'app' && rule.bundleId === value : rule.scope === 'url' && rule.urlDomain === value)));
          return {...current, rules: exclude ? [...rules, app ? {scope: 'app', bundleId: value, behavior: 'do_not_observe'} : {scope: 'url', urlDomain: value, behavior: 'do_not_observe'}] : rules};
        });
        send(policyLine(id));
        return send(menuLine(id));
      }
      case 'shutdown':
        await ca.setAsync(current => ({...current, enabled: false}));
        return reconcile();
      case 'show-settings': return void await deps.openSettings(id);
    }
  }

  /** Starts the observer for the current account (another account's is stopped first). */
  async function start(id: number) {
    if (id !== deps.currentAccountId()) return;
    if (accountId !== undefined && accountId !== id) await stop();
    if (child) return;
    if (!deps.available()) {
      state = 'unsupported';
      accountId = id;
      return;
    }
    clearTimeout(restartTimer);
    accountId = id;
    state = 'starting';
    let made: ComputerUseProcess;
    try {
      made = deps.open(id);
    } catch (error) {
      deps.logger.warn('[ContextAwareness] Native helper could not start', {error});
      return scheduleRestart();
    }
    child = made;
    lastHealthAt = now();
    lastCaptureAt = now();
    const output = new StringDecoder('utf8'), diagnostics = new StringDecoder('utf8');
    let buffer = '';
    made.stdout.on('data', chunk => {
      buffer += output.write(chunk);
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line && child === made) onLine(line);
      }
    });
    let errors = '';
    made.stderr.on('data', chunk => {
      errors += diagnostics.write(chunk);
      for (let at = errors.indexOf('\n'); at >= 0; at = errors.indexOf('\n')) {
        deps.logger.warn('[ContextAwareness] Native helper', {stderr: errors.slice(0, at)});
        errors = errors.slice(at + 1);
      }
    });
    made.on('error', error => deps.logger.warn('[ContextAwareness] Native helper error', {error}));
    // A write the helper's input refuses (closed, or its native buffer full) fails after write() returns, as the stream's
    // 'error': unheard, it was an uncaught exception that took the daemon down (the dev-ui-189 host run). The helper is
    // ended instead, and its exit schedules the restart as any other exit does.
    made.stdin.on('error', error => {
      deps.logger.warn('[ContextAwareness] Native helper input failed', {error});
      made.kill('SIGKILL');
    });
    made.on('exit', (code: number | null, signal: string | null) => {
      if (child !== made) return;
      child = undefined;
      statusMenu = undefined;
      for (const [key, waiter] of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`native helper exited (code ${code}, signal ${signal})`));
        pending.delete(key);
      }
      for (const waiter of healthWaiters.splice(0)) waiter(health);
      if (accountId !== undefined && capturing(accountId)) scheduleRestart();
      else state = 'stopped';
    });
    heartbeat ??= setInterval(check, OBSERVER_LIMITS.heartbeatMs).unref();
    send(policyLine(id));
    send(menuLine(id));
    sendState(id);
    if (sheetShowing) send({command: 'permissions', kind: 'observer'});
    idleCheck();
  }
  function scheduleRestart() {
    const delay = Math.min(OBSERVER_LIMITS.restartMaxMs, 1000 * 2 ** restartAttempt);
    restartAttempt++;
    state = 'backoff';
    nextRestartAt = now() + delay;
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      nextRestartAt = null;
      if (accountId !== undefined && capturing(accountId)) void start(accountId);
    }, delay).unref();
  }
  /** The heartbeat: no health for 35 s, or recorders stalled for 5 minutes while the user is active. */
  function check() {
    if (!child || accountId === undefined) return;
    const at = now();
    if (at - lastHealthAt > OBSERVER_LIMITS.healthMs) {
      deps.logger.warn('[ContextAwareness] Native helper heartbeat timed out');
      return child.kill('SIGKILL');
    }
    const active = state === 'running' && health.accessibilityTrusted === true && health.idle !== true && health.secureInput !== true;
    if (active && at - lastCaptureAt > OBSERVER_LIMITS.stallMs && deps.attendedSince(accountId, at - OBSERVER_LIMITS.stallMs)) {
      deps.logger.warn('[ContextAwareness] Recorder stopped reporting during activity. Restarting the helper.');
      lastCaptureAt = at;
      child.kill('SIGKILL');
    }
  }
  /** Stops it: timers cancelled, invokes refused, the process closed (through the factory's close). */
  async function stop() {
    for (const timer of [idleTimer, restartTimer, menuTimer, resumeTimer]) clearTimeout(timer);
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const [key, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('native helper stopped'));
      pending.delete(key);
    }
    for (const waiter of healthWaiters.splice(0)) waiter(health);
    const closing = child;
    child = undefined;
    statusMenu = undefined;
    state = 'stopped';
    nextRestartAt = null;
    if (!closing) return;
    await new Promise<void>(resolve => {
      const giveUp = setTimeout(resolve, OBSERVER_LIMITS.closeGiveUpMs);
      closing.once('close', () => {
        clearTimeout(giveUp);
        resolve();
      });
      closing.auxClose();
    });
  }
  /** For the current account: capture off stops it; otherwise it starts and gets the policy, the menu and the state. */
  async function reconcile(id = deps.currentAccountId()) {
    if (id !== deps.currentAccountId()) return;
    if (!capturing(id)) {
      if (child && !pending.size) await stop();
      return;
    }
    await start(id);
    if (child) {
      send(policyLine(id));
      send(menuLine(id));
      sendState(id);
    }
  }
  async function pause(id: number, until = Number.MAX_SAFE_INTEGER) {
    await deps.settings(id).setAsync(value => ({...value, pausedUntil: until}));
    if (!capturing(id) || accountId !== id) return;
    send({command: 'pause'});
    clearTimeout(resumeTimer);
    if (until < Number.MAX_SAFE_INTEGER) resumeTimer = setTimeout(() => void resume(id).catch(error => deps.logger.warn('[ContextAwareness] Timed resume failed', {error})), Math.min(until - now(), 2 ** 31 - 1)).unref();
    send(menuLine(id));
  }
  async function resume(id: number) {
    await deps.settings(id).setAsync(value => ({...value, pausedUntil: null}));
    return reconcile(id);
  }
  /** A command, answered by a `result` line within 30 s (or the signal). The helper starts for it when needed. */
  async function invoke(id: number, name: string, payload: unknown = {}, {timeoutMs = OBSERVER_LIMITS.invokeMs, signal}: {timeoutMs?: number; signal?: AbortSignal} = {}) {
    await start(id);
    if (!child) throw new Error(`native helper unavailable (${state})`);
    const key = `inv-${++invokeId}`;
    clearTimeout(idleTimer);
    return new Promise((resolve, reject) => {
      const done = (error: Error) => {
        pending.delete(key);
        reject(error);
        idleCheck();
      };
      const timer = setTimeout(() => done(new Error(`native helper command timed out: ${name}`)), timeoutMs);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        done(new Error(`native helper command aborted: ${name}`));
      }, {once: true});
      pending.set(key, {resolve, reject, timer});
      send({command: 'invoke', id: key, name, payload});
    });
  }

  return {
    status: (id: number) => id === accountId ? {accountId, state, pid: child?.pid ?? null, restartAttempt, nextRestartAt, health} : {accountId: accountId ?? null, state: 'stopped' as ObserverState, pid: null, restartAttempt: 0, nextRestartAt: null, health: {}},
    reconcile, start, stop, pause, resume, invoke,
    statusMenu: (id: number) => id === accountId && capturing(id) ? statusMenu : undefined,
    runMenuCommand(id: number, command: string) {
      if (!statusMenu || id !== accountId || !capturing(id)) return false;
      send({command: 'status-menu', id: command});
      return true;
    },
    /** A health line now, answered within 1 s, else the last known health. */
    async requestHealth(id: number): Promise<Health> {
      if (id !== accountId || !child) return health;
      send({command: 'health'});
      return new Promise<Health>(resolve => {
        const settle = (value: Health) => {
          clearTimeout(timer);
          const index = healthWaiters.indexOf(settle);
          if (index >= 0) healthWaiters.splice(index, 1);
          resolve(value);
        };
        const timer = setTimeout(() => settle(health), OBSERVER_LIMITS.healthAnswerMs).unref();
        healthWaiters.push(settle);
      });
    },
    /** Settings asks for the observer's permissions (macOS). */
    async requestPermissions(id: number) {
      await start(id);
      if (!child) throw new Error(`native helper unavailable (${state})`);
      sheetShowing = true;
      send({command: 'permissions', kind: 'observer'});
    },
    discardCaptureBuffer: (id: number) => invoke(id, 'discard-context-awareness-buffer', {}),
    /** One heartbeat check now (the timer runs it every 10 s). */
    heartbeat: check,
    /** The daemon's stop. */
    close: stop,
  };
}
export type ObserverManager = ReturnType<typeof createObserverManager>;
