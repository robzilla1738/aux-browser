import type {ContentListener} from './registry.ts';

/** The route's parameters as the address carries them: JSON, URI-encoded, base64 with - and _ and no padding. */
export const encodeData = (parameters: object) => btoa(encodeURIComponent(JSON.stringify(parameters))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export const decodeData = (data: string): unknown => JSON.parse(decodeURIComponent(atob(data.replaceAll('-', '+').replaceAll('_', '/'))));
export const frameAddress = (page: string, route: string, parameters: object) => `${page}#/${route}/?data=${encodeData(parameters)}`;

/**
 * Where the frames live. iframe.html is web-accessible only by its dynamic address (the manifest's `use_dynamic_url`), which
 * `getURL` gives; the page loaded there still has the extension's own origin, so messages are checked and sent by that.
 */
export type FramePage = {address: string; origin: string; /** The extension's id and its messages to this content script, by which a frame asks for its host's key. */ id: string; onMessage: Asked};
type Asked = {addListener(listener: ContentListener): void; removeListener(listener: ContentListener): void};
export const framePage = (runtime: {id: string; getURL(path: string): string; onMessage: Asked}): FramePage => ({address: runtime.getURL('iframe.html'), origin: `chrome-extension://${runtime.id}`, id: runtime.id, onMessage: runtime.onMessage});

/** The window message that carries the host's port to its frame, and nothing else. */
export const HOST_PORT = 'aux-frame:port';
/** The host's first message on the channel, `{type, key, hash}`; and a frame's question to the content script, `{type, frameId}`, answered `{key}`. */
export const HOST_KEY = 'aux-frame:key';

/** A random v4 UUID. A content script runs in the page's context, and crypto.randomUUID exists only in a secure one: on a
 * plain http page it is missing and every frame failed to start. getRandomValues works on any page. */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type FrameMessage = {type: string; frameId?: string} & Record<string, unknown>;

export type FrameHost = {
  frameId: string;
  /** Sends the frame a message over their channel; one sent before the frame has taken its port waits in it. */
  post(message: FrameMessage): void;
  moveTo(x: number, y: number, isEased?: boolean): void;
  resize(width: number, height: number): void;
  setVisible(isVisible: boolean): void;
  contains(node: unknown): boolean;
  remove(): void;
};

export type FrameOptions = {
  /** The host element's name, for example `aux-selection-handle`. */
  tag: string;
  page: FramePage;
  route: string;
  parameters?: Record<string, unknown>;
  size: {width: number; height: number};
  onMessage(message: FrameMessage): void;
  allow?: string;
};

const TOP = 2147483647;
const EASE_MS = 120;

export function createFrameHost({tag, page, route, parameters = {}, size, onMessage, allow}: FrameOptions): FrameHost {
  const frameId = randomId();
  const {origin} = page;
  const host = document.createElement(tag);
  // `all: initial` first, so nothing the page styles reaches the host.
  host.style.cssText = `all:initial;position:fixed;top:0;left:0;z-index:${TOP};width:${size.width}px;height:${size.height}px;visibility:hidden;pointer-events:auto`;
  const key = randomId();
  const address = frameAddress(page.address, route, {...parameters, frameId});
  const frame = document.createElement('iframe');
  frame.src = address;
  frame.tabIndex = -1;
  frame.setAttribute('scrolling', 'no');
  if (allow) frame.allow = allow;
  // Chrome paints an opaque canvas behind a frame whose root's used color-scheme differs from its iframe element's. Both
  // are `light dark`, said outright, so both are the person's own scheme, which the frame's prefers-color-scheme then
  // follows too: `normal` here took the page's declared scheme instead (x.com's dark meta made every frame an opaque
  // white box under its dim, dev-ui-313), while the frame page's root was the person's (frames.css).
  frame.style.cssText = 'display:block;border:0;width:100%;height:100%;background:transparent;color-scheme:light dark';
  // Closed: the page's scripts cannot reach the iframe element through the host.
  host.attachShadow({mode: 'closed'}).append(frame);

  const channel = new MessageChannel();
  channel.port1.postMessage({type: HOST_KEY, key, hash: address.slice(address.indexOf('#'))});
  channel.port1.onmessage = event => onMessage(event.data as FrameMessage);
  // Once, to the first page loaded in the element: a page that is not the extension's gets nothing, and the port is spent.
  frame.addEventListener('load', () => frame.contentWindow?.postMessage({type: HOST_PORT}, origin, [channel.port2]), {once: true});
  const answer: ContentListener = (message, sender, respond) => {
    const asked = message as {type?: unknown; frameId?: unknown} | null;
    if (asked?.type !== HOST_KEY || asked.frameId !== frameId || (sender as {id?: unknown} | null)?.id !== page.id) return false;
    respond({key});
    return false;
  };
  page.onMessage.addListener(answer);
  // On the root element, not in the body: outside the page's own containers and their transforms.
  document.documentElement.append(host);

  return {
    frameId,
    post: message => channel.port1.postMessage(message),
    moveTo(x, y, isEased = false) {
      const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      host.style.transition = isEased && !reduced ? `transform ${EASE_MS}ms ease, width ${EASE_MS}ms ease, height ${EASE_MS}ms ease` : 'none';
      host.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
    },
    resize(width, height) {
      host.style.width = `${width}px`;
      host.style.height = `${height}px`;
    },
    setVisible: isVisible => void (host.style.visibility = isVisible ? 'visible' : 'hidden'),
    contains: node => node === host,
    remove() {
      page.onMessage.removeListener(answer);
      channel.port1.close();
      host.remove();
    },
  };
}
