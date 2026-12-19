import {extractBlocksFromApc, type ObservedTarget} from '../browser/aux-actor-observe.ts';
import {matchPositions} from '../browser/bounded-regex.ts';
import {parseChain} from '../browser/selectors.ts';
import {budgetOf, roomNote} from './snapshot.ts';
import {RESULT_BUDGET_BYTES} from '../tools/common.ts';

export interface Block {
  type: 'heading' | 'para' | 'rule' | 'code' | 'quote' | 'item' | 'row';
  text: string;
  /** For a table row: its table, and whether it is a header row. */
  table?: number;
  header?: boolean;
  /** A partial block returned from the isolated world. */
  charStart?: number;
  moreText?: boolean;
}
interface Extracted {transient?: boolean; missing?: boolean; loading?: boolean; title: string; url: string; blocks: Block[]; cut: boolean; skipped?: number; tableHeader?: Block}
export interface ReadablePage {
  targetId: string;
  closed?: boolean;
  targetClosed?: boolean;
  pendingUrl?: string | undefined;
  url(): string;
  inWorld<T>(fn: (...args: never[]) => unknown, arg?: unknown): Promise<T>;
}
export interface ReadOptions {find?: string | RegExp | {source: string; flags?: string}; context?: number; offset?: number; charOffset?: number; maxChars?: number; selector?: string; links?: boolean}

/** Runs in the page's isolated world: the readable blocks of the chosen root. Self-contained (its source is injected). With
 * `part`, it stops once the blocks from `part.offset` on hold more than `part.chars` (marked as cut): a part is read, not the
 * whole page, so any offset of any page can be read. Without it (a search) the whole page is read. */
