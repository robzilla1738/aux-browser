// A chat's live view for a phone (remote-control-and-alerts.md, "Live view"): a small picture of what the chat's agent is
// driving, read the way the desktop reads its Mac view (chats.macView): a query the phone asks while it shows the chat,
// with `since` so a picture it already has is not sent again.
//
// - The browser: the chat's newest agent tab (Computer Use's background tab, browser_open), else the page the chat's REPL
//   works in now; never another chat's or another tab. As a JPEG at most LIVE_VIEW_WIDTH pixels wide, taken at most every
//   LIVE_VIEW_INTERVAL_MS and only while a phone asks, during the run and after it while the tab is open. A picture the
//   same as the last keeps its number. An agent tab is pictured on the daemon's own DevTools connection with Page commands
//   alone (attached for the picture, then detached): nothing runs in the page, and the agent's reading of it is untouched.
// - The Mac: Computer Use's own view of the window the agent is attached to (vendor/aux-daemon/computer/mac.mjs macViews),
//   as it is.
//
// Both the RPC and the live channel read on demand. Each read is scoped to the paired account and chat.
import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {LocalSocket} from './handler.ts';

export const LIVE_VIEW_WIDTH = 1440, LIVE_VIEW_QUALITY = 80, LIVE_VIEW_INTERVAL_MS = 500, LIVE_VIEW_TIMEOUT_MS = 4000, LIVE_VIEW_IDLE_MS = 2_500, LIVE_VIEW_CHATS = 24;
export const liveViewInput = z.object({since: z.number().int().min(0).optional(), prefer: z.enum(['browser', 'mac']).optional()});
const channelInput = liveViewInput.strict();

/** One frame request in flight per viewer. Closing the stream releases its listener as soon as the current read settles. */
export function createLiveViewChannel(read: (options: z.infer<typeof liveViewInput>) => Promise<unknown>): LocalSocket {
  let closed = false, reading = false;
  let message: ((text: string) => void) | undefined, ended: ((code: number, reason: string) => void) | undefined;
  const close = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    ended?.(code, reason);
    message = ended = undefined;
  };
  return {
    send(text) {
      if (closed || reading) return;
      let input: ReturnType<typeof channelInput.safeParse>;
      try { input = channelInput.safeParse(JSON.parse(text)); }
      catch { return close(1008, 'Invalid live view request'); }
      if (!input.success) return close(1008, 'Invalid live view request');
      reading = true;
      void read(input.data).then(result => {
        reading = false;
        message?.(JSON.stringify({result: result ?? null}));
      }, (error: {code?: string; message?: string} | null) => {
        reading = false;
        message?.(JSON.stringify({error: {code: error?.code ?? 'INTERNAL_SERVER_ERROR', message: error?.message ?? 'Could not read the live view.'}}));
      });
    },
    close,
    onMessage(listener) { message = listener; },
    onClose(listener) { ended = listener; },
  };
}

/** What a live view needs of a page: world.ts's Page, or an agent tab (targetPage), which runs nothing in the page and
 * so has no `read`. `release` ends what one picture took. */
export type LivePage = {readonly targetId: string; readonly closed: boolean; send(method: string, params?: Record<string, unknown>): Promise<unknown>; read?(expression: string): Promise<unknown>; url(): string;
  release?(): Promise<void>};
/** The daemon's own DevTools connection to the browser (browser/browser-cdp.ts), as far as a picture needs it. */
export type TargetCdp = {send<T = unknown>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>};
/** An agent's background tab on the daemon's own CDP connection: `createBrowserViews` leases one flattened session per
 * active view and detaches it on idle, target change, `forget`, LRU eviction or shutdown. */
export type LiveTarget = {readonly cdp: TargetCdp; readonly targetId: string; readonly url: string};
export type LiveSource = LivePage | LiveTarget;
export type BrowserLiveView = {kind: 'browser'; live: boolean; at: number; title: string | null; url: string | null; image?: string; width?: number; height?: number};
/** `controllable`: the phone can drive the window (chats.liveControl); `controlled`: it does now. */
export type MacLiveView = {kind: 'mac'; app: string; title: string | null; live: boolean; needs: string | null; at: number; controllable: boolean; controlled: boolean;
  image?: string; width?: number; height?: number; corner?: number};
