
/** The chosen rows, and the row last pressed, which a ⇧-press ranges from. */
export type Selection = {ids: ReadonlySet<string>; anchor?: string};

export const NOTHING: Selection = {ids: new Set()};

/** A row joins the selection, or leaves it when it was chosen. */
export function toggled(selection: Selection, id: string): Selection {
  const ids = new Set(selection.ids);
  if (!ids.delete(id)) ids.add(id);
  return {ids, anchor: id};
}

/** Every row from `from` to `id`, in the list's order, joins the selection: `from` stays where the next range starts.
 * Without a `from` that is listed, the range is `id` alone. */
export function ranged(selection: Selection, order: readonly string[], id: string, from = selection.anchor): Selection {
  const end = order.indexOf(id);
  if (end < 0) return selection;
  const start = from === undefined || !order.includes(from) ? end : order.indexOf(from);
  return {ids: new Set([...selection.ids, ...order.slice(Math.min(start, end), Math.max(start, end) + 1)]), anchor: order[start]!};
}

export type GroupState = 'all' | 'some' | 'none';
export function groupState(selection: Selection, group: readonly string[]): GroupState {
  const chosen = group.filter(id => selection.ids.has(id)).length;
  return !chosen ? 'none' : chosen === group.length ? 'all' : 'some';
}

/** A group's rows all join the selection, or all leave it when every one was chosen. */
export function groupToggled(selection: Selection, group: readonly string[]): Selection {
  const ids = new Set(selection.ids);
  const isWhole = groupState(selection, group) === 'all';
  for (const id of group) isWhole ? ids.delete(id) : ids.add(id);
  return {...selection, ids};
}

/** The selection over the rows now listed: a row that left the list leaves the selection. The same object when none did,
 * so a list that only read itself again changes nothing. */
export function kept(selection: Selection, order: readonly string[]): Selection {
  const listed = new Set(order);
  const {ids, anchor} = selection;
  if ([...ids].every(id => listed.has(id)) && (anchor === undefined || listed.has(anchor))) return selection;
  return {ids: new Set([...ids].filter(id => listed.has(id))), ...(anchor !== undefined && listed.has(anchor) ? {anchor} : {})};
}

/** Where the focus goes once rows are removed: the row after the last of them, else the nearest one before it, else no
 * row (the list's header). */
export function rowAfter(order: readonly string[], removed: ReadonlySet<string>): string | undefined {
  const last = order.findLastIndex(id => removed.has(id));
  return order.slice(last + 1).find(id => !removed.has(id)) ?? order.slice(0, Math.max(last, 0)).findLast(id => !removed.has(id));
}

/** The daemon has no request for several chats at once: each gets its own, this many at a time. */
export const AT_ONCE = 4;

/** `act` for each id, at most `limit` at a time: which were done and which failed, each in the order given. */
export async function actOnEach(ids: readonly string[], act: (id: string) => Promise<unknown>, limit = AT_ONCE): Promise<{done: string[]; failed: string[]}> {
  const succeeded = new Set<string>();
  const waiting = [...ids];
  const next = async (): Promise<void> => {
    const id = waiting.shift();
    if (id === undefined) return;
    await act(id).then(() => void succeeded.add(id), () => {});
    return next();
  };
  await Promise.all(Array.from({length: Math.min(limit, ids.length)}, next));
  return {done: ids.filter(id => succeeded.has(id)), failed: ids.filter(id => !succeeded.has(id))};
}
