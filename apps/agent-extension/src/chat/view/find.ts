export const SEARCH_BLOCK_TAGS = ['address', 'article', 'blockquote', 'br', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'p', 'pre', 'section', 'td', 'th', 'tr'] as const;
const BLOCK = `${SEARCH_BLOCK_TAGS.join(', ')}, span.line, pre > code > span, .chat-step__detail, .chat-diff__line, .chat-command__text, .chat-detail__title, .chat-detail__host, .chat-diff__file, .chat-diff__folder`;
export const normalFind = (text: string) => text.toLocaleLowerCase().replace(/\s+/g, ' ');
const CHROME = '[data-find-ignore], [hidden], [aria-hidden="true"], .chat-day, .chat-fold, .chat-step__counts, .chat-step__error';
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Read the rendered text in order. Its original offsets still point into syntax tokens and other inline spans. */
export function renderedMatch(root: HTMLElement, needle: string, occurrence: number): Range | undefined {
  if (!needle) return undefined;
  let text = '';
  const runs: {node: Text; from: number; to: number}[] = [];
  const separator = () => { if (text && !/\s$/.test(text)) text += ' '; };
  const visit = (node: Node) => {
    if (node.nodeType === node.TEXT_NODE) {
      const start = text.length;
      text += (node as Text).data;
      if (text.length > start) runs.push({node: node as Text, from: start, to: text.length});
      return;
    }
    if (node.nodeType !== node.ELEMENT_NODE) return;
    const element = node as Element;
    if (element.matches(CHROME)) return;
    const block = element.matches(BLOCK);
    if (block) separator();
    for (const child of node.childNodes) visit(child);
    if (block) separator();
  };
  visit(root);

  const pattern = new RegExp(needle.split(' ').map(escaped).join('\\s+'), 'giu');
  for (const match of text.matchAll(pattern)) {
    if (occurrence-- !== 0) continue;
    const from = match.index;
    const to = from + match[0].length;
    const start = runs.find(run => run.from <= from && from < run.to);
    const end = runs.find(run => run.from < to && to <= run.to);
    if (!start || !end) return undefined;
    const range = root.ownerDocument.createRange();
    range.setStart(start.node, from - start.from);
    range.setEnd(end.node, to - end.from);
    return range;
  }
}

/** A range can collapse when Markdown or syntax coloring replaces its text nodes. Reacquire it while its turn is mounted. */
export function watchRenderedMatch(list: HTMLElement, turnKey: string, needle: string, occurrence: number, onRange: (range: Range | undefined) => void, role?: 'user' | 'assistant'): () => void {
  const view = list.ownerDocument.defaultView;
  if (!view) return () => {};
  const selector = `[data-turn="${view.CSS.escape(turnKey)}"]`;
  let frame: number | undefined;
  let range: Range | undefined;
  const show = () => {
    frame = undefined;
    const turn = list.querySelector<HTMLElement>(selector);
    const root = role ? Array.from(turn?.querySelectorAll<HTMLElement>(`[data-role="${role}"]`) ?? []).at(role === 'user' ? 0 : -1) : turn;
    if (range && root?.contains(range.commonAncestorContainer) && normalFind(range.toString()) === needle) return;
    range = root ? renderedMatch(root, needle, occurrence) : undefined;
    // Library also accepts words in different parts of a message. Anchor the first visible matching word.
    if (root && role && !range) {
      for (const word of needle.replace(/^[“”‘’"'`]+|[“”‘’"'`]+$/g, '').split(' ')) {
        range = renderedMatch(root, word, 0);
        if (range) break;
      }
    }
    if (root && role && !range) {
      range = root.ownerDocument.createRange();
      range.selectNodeContents(root);
      range.collapse(true);
    }
    onRange(range);
  };
  const observer = new view.MutationObserver(() => {
    frame ??= view.requestAnimationFrame(show);
  });
  observer.observe(list, {subtree: true, childList: true, characterData: true});
  show();
  return () => {
    observer.disconnect();
    if (frame !== undefined) view.cancelAnimationFrame(frame);
  };
}
