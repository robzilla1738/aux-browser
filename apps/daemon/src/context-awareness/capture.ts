import {observeTargetNative, probeFocusedFieldFromApc, renderCaptureSnapshot} from '../browser/aux-actor-observe.ts';
import type {BrowserCdp, CdpEvent} from '../browser/browser-cdp.ts';
import {PAGE_SCRIPT_SOURCE} from '../browser/page-script.ts';

export const BROWSER_BUNDLE_ID = 'dev.aux.browser';
export const CAPTURE_LIMITS = Object.freeze({
  discoveryMs: 3000, sweepMs: 120_000, attentionFreshMs: 45_000, idleMs: 180_000, activeConfirmedMs: 20_000, askEveryMs: 30_000, askTimeoutMs: 3000,
  interactionWaitMs: 15_000, sameUrlWaitMs: 60_000, navigationWaitMs: 2000, minimumWaitMs: 500, stampTabs: 512, mediaTabs: 64, mediaMs: 30 * 60_000,
  sweepDueMs: 10 * 60_000, sweepChangedDueMs: 60_000, sweepBatch: 8, concurrent: 2, typedFieldMs: 5 * 60_000,
  docsPerMinute: 4, docsWindowMs: 60_000, docsBytes: 32_000, docsTimeoutMs: 15_000,
});
const STRENGTH = ['discovery', 'sweep', 'navigation', 'activation', 'interaction'] as const;
type Trigger = typeof STRENGTH[number];
type Target = {targetId: string; type: string; url: string; title: string; browserContextId?: string};
type Allowed = {allowed: boolean; reason?: string};
type Timers = {set(callback: () => void, ms: number): unknown; clear(handle: unknown): void};
const realTimers: Timers = {set: (callback, ms) => setTimeout(callback, ms).unref(), clear: handle => clearTimeout(handle as NodeJS.Timeout)};
const DOCS = /^https:\/\/docs\.google\.com\/document\//;
const DOCS_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type CaptureDeps = {
  /** The observer's own DevTools connection to the browser (never an agent's). */
  connect(): BrowserCdp;
  /** The account is still the current one, with this generation (`createdAt`). */
  isCurrent(accountId: number, createdAt: number): boolean;
  /** `contextHistory`'s allow check with the browser's bundle id. */
  allowed(accountId: number, options: {url?: string; typedText?: boolean}): Allowed;
  /** Whether any account's chat holds the target as an agent tab. */
  agentOwned(targetId: string): boolean;
  /** The extension's active and focused tab for the account (`Aux.listTabs`), or undefined when it cannot say. */
  activeTab(accountId: number, timeoutMs: number): Promise<string | undefined>;
  recordCapture(capture: {accountId: number; targetId: string; url: string; title: string; content: string; shape: 'aria' | 'text'; redactions?: unknown; captureMs: number;
    trigger: Trigger; media?: boolean}, shouldCommit: () => boolean): Promise<{changed: boolean}>;
  recordEvent(accountId: number, input: Record<string, unknown>, shouldCommit: () => boolean): Promise<unknown>;
  /** Whether one of Aux's own agent surfaces has focus (2.4): input there is not in the page the active tab shows. */
  agentWindowFocused(accountId: number): boolean;
  fetch?: typeof fetch;
  logger: {info(message: string, fields?: object): void; warn(message: string, fields?: object): void};
  now?(): number;
  timers?: Timers;
};