export function extractBlocks(script: unknown, {selector, selectorSteps, links, part, research}: {research?: boolean; selector?: string; selectorSteps?: unknown[]; links?: boolean; part?: {offset: number; chars: number; charOffset?: number}}): Extracted {
  const doc = document, title = doc.title, url = location.href;
  if (doc.readyState === 'loading' && !doc.body) return {loading: true, title, url, blocks: [], cut: false};
  const textOf = (element: Element | null) => ((element as HTMLElement | null)?.innerText ?? element?.textContent ?? '').length;
  const pageLength = textOf(doc.body);
  let root: Element | null, strip = false;
  if (selector) {
    const finder = script as {find?(steps: unknown): Element[]} | undefined;
    const queryFallback = () => {
      try { return doc.querySelector(selector); }
      catch { return null; }
    };
    root = finder?.find?.(selectorSteps ?? [{kind: 'css', selector}])?.[0] ?? queryFallback();
    if (!root) return {missing: true, title, url, blocks: [], cut: false};
  } else {
    const mains = [...doc.querySelectorAll('main, [role=main]')].sort((a, b) => textOf(b) - textOf(a)), articles = doc.querySelectorAll('article');
    if (mains[0] && textOf(mains[0]) >= Math.min(1500, pageLength / 4)) root = mains[0];
    else if (articles.length === 1 && textOf(articles[0]!) >= pageLength / 2) root = articles[0]!;
    else {
      root = doc.body;
      strip = true;
    }
  }
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'VIDEO', 'AUDIO', 'IFRAME', 'EMBED', 'OBJECT', 'CANVAS', 'SVG', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'OPTION', 'DATALIST', 'METER', 'PROGRESS']);
  const CHROME = 'nav, footer, aside, [role=banner], [role=navigation], [role=contentinfo], [role=complementary], [role=search], search';
  const BLOCK = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|ASIDE|NAV|FIGURE|FIGCAPTION|DL|DT|DD|ADDRESS|DETAILS|SUMMARY|FORM|FIELDSET|CENTER|DIALOG|H[1-6]|PRE|BLOCKQUOTE|UL|OL|LI|TABLE|HR)$/;
  const hidden = (element: Element) => {
    if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return true;
    if (element.tagName === 'DIALOG' && !element.hasAttribute('open')) return true;
    const style = getComputedStyle(element);
    return style.display === 'none' || style.visibility === 'hidden';
  };
  const collect = (stripChrome: boolean): Extracted => {
    const left = (element: Element) => SKIP.has(element.tagName) || hidden(element)
      || (stripChrome && (element.matches(CHROME) || (element.matches('header, [role=banner]') && !element.closest('article, main, [role=main]'))));
    const blocks: Block[] = [];
    let skipped = 0, inPart = 0, cut = false, tables = 0, priorHeader: Block | undefined, tableHeader: Block | undefined;
  const push = (block: Block) => {
    if (cut || !block.text.trim()) return;
    if (!part) {
      blocks.push(block);
      return;
    }
    if (skipped < part.offset) {
      skipped++;
      if (block.header) priorHeader = block;
      return;
    }
    if (inPart >= part.chars) { cut = true; return; }
    const charStart = !blocks.length ? Math.min(part.charOffset ?? 0, block.text.length) : 0;
    if (!blocks.length && block.type === 'row' && priorHeader?.table === block.table) tableHeader = priorHeader;
    let end = Math.min(block.text.length, charStart + part.chars - inPart);
    if (end < block.text.length && end > charStart && /[\uD800-\uDBFF]/.test(block.text[end - 1]!)) end--;
    const text = block.text.slice(charStart, end);
    cut = end < block.text.length;
    blocks.push({...block, text, charStart, moreText: cut});
    inPart += text.length + 2;
  };
  // Node types by number and slots by tag name, so nothing here depends on the page's constructors.
  const TEXT = 3, ELEMENT = 1;
  const childrenOf = (node: Node): Node[] => {
    if (node.nodeName === 'SLOT') {
      const assigned = (node as HTMLSlotElement).assignedNodes({flatten: true});
      return assigned.length ? assigned : [...node.childNodes];
    }
    const element = node as Element;
    return element.shadowRoot ? [...element.shadowRoot.childNodes] : [...node.childNodes];
  };
  /** A run of inline content as one line of text (iterative to handle arbitrarily deep DOMs). */
  const inline = (start: Node): string => {
    const rootParts: string[] = [];
    const visited = new Set<Node>();
    type InlineFrame = {done: false; node: Node; target: string[]} | {done: true; element: Element; parts: string[]; target: string[]};
    const stack: InlineFrame[] = [{done: false, node: start, target: rootParts}];
    while (stack.length) {
      const frame = stack.pop()!;
      if (frame.done) {
        const inner = frame.parts.join('');
        if (frame.element.tagName === 'CODE' && !frame.element.closest('pre')) {
          if (inner.trim()) frame.target.push(`\`${inner.trim()}\``);
        } else if (frame.element.tagName === 'A' && links && (frame.element as HTMLAnchorElement).href && inner.trim()) {
          const targetUrl = new URL((frame.element as HTMLAnchorElement).href, location.href);
          frame.target.push(`[${inner.trim()}](${targetUrl.origin === location.origin ? targetUrl.pathname + targetUrl.search + targetUrl.hash : targetUrl.href})`);
        } else if (inner) {
          frame.target.push(inner);
        }
        continue;
      }
      const {node, target} = frame;
      if (node.nodeType === TEXT) {
        target.push((node.textContent ?? '').replace(/\s+/g, ' '));
        continue;
      }
      if (node.nodeType !== ELEMENT || visited.has(node)) continue;
      const element = node as Element;
      if (left(element)) continue;
      if (element.tagName === 'IMG') {
        const alt = (element as HTMLImageElement).alt;
        if (alt) target.push(`[image: ${alt}]`);
        continue;
      }
      if (element.tagName === 'BR') {
        target.push('\n');
        continue;
      }
      visited.add(node);
      const parts: string[] = [];
      stack.push({done: true, element, parts, target});
      const kids = childrenOf(element);
      for (let i = kids.length - 1; i >= 0; i--) stack.push({done: false, node: kids[i]!, target: parts});
    }
    return rootParts.join('');
  };
  const tidy = (text: string) => text.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  const tableOf = (table: HTMLTableElement) => {
    const rows = [...table.rows].filter(row => !left(row));
    const columns = rows.reduce((width, row) => Math.max(width, row.cells.length), 0);
    if (table.caption) push({type: 'para', text: tidy(inline(table.caption))});
    const id = tables++;
    for (const [index, row] of rows.entries()) {
      if (cut) break;
      const cells = [...row.cells], values = cells.map(cell => tidy(inline(cell)).replace(/\n/g, ' ').replace(/\|/g, '\\|'));
      if (rows.length < 2 || columns < 2) {
        push({type: 'para', text: values.filter(Boolean).join(' · ')});
        continue;
      }
      const header = index === 0 && cells.some(cell => cell.tagName === 'TH') && cells.every(cell => cell.tagName === 'TH' || !cell.textContent?.trim());
      const line = `| ${[...values, ...Array(columns - values.length).fill('')].join(' | ')} |`;
      push({type: 'row', table: id, header, text: header ? `${line}\n| ${Array(columns).fill('---').join(' | ')} |` : line});
    }
  };
  /** The blocks of an element and its nested lists (iterative to handle arbitrarily deep DOMs). */
  const seenBlocks = new Set<Node>([root!]);
  type BlockTask =
    | {kind: 'walk'; children: Node[]; index: number; run: string; list?: {depth: number}}
    | {kind: 'list'; tag: string; children: Node[]; index: number; number: number; depth: number};
  const tasks: BlockTask[] = [{kind: 'walk', children: childrenOf(root!), index: 0, run: ''}];
  while (tasks.length && !cut) {
    const task = tasks.pop()!;
    if (task.kind === 'walk') {
      let {index, run} = task;
      const {children, list} = task;
      let paused = false;
      while (index < children.length && !cut) {
        const child = children[index++]!;
        if (child.nodeType !== ELEMENT) {
          run += inline(child);
          continue;
        }
        const element = child as Element;
        if (left(element)) continue;
        const tag = element.tagName;
        if (!BLOCK.test(tag) && !element.shadowRoot) {
          run += inline(element);
          continue;
        }
        const pendingText = tidy(run);
        run = '';
        if (pendingText) push({type: 'para', text: pendingText});
        if (cut) break;
        if (/^H[1-6]$/.test(tag)) push({type: 'heading', text: `${'#'.repeat(Number(tag[1]))} ${tidy(inline(element)).replace(/\n/g, ' ')}`});
        else if (tag === 'HR') push({type: 'rule', text: '---'});
        else if (tag === 'PRE') push({type: 'code', text: `\`\`\`\n${(element.textContent ?? '').replace(/\n$/, '')}\n\`\`\``});
        else if (tag === 'BLOCKQUOTE') push({type: 'quote', text: tidy(inline(element)).split('\n').map(line => `> ${line}`).join('\n')});
        else if (tag === 'UL' || tag === 'OL') {
          if (!seenBlocks.has(element)) {
            seenBlocks.add(element);
            tasks.push({kind: 'walk', children, index, run: '', ...list ? {list} : {}});
            tasks.push({kind: 'list', tag, children: childrenOf(element), index: 0, number: Number(element.getAttribute('start') ?? 1), depth: list ? list.depth + 1 : 0});
            paused = true;
            break;
          }
        } else if (tag === 'TABLE') {
          tableOf(element as HTMLTableElement);
        } else if (!seenBlocks.has(element)) {
          seenBlocks.add(element);
          tasks.push({kind: 'walk', children, index, run: '', ...list ? {list} : {}});
          tasks.push({kind: 'walk', children: childrenOf(element), index: 0, run: '', ...list ? {list} : {}});
          paused = true;
          break;
        }
      }
      if (!paused && !cut) {
        const trailing = tidy(run);
        if (trailing) push({type: 'para', text: trailing});
      }
      continue;
    }
    let {index, number} = task;
    const {tag, children, depth} = task;
    while (index < children.length && !cut) {
      const child = children[index++]!;
      if (child.nodeType !== ELEMENT) continue;
      const item = child as Element;
      if (item.tagName !== 'LI' || left(item)) continue;
      // The item's own pieces (without nested lists): a few short ones are one line joined by " · ".
      const pieces: string[] = [];
      let run = '';
      const nested: Element[] = [];
      for (const grand of childrenOf(item)) {
        const element = grand.nodeType === ELEMENT ? grand as Element : undefined;
        if (element && (element.tagName === 'UL' || element.tagName === 'OL')) nested.push(element);
        else if (element && BLOCK.test(element.tagName)) {
          if (tidy(run)) pieces.push(tidy(run));
          run = '';
          if (!left(element)) {
            const inner = tidy(inline(element));
            if (inner) pieces.push(inner);
          }
        } else run += inline(grand);
      }
      if (tidy(run)) pieces.push(tidy(run));
      const few = pieces.length > 1 && pieces.length <= 5 && pieces.every(piece => piece.length <= 80 && !piece.includes('\n'));
      const text = (few ? pieces.join(' · ') : pieces.join(' ')).replace(/\n/g, ' ');
      const marker = tag === 'OL' ? `${number++}. ` : '- ';
      if (text) push({type: 'item', text: `${'  '.repeat(depth)}${marker}${text}`});
      if (nested.length && !cut) {
        tasks.push({kind: 'list', tag, children, index, number, depth});
        for (let i = nested.length - 1; i >= 0; i--) {
          const sub = nested[i]!;
          if (seenBlocks.has(sub)) continue;
          seenBlocks.add(sub);
          tasks.push({kind: 'list', tag: sub.tagName, children: childrenOf(sub), index: 0, number: Number(sub.getAttribute('start') ?? 1), depth: depth + 1});
        }
        break;
      }
    }
  }
    return {title, url, blocks, cut, ...skipped && {skipped}, ...tableHeader && {tableHeader}};
  };
  let extracted = collect(strip);
  if (strip && !extracted.blocks.length && !extracted.skipped) extracted = collect(false);
  // A hash can name a route rather than an anchor. A history-driven view or a
  // still-changing document needs another read before answering a new question.
  if (research && (doc.readyState === 'loading' || (location.hash && !doc.querySelector(':target')) ||
      doc.defaultView?.history.state != null || doc.querySelector('[aria-busy="true"]'))) extracted.transient = true;
  return extracted;
}

