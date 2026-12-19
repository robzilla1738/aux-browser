
export type ReactInfo = {isReact: boolean; components: string[]; source?: {fileName: string; lineNumber?: number}};

const COMPONENTS_KEPT = 16;

/**
 * Run in the page's world: for the first element a selector finds, the names of the components it sits in
 * (innermost first) and, in a development build, the file it was written in. Self-contained, since it is
 * sent to the page as source; `root` is only for tests.
 */
export function readReact(selectors: string[], root: {querySelector(selector: string): object | null} = document): ReactInfo {
  type Fiber = {type?: unknown; return?: Fiber | null; _debugSource?: {fileName?: string; lineNumber?: number}};
  const fiberOf = (node: object): Fiber | undefined => {
    const key = Object.keys(node).find(name => name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'));
    return key ? ((node as Record<string, unknown>)[key] as Fiber) : undefined;
  };
  for (const selector of selectors) {
    let node: object | null = null;
    try {
      node = root.querySelector(selector);
    } catch {
      continue;
    }
    const fiber = node && fiberOf(node);
    if (!fiber) continue;
    const components: string[] = [];
    let source: ReactInfo['source'];
    for (let at: Fiber | null | undefined = fiber; at && components.length < 16; at = at.return) {
      const type = at.type as {displayName?: unknown; name?: unknown} | string | undefined;
      // Host elements have a string type; components are functions or classes with a name.
      const name = typeof type === 'function' || (typeof type === 'object' && type !== null) ? String((type as {displayName?: unknown}).displayName || (type as {name?: unknown}).name || '') : '';
      if (name && /^[A-Z]/.test(name)) components.push(name);
      if (!source && at._debugSource?.fileName) source = {fileName: String(at._debugSource.fileName), ...(typeof at._debugSource.lineNumber === 'number' ? {lineNumber: at._debugSource.lineNumber} : {})};
    }
    return {isReact: true, components, ...(source ? {source} : {})};
  }
  return {isReact: false, components: []};
}

export type RegionCode = {kind: 'react' | 'html'; codexPrompt: string};
/** A cap on markup: a size measure (`length`, or `linkSize` for an address) and the room, with the words a comment says
 * where it was cut. */
export type Fit = {room: number; size(markup: string): number; note?: string};

const ELEMENT = 1, TEXT = 3;
const SHOW_COMMENT = 0x80; // NodeFilter.SHOW_COMMENT
/** Elements whose text is written as it is, not escaped (HTML's serialization). */
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript']);

/** A markup's length once it is URI-encoded into an address: encodeURIComponent's, with `'`, which an address's query
 * encodes too, counted at its encoded length. */
export const linkSize = (markup: string): number => encodeURIComponent(markup).length + 2 * (markup.split("'").length - 1);

const markupOf = (node: Node): string => {
  if (node.nodeType === ELEMENT) return (node as Element).outerHTML;
  if (node.nodeType !== TEXT) return '';
  const data = (node as Text).data;
  const parent = node.parentNode as Element | null;
  return parent?.localName && RAW_TEXT.has(parent.localName) ? data : data.replaceAll('&', '&amp;').replaceAll(' ', '&nbsp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
};

/** As many whole nodes as fit: the first that does not is opened, filled the same way and closed, and the cut is
 * marked with the note. `room` already leaves the note its space. */
function fitted(nodes: Node[], room: number, fit: Fit, separator: string): {markup: string; isCut: boolean} {
  let markup = '';
  for (const node of nodes) {
    const gap = markup ? separator : '';
    const whole = gap + markupOf(node);
    const size = fit.size(whole);
    if (size <= room) {
      markup += whole;
      room -= size;
      continue;
    }
    const note = fit.note ? `<!-- ${fit.note} -->` : '';
    if (node.nodeType === ELEMENT) {
      const element = node as Element;
      const shell = (element.cloneNode(false) as Element).outerHTML, close = `</${element.localName}>`;
      const open = gap + shell.slice(0, -close.length);
      const inside = room - fit.size(open) - fit.size(close);
      // An element with an end tag; a void one, like a text, is whole or not at all.
      if (shell.endsWith(close) && inside >= 0) {
        const inner = fitted([...element.childNodes], inside, fit, '');
        return {markup: markup + open + inner.markup + (inner.isCut ? '' : note) + close, isCut: true};
      }
    }
    return {markup: markup + note, isCut: true};
  }
  return {markup, isCut: false};
}

/** The circled elements' code: each one's markup as the page has it now, in page order, one after another, with comments
 * (React's hydration markers among them) left out. Each element is copied node for node into an inert document, which
 * has no window, so nothing of the page loads or runs and no markup is parsed from text. With a `fit`, as much as fits,
 * cut at an element's edge. */
export function regionMarkup(elements: Element[], document: Document, fit?: Fit): {markup: string; isCut: boolean} {
  const inert = document.implementation.createHTMLDocument('');
  const nodes = elements.map(element => {
    const copy = inert.importNode(element, true);
    const walker = inert.createTreeWalker(copy, SHOW_COMMENT);
    const comments: Node[] = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    for (const comment of comments) comment.parentNode?.removeChild(comment);
    return copy;
  });
  if (!fit) return {markup: nodes.map(markupOf).join('\n'), isCut: false};
  return fitted(nodes, fit.room - (fit.note ? fit.size(`<!-- ${fit.note} -->`) : 0), fit, '\n');
}

/** The prompt's markup is at most this long, before it is tidied. */
export const SNIPPET_LIMIT = 24_000;

/** The region's markup tidied for the prompt: comments and scripts out, white space between tags collapsed. */
export function htmlSnippet(markup: string): string {
  return markup
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/>\s+</g, '><')
    .trim();
}

/** The code record, on any page: `info` is what the page's world said about React, if it said anything. `snippet` is the
 * region's markup cut to SNIPPET_LIMIT; the prompt's wording is Aux's own and only the agent reads it. */
export function regionCode(info: ReactInfo | undefined, page: {url: string; selector: string; snippet: {markup: string; isCut: boolean}}): RegionCode {
  const components = info?.isReact ? info.components.slice(0, COMPONENTS_KEPT) : [];
  const kind = components.length ? 'react' : 'html';
  const lines = [
    kind === 'react' ? `Change this React component on the page at ${page.url}.` : `Change this part of the page at ${page.url}.`,
    ...(components.length ? [`Components, innermost first: ${components.join(' < ')}`] : []),
    ...(info?.isReact && info.source ? [`Source: ${info.source.fileName}${info.source.lineNumber === undefined ? '' : `:${info.source.lineNumber}`}`] : []),
    `Element: ${page.selector}`,
    '',
    '```html',
    htmlSnippet(page.snippet.markup),
    '```',
    ...(page.snippet.isCut ? [`(The markup goes on: it was cut at an element's edge to ${SNIPPET_LIMIT} characters.)`] : []),
  ];
  return {kind, codexPrompt: lines.join('\n')};
}
