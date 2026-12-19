// Persistent per-toolCallId state for Follow-Up Routine Cards (scheduled or dismissed),
// stored in localStorage with bounded LRU eviction and reactive subscribers across views.

export const FOLLOWUP_STATE_STORAGE_KEY = 'aux.chat.followup-routines.v1';

const MAX_STORED_ENTRIES = 300;

export type FollowupCardState =
  | {
    status: 'scheduled';
    routineId: string;
    routineName: string;
    runAt: string;
    revision?: number | null;
    parentSessionId?: string | null;
    updatedAt: number;
  }
  | {
    status: 'dismissed';
    updatedAt: number;
  };

type StoredMap = Record<string, FollowupCardState>;
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // One failing listener must never break others.
    }
  }
}

export function subscribeFollowupState(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === FOLLOWUP_STATE_STORAGE_KEY) listener();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}

function defaultStorage(): StorageLike | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined;
}

function isValidEntry(value: unknown): value is FollowupCardState {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) return false;
  if (record.status === 'dismissed') return true;
  return (
    record.status === 'scheduled'
    && typeof record.routineId === 'string'
    && record.routineId.length > 0
    && typeof record.routineName === 'string'
    && typeof record.runAt === 'string'
  );
}

function readAll(storage?: StorageLike): StoredMap {
  try {
    const store = storage ?? defaultStorage();
    const raw = store?.getItem(FOLLOWUP_STATE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const valid: StoredMap = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (id && isValidEntry(entry)) valid[id] = entry;
    }
    return valid;
  } catch {
    return {};
  }
}

function writeAll(entries: StoredMap, storage?: StorageLike): void {
  try {
    const store = storage ?? defaultStorage();
    if (!store) return;
    const list = Object.entries(entries);
    const trimmed = list.length > MAX_STORED_ENTRIES
      ? Object.fromEntries(list.sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, MAX_STORED_ENTRIES))
      : entries;
    store.setItem(FOLLOWUP_STATE_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function readFollowupState(toolCallId: string, storage?: StorageLike): FollowupCardState | undefined {
  if (!toolCallId) return undefined;
  return readAll(storage)[toolCallId];
}

export function writeFollowupState(toolCallId: string, state: FollowupCardState, storage?: StorageLike): void {
  if (!toolCallId) return;
  const all = readAll(storage);
  all[toolCallId] = state;
  writeAll(all, storage);
  notify();
}

export function clearFollowupState(toolCallId: string, storage?: StorageLike): void {
  if (!toolCallId) return;
  const all = readAll(storage);
  if (!(toolCallId in all)) return;
  delete all[toolCallId];
  writeAll(all, storage);
  notify();
}