const TIGHT = new Set(['item', 'quote', 'row']);
/** Blocks joined: list items, quotes and table rows on consecutive lines, the others a blank line apart. */
function join(blocks: (Block | '…')[]): string {
  let out = '';
  blocks.forEach((block, index) => {
    if (index) {
      const before = blocks[index - 1]!;
      out += block !== '…' && before !== '…' && TIGHT.has(block.type) && before.type === block.type ? '\n' : '\n\n';
    }
    out += block === '…' ? '…' : block.text;
  });
  return out;
}
const size = (text: string) => Buffer.byteLength(text);
const indexOfPart = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));
/** A complete Unicode prefix within a byte budget. Its UTF-16 length is the next string offset. */
function bytePrefix(text: string, bytes: number): string {
  const buffer = Buffer.allocUnsafe(Math.min(bytes, text.length * 3));
  const written = buffer.write(text);
  return buffer.toString('utf8', 0, written);
}

/** The text answer for blocks read from a page (the head line, then a part or the matches). */
export function formatRead(read: Extracted, options: ReadOptions, inElement: boolean, room = RESULT_BUDGET_BYTES): string {
  const note = roomNote(options.maxChars, room, '[Aux]'), shown = formatPart(read, options, inElement, budgetOf(options.maxChars, room));
  return note ? `${shown}\n\n${note}` : shown;
}
function formatPart(read: Extracted, {find, context, offset = 0, charOffset = 0}: ReadOptions, inElement: boolean, fit: number): string {
  const head = `${read.title} — ${read.url}`, budget = Math.max(100, fit - size(head) - 300), all = read.blocks, start = indexOfPart(offset);
  const skipped = read.skipped ?? 0, total = skipped + all.length;
  if (skipped && !all.length) return `${head}\n\n[Aux] End of page (${skipped} blocks).`;
  if (!all.length) return `${head}\n\n[Aux] No readable text was found${inElement ? ' in that element' : ''}. Use snapshot(page) to see the page's elements.`;
  if (find !== undefined && find !== '') {
    const pattern = typeof find === 'string' ? undefined : find instanceof RegExp ? find : new RegExp(find.source, find.flags ?? '');
    const label = typeof find === 'string' ? find : String(pattern), needle = typeof find === 'string' ? find.toLowerCase() : '';
    const positions = pattern ? matchPositions(pattern, all.map(block => block.text)) : all.map(block => block.text.toLowerCase().indexOf(needle));
    const count = positions.reduce((sum, at) => sum + Number(at >= 0), 0);
    if (!count) return `${head}\n\n[Aux] No text matches "${label}" in the ${all.length} blocks of this page.`;
    if (start >= count) return `${head}\n\n[Aux] End of matches for "${label}" (${count} matching blocks).`;
    const around = Math.min(5, indexOfPart(context ?? 1)), kept = new Map<number, Block>(), headers = new Map<number, number>();
    let heading = -1, used = 0, seen = 0, shown = 0;
    for (const [match, block] of all.entries()) {
      if (block.type === 'heading') heading = match;
      if (block.header && block.table !== undefined) headers.set(block.table, match);
      const at = positions[match]!;
      if (at < 0 || seen++ < start) continue;
      const wanted = new Set<number>([match]);
      if (heading >= 0) wanted.add(heading);
      const header = block.table === undefined ? undefined : headers.get(block.table);
      if (header !== undefined) wanted.add(header);
      for (let index = Math.max(0, match - around); index <= Math.min(all.length - 1, match + around); index++) wanted.add(index);
      const added = [...wanted].filter(index => !kept.has(index)), cost = added.reduce((sum, index) => sum + size(all[index]!.text) + 5, 0);
      if (used + cost > budget) {
        if (shown) break;
        // Keep the first match reachable even when the block or surrounding context exceeds the whole response.
        const from = Math.max(0, at - 80), piece = bytePrefix(block.text.slice(from), Math.max(64, budget - 100));
        const text = (from ? '…' : '') + piece + (from + piece.length < block.text.length ? '…' : '');
        kept.set(match, {...block, text: `${text} [Aux] Read block with { offset: ${match} }.`});
        shown++;
        break;
      }
      for (const index of added) kept.set(index, all[index]!);
      used += cost;
      shown++;
    }
    const picked: (Block | '…')[] = [];
    let last = -1;
    for (const [index, block] of [...kept].sort(([a], [b]) => a - b)) {
      if (last >= 0 && index > last + 1) picked.push('…');
      picked.push(block);
      last = index;
    }
    const next = start + shown;
    const tail = `[Aux] ${count} block${count === 1 ? '' : 's'} match${count === 1 ? 'es' : ''} "${label}".` +
      (next < count ? ` Showing matches ${start + 1}–${next}. Continue the same find with { offset: ${next} }.` : '');
    return `${head}\n\n${join(picked)}\n\n${tail}`;
  }
  if (start >= total) return `${head}\n\n[Aux] End of page (${total} blocks).`;
  const firstIndex = start - skipped, first = all[firstIndex]!, part: Block[] = [];
  let end = firstIndex, character = indexOfPart(charOffset), used = 0;
  if (first.type === 'row' && !first.header && !character) {
    const header = read.tableHeader ?? all.find(block => block.header && block.table === first.table);
    if (header && size(header.text) + 6 < budget) { part.push(header); used = size(header.text) + 2; }
  }
  for (; end < all.length; end++) {
    const block = all[end]!, text = block.text.slice(Math.max(0, character - (block.charStart ?? 0))), cost = size(text) + 2;
    if (used + cost > budget || block.moreText) {
      if (end > firstIndex && ((cost <= budget && !block.moreText) || budget - used < 400 || !text)) break;
      const piece = bytePrefix(text, Math.max(4, budget - used - 2));
      part.push({...block, text: piece});
      character += piece.length;
      break;
    }
    part.push({...block, text});
    character = 0;
    used += cost;
  }
  const more = end < all.length || read.cut;
  const cursor = `offset: ${skipped + end}` + (character ? `, charOffset: ${character}` : '');
  const tail = more ? `\n\n[Aux] Blocks ${start + 1}–${skipped + end + Number(character > 0)} of ${total}${read.cut ? '+' : ''}. Read on with readPage(page, { ${cursor} }), or search with { find }.` : '';
  return `${head}\n\n${join(part)}${tail}`;
}

