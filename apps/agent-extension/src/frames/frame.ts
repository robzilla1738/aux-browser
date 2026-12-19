import {HOST_KEY} from '../content/frame-host.ts';

export type Fields = Record<string, unknown>;
export type Link = {
  /** A message to the host; the frame's id is added. */
  send(type: string, fields?: Fields): void;
  /** Messages from the host. */
  onMessage(handler: (message: {type: string} & Fields) => void): void;
  /**
   * Reports the measuring element's size as `<type>`, now and whenever it changes; what it returns reports again at once,
   * for a frame whose content changes while its host keeps it hidden (no animation frame or observer reaches it then).
   */
  reportSize(element: HTMLElement, type: string): () => void;
};

/** The route and parameters in the hash: `#/<route>/?data=<encoded>`. `data` is JSON, URI-encoded, then base64 with - and _ and no padding. */
export function addressOf(hash: string): {route: string; parameters: Fields} | undefined {
  const [, route, query = ''] = /^#\/([a-z-]+)\/?(?:\?(.*))?$/.exec(hash) ?? [];
  const data = new URLSearchParams(query).get('data');
  if (!route || !data) return undefined;
  try {
    const parameters = JSON.parse(decodeURIComponent(atob(data.replaceAll('-', '+').replaceAll('_', '/')))) as Fields;
    return typeof parameters?.frameId === 'string' && parameters.frameId !== '' ? {route, parameters} : undefined;
  } catch {
    return undefined;
  }
}

/** The size to report: the larger of the scroll size and the box, rounded up; nothing while either is zero. */
export function measured(element: {scrollWidth: number; scrollHeight: number; getBoundingClientRect(): {width: number; height: number}}): {width: number; height: number} | undefined {
  const box = element.getBoundingClientRect();
  const size = {width: Math.ceil(Math.max(element.scrollWidth, box.width)), height: Math.ceil(Math.max(element.scrollHeight, box.height))};
  return size.width && size.height ? size : undefined;
}

/** How soon a frame measures again while its content has no size yet. */
export const FIRST_RETRY_MS = 50;

/** The frame's end of its host's channel. */
export type HostPort = Pick<MessagePort, 'postMessage' | 'close' | 'onmessage'>;

/**
 * The frame's link to its host, once the host has shown it is the host (content/frame-host.ts). The page around the frame
 * can post anything to this window, a port of its own included, so a window message is only ever an offered port, and a
 * port is the host's only if its first message is the key the content script gives over the extension's own messaging
 * (`hostKey`), for this very address. Any other port is closed; with no key (a frame some page embedded) nothing starts.
 */
export function hostLink(frame: Pick<Window, 'addEventListener' | 'removeEventListener'>, frameId: string, hash: string, hostKey: () => Promise<string | undefined>, link: (port: HostPort) => Link): Promise<Link> {
  return new Promise(resolve => {
    const waiting: HostPort[] = [];
    let key: string | undefined;
    let isTaken = false;
    const consider = (port: HostPort) => {
      port.onmessage = ({data}) => {
        const first = data as {type?: unknown; key?: unknown; hash?: unknown} | null;
        if (isTaken || first?.type !== HOST_KEY || first.key !== key || first.hash !== hash) return port.close();
        isTaken = true;
        frame.removeEventListener('message', offered);
        resolve(link(port));
      };
    };
    const offered = (event: Event) => {
      const [port] = (event as MessageEvent).ports ?? [];
      if (!port) return;
      if (key === undefined) waiting.push(port);
      else consider(port);
    };
    frame.addEventListener('message', offered);
    void hostKey().then(given => given, () => undefined).then(given => {
      if (typeof given === 'string' && given) return (key = given), waiting.splice(0).forEach(consider);
      frame.removeEventListener('message', offered);
      waiting.splice(0).forEach(port => port.close());
    });
  });
}

export function createLink(frame: Window, frameId: string, port: HostPort): Link {
  // What the host says before the frame is listening waits for it.
  let early: ({type: string} & Fields)[] | undefined = [];
  let handle: (message: {type: string} & Fields) => void = message => void early?.push(message);
  port.onmessage = ({data}) => {
    if (typeof (data as {type?: unknown} | null)?.type === 'string') handle(data as {type: string} & Fields);
  };
  const send: Link['send'] = (type, fields = {}) => port.postMessage({type, frameId, ...fields});
  return {
    send,
    onMessage(handler) {
      handle = handler;
      early?.forEach(handler);
      early = undefined;
    },
    reportSize(element, type) {
      let last = '';
      let isWaiting = false;
      /** Whether there was a size to report. */
      const report = (): boolean => {
        isWaiting = false;
        const size = measured(element);
        if (!size) return false;
        if (`${size.width}x${size.height}` === last) return true;
        last = `${size.width}x${size.height}`;
        frame.document.body.style.width = `${size.width}px`;
        frame.document.body.style.height = `${size.height}px`;
        send(type, size);
        return true;
      };
      // At most once per animation frame.
      const soon = () => (isWaiting ? undefined : ((isWaiting = true), frame.requestAnimationFrame(report)));
      new ResizeObserver(soon).observe(element);
      // The first report is made now, and again shortly while nothing is laid out yet: the host keeps the frame hidden
      // until it arrives, and Chrome renders no hidden cross-origin frame, so neither an animation frame nor the observer would come.
      const first = () => void (report() || frame.setTimeout(first, FIRST_RETRY_MS));
      first();
      return () => void report();
    },
  };
}

