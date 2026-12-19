// A list's selection mode on a page: the state, the keys, and the rows going once an action is done. The rules are
// selection.ts's; the bar and the checkboxes are Selection.tsx's.
import {useEffect, useRef, useState, type FocusEvent, type KeyboardEvent} from 'react';
import {actOnEach, groupState, groupToggled, kept, NOTHING, ranged, rowAfter, toggled, type GroupState, type Selection} from './selection.ts';

/** How long a removed row takes to close up (selection.css). */
export const LEAVE_MS = 180;
const NONE: ReadonlySet<string> = new Set();
/** Where a key is the control's own: a field's Escape and ⌘A, a dialog's and a menu's Escape. */
const OWN_KEYS = 'input:not([type="checkbox"]), textarea, select, [contenteditable], dialog, [popover]';

const rowsOf = (list: HTMLElement | null) => [...(list?.querySelectorAll<HTMLElement>('[data-row]') ?? [])];
const isStill = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export type Selecting = ReturnType<typeof useSelection>;

/**
 * `order`: the ids of the rows on show, top to bottom, once the list is read. The selection is only ever rows on show,
 * so a row that leaves the list (removed elsewhere, or no longer matching a search or filter) leaves the selection.
 * Spread `list` on the element around the rows, give each row `data-row={id}`, and give `opener` to the header's
 * Select button, where the focus goes when no row is left.
 */
export function useSelection(order: readonly string[] | undefined, initial?: readonly string[]) {
  const [stored, setStored] = useState<Selection | undefined>(() => (initial?.length ? {ids: new Set(initial)} : undefined));
  const [leaving, setLeaving] = useState(NONE);
  const [isBusy, setBusy] = useState(false);
  const [focusing, setFocusing] = useState<{id: string | undefined}>();
  const list = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  /** The row with the focus and the one before it: a ⇧-press that starts the mode ranges from the row the person was on. */
  const focused = useRef<[before: string | undefined, now: string | undefined]>([undefined, undefined]);
  const listed = useRef(order);
  listed.current = order;
  const selection = stored && order ? kept(stored, order) : stored;
  useEffect(() => void (selection !== stored ? setStored(selection) : undefined), [selection]);
  const isOn = selection !== undefined;
  const change = (next: (selection: Selection, order: readonly string[]) => Selection) => setStored(current => next(current && listed.current ? kept(current, listed.current) : (current ?? NOTHING), listed.current ?? []));
  const stop = () => setStored(undefined);
  const selectAll = () => change((current, rows) => ({...current, ids: new Set(rows)}));

  // Escape leaves the mode and ⌘A chooses every row on show, wherever the focus is on the page.
  useEffect(() => {
    if (!isOn) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || (event.target as Element | null)?.closest?.(OWN_KEYS)) return;
      if (event.key === 'Escape') stop();
      else if (event.key === 'a' && event.metaKey && !event.shiftKey && !event.altKey) selectAll();
      else return;
      event.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOn]);

  useEffect(() => {
    if (!focusing) return;
    (rowsOf(list.current).find(row => row.dataset.row === focusing.id)?.querySelector<HTMLElement>('a') ?? opener.current)?.focus();
    setFocusing(undefined);
  }, [focusing]);

  return {
    isOn,
    ids: selection?.ids ?? NONE,
    /** The rows closing up after an action removed them. */
    leaving,
    isBusy,
    opener,
    /** Enters the mode, with a row chosen where one asked for it. */
    start: (id?: string) => change(current => (id === undefined || current.ids.has(id) ? current : toggled(current, id))),
    stop,
    selectAll,
    /** A press on a row or its checkbox. False when the selection has no use for it, and the row opens as usual. */
    press(id: string, keys: {shiftKey?: boolean; metaKey?: boolean}): boolean {
      if (!isOn && !keys.shiftKey && !keys.metaKey) return false;
      const [before, now] = focused.current;
      change((current, rows) => (keys.shiftKey ? ranged(current, rows, id, current.anchor ?? (now === id ? before : now)) : toggled(current, id)));
      return true;
    },
    groupState: (group: readonly string[]): GroupState => groupState(selection ?? NOTHING, group),
    toggleGroup: (group: readonly string[]) => change(current => groupToggled(current, group)),
    /**
     * `act` for each chosen row, a few at a time. The rows it was done for close up and `onRemoved` then takes them off
     * the page's list; the focus goes to the row after them. Those it failed for stay chosen; with none, the mode ends.
     */
    async act(ids: readonly string[], act: (id: string) => Promise<unknown>, onRemoved: (done: readonly string[]) => void) {
      setBusy(true);
      const outcome = await actOnEach(ids, act);
      if (outcome.done.length) {
        const done = new Set(outcome.done);
        setLeaving(done);
        if (!isStill()) await new Promise(resolve => setTimeout(resolve, LEAVE_MS));
        setFocusing({id: rowAfter(listed.current ?? [], done)});
        onRemoved(outcome.done);
        setLeaving(NONE);
      }
      setStored(outcome.failed.length ? {ids: new Set(outcome.failed)} : undefined);
      setBusy(false);
      return outcome;
    },
    list: {
      ref: list,
      'data-selecting': isOn || undefined,
      onFocus(event: FocusEvent<HTMLElement>) {
        const id = event.target.closest<HTMLElement>('[data-row]')?.dataset.row;
        if (id !== undefined && id !== focused.current[1]) focused.current = [focused.current[1], id];
      },
      /** ↑ and ↓ move between the rows, from a row to a row and from a checkbox to a checkbox; Space chooses the row. */
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        const target = event.target as HTMLElement;
        const row = target.closest<HTMLElement>('[data-row]');
        const part = ['a', 'input'].find(tag => target.matches(tag));
        if (event.defaultPrevented || !row || !part) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const rows = rowsOf(event.currentTarget);
          const to = rows[rows.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)]?.querySelector<HTMLElement>(`${part}:not(:disabled)`);
          if (!to) return;
          to.focus();
        } else if (event.key === ' ' && isOn && part === 'a') change(current => toggled(current, row.dataset.row!));
        else return;
        event.preventDefault();
      },
    },
  };
}
