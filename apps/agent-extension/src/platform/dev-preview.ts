import type {Port} from '../worker/chrome.ts';

export const DEV_PREVIEW_PORT = 'aux-dev-preview';
export const MIN_PREVIEW_EDGE = 240;
export const MAX_PREVIEW_EDGE = 2560;

export type PreviewSize = {width: number; height: number};
export type PreviewComponent = {label: string; selector: string; text?: string; role?: string; name?: string};
export type PreviewCapture = {image?: string; size: PreviewSize; url: string; component?: PreviewComponent};
type PreviewCommand =
  | {kind: 'bind'; tabId: number; address: string}
  | {kind: 'resize'; size: PreviewSize | null}
  | {kind: 'capture' | 'pick' | 'cancel-pick'};
export type PreviewRequest = PreviewCommand & {id: number};
type PreviewReply = {id: number; result?: unknown; error?: string};

export function isPreviewSize(value: unknown): value is PreviewSize {
  if (!value || typeof value !== 'object') return false;
  const {width, height} = value as Partial<PreviewSize>;
  return [width, height].every(edge => typeof edge === 'number' && Number.isInteger(edge) && edge >= MIN_PREVIEW_EDGE && edge <= MAX_PREVIEW_EDGE);
}

export function localPreviewAddress(address: unknown): URL | null {
  const url = typeof address === 'string' ? URL.parse(address) : null;
  return url && ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password ? url : null;
}

export type DevPreview = {
  resize(size: PreviewSize | null): Promise<void>;
  capture(): Promise<PreviewCapture>;
  pick(): Promise<PreviewCapture>;
  cancelPick(): Promise<void>;
  close(): void;
  onClosed(listener: () => void): () => void;
};

type PreviewBrowser = {
  auxBrowserPreferences: {openInSplitView?(input: {url: string}): Promise<{tabId?: number}>};
  runtime: {connect(connectInfo: {name: string}): Port};
};

export function browserDevPreview(browser: PreviewBrowser): ((address: string) => Promise<DevPreview | null>) | undefined {
  if (!browser.auxBrowserPreferences?.openInSplitView || !browser.runtime?.connect) return undefined;
  return async address => {
    if (!localPreviewAddress(address)) return null;
    const {tabId} = await browser.auxBrowserPreferences.openInSplitView!({url: address});
    if (tabId === undefined) return null;

    return bindDevPreview(browser, tabId, address);
  };
}

/** Attach controls to the original inspected tab. The worker checks its window, mode and origin. */
export async function bindDevPreview(browser: Pick<PreviewBrowser, 'runtime'>, tabId: number, address: string): Promise<DevPreview | null> {
  let port: Port;
  try { port = browser.runtime.connect({name: DEV_PREVIEW_PORT}); }
  catch { return null; }
  let sequence = 0;
  let closed = false;
  const listeners = new Set<() => void>();
  const pending = new Map<number, {resolve(value: unknown): void; reject(error: Error): void}>();
  const onClosed = () => {
    closed = true;
    for (const call of pending.values()) call.reject(new Error('closed'));
    pending.clear();
    for (const listener of listeners) listener();
    listeners.clear();
  };
  port.onDisconnect.addListener(onClosed);
  port.onMessage.addListener(message => {
    const reply = message as PreviewReply;
    const call = pending.get(reply.id);
    if (!call) return;
    pending.delete(reply.id);
    if (reply.error) call.reject(new Error(reply.error));
    else call.resolve(reply.result);
  });
  const ask = (command: PreviewCommand) => {
    if (closed) return Promise.reject(new Error('closed'));
    const id = ++sequence;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, {resolve, reject});
      try { port.postMessage({id, ...command}); }
      catch (failure) {
        pending.delete(id);
        reject(failure);
      }
    });
  };
  const close = () => {
    if (closed) return;
    onClosed();
    port.disconnect();
  };
  try {
    await ask({kind: 'bind', tabId, address});
  } catch {
    close();
    return null;
  }
  return {
    async resize(size) { await ask({kind: 'resize', size}); },
    async capture() { return await ask({kind: 'capture'}) as PreviewCapture; },
    async pick() { return await ask({kind: 'pick'}) as PreviewCapture; },
    async cancelPick() { await ask({kind: 'cancel-pick'}); },
    close,
    onClosed(listener) {
      if (closed) listener();
      else listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** A port transfer stays on the inspected host, at the user's current route, even after an SPA navigation. */
export function routeAtPort(address: string | undefined, origin: string, port: number) {
  const url = localPreviewAddress(address);
  if (!url || url.origin !== origin || !Number.isInteger(port) || port < 1 || port > 65535) return;
  url.port = String(port);
  return url.href;
}