/** Only explicit overrides belong on the root. CSS follows the system as it paints each frame. */
export function applyFrameScheme(root: Pick<HTMLElement, 'classList'>, options: {isIncognito?: boolean}): 'dark' | 'light' | 'system' {
  if (options.isIncognito) {
    root.classList.remove('light');
    root.classList.add('dark');
  }
  if (root.classList.contains('dark')) return 'dark';
  return root.classList.contains('light') ? 'light' : 'system';
}

/** An element with its class, attributes, and children. */
export function make<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string, attributes: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[Tag] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

const SVG = 'http://www.w3.org/2000/svg';
/** A 24-grid stroke icon from its path data, at a size. */
export function icon(paths: string, size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of Object.entries({viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'})) svg.setAttribute(name, value);
  for (const d of paths.split('|')) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
export const ICONS = {
  /** circle-x: the close of the translate pill and the Lasso card (capture-overlays.md). */
  circleX: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0|m15 9-6 6|m9 9 6 6',
  translate: 'm5 8 6 6|m4 14 6-6 2-3|M2 5h12|M7 2h1|m22 22-5-10-5 10|M14 18h6',
  arrow: 'M5 12h14|m12 5 7 7-7 7',
  chevron: 'm6 9 6 6 6-6',
  sliders: 'M21 4h-7|M10 4H3|M21 12h-9|M8 12H3|M21 20h-5|M12 20H3|M14 2v4|M8 10v4|M16 18v4',
  up: 'm5 12 7-7 7 7|M12 19V5',
  /** check: a copy shortcut that has copied. */
  check: 'M20 6 9 17l-5-5',
} as const;
/** The arch mark, from assets/brand/arch-mark.svg, drawn in the current colour. */
export function archMark(size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of Object.entries({viewBox: '0 0 80 80', width: String(size), height: String(size), fill: 'currentColor', 'aria-hidden': 'true'})) svg.setAttribute(name, value);
  // The arch and the chevron inside it, as assets/brand/arch-mark.svg draws the mark.
  for (const d of [
    'm40.02 10.25c-17.45 0-31.34 15.33-31.34 33.27v21c0 2.47 2.51 3.44 4.6 2.1 7.21-5.48 11.98-15.6 11.98-25.54v-0.81c0-8.41 6.94-14.73 14.73-14.73 7.8 0 14.7 6.69 14.7 14.73v0.81c0 10.31 4.89 20.08 11.99 25.53 2.07 1.38 4.56 0.39 4.56-2l-0.15-20.46c0-19.06-13.61-33.9-31.07-33.9z',
    'm50.38 52.49-7.44-12.09c-0.62-1.08-1.79-1.67-2.99-1.67s-2.37 0.71-3.01 1.77l-7.35 12.02c-0.7 1.2-0.35 2.87 0.84 3.79 1.14 0.8 2.74 0.5 3.78-0.38 1.87-1.62 3.73-2.8 5.71-2.8 2.11 0 4.07 1.24 5.88 2.8 1.09 0.88 2.57 1.18 3.78 0.43 1.24-0.81 1.5-2.56 0.8-3.87z',
  ]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** A Lasso shortcut's own icon, by the name it saves (settings-lasso.md: sparkles, summary, translate, terminal, image), as Settings draws it. */
export const SHORTCUT_ICONS: Readonly<Record<string, string>> = {
  sparkles: 'M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z|M20 2v4|M22 4h-4|M6 20a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  summary: 'M21 5H3|M15 12H3|M17 19H3',
  translate: 'm5 8 6 6|m4 14 6-6 2-3|M2 5h12|M7 2h1|m22 22-5-10-5 10|M14 18h6',
  terminal: 'm7 11 2-2-2-2|M11 13h4|M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z|M11 9a2 2 0 1 1-4 0 2 2 0 0 1 4 0|m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21',
};
