import {RESULT_BUDGET_BYTES} from '../tools/common.ts';
import {bytes, diffTrees, type Handle, linesOf, openPart, outline, parseTree, search, sizeOf, type TreeNode} from './tree.ts';

export interface SnapshotPage {
  targetId: string;
  readonly documentId?: string | undefined;
  url(): string;
  snapshot(options: Record<string, unknown>): Promise<{tree: string; refs: number}>;
}
export interface SnapshotInput {
  maxChars?: number;
  find?: string | RegExp | {source: string; flags?: string};
  context?: number;
  expand?: string;
  interactive?: boolean;
  ref?: string;
  selector?: string;
  [option: string]: unknown;
}
export interface SnapshotAnswer {tree: string; diff: string; refs: number}

const TABS = 32, HANDLES = 400, DEFAULT_BUDGET_FLOOR = 32_768, DEFAULT_BUDGET_CEILING = 131_072;
/** The smallest budget a snapshot is shaped to. */
export const MIN_BUDGET = 1_500;
/** Default size when the caller leaves `maxChars` unset: scales generously with the model's turn result budget
 * (32 KB at the 40 KB floor, up to 128 KB on large-context models), never exceeding `room`. */
export const defaultBudget = (room = RESULT_BUDGET_BYTES) => Math.max(MIN_BUDGET, Math.min(room, Math.max(DEFAULT_BUDGET_FLOOR, Math.min(DEFAULT_BUDGET_CEILING, Math.floor(room / 2)))));
const explicit = (maxChars: unknown) => Number.isFinite(Number(maxChars)) && maxChars !== undefined ? Number(maxChars) : undefined;
/** The size a read is shaped to: what the model asks, or a generous share of `room` by default, never over `room`. */
export const budgetOf = (maxChars: unknown, room = RESULT_BUDGET_BYTES) => {
  const wanted = explicit(maxChars);
  return wanted === undefined ? defaultBudget(room) : Math.max(MIN_BUDGET, Math.min(room, wanted));
};
/** What a read says when the model asked for more than the turn has room for. */
export const roomNote = (maxChars: unknown, room = RESULT_BUDGET_BYTES, mark = '# note:') => {
  const wanted = explicit(maxChars);
  return wanted !== undefined && wanted > Math.max(MIN_BUDGET, room)
    ? `${mark} ${wanted} characters were asked for; this turn has room for ${Math.max(MIN_BUDGET, room)}, so this is fit to that.` : undefined;
};
/** `[tab=<the last 4 of the target id's letters and digits>]`. */
export const tabTag = (targetId: string) => targetId.replace(/[^A-Za-z0-9]/g, '').slice(-4).toLowerCase();
type SnapshotView = 'all' | 'interactive';
const viewOf = (options: {interactive?: unknown}): SnapshotView => (options.interactive ? 'interactive' : 'all');

interface TabMemory {
  documentId: string | undefined;
  url: string;
  /** The outline the model last saw, by view. */
  seen: Map<SnapshotView, string[]>;
  /** Most recent unscoped view successfully recorded for this URL. */
  lastViewKey?: SnapshotView;
  handles: Map<string, Handle & {options: Record<string, unknown>}>;
  ids: Map<string, string>;
  next: number;
  count: number;
}

