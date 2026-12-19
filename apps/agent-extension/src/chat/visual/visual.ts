
import {CARD_STYLES, drawTrends} from './card.ts';

export const SETTLE_MS = 1_500;
export const FIRST_HEIGHT = 160;
const LEAST = 80;
const MOST = 2_000;
export const THEME_STYLE_ID = 'aux-visual-theme-v2';
export const DOCUMENT_MESSAGE = 'aux-visual-document-v2';

/** A document that ends in </html> is drawn at once; any other waits until it has not changed for 1.5 s. */
export const isFinished = (html: string): boolean => /<\/html\s*>\s*$/i.test(html);

/** The document's <title> text, trimmed, else "Visual". */
export function titleOf(html: string, fallback: string): string {
  const text = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim();
  return text ? decode(text) : fallback;
}
const decode = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ({amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'"})[name]!);

/** A reported height the card takes: a finite number above 0, clamped to 80 to 2,000 and rounded up. */
export function heightOf(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.ceil(Math.min(MOST, Math.max(LEAST, value)));
}

// ---- Pictures from the chat's files (step 1)

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i;
const PLACE = /^(?:(?:\.\/)?(?:tmp|artifacts|output)\/|\/|[A-Za-z]:[\\/])/;
const LONGEST = 2_048;

/** Every quoted string (single, double or back quotes) or CSS url(…) that names a picture of the chat, once each. */
export function pictureReferences(html: string): string[] {
  const found = new Set<string>();
  for (const [, , quoted] of html.matchAll(/(["'`])([^"'`\n]{1,2048}?)\1/g)) found.add(quoted!);
  for (const [, bare] of html.matchAll(/url\(\s*([^)"'\s]{1,2048})\s*\)/g)) found.add(bare!);
  return [...found].filter(reference => reference.length <= LONGEST && PLACE.test(reference) && IMAGE.test(reference));
}

/**
 * The chat-file path a reference names: `./` dropped, and nothing that climbs out with `..`. An absolute path is a
 * file of this chat only inside the chat's own folder, which the daemon keeps at `<account root>/sessions/<chat id>`
 * (getSessionTaskDir); it becomes the path within that folder. Any other absolute path is not this chat's file.
 */
export function chatPath(reference: string, chatId: string): string | undefined {
  const path = reference.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.split('/').includes('..')) return undefined;
  if (!/^(\/|[A-Za-z]:\/)/.test(path)) return path;
  const folder = `/sessions/${chatId}/`;
  const at = path.indexOf(folder);
  return at < 0 ? undefined : path.slice(at + folder.length) || undefined;
}

/** Puts each picture's data in place of its path, wherever the path is quoted or in a url(…). */
export function withPictures(html: string, pictures: ReadonlyMap<string, string>): string {
  let result = html;
  for (const [reference, data] of pictures) {
    const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(["'\`])${escaped}\\1`, 'g'), `$1${data}$1`).replace(new RegExp(`url\\(\\s*${escaped}\\s*\\)`, 'g'), `url(${data})`);
  }
  return result;
}

// ---- The theme (the names the visualize skill uses, made from Aux's tokens)

/** Each name the visualize skill reads, and the Aux token it is made from. */
export const THEME_FROM: readonly (readonly [string, string])[] = [
  ['--background', '--aux-page'],
  ['--foreground', '--aux-text'],
  ['--muted', '--aux-muted'],
  ['--muted-foreground', '--aux-muted-text'],
  ['--primary', '--aux-primary'],
  ['--primary-foreground', '--aux-primary-text'],
  ['--secondary', '--aux-secondary'],
  ['--secondary-foreground', '--aux-secondary-text'],
  ['--accent', '--aux-accent'],
  ['--accent-foreground', '--aux-accent-text'],
  ['--popover', '--aux-popover'],
  ['--popover-foreground', '--aux-popover-text'],
  ['--surface-primary', '--aux-surface-1'],
  ['--surface-secondary', '--aux-surface-2'],
  ['--border', '--aux-border'],
  ['--input', '--aux-border-input'],
  ['--ring', '--aux-ring'],
  ['--brand', '--aux-brand'],
  ['--destructive', '--aux-destructive'],
  ['--success', '--aux-success'],
  ['--radius', '--aux-radius-base'],
];
const CHARTS = {light: ['#0d9488', '#d97706', '#9333ea', '#e11d48', '#65a30d'], dark: ['#2dd4bf', '#fbbf24', '#c084fc', '#fb7185', '#a3e635']} as const;

export type Scheme = 'light' | 'dark';

/** The theme a visual is given: each skill name from its Aux token (empty ones left out), the charts and the fonts. */
export function themeVariables(read: (token: string) => string, scheme: Scheme): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const [name, token] of THEME_FROM) {
    const value = read(token).trim();
    if (value) variables[name] = value;
  }
  if (variables['--brand']) variables['--chart-1'] = variables['--brand'];
  CHARTS[scheme].forEach((colour, index) => (variables[`--chart-${index + 2}`] = colour));
  return {...variables, '--font-sans': read('--aux-font').trim() || 'system-ui, sans-serif',
    '--font-mono': read('--aux-font-mono').trim() || 'ui-monospace, monospace'};
}

const clean = (value: string) => value.replace(/[;{}<>]/g, '');
/** The `:root` rule of the theme: the scheme and the variables, each value without `; { } < >`. */
export const rootRule = (variables: Record<string, string>, scheme: Scheme): string =>
  `:root{color-scheme:${scheme};${Object.entries(variables)
    .map(([name, value]) => `${name}:${clean(value)};`)
    .join('')}}`;
const BASE = `
html, body {
  font: 14px / 1.5 var(--font-sans);
  color: var(--foreground);
  background-color: transparent;
  -webkit-font-smoothing: antialiased;
  scrollbar-width: none;
}
html::-webkit-scrollbar, body::-webkit-scrollbar { display: none; }
body { margin: 0; }
a { color: var(--brand); }
code, pre, kbd, samp { font-family: var(--font-mono); }
`;

// ---- The helper, which runs inside the visual (it may use nothing from outside itself)

export function visualHelper() {
  const post = (message: object) => parent.postMessage(message, '*');
  let last = 0;
  const measure = () => {
    const root = document.documentElement;
    const height = Math.ceil(root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height);
    if (height === last) return;
    last = height;
    post({jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: {height}});
  };
  const sizes = new ResizeObserver(measure);
  sizes.observe(document.documentElement);
  document.addEventListener('DOMContentLoaded', () => (document.body ? sizes.observe(document.body) : undefined, measure()));
  addEventListener('load', measure);
  addEventListener('message', event => {
    const data = event.data;
    if (event.source !== parent || !data || data.jsonrpc !== '2.0' || data.method !== 'ui/notifications/host-context-changed') return;
    const style = document.getElementById('aux-visual-theme-v2');
    if (!style) return;
    const theme = data.params?.theme === 'dark' ? 'dark' : 'light';
    const variables = Object.entries((data.params?.styles?.variables ?? {}) as Record<string, unknown>).filter(([name, value]) => /^--[a-z0-9-]+$/.test(name) && typeof value === 'string');
    const rule = `:root{color-scheme:${theme};${variables.map(([name, value]) => `${name}:${String(value).replace(/[;{}<>]/g, '')};`).join('')}}`;
    const text = style.textContent ?? '';
    style.textContent = rule + text.slice(text.indexOf('}') + 1);
  });
  document.addEventListener(
    'click',
    event => {
      if (!event.isTrusted) return;
      const link = (event.target as Element | null)?.closest?.('a[href]');
      if (!link) return;
      let url: URL;
      try {
        url = new URL(link.getAttribute('href')!, document.baseURI);
      } catch {
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      event.preventDefault();
      post({jsonrpc: '2.0', method: 'ui/open-link', params: {url: url.href}});
    },
    true,
  );
}

// ---- Putting it at the start of <head> (step 2)

const RAW = ['script', 'style', 'textarea', 'title', 'template', 'iframe', 'noscript', 'noembed', 'noframes', 'xmp'].join('|');

/** Where the head's insides start, else where a head can go, skipping comments and raw-text elements. */
function insertionPoint(html: string): {at: number; wrap: 'none' | 'head' | 'document'} {
  const skipped: [number, number][] = [];
  for (const match of html.matchAll(new RegExp(`<!--[\\s\\S]*?-->|<(${RAW})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, 'gi'))) skipped.push([match.index, match.index + match[0].length]);
  const first = (pattern: RegExp) => [...html.matchAll(pattern)].find(match => !skipped.some(([start, end]) => match.index >= start && match.index < end));
  const head = first(/<head(?:\s[^>]*)?>/gi);
  if (head) return {at: head.index + head[0].length, wrap: 'none'};
  const opening = first(/<html(?:\s[^>]*)?>/gi) ?? first(/<!doctype[^>]*>/gi);
  if (opening) return {at: opening.index + opening[0].length, wrap: 'head'};
  return {at: 0, wrap: 'document'};
}

/** The document as it is posted: charset and viewport where missing, the theme style and the helper first in <head>. */
export function prepared(html: string, variables: Record<string, string>, scheme: Scheme): string {
  const parts = [
    /<meta[^>]+charset/i.test(html.slice(0, 4_096)) ? '' : '<meta charset="utf-8">',
    /<meta[^>]+name=["']?viewport/i.test(html) ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="${THEME_STYLE_ID}">${rootRule(variables, scheme)}${BASE}${html.includes('aux-card') ? CARD_STYLES : ''}</style>`,
    `<script>(${visualHelper.toString()})()</script>`,
    html.includes('aux-trend') ? `<script>document.addEventListener('DOMContentLoaded', ${drawTrends.toString()})</script>` : '',
  ].join('');
  const {at, wrap} = insertionPoint(html);
  const inserted = wrap === 'none' ? parts : `<head>${parts}</head>`;
  return wrap === 'document' ? `<!doctype html>${inserted}${html}` : html.slice(0, at) + inserted + html.slice(at);
}

// ---- Messages from the frame

type Rpc = {jsonrpc?: unknown; method?: unknown; params?: {height?: unknown; url?: unknown}};

/** A size report's height, clamped, or nothing for any other message. */
export const reportedHeight = (data: unknown): number | undefined => {
  const message = data as Rpc | null;
  return message?.jsonrpc === '2.0' && message.method === 'ui/notifications/size-changed' ? heightOf(message.params?.height) : undefined;
};

/** A link the visual asks to open: an http or https address, or nothing. */
export function linkToOpen(data: unknown): string | undefined {
  const message = data as Rpc | null;
  if (message?.jsonrpc !== '2.0' || message.method !== 'ui/open-link' || typeof message.params?.url !== 'string') return undefined;
  try {
    const url = new URL(message.params.url);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export const contextChanged = (variables: Record<string, string>, scheme: Scheme) => ({jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {theme: scheme, styles: {variables}}});
