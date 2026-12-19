import type {TurndownOptions} from 'turndown';
export interface ReadablePage {
  content: string;
  title: string;
  description: string;
  favicon: string;
  image?: string;
  domain?: string;
  site?: string;
  author?: string;
  published?: string;
  language?: string;
  wordCount?: number;
  [field: string]: unknown;
}
export interface ReadOptions {
  removeImages?: boolean;
  contentSelector?: string;
  [option: string]: unknown;
}

/** Under this many words a page may be read again from its whole body (point 10.4). */
export const SHORT_PAGE_WORDS = 150;
const words = (text: string | null | undefined) => (text ?? '').trim().split(/\s+/).filter(Boolean).length;

export async function htmlToReadableMarkdown({html, url = 'about:blank', options = {}, turndownOptions}: {html: string; url?: string; options?: ReadOptions; turndownOptions?: TurndownOptions}): Promise<ReadablePage> {
  const [{parseHTML}, loaded, {readableMarkdown}, mathml] = await Promise.all([import('linkedom'), import('defuddle/node'), import('./readable-markdown.ts'),
    // Optional, as today's: MathML without TeX converts only when this package loads.
    import('mathml-to-latex' as string).catch(() => undefined) as Promise<{MathMLToLaTeX?: {convert(mathml: string): string}} | undefined>]);
  // defuddle is CommonJS: bundled, its exports are the namespace's default.
  const {DefuddleClass} = loaded.default ?? loaded;
  /** 10.1 and 10.2: a document linkedom can be read from as a browser's would be. Made fresh for each reading,
   * since defuddle changes the document it reads. */
  const prepare = () => {
    const {document, window} = parseHTML(html) as unknown as {document: Document; window: {getComputedStyle?: unknown}};
    impliedStructure(document);
    Object.defineProperty(document, 'styleSheets', {value: [], configurable: true});
    if (typeof window.getComputedStyle !== 'function') window.getComputedStyle = () => ({display: '', getPropertyValue: () => ''});
    Object.defineProperty(document, 'URL', {value: url, configurable: true});
    for (const cell of document.querySelectorAll('[colspan]')) cell.removeAttribute('colspan');
    for (const icon of document.querySelectorAll('svg')) icon.remove();
    return document;
  };
  // 10.3: defuddle's class reads; its `content` stays HTML whatever `markdown` says.
  const read = (extra: ReadOptions = {}) => new DefuddleClass(prepare(), {markdown: true, removeContentPatterns: false, useAsync: false, ...options, ...extra, url}).parseAsync();
  let page = await read();
  // 10.4: a page whose main text is short but whose body has much more is read again from the body.
  if (options.contentSelector === undefined) {
    const found = page.wordCount ?? words(page.content), body = words(prepare().body?.textContent);
    if (found < SHORT_PAGE_WORDS && body > Math.max(5 * found, 100)) page = await read({contentSelector: 'body'});
  }
  // 10.5: today's own converter.
  const fromMathML = mathml?.MathMLToLaTeX ? (source: string) => mathml.MathMLToLaTeX!.convert(source) : undefined;
  const content = readableMarkdown(page.content ?? '', {...turndownOptions ? {turndownOptions} : {}, ...fromMathML ? {fromMathML} : {}});
  return {...page, content, title: page.title ?? '', description: page.description ?? '', favicon: resolveFavicon(page.favicon, url)};
}

/** What may stay in `<head>` before a page's body begins (HTML's "in head" insertion mode). */
const HEAD_ELEMENTS = new Set(['base', 'basefont', 'bgsound', 'link', 'meta', 'noframes', 'script', 'style', 'template', 'title']);

/** The `<html>`, `<head>` and `<body>` a browser's parser makes for a page that leaves them out (HTML's "before html" to
 * "in body" modes), which linkedom does not: a page of `<title>…</title><p>…</p>` kept its text outside the body defuddle
 * reads, so webfetch returned none of it. Head elements before the first other content go into the head, the rest into the
 * body, in order. A page that has its body is left as it is. */
export function impliedStructure(document: Document): void {
  const top = document.documentElement as Element | null;
  const isHtml = top?.localName === 'html';
  if (isHtml && [...top.children].some(child => child.localName === 'body' || child.localName === 'frameset')) return;
  const nodes = isHtml ? [...top.childNodes] : [...document.childNodes].filter(node => node.nodeType !== 10);
  const root = isHtml ? top : document.createElement('html');
  const head = (isHtml ? [...top.children].find(child => child.localName === 'head') : undefined) ?? document.createElement('head');
  const body = document.createElement('body');
  let inBody = false;
  for (const node of nodes) {
    if (node === head) continue;
    const element = node.nodeType === 1 ? node as Element : undefined, blank = node.nodeType === 3 && !node.textContent?.trim();
    if (!inBody && (blank || node.nodeType === 8 || (element && HEAD_ELEMENTS.has(element.localName)))) head.append(node);
    else {
      inBody = true;
      body.append(node);
    }
  }
  root.append(head, body);
  if (!isHtml) document.append(root);
}

/** The icon as defuddle finds it (point 9's order), resolved against the page's address; empty unless http or https. */
export function resolveFavicon(found: string | undefined, url: string): string {
  if (!found) return '';
  try {
    const resolved = new URL(found.trim(), url);
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : '';
  } catch {
    return '';
  }
}