/** `room`: the turn's result budget, which no snapshot outgrows whatever `maxChars` asks. */
export function createSnapshots({room = () => RESULT_BUDGET_BYTES}: {room?: () => number} = {}) {
  const tabs = new Map<string, TabMemory>();
  const current = (memory: TabMemory, page: SnapshotPage) => memory.url === page.url() && memory.documentId === page.documentId;
  /** The tab's memory, made (and moved to the newest) on use; another address clears what it held. */
  function memoryOf(page: SnapshotPage): TabMemory {
    let memory = tabs.get(page.targetId);
    if (memory) tabs.delete(page.targetId);
    if (!memory || !current(memory, page)) memory = {documentId: page.documentId, url: page.url(), seen: new Map(), handles: new Map(), ids: new Map(), next: 1, count: 0};
    tabs.set(page.targetId, memory);
    while (tabs.size > TABS) tabs.delete(tabs.keys().next().value!);
    return memory;
  }
  /** A handle's id: the same part keeps its id while the tab stays on its address. */
  const minter = (memory: TabMemory, options: Record<string, unknown>) => (handle: Handle) => {
    const key = JSON.stringify([handle, options]);
    let id = memory.ids.get(key);
    if (!id) {
      id = `x${memory.next++}`;
      memory.ids.set(key, id);
      memory.handles.set(id, {...handle, options});
      while (memory.handles.size > HANDLES) {
        const oldest = memory.handles.keys().next().value!;
        memory.handles.delete(oldest);
        for (const [stored, value] of memory.ids) if (value === oldest) memory.ids.delete(stored);
      }
    }
    return id;
  };

  /** The page's tree, its title line taken off. */
  async function read(page: SnapshotPage, options: Record<string, unknown>) {
    const {tree, refs} = await page.snapshot(options);
    const [first, ...rest] = tree.split('\n'), titled = first?.startsWith('- title:');
    return {root: parseTree(titled ? rest.join('\n') : tree), title: titled ? first!.replace(/^- title: /, '') : '""', refs};
  }
  const head = (page: SnapshotPage, title: string, part: boolean) => `- title: ${title} [tab=${tabTag(page.targetId)}]${part ? ' part' : ''}`;
  const compose = (notes: string[], titleLine: string, lines: string[]) => [...notes, titleLine, ...lines].join('\n');

  /** The outline of a whole read (2.1), with its note when parts were collapsed. */
  function outlined(root: TreeNode, room: number, mint: (handle: Handle) => string, part: boolean) {
    const fits = sizeOf(root).bytes <= room, lines = fits ? linesOf(root) : outline(root, room, mint);
    const note = fits ? [] : [`# note: large ${part ? 'part' : 'page'} (${sizeOf(root).lines} lines); parts are collapsed to fit. Open one with snapshot(page, { expand: "<its expand id>" }), search with { find }, or read the text with readPage(). Every ref shown works.`];
    return {lines, note};
  }

  async function snapshot(page: SnapshotPage, input: SnapshotInput = {}): Promise<SnapshotAnswer> {
    const note = roomNote(input.maxChars, room()), answer = await shaped(page, input, budgetOf(input.maxChars, room()));
    return note ? {...answer, tree: `${note}\n${answer.tree}`, diff: `${note}\n${answer.diff}`} : answer;
  }
  async function shaped(page: SnapshotPage, input: SnapshotInput, budget: number): Promise<SnapshotAnswer> {
    const {find, context, expand, maxChars: _, ...options} = input, memory = memoryOf(page);
    memory.count++;
    const scoped = options.ref !== undefined || options.selector !== undefined;
    // Opening a part (2.2): over a fresh read of what its outline was taken of.
    if (expand !== undefined) {
      const id = String(expand), stored = memory.handles.get(id), isRef = !stored && /^(?:f\d+)?e\d+$/.test(id);
      const readWith = stored?.options ?? Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'ref' && key !== 'selector'));
      const {root, title, refs} = await read(page, readWith), mint = minter(memory, readWith);
      const opened = stored || isRef ? openPart(root, stored ?? {ref: id}, budget - 400, mint) : undefined;
      if (!opened) {
        const now = outlined(root, budget - 400, mint, false);
        const why = stored || isRef ? `# note: "${id}" is not on the page any more; this is the page now.` : `# note: "${id}" is from another page or too old; this is the page now.`;
        const text = compose([why, ...now.note], head(page, title, false), now.lines);
        return {tree: text, diff: text, refs};
      }
      const more = opened.lines.some(line => / \[expand=x\d+\]$/.test(line));
      const text = compose([`# note: part of the page (${id}), ${opened.partLines} lines${more ? '; more of it opens the same way' : ''}.`], head(page, title, true), opened.lines);
      return {tree: text, diff: text, refs};
    }
    const {root, title, refs} = await read(page, options);
    // Attaching to a tab can supply its loader id for the first time during read().
    const observed = current(memory, page) ? memory : memoryOf(page);
    const mint = minter(observed, options);
    // Searching (2.3): a part of the page.
    if (find !== undefined && find !== '') {
      const pattern = typeof find === 'string' || find instanceof RegExp ? find : new RegExp(find.source, find.flags ?? '');
      const label = typeof pattern === 'string' ? pattern : String(pattern);
      const found = search(root, pattern, Math.min(10, Math.max(0, Number(context ?? 2))), budget - 400);
      const note = !found.matches ? `# note: no lines match "${label}".` : found.shown < found.matches
        ? `# note: ${found.matches} lines match "${label}"; the first ${found.shown} are shown, so narrow the search.` : `# note: ${found.matches} line${found.matches === 1 ? '' : 's'} match${found.matches === 1 ? 'es' : ''} "${label}".`;
      const text = compose([note], head(page, title, true), found.lines);
      return {tree: text, diff: text, refs};
    }
    const {lines, note} = outlined(root, budget - 400, mint, scoped);
    const text = compose(note, head(page, title, scoped), lines);
    // A scoped read is a part: the same text as tree and diff, and what was last seen is kept.
    if (scoped) return {tree: text, diff: text, refs};
    return {tree: text, diff: diffAgainst(observed, viewOf(options), lines, text, budget), refs};
  }

  /** The diff against what the model last saw read the same way (2.4); what it sees now becomes the last seen. */
  function diffAgainst(memory: TabMemory, view: SnapshotView, lines: string[], text: string, budget: number): string {
    const before = memory.seen.get(view);
    memory.seen.set(view, lines);
    memory.lastViewKey = view;
    if (!before) return text;
    const changed = diffTrees(parseTree(before.join('\n')), parseTree(lines.join('\n')), budget);
    if (!changed) return `# note: most of the page changed since the last snapshot; this is the page now.\n${text}`;
    if (!changed.added && !changed.removed) return 'No changes since the last snapshot.';
    return `# note: changes since the last snapshot (+${changed.added} -${changed.removed} lines). "+" is new, "-" is gone, unmarked lines are their unchanged parents.\n${changed.text}`;
  }

  /** For the change report (5): how the model last read the page, and whether it has seen it. */
  function lastView(page: SnapshotPage): {options: Record<string, unknown>; seen: string[]} | undefined {
    const memory = tabs.get(page.targetId);
    if (!memory || !current(memory, page) || !memory.lastViewKey) return undefined;
    const seen = memory.seen.get(memory.lastViewKey);
    if (!seen) return undefined;
    return {options: memory.lastViewKey === 'interactive' ? {interactive: true} : {}, seen};
  }
  /** The page read the way the model last read it, diffed against what it saw; with `commit`, what was read becomes the last
   * seen. For a change too large for a diff, `shown(budget)` is that read as a snapshot like any other, within `budget` bytes
   * (a snapshot's own at most). The caller commits once the diff or the snapshot is in the step's result: what is recorded
   * is the read at the size every later change is compared at, whatever room the printed one had. */
  async function changeSince(page: SnapshotPage, limits: {bytes: number; edits: number}): Promise<{diff?: {text: string; added: number; removed: number}; commit(): void; shown(budget: number): string} | undefined> {
    const last = lastView(page);
    if (!last) return undefined;
    const budget = defaultBudget(room());
    const memory = tabs.get(page.targetId)!, {root, title} = await read(page, last.options), mint = minter(memory, last.options), lines = outline(root, budget - 400, mint);
    const stillCurrent = () => tabs.get(page.targetId) === memory && lastView(page)?.seen === last.seen;
    if (!stillCurrent()) return undefined;
    const diff = diffTrees(parseTree(last.seen.join('\n')), parseTree(lines.join('\n')), limits.bytes);
    const tooBig = !diff || diff.added + diff.removed > limits.edits;
    return {...tooBig ? {} : {diff}, commit: () => {
      if (!stillCurrent()) return;
      const view = viewOf(last.options);
      memory.seen.set(view, lines);
      memory.lastViewKey = view;
    }, shown(available) {
      const now = outlined(root, Math.min(budget, available) - 400, mint, false);
      return compose(now.note, head(page, title, false), now.lines);
    }};
  }
  /** Clears remembered snapshot outlines & expand handles (for one tab or all tabs) on rewind or compaction so the
   * next snapshot prints the full view instead of a diff against history the model no longer sees. */
  function forgetSeen(targetId?: string) {
    if (targetId !== undefined) tabs.delete(targetId);
    else tabs.clear();
  }
  return {snapshot, lastView, changeSince, forgetSeen, clear: () => forgetSeen(), count: (targetId: string) => tabs.get(targetId)?.count ?? 0, bytes};
}
export type Snapshots = ReturnType<typeof createSnapshots>;
