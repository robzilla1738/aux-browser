import type {Port} from './chrome.ts';
import type {Slot} from './state.ts';
import {withEntry, withoutEntry} from './state.ts';

export type PageSelection = Record<string, unknown> & {text: string; tabId: number};
export type Selections = Record<string, PageSelection>;

export type SelectionContext = {
  /** From a tab's content script; `null` clears. Answers what is now stored. */
  update(tabId: number | undefined, selection: unknown): Promise<{selection: PageSelection | null}>;
  get(tabId: unknown): Promise<{selection: PageSelection | null}>;
  /** A page that wants every change. */
  subscribe(port: Port): void;
  /** The tab closed, started loading or changed address. */
  clear(tabId: number): Promise<void>;
};

export function selectionName(text: string, selectionKind: unknown, elementSummary: unknown): string {
  const name = (selectionKind === 'region' && typeof elementSummary === 'string' && elementSummary ? elementSummary : text).replace(/\s+/g, ' ').trim();
  if (!name) return selectionKind === 'region' ? 'Selected area' : 'Selected text';
  return name.length <= 72 ? name : `${name.slice(0, 69).trimEnd()}...`;
}

export const SELECTION_TEXT_LIMIT = 400_000;

/** The selection rebuilt with only the fields a chat attachment has; undefined for blank text. */
function normalized(selection: unknown, tabId: number): PageSelection | undefined {
  if (typeof selection !== 'object' || selection === null) return undefined;
  const {text: given, selectionKind, sourceKind, requestKey, previewImage, elementSummary, elements} = selection as Record<string, unknown>;
  if (typeof given !== 'string' || !given.trim()) return undefined;
  const text = given.slice(0, SELECTION_TEXT_LIMIT);
  const kept = {id: `selection:${tabId}:${requestKey}`, type: 'selection', text, name: selectionName(text, selectionKind, elementSummary), selectionKind, sourceKind, requestKey, previewImage, elementSummary, elements};
  return {...Object.fromEntries(Object.entries(kept).filter(([, value]) => value !== undefined)), text, tabId};
}

export function createSelectionContext(state: Slot<Selections>): SelectionContext {
  const subscribers = new Set<Port>();

  /** The tab's selection stored; when storage refuses the record, other tabs' largest go first until it is taken. */
  async function storeFitting(tabId: number, selection: PageSelection) {
    const evicted = new Set<number>();
    const withoutEvicted = (all: Selections) => {
      let next = all;
      for (const id of evicted) next = withoutEntry(next, id);
      return withEntry(next, tabId, selection);
    };
    for (;;) {
      try {
        await state.update(withoutEvicted);
        return;
      } catch (failure) {
        const others = Object.entries(await state.read()).filter(([id]) => {
          const other = Number(id);
          return other !== tabId && !evicted.has(other);
        });
        if (!others.length) throw failure;
        const size = (entry: unknown) => JSON.stringify(entry).length;
        const [largest] = others.reduce((a, b) => (size(b[1]) > size(a[1]) ? b : a));
        evicted.add(Number(largest));
      }
    }
  }

  async function store(tabId: number, selection: PageSelection | undefined) {
    const before = await state.read();
    if (!selection && !(tabId in before)) return;
    if (selection) await storeFitting(tabId, selection);
    else await state.update(all => withoutEntry(all, tabId));
    for (const port of subscribers) port.postMessage({type: 'page-selection-context:event', tabId, selection: selection ?? null});
  }

  return {
    async update(tabId, selection) {
      if (tabId === undefined) return {selection: null};
      const kept = normalized(selection, tabId);
      await store(tabId, kept);
      return {selection: kept ?? null};
    },
    async get(tabId) {
      return {selection: (typeof tabId === 'number' ? (await state.read())[tabId] : undefined) ?? null};
    },
    subscribe(port) {
      subscribers.add(port);
      port.onDisconnect.addListener(() => void subscribers.delete(port));
    },
    clear: tabId => store(tabId, undefined),
  };
}
