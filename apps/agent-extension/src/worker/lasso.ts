import type {Port, StorageArea} from './chrome.ts';
import type {WorkerDaemon} from './daemon.ts';
import type {Lease} from './lease.ts';
import type {Slot} from './state.ts';
import {messageOf} from './router.ts';
import {lassoSettingsKey as settingsKey} from '../platform/lasso-cache.ts';

export const TRANSFORM_PORT = 'lasso:transform';
export const FALLBACK_ERROR = 'Failed to generate a response.';
/** The cached copy content scripts and the popup read, per account. */
export {settingsKey};

/** How long an answer serves the next pages without asking the daemon again. Settings writes the cached key on every save, which is followed, so this bounds only changes made elsewhere. */
export const SETTINGS_FRESH_MS = 60_000;
export type KnownSettings = {accountId: number; settings: unknown; at: number} | null;

export type LassoDeps = {
  daemon: Pick<WorkerDaemon, 'accountId' | 'query' | 'post' | 'route'>;
  local: StorageArea;
  lease: Lease;
  /** The last settings answered, kept across worker restarts. */
  known: Slot<KnownSettings>;
  now(): number;
  /** The fixed text the daemon puts before an error it sends in place of an answer. Undefined: not known, nothing is stripped. */
  errorMarker: string | undefined;
};

export type Lasso = {
  accountId(): Promise<{ok: true; accountId: number}>;
  settings(): Promise<{ok: true; accountId: number; settings: unknown}>;
  /** chrome.storage.local changed: Settings saved the Lasso settings of an account. */
  cacheChanged(key: string, value: unknown): Promise<void>;
  /** The browser profile changed: the last answer was another account's. */
  forget(): Promise<void>;
  /** The popup's port: one transform at a time, relayed as chunks. */
  transform(port: Port): void;
};

export function createLasso({daemon, local, lease, errorMarker, known, now}: LassoDeps): Lasso {
  async function relay(port: Port, request: unknown, signal: AbortSignal) {
    // Chrome supplies the tab. Never take a routing instruction from selected text or frame messages.
    const tab = port.sender?.tab;
    const body: Record<string, unknown> = request && typeof request === 'object' ? {...request} : {};
    delete body.browser;
    if (tab?.id !== undefined) body.browser = {...await daemon.route(), windowId: tab.windowId, tabId: tab.id};
    const response = await daemon.post('/lasso/transform', body, signal);
    if (!response.ok || !response.body) {
      const refusal = await response.json().catch(() => undefined);
      throw new Error(refusal?.error?.message ?? FALLBACK_ERROR);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    if (response.headers.get('content-type')?.split(';')[0] === 'application/x-ndjson') {
      let pending = '';
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        const lines = (pending + value).split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.error) throw Error(event.error);
          port.postMessage({type: event.replace ? 'lasso:transform:replace' : 'lasso:transform:chunk', chunk: event.chunk});
        }
      }
      if (pending) throw Error(FALLBACK_ERROR);
      port.postMessage({type: 'lasso:transform:complete'});
      return;
    }
    // An error sent in place of an answer begins the body, so the first text is held until it is long enough to tell.
    const marker = errorMarker ?? '';
    let held: string | undefined = marker ? '' : undefined;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (held === undefined) {
        port.postMessage({type: 'lasso:transform:chunk', chunk: value});
        continue;
      }
      held += value;
      // Still an error, or still too short to tell: keep holding.
      if (held.startsWith(marker) || marker.startsWith(held)) continue;
      port.postMessage({type: 'lasso:transform:chunk', chunk: held});
      held = undefined;
    }
    if (held?.startsWith(marker)) throw new Error(held.slice(marker.length) || FALLBACK_ERROR);
    if (held) port.postMessage({type: 'lasso:transform:chunk', chunk: held});
    port.postMessage({type: 'lasso:transform:complete'});
  }

  type Answer = {ok: true; accountId: number; settings: unknown};
  // Counts profile changes: a read begun for the old profile neither answers later asks nor keeps its answer.
  let profile = 0;
  // The last profile change's clearing of `known`, which a read waits for: until then `known` still holds the old answer.
  let forgetting: Promise<unknown> = Promise.resolve();
  async function readSettings(): Promise<Answer> {
    const mine = profile;
    await forgetting;
    const last = await known.read();
    if (last && now() - last.at < SETTINGS_FRESH_MS) return {ok: true, accountId: last.accountId, settings: last.settings};
    let accountId: number | undefined;
    try {
      accountId = await daemon.accountId();
      const settings = (await daemon.query('settings.get', {accountId, key: 'lasso'})) ?? {};
      await known.update(before => (mine === profile ? {accountId: accountId!, settings, at: now()} : before));
      // Every tab follows the cached copy, so it is written only when it changed.
      if (last?.accountId !== accountId || JSON.stringify(last.settings) !== JSON.stringify(settings)) await lease.physical('chrome-local-set', () => local.set({[settingsKey(accountId!)]: settings}));
      return {ok: true, accountId, settings};
    } catch (failure) {
      // No answer from the daemon: the last one, else the copy kept for the account (the last binding's while the daemon is
      // down), as a page restored at launch needs.
      if (last) return {ok: true, accountId: last.accountId, settings: last.settings};
      const key = accountId === undefined ? undefined : settingsKey(accountId);
      const kept = key === undefined ? undefined : (await local.get(key))[key];
      if (kept === undefined) throw failure;
      return {ok: true, accountId: accountId!, settings: kept};
    }
  }
  // Every page load asks this, so the tabs restored at launch share one read.
  let reading: {answer: Promise<Answer>; profile: number} | undefined;

  return {
    accountId: async () => ({ok: true, accountId: await daemon.accountId()}),
    settings() {
      if (reading?.profile === profile) return reading.answer;
      const mine = {answer: readSettings().finally(() => reading === mine && (reading = undefined)), profile};
      reading = mine;
      return mine.answer;
    },
    async cacheChanged(key, value) {
      await known.update(last => (last && key === settingsKey(last.accountId) && JSON.stringify(last.settings) !== JSON.stringify(value) ? {...last, settings: value, at: now()} : last));
    },
    async forget() {
      profile++;
      // A clearing that could not be stored still leaves `known` null in memory, so a later read need not fail for it.
      const clearing = known.update(() => null);
      forgetting = clearing.catch(() => {});
      await clearing;
    },
    transform(port) {
      let running: AbortController | undefined;
      port.onDisconnect.addListener(() => running?.abort());
      port.onMessage.addListener(message => {
        const {type, request} = message as {type?: string; request?: unknown};
        if (type === 'lasso:transform:abort') return running?.abort();
        if (type !== 'lasso:transform:start') return;
        running?.abort();
        const mine = (running = new AbortController());
        relay(port, request, mine.signal).catch(failure => {
          // A stopped run is not an error to show.
          if (!mine.signal.aborted) port.postMessage({type: 'lasso:transform:error', error: messageOf(failure) || FALLBACK_ERROR});
        });
      });
    },
  };
}