export type LiveView = BrowserLiveView | MacLiveView;
type MacRead = Omit<MacLiveView, 'kind'> & Record<string, unknown>;

type Frame = {data: string; digest: string; width: number; height: number; at: number; takenAt: number; title: string | null; url: string | null};
const within = <T>(work: Promise<T>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The live view timed out.')), ms); timer.unref?.(); })])
    .finally(() => clearTimeout(timer));
};

/** An agent's background tab as a LivePage: a flattened session on the daemon's own connection, opened with the first
 * command of a picture and closed by `release`. The actor's surface exposes its target for this; it grants nothing the
 * authenticated session doesn't already have. */
export function targetPage(cdp: TargetCdp, targetId: string, address: string): LivePage {
  let session: Promise<string> | null = null;
  const attached = () => session ??= cdp.send<{sessionId: string}>('Target.attachToTarget', {targetId, flatten: true}).then(reply => reply.sessionId);
  return {targetId, closed: false, url: () => address,
    send: async (method, params) => cdp.send(method, params, await attached()),
    async release() {
      const opened = session;
      session = null;
      const id = await opened?.catch(() => null);
      if (id) await cdp.send('Target.detachFromTarget', {sessionId: id}).catch(() => {});
    }};
}

/** One picture of the page's viewport, scaled down to `width` device pixels at most. */
export async function capturePage(page: LivePage, options: {width?: number; quality?: number} = {}) {
  try { return await picture(page, options); }
  finally { await page.release?.(); }
}

async function picture(page: LivePage, {width = LIVE_VIEW_WIDTH, quality = LIVE_VIEW_QUALITY}: {width?: number; quality?: number}) {
  type Viewport = {pageX: number; pageY: number; clientWidth: number; clientHeight: number};
  const metrics = await page.send('Page.getLayoutMetrics') as {cssVisualViewport?: Viewport; layoutViewport?: Viewport; cssLayoutViewport?: Viewport};
  const view = metrics.cssVisualViewport;
  if (!view?.clientWidth || !view.clientHeight) throw new Error('The page has no viewport.');
  // The layout viewport comes in device pixels and in CSS pixels (Blink's getLayoutMetrics): their ratio is the page's
  // pixel ratio with no script run in the page. Without both, the page is asked.
  const device = metrics.layoutViewport?.clientWidth, css = metrics.cssLayoutViewport?.clientWidth;
  const ratio = (device && css ? device / css : Number(await page.read?.('globalThis.devicePixelRatio || 1'))) || 1;
  const scale = Math.min(1, width / (view.clientWidth * ratio));
  const shot = await page.send('Page.captureScreenshot', {format: 'jpeg', quality, optimizeForSpeed: true,
    clip: {x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale}}) as {data?: string};
  if (!shot.data) throw new Error('The page gave no picture.');
  const info = await page.send('Target.getTargetInfo').catch(() => undefined) as {targetInfo?: {title?: string; url?: string}} | undefined;
  return {data: shot.data, width: Math.round(view.clientWidth * ratio * scale), height: Math.round(view.clientHeight * ratio * scale),
    title: info?.targetInfo?.title || null, url: info?.targetInfo?.url || page.url() || null};
}

const isTarget = (source: LiveSource): source is LiveTarget => 'cdp' in source;
const sourceUrl = (source: LiveSource | null) => !source ? null : isTarget(source) ? source.url : source.url();