export function createBrowserCapture(deps: CaptureDeps) {
  const now = deps.now ?? Date.now, timers = deps.timers ?? realTimers, fetcher = deps.fetch ?? fetch;
  let current: {accountId: number; createdAt: number} | undefined, generation = 0;
  let cdp: BrowserCdp | undefined, unsubscribe: (() => void)[] = [], sweepTimer: unknown, discoveryUntil = 0, defaultContext: string | null | undefined;
  const targets = new Map<string, Target>(), stamps = new Map<string, {at: number; url: string; changed: boolean}>();
  const pending = new Map<string, {timer: unknown; at: number; trigger: Trigger; url: string}>(), media = new Map<string, number>();
  let attention: {bundleId: string; idleSeconds: number; at: number} | undefined, active: {targetId: string; at: number} | undefined;
  let typed: {targetId: string; sensitive: boolean; at: number} | undefined, lastSignal: {observedAt: number; sequence: number; dwelled: boolean} | undefined, askedAt = 0;
  let running = 0;
  const waiting: (() => void)[] = [], docs: number[] = [];
  let docsBusy = false;
  const stats = {signals: {activation: 0, media: 0, unobservable: 0}, captures: {navigation: 0, sweep: 0, activation: 0, discovery: 0, interaction: 0}, unmapped: 0,
    native: {attention: 0, signals: Object.fromEntries(['mouse.click', 'mouse.context_menu', 'mouse.drag', 'keyboard.text_started', 'keyboard.text_input', 'keyboard.submit', 'keyboard.shortcut']
      .map(name => [name, 0])) as Record<string, number>, suppressed: {agentUi: 0, unattributed: 0, unresolvedTarget: 0, sensitiveField: 0}, foreignBundle: 0, lastAttentionAt: 0,
    browserFrontmost: false, inputAgeSeconds: -1}};

  const fresh = (gen: number) => !!current && gen === generation && deps.isCurrent(current.accountId, current.createdAt);
  const allowedFor = (url: string, typedText = false) => !!current && deps.allowed(current.accountId, {url, ...typedText ? {typedText} : {}}).allowed;
  /** A page tab of the person's: http(s), the default context, not an agent chat's. */
  const observable = (target: Target | undefined): target is Target => !!target && target.type === 'page' && /^https?:\/\//i.test(target.url) && defaultContext !== undefined
    && (defaultContext === null ? !!target.browserContextId && !createdContexts.has(target.browserContextId) : target.browserContextId === defaultContext) && !deps.agentOwned(target.targetId);
  let createdContexts = new Set<string>();
  const attended = () => !!attention && now() - attention.at < CAPTURE_LIMITS.attentionFreshMs && attention.bundleId === BROWSER_BUNDLE_ID && attention.idleSeconds * 1000 <= CAPTURE_LIMITS.idleMs;
  const attentionFresh = () => !!attention && now() - attention.at < CAPTURE_LIMITS.attentionFreshMs;
  const setActive = (targetId: string | undefined) => {
    if (active?.targetId !== targetId) typed = undefined;
    active = targetId ? {targetId, at: now()} : undefined;
  };
  const pruneMedia = () => {
    for (const [id, at] of media) if (now() - at > CAPTURE_LIMITS.mediaMs) media.delete(id);
  };
  /** The extension's active tab, asked at most every 30 s. */
  async function askActive(): Promise<string | undefined> {
    if (!current || now() - askedAt < CAPTURE_LIMITS.askEveryMs) return active?.targetId;
    askedAt = now();
    const id = await deps.activeTab(current.accountId, CAPTURE_LIMITS.askTimeoutMs).catch(() => undefined);
    if (id) setActive(id);
    return id;
  }

  /** Resolves the default context once per connection: the browser's own id, else "none of the created ones". */
  async function resolveContexts(client: BrowserCdp) {
    try {
      const {browserContextIds = [], defaultBrowserContextId} = await client.send<{browserContextIds?: string[]; defaultBrowserContextId?: string}>('Target.getBrowserContexts');
      createdContexts = new Set(browserContextIds);
      defaultContext = defaultBrowserContextId ?? null;
    } catch {
      defaultContext = undefined;
    }
  }

  function onTargetEvent(event: CdpEvent, gen: number) {
    if (!fresh(gen)) return;
    if (event.method === 'Target.targetDestroyed') {
      const id = String(event.params.targetId);
      targets.delete(id);
      cancel(id);
      return;
    }
    if (event.method !== 'Target.targetCreated' && event.method !== 'Target.targetInfoChanged') return;
    const info = event.params.targetInfo as Target | undefined;
    if (!info?.targetId) return;
    const before = targets.get(info.targetId);
    targets.set(info.targetId, {targetId: info.targetId, type: info.type, url: info.url, title: info.title, ...info.browserContextId ? {browserContextId: info.browserContextId} : {}});
    if (before && before.url === info.url && event.method === 'Target.targetInfoChanged' && before.title !== info.title) return;
    void trigger(info.targetId, now() < discoveryUntil ? 'discovery' : 'navigation', gen);
  }

  /** `onTrigger` (2.2): decides, demotes and schedules a capture of the tab. */
  async function trigger(targetId: string, kind: Trigger, gen: number) {
    const target = targets.get(targetId);
    if (!fresh(gen) || !observable(target) || !allowedFor(target.url)) return;
    if (kind === 'discovery') return void stats.captures.discovery++;
    let chosen: Trigger = kind;
    const stamp = stamps.get(targetId), newUrl = stamp?.url !== target.url;
    if (kind === 'navigation') {
      if (newUrl && !attentionFresh()) {
        if (await askActive() !== targetId || !fresh(gen)) return;
      } else if (!newUrl) chosen = 'sweep';
      if (chosen === 'navigation' && attentionFresh() && (attention!.bundleId !== BROWSER_BUNDLE_ID || active?.targetId !== targetId)) {
        if (attention!.bundleId === BROWSER_BUNDLE_ID && newUrl && await askActive() === targetId) chosen = 'navigation';
        else chosen = 'sweep';
      }
    }
    if (chosen === 'sweep' && !sweepMember(targetId)) return;
    const since = stamp ? now() - stamp.at : Infinity;
    const gap = chosen === 'activation' || chosen === 'interaction' ? CAPTURE_LIMITS.interactionWaitMs : !newUrl ? CAPTURE_LIMITS.sameUrlWaitMs : CAPTURE_LIMITS.navigationWaitMs;
    let at = Math.max(now() + CAPTURE_LIMITS.minimumWaitMs, now() + Math.max(0, gap - since));
    const already = pending.get(targetId);
    if (already) {
      at = Math.min(at, already.at + CAPTURE_LIMITS.minimumWaitMs);
      if (already.url === target.url && STRENGTH.indexOf(already.trigger) > STRENGTH.indexOf(chosen)) chosen = already.trigger;
      timers.clear(already.timer);
    }
    const timer = timers.set(() => {
      pending.delete(targetId);
      if (!fresh(gen)) return;
      const tab = targets.get(targetId);
      if (!tab) return;
      stamps.delete(targetId);
      stamps.set(targetId, {at: now(), url: tab.url, changed: false});
      while (stamps.size > CAPTURE_LIMITS.stampTabs) stamps.delete(stamps.keys().next().value!);
      stats.captures[chosen]++;
      void captureTab(targetId, chosen, gen);
    }, Math.max(0, at - now()));
    pending.set(targetId, {timer, at, trigger: chosen, url: target.url});
  }
  const cancel = (targetId: string) => {
    const entry = pending.get(targetId);
    if (entry) timers.clear(entry.timer);
    pending.delete(targetId);
  };

  const sweepMember = (targetId: string) => {
    pruneMedia();
    return (active?.targetId === targetId && attended()) || media.has(targetId);
  };
  function sweep(gen: number) {
    if (!fresh(gen)) return;
    const due = [...targets.values()].filter(target => observable(target) && sweepMember(target.targetId) && allowedFor(target.url)).map(target => ({target, stamp: stamps.get(target.targetId)}))
      .filter(({stamp}) => !stamp || now() - stamp.at > (stamp.changed ? CAPTURE_LIMITS.sweepChangedDueMs : CAPTURE_LIMITS.sweepDueMs))
      .sort((a, b) => (a.stamp?.at ?? 0) - (b.stamp?.at ?? 0)).slice(0, CAPTURE_LIMITS.sweepBatch);
    for (const {target} of due) void trigger(target.targetId, 'sweep', gen);
  }

  /** At most two captures at once. */
  async function slot<T>(work: () => Promise<T>): Promise<T> {
    if (running >= CAPTURE_LIMITS.concurrent) await new Promise<void>(resolve => waiting.push(resolve));
    running++;
    try {
      return await work();
    } finally {
      running--;
      waiting.shift()?.();
    }
  }

  /** Browser-redacted native observation (`AuxActor.observeTarget`, zero debugger attach so BFCache stays
   * eligible), falling back to the isolated-world page script on older Chromium builds without it. */
  async function snapshotOf(client: BrowserCdp, targetId: string) {
    const native = await observeTargetNative(client, targetId, {partition: `capture:${current?.accountId}:${current?.createdAt}`});
    if (native) return renderCaptureSnapshot(native.observation, native.apc);
    const {sessionId} = await client.send<{sessionId: string}>('Target.attachToTarget', {targetId, flatten: true});
    try {
      const {frameTree} = await client.send<{frameTree: {frame: {id: string}}}>('Page.getFrameTree', {}, sessionId);
      const {executionContextId} = await client.send<{executionContextId: number}>('Page.createIsolatedWorld', {frameId: frameTree.frame.id, worldName: 'aux-context-awareness'}, sessionId);
      const reply = await client.send<{result?: {value?: {tree: string; redactions?: unknown}}; exceptionDetails?: unknown}>('Runtime.evaluate',
        {expression: `(globalThis.__auxPage ??= ${PAGE_SCRIPT_SOURCE}).snapshot({capture: true})`, contextId: executionContextId, returnByValue: true}, sessionId);
      if (reply.exceptionDetails || !reply.result?.value) throw new Error('The page script did not answer');
      return reply.result.value;
    } finally {
      await client.send('Target.detachFromTarget', {sessionId}).catch(() => undefined);
    }
  }

  /** A Google Docs document's text, through its export, with the tab's own cookies (2.6, step 2). */
  async function docsText(client: BrowserCdp, targetId: string, url: string) {
    const match = url.match(/^https:\/\/docs\.google\.com\/document\/(?:u\/(\d+)\/)?d\/([^/?#]+)/);
    if (!match) throw new Error('No document id in the address');
    const address = `https://docs.google.com/document${match[1] ? `/u/${match[1]}` : ''}/d/${match[2]}/export?format=txt`;
    const {sessionId} = await client.send<{sessionId: string}>('Target.attachToTarget', {targetId, flatten: true});
    let cookies: {name: string; value: string}[];
    try {
      ({cookies} = await client.send<{cookies: {name: string; value: string}[]}>('Network.getCookies', {urls: [address]}, sessionId));
    } finally {
      await client.send('Target.detachFromTarget', {sessionId}).catch(() => undefined);
    }
    if (!cookies.length) throw new Error('No cookies for docs.google.com — not logged in?');
    const response = await fetcher(address, {headers: {cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '), 'user-agent': DOCS_USER_AGENT,
      accept: 'text/html,application/xhtml+xml'}, redirect: 'follow', signal: AbortSignal.timeout(CAPTURE_LIMITS.docsTimeoutMs)});
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${address}`);
    const text = await response.text();
    if (/accounts\.google\.com\/(?:ServiceLogin|v3\/signin)|<title>Sign in - Google Accounts/i.test(text) || response.url.includes('accounts.google.com')) throw new Error('Redirected to Google login — cookies may be expired');
    return text;
  }
  const docsAllowed = () => {
    while (docs.length && now() - docs[0]! > CAPTURE_LIMITS.docsWindowMs) docs.shift();
    return !docsBusy && docs.length < CAPTURE_LIMITS.docsPerMinute;
  };
  const cutBytes = (text: string, limit: number) => {
    const bytes = Buffer.from(text);
    return bytes.length <= limit ? text : bytes.subarray(0, limit).toString('utf8').replace(/�$/, '');
  };

  /** `captureTab` (2.6). */
  function captureTab(targetId: string, trigger: Trigger, gen: number) {
    return slot(async () => {
      const client = cdp, account = current, resolve = () => {
        const target = targets.get(targetId);
        return fresh(gen) && observable(target) && allowedFor(target.url) ? target : undefined;
      };
      const target = resolve();
      if (!client || !account || !target) return;
      const started = now(), shouldCommit = () => fresh(gen);
      try {
        if (DOCS.test(target.url)) {
          if (!docsAllowed()) return void deps.logger.info('[ContextCapture] Canvas read throttled, left for the sweep');
          docsBusy = true;
          docs.push(now());
          let text: string;
          try {
            text = await docsText(client, targetId, target.url);
          } catch (error) {
            return void deps.logger.warn('[ContextCapture] Canvas read failed, not storing the page shell', {error: (error as Error).name});
          } finally {
            docsBusy = false;
          }
          const after = resolve();
          if (!after || after.url !== target.url) return;
          const content = cutBytes(text.trim(), CAPTURE_LIMITS.docsBytes);
          if (!content) return void deps.logger.info('[ContextCapture] Canvas document empty, nothing to store');
          const {changed} = await deps.recordCapture({accountId: account.accountId, targetId, url: target.url, title: target.title, content, shape: 'text', captureMs: now() - started, trigger,
            ...media.has(targetId) ? {media: true} : {}}, shouldCommit);
          markChanged(targetId, changed);
          return;
        }
        const snapshot = await snapshotOf(client, targetId);
        if (!snapshot.tree.trim()) return void stamps.delete(targetId);
        const after = resolve();
        if (!after || after.url !== target.url) return void stamps.delete(targetId);
        const {changed} = await deps.recordCapture({accountId: account.accountId, targetId, url: target.url, title: after.title, content: snapshot.tree, shape: 'aria',
          ...snapshot.redactions ? {redactions: snapshot.redactions} : {}, captureMs: now() - started, trigger, ...media.has(targetId) ? {media: true} : {}}, shouldCommit);
        markChanged(targetId, changed);
      } catch (error) {
        deps.logger.warn('[ContextCapture] Capture failed', {error: (error as Error).message});
      }
    });
  }
  const markChanged = (targetId: string, changed: boolean) => {
    const stamp = stamps.get(targetId);
    if (stamp) stamp.changed = changed;
  };

  /** 2.1 stop: the generation moves on, the account is forgotten, the connection disposed, every timer and state cleared. */
  /** Opens the observer's connection when capture is allowed now (a closed one opens again); otherwise a later reconcile or sweep does. */
  function connectIfAllowed() {
    if (!cdp || !current || !deps.allowed(current.accountId, {}).allowed) return;
    void cdp.send('Target.getTargets').catch(error => deps.logger.warn('[ContextCapture] The browser connection failed', {error: (error as Error).message}));
  }

  function stop() {
    generation++;
    current = undefined;
    for (const off of unsubscribe) off();
    unsubscribe = [];
    cdp?.close();
    cdp = undefined;
    if (sweepTimer !== undefined) timers.clear(sweepTimer);
    sweepTimer = undefined;
    for (const id of [...pending.keys()]) cancel(id);
    targets.clear();
    stamps.clear();
    media.clear();
    attention = undefined;
    active = undefined;
    typed = undefined;
    lastSignal = undefined;
    defaultContext = undefined;
  }

  return {
    stats: () => structuredClone(stats),
    /** 2.1 start, for the current account. */
    start(accountId: number, createdAt: number) {
      if (current && (current.accountId !== accountId || current.createdAt !== createdAt)) stop();
      if (current) return void connectIfAllowed();
      current = {accountId, createdAt};
      const gen = ++generation, client = cdp = deps.connect();
      const begin = () => {
        discoveryUntil = now() + CAPTURE_LIMITS.discoveryMs;
        void resolveContexts(client).then(() => client.send('Target.setDiscoverTargets', {discover: true})).catch(error => deps.logger.warn('[ContextCapture] Target discovery failed', {error: (error as Error).message}));
      };
      unsubscribe.push(client.onEvent(event => onTargetEvent(event, gen)), client.onOpen(begin));
      const tick = () => {
        connectIfAllowed();
        sweep(gen);
        if (fresh(gen)) sweepTimer = timers.set(tick, CAPTURE_LIMITS.sweepMs);
      };
      sweepTimer = timers.set(tick, CAPTURE_LIMITS.sweepMs);
      connectIfAllowed();
    },
    stop,
    /** The account capture runs for, if any. */
    account: () => current?.accountId,
    /** `reportTabSignal` (2.2). */
    reportTabSignal(signal: {targetId: string; url: string; kind: 'activation' | 'media' | 'unobservable'; audible?: boolean; dwelled?: boolean; observedAt?: number; sequence?: number}) {
      stats.signals[signal.kind]++;
      const gen = generation;
      if (!current) return;
      if (signal.kind !== 'media' && signal.observedAt !== undefined && signal.sequence !== undefined) {
        const order = [signal.observedAt, signal.sequence, signal.dwelled === false ? 0 : 1], last = lastSignal && [lastSignal.observedAt, lastSignal.sequence, lastSignal.dwelled ? 1 : 0];
        if (last && (order[0]! < last[0]! || (order[0] === last[0] && (order[1]! < last[1]! || (order[1] === last[1] && order[2]! < last[2]!))))) return;
        lastSignal = {observedAt: signal.observedAt, sequence: signal.sequence, dwelled: signal.dwelled !== false};
      } else if (signal.kind !== 'media' && lastSignal) return;
      if (signal.kind === 'unobservable') return void setActive(undefined);
      let targetId = signal.targetId;
      if (targetId === 'unmapped') {
        const found = [...targets.values()].filter(target => observable(target) && target.url === signal.url);
        if (found.length !== 1) return void stats.unmapped++;
        targetId = found[0]!.targetId;
      }
      if (deps.agentOwned(targetId)) {
        if (signal.kind === 'activation') setActive(undefined);
        return;
      }
      if (signal.kind === 'media') {
        pruneMedia();
        if (signal.audible) {
          media.set(targetId, now());
          while (media.size > CAPTURE_LIMITS.mediaTabs) media.delete(media.keys().next().value!);
        } else media.delete(targetId);
        return;
      }
      setActive(targetId);
      if (signal.dwelled !== false) void trigger(targetId, 'activation', gen);
    },
    /** `reportNativeAttention` (2.3). */
    reportNativeAttention(report: {bundleId: string; idleSeconds: number}) {
      attention = {bundleId: report.bundleId, idleSeconds: report.idleSeconds, at: now()};
      Object.assign(stats.native, {attention: stats.native.attention + 1, lastAttentionAt: attention.at, browserFrontmost: report.bundleId === BROWSER_BUNDLE_ID, inputAgeSeconds: report.idleSeconds});
    },
    /** `reportNativeBrowserSignal` (2.4). */
    async reportNativeBrowserSignal(signal: {bundleId: string; kind: string; occurredAt?: number; button?: string; clickCount?: number; characterCount?: number; text?: string;
      key?: string; modifiers?: string[]}) {
      const account = current, gen = generation;
      if (!account) return;
      if (signal.bundleId !== BROWSER_BUNDLE_ID) return void stats.native.foreignBundle++;
      stats.native.signals[signal.kind] = (stats.native.signals[signal.kind] ?? 0) + 1;
      if (!deps.allowed(account.accountId, {}).allowed) return;
      if (deps.agentWindowFocused(account.accountId)) return void stats.native.suppressed.agentUi++;
      let targetId = active && now() - active.at <= CAPTURE_LIMITS.activeConfirmedMs ? active.targetId : undefined;
      if (!targetId) {
        askedAt = 0;
        targetId = await askActive();
      }
      if (!targetId || !fresh(gen)) return void stats.native.suppressed.unattributed++;
      const target = targets.get(targetId);
      if (!observable(target)) return void stats.native.suppressed.unresolvedTarget++;
      if (!allowedFor(target.url)) return;
      if (signal.kind === 'keyboard.text_started') {
        if (!allowedFor(target.url, true)) return;
        const field = await probeField(targetId).catch(() => null);
        typed = {targetId, sensitive: field === null || field.sensitive, at: now()};
        return;
      }
      let content: string | undefined;
      if (signal.kind === 'keyboard.text_input' && signal.text) {
        const cache = typed;
        typed = undefined;
        if (cache && cache.targetId === targetId && now() - cache.at < CAPTURE_LIMITS.typedFieldMs && !cache.sensitive) content = signal.text;
        else stats.native.suppressed.sensitiveField++;
      }
      const payload = signal.kind === 'mouse.click' ? {kind: signal.kind, button: signal.button, clickCount: signal.clickCount}
        : signal.kind === 'mouse.context_menu' || signal.kind === 'mouse.drag' ? {kind: signal.kind, button: signal.button}
          : signal.kind === 'keyboard.text_input' ? {kind: signal.kind, characterCount: signal.characterCount}
            : signal.kind === 'keyboard.submit' ? {kind: signal.kind, key: 'return', modifiers: signal.modifiers ?? []}
              : {kind: signal.kind, key: signal.key, modifiers: signal.modifiers ?? []};
      await deps.recordEvent(account.accountId, {source: 'aux_dom', kind: signal.kind, occurredAt: signal.occurredAt ?? now(), appName: 'Aux', bundleId: BROWSER_BUNDLE_ID,
        windowTitle: target.title, url: target.url, target: {targetId}, payload, ...content === undefined ? {} : {content}}, () => fresh(gen));
      if (signal.kind !== 'keyboard.shortcut') void trigger(targetId, 'interaction', gen);
    },
  };

  /** The focused field in the page's main frame (2.4): sensitive by 2.7's field rules, or null when nothing editable has focus. */
  async function probeField(targetId: string): Promise<{sensitive: boolean} | null> {
    if (!cdp) return null;
    const native = await observeTargetNative(cdp, targetId, {partition: `capture:${current?.accountId}:${current?.createdAt}`});
    if (native) return probeFocusedFieldFromApc(native.apc);
    const {sessionId} = await cdp.send<{sessionId: string}>('Target.attachToTarget', {targetId, flatten: true});
    try {
      const {frameTree} = await cdp.send<{frameTree: {frame: {id: string}}}>('Page.getFrameTree', {}, sessionId);
      const {executionContextId} = await cdp.send<{executionContextId: number}>('Page.createIsolatedWorld', {frameId: frameTree.frame.id, worldName: 'aux-context-awareness'}, sessionId);
      const reply = await cdp.send<{result?: {value?: {sensitive: boolean} | null}}>('Runtime.evaluate', {expression: FIELD_PROBE, contextId: executionContextId, returnByValue: true}, sessionId);
      return reply.result?.value ?? null;
    } finally {
      await cdp.send('Target.detachFromTarget', {sessionId}).catch(() => undefined);
    }
  }
}

/** The focused field's sensitivity, by the page script's own capture rules: a value redacted as a field means sensitive. */
const FIELD_PROBE = `(() => {
  const element = document.activeElement;
  if (!element || !document.hasFocus() || !(element.isContentEditable || /^(INPUT|TEXTAREA)$/.test(element.tagName))) return null;
  const script = (globalThis.__auxProbe ??= ${PAGE_SCRIPT_SOURCE});
  return {sensitive: script.isSecretField(element)};
})()`;
export type BrowserCapture = ReturnType<typeof createBrowserCapture>;