/** The REPL's `readPage(page?, options?)`; the first argument may be the options. `access` is the chat's read check. */
/** `room`: the turn's result budget, which no part outgrows whatever `maxChars` asks. `observeNative`: optional browser-native
 * `AuxActor.observeTarget` reader (skips isolated-world script injection and avoids reattaching parked user tabs). */
export function createReader({currentPage, access, room = () => RESULT_BUDGET_BYTES, observeNative}: {
  currentPage(): ReadablePage | null;
  access?: ((page: ReadablePage) => Promise<void>) | undefined;
  room?: () => number;
  observeNative?: ((targetId: string) => Promise<ObservedTarget | null>) | undefined;
}) {
  return async (pageOrOptions?: unknown, maybeOptions?: unknown): Promise<string> => {
    const given = pageOrOptions && typeof pageOrOptions === 'object' && 'targetId' in pageOrOptions;
    const page = (given ? pageOrOptions : currentPage()) as ReadablePage | null, options = ((given ? maybeOptions : pageOrOptions) ?? {}) as ReadOptions;
    if (!page) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    await access?.(page);
    let read: Extracted;
    const searching = options.find !== undefined && options.find !== '', offset = Math.max(0, Math.floor(Number(options.offset) || 0));
    const part = searching ? undefined : {offset, charOffset: indexOfPart(options.charOffset), chars: budgetOf(options.maxChars, room())};
    const readInWorld = async (): Promise<Extracted> => {
      let selectorSteps: unknown[] | undefined;
      if (options.selector) {
        try { selectorSteps = parseChain([options.selector]); } catch {}
      }
      try {
        return await page.inWorld<Extracted>(extractBlocks as never, {selector: options.selector, ...selectorSteps ? {selectorSteps} : {}, links: options.links === true,
          ...part ? {part} : {}});
      } catch {
        throw new Error('The page could not be read. Take a snapshot instead.');
      }
    };
    const native = !options.selector && observeNative && !page.closed && !page.targetClosed
      ? await observeNative(page.targetId).catch(() => null)
      : null;
    if (native) {
      read = extractBlocksFromApc(native.observation, native.apc, {links: options.links === true, ...part ? {part} : {}});
      const staleBlank = (!read.url || read.url === 'about:blank') && page.url() && page.url() !== 'about:blank';
      if (!read.loading && !read.skipped && (!read.blocks.length || staleBlank)) {
        const domRead = await readInWorld().catch(() => null);
        if (domRead && (domRead.loading || domRead.blocks.length || (domRead.url && domRead.url !== 'about:blank'))) read = domRead;
      }
    } else {
      read = await readInWorld();
    }
    if (read.loading) throw new Error('The page is not ready to read yet.');
    if (read.missing) throw new Error(`Selector "${options.selector}" matched nothing on the page.`);
    if (!read.blocks.length && !read.skipped && (!read.url || read.url === 'about:blank')) {
      const expectedUrl = (page.url() && page.url() !== 'about:blank' ? page.url() : page.pendingUrl) || '';
      if (expectedUrl) throw new Error(`The page (${expectedUrl}) is still loading and not ready to read yet.`);
    }
    return formatRead(read, options, options.selector !== undefined, room());
  };
}