/** Each chat's last browser picture, a few chats' worth, in memory only; never shown to a model. */
export function createBrowserViews({intervalMs = LIVE_VIEW_INTERVAL_MS, timeoutMs = LIVE_VIEW_TIMEOUT_MS, idleMs = LIVE_VIEW_IDLE_MS, maxChats = LIVE_VIEW_CHATS, now = Date.now,
  capture = capturePage}: {intervalMs?: number; timeoutMs?: number; idleMs?: number; maxChats?: number; now?: () => number; capture?: typeof capturePage} = {}) {
  type Lease = {cdp: TargetCdp; targetId: string; session: Promise<string> | null; sessionId: string | null; timer: NodeJS.Timeout | undefined; inFlight: number; closed: boolean};
  type View = {targetId: string | null; frame: Frame | null; taking: Promise<void> | null; failedAt: number; lease: Lease | null};
  const views = new Map<string, View>();
  let serial = 0; // numbered across every chat, so a chat's `since` never outruns a new picture

  const detachLease = (lease: Lease): Promise<void> => {
    if (lease.closed) return Promise.resolve();
    lease.closed = true;
    clearTimeout(lease.timer);
    lease.timer = undefined;
    const id = lease.sessionId, opened = lease.session;
    lease.sessionId = null;
    lease.session = null;
    if (id) return lease.cdp.send('Target.detachFromTarget', {sessionId: id}).then(() => {}, () => {});
    if (!opened) return Promise.resolve();
    return opened.then(resolved => resolved ? lease.cdp.send('Target.detachFromTarget', {sessionId: resolved}).then(() => {}, () => {}) : undefined, () => undefined);
  };
  const releaseView = (view: View): Promise<void> => {
    const lease = view.lease;
    if (!lease) return Promise.resolve();
    view.lease = null;
    return detachLease(lease);
  };
  const armIdle = (view: View, lease: Lease) => {
    clearTimeout(lease.timer);
    lease.timer = undefined;
    if (lease.closed || lease.inFlight > 0 || (!lease.session && !lease.sessionId)) return;
    lease.timer = setTimeout(() => {
      lease.timer = undefined;
      if (lease.closed || lease.inFlight > 0) return;
      if (view.lease === lease) view.lease = null;
      void detachLease(lease);
    }, idleMs);
    lease.timer.unref?.();
  };
  const ensureSession = (lease: Lease): Promise<string> => {
    if (lease.closed) return Promise.reject(new Error('The live view session closed.'));
    if (lease.sessionId) return Promise.resolve(lease.sessionId);
    if (!lease.session) {
      const opening = lease.cdp.send<{sessionId?: string}>('Target.attachToTarget', {targetId: lease.targetId, flatten: true}).then(reply => {
        if (!reply?.sessionId) throw new Error('The browser returned no live view session.');
        if (!lease.closed) lease.sessionId = reply.sessionId;
        return reply.sessionId;
      });
      lease.session = opening;
      opening.catch(() => { if (lease.session === opening) lease.session = null; });
    }
    return lease.session;
  };
  const newLease = (target: LiveTarget): Lease => ({cdp: target.cdp, targetId: target.targetId, session: null, sessionId: null, timer: undefined, inFlight: 0, closed: false});
  const runOnLease = async (view: View, lease: Lease, target: LiveTarget) => {
    let sendFailed = false;
    const leasedPage: LivePage = {
      targetId: target.targetId,
      closed: false,
      url: () => target.url,
      send: async (method, params) => {
        try {
          return await lease.cdp.send(method, params, await ensureSession(lease));
        } catch (error) {
          sendFailed = true;
          throw error;
        }
      },
    };
    lease.inFlight++;
    clearTimeout(lease.timer);
    lease.timer = undefined;
    try {
      return {ok: true as const, shot: await capture(leasedPage)};
    } catch (error) {
      return {ok: false as const, error, sendFailed};
    } finally {
      lease.inFlight--;
      if (!lease.closed && lease.inFlight === 0 && (lease.session || lease.sessionId)) armIdle(view, lease);
    }
  };
  const captureTarget = async (view: View, target: LiveTarget) => {
    let lease = view.lease;
    if (lease && (lease.closed || lease.cdp !== target.cdp || lease.targetId !== target.targetId)) {
      view.lease = null;
      void detachLease(lease);
      lease = null;
    }
    const reused = !!lease && (!!lease.sessionId || !!lease.session);
    if (!lease) lease = view.lease = newLease(target);
    const first = await runOnLease(view, lease, target);
    if (first.ok) return first.shot;
    if (!first.sendFailed) throw first.error;
    const canRetry = reused && !lease.closed && view.lease === lease;
    if (view.lease === lease) view.lease = null;
    void detachLease(lease);
    if (!canRetry) throw first.error;
    const fresh = view.lease = newLease(target);
    const retry = await runOnLease(view, fresh, target);
    if (retry.ok) return retry.shot;
    if (retry.sendFailed) {
      if (view.lease === fresh) view.lease = null;
      void detachLease(fresh);
    }
    throw retry.error;
  };
  const refresh = (view: View, source: LiveSource) => {
    if (view.taking || now() - Math.max(view.frame?.takenAt ?? -Infinity, view.failedAt) < intervalMs) return view.taking;
    const work = isTarget(source) ? captureTarget(view, source) : capture(source);
    const taking = within(work, timeoutMs).then(shot => {
      if (view.taking !== taking) return;
      const digest = createHash('sha256').update(shot.data).digest('base64url');
      view.frame = view.frame?.digest === digest ? {...view.frame, takenAt: now(), title: shot.title, url: shot.url}
        : {...shot, digest, at: ++serial, takenAt: now()};
    }, () => {
      if (view.taking === taking) {
        view.failedAt = now();
        if (view.lease && view.lease.inFlight > 0) void releaseView(view);
      }
    }).finally(() => { if (view.taking === taking) view.taking = null; });
    return view.taking = taking;
  };
  return {
    /** → null when the chat has no page and no picture; else its view, with the picture only when newer than `since`. */
    async read(key: string, source: LiveSource | null, {since = 0, live}: {since?: number; live: boolean}): Promise<BrowserLiveView | null> {
      let view = views.get(key);
      if (!source) {
        if (view) void releaseView(view);
        if (!view?.frame) return null;
      }
      if (!view) {
        views.set(key, view = {targetId: null, frame: null, taking: null, failedAt: -Infinity, lease: null});
        for (const [oldestKey, oldestView] of views) {
          if (views.size <= maxChats) break;
          void releaseView(oldestView);
          views.delete(oldestKey);
        }
      } else {
        views.delete(key);
        views.set(key, view);
      }
      if (source && source.targetId !== view.targetId) {
        void releaseView(view);
        Object.assign(view, {targetId: source.targetId, frame: null, taking: null, failedAt: -Infinity});
      } else if (!source || !isTarget(source) || (view.lease && view.lease.cdp !== source.cdp)) {
        void releaseView(view);
      }
      if (source && (live || !view.frame && view.failedAt === -Infinity)) await refresh(view, source);
      if (source && isTarget(source) && live && view.lease && view.lease.cdp === source.cdp && view.lease.targetId === source.targetId && view.lease.inFlight === 0) {
        armIdle(view, view.lease);
      }
      const {frame} = view;
      return {kind: 'browser', live: !!source && live, at: frame?.at ?? 0, title: frame?.title ?? null, url: frame?.url ?? sourceUrl(source) ?? null,
        ...frame && frame.at > since && {image: `data:image/jpeg;base64,${frame.data}`, width: frame.width, height: frame.height}};
    },
    forget(key: string) {
      const view = views.get(key);
      if (view) void releaseView(view);
      views.delete(key);
    },
    async close() {
      const detaches: Promise<void>[] = [];
      for (const view of views.values()) detaches.push(releaseView(view));
      views.clear();
      await Promise.all(detaches);
    },
  };
}

/** The view a phone shows for a chat: the Mac window while the phone drives it, else what it asked for (`prefer`, from
 * the tool the transcript shows running), else the Mac window while Computer Use still holds it, else the browser page, else the Mac window's last picture. */
export async function readLiveView({prefer, mac, browser, held = () => false}: {prefer?: 'browser' | 'mac' | undefined; mac(): Promise<MacRead | null>;
  browser(): Promise<BrowserLiveView | null>; held?: () => boolean}): Promise<LiveView | null> {
  const asMac = (view: MacRead | null): MacLiveView | null => view && {kind: 'mac', app: view.app, title: view.title ?? null, live: view.live, needs: view.needs ?? null, at: view.at,
    controllable: view.controllable === true, controlled: view.controlled === true,
    ...view.image ? {image: view.image, width: view.width, height: view.height, corner: view.corner ?? 0} : {}};
  // While the phone drives the Mac window (`held`, asked without taking a picture), that is what it shows.
  if (held()) { const driven = asMac(await mac()); if (driven) return driven; }
  if (prefer === 'browser') return await browser() ?? asMac(await mac());
  const window = asMac(await mac());
  if (prefer === 'mac' || window?.live) return window ?? await browser();
  return await browser() ?? window;
}
