import {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {DaemonError, type Daemon} from '../../platform/daemon.ts';
import type {Run} from './code.ts';

export type CodeApi = {
  /** Separates hosted chats with the same ID in different accounts. */
  accountId?: number;
  /** A query of the `code` namespace for this chat: `code.<procedure>` with the account and chat added. */
  query<Reply>(procedure: string, input?: object): Promise<Reply>;
  mutate<Reply>(procedure: string, input?: object): Promise<Reply>;
  /** Optional authenticated WebSocket endpoint builder (used for streaming terminals when daemon supports it). */
  socketAddress?(path: string): Promise<{url: string; protocol: string}>;
};

export const codeApi = (
  daemon: Pick<Daemon, 'query' | 'mutate'> & Partial<Pick<Daemon, 'socketAddress'>>,
  accountId: number,
  sessionId: string,
): CodeApi => ({
  accountId,
  query: (procedure, input = {}) => daemon.query(`code.${procedure}`, {accountId, sessionId, ...input}) as never,
  mutate: (procedure, input = {}) => daemon.mutate(`code.${procedure}`, {accountId, sessionId, ...input}) as never,
  ...(daemon.socketAddress ? {socketAddress: (path: string) => daemon.socketAddress!(path, accountId)} : {}),
});

/** The daemon answered with a refusal, rather than the answer being lost on the way. */
export const isRefusal = (error: unknown): boolean => error instanceof DaemonError;

type Entry = {data?: unknown; error?: unknown; at: number; stale: boolean; revision: number; invalidations: number; asking?: Promise<void>; listeners: Set<() => void>};
const MAX_RETAINED = 64;
const WHILE_SHOWN = new Set(['file', 'fileDiff', 'commitDiff', 'searchDiff', 'simulatorBezel', 'reviewSnapshot', 'reviewGuide', 'reviewActivity']);
const entries = new Map<string, Entry>();
const keyOf = (api: CodeApi, sessionId: string, procedure: string, input: object) => `${sessionId}\u0000${procedure}\u0000${api.accountId ?? ''}\u0000${JSON.stringify(input)}`;

function entryOf(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) entries.set(key, (entry = {at: 0, stale: true, revision: 0, invalidations: 0, listeners: new Set()}));
  return entry;
}

function retain(key: string, entry: Entry) {
  if (entry.listeners.size || entry.asking || entries.get(key) !== entry) return;
  entries.delete(key);
  if (!WHILE_SHOWN.has(key.split('\u0000')[1]!)) entries.set(key, entry);
  if (entries.size <= MAX_RETAINED) return;
  let unused = 0;
  for (const [key, entry] of [...entries].reverse()) {
    if (!entry.listeners.size && !entry.asking && ++unused > MAX_RETAINED) entries.delete(key);
  }
}

function emit(entry: Entry) {
  entry.revision += 1;
  entry.listeners.forEach(listener => listener());
}

function ask(key: string, entry: Entry, read: () => Promise<unknown>): Promise<void> {
  if (entry.asking) return entry.asking;
  const invalidations = entry.invalidations;
  const asking = Promise.resolve().then(read).then(
    data => void Object.assign(entry, {data, error: undefined}),
    error => void Object.assign(entry, {error}),
  );
  entry.asking = asking.finally(() => {
    Object.assign(entry, {at: Date.now(), stale: entry.invalidations !== invalidations, asking: undefined});
    emit(entry);
    retain(key, entry);
  });
  return entry.asking;
}

/** Replaces a cached answer's data in place when present (for example, right after `saveFile` writes new content). */
export function setCode<Reply>(api: CodeApi, sessionId: string, procedure: string, input: object, data: Reply): void {
  const entry = entries.get(keyOf(api, sessionId, procedure, input));
  if (!entry) return;
  entry.data = data;
  entry.error = undefined;
  emit(entry);
}

/** Marks a chat's answers stale (all of them, or those of the procedures named) and asks again those being shown. */
export function invalidateCode(sessionId: string, procedures?: readonly string[]): void {
  for (const [key, entry] of entries) {
    const [chat, procedure] = key.split('\u0000');
    if (chat !== sessionId || (procedures && !procedures.includes(procedure!))) continue;
    entry.stale = true;
    entry.invalidations += 1;
    emit(entry);
  }
}

/** One question to the daemon, shared by every reader of the same chat, procedure and input. */
export async function fetchCode<Reply>(api: CodeApi, sessionId: string, procedure: string, input: object = {}): Promise<Reply> {
  const key = keyOf(api, sessionId, procedure, input);
  const entry = entryOf(key);
  await ask(key, entry, () => api.query(procedure, input));
  if (entry.error) throw entry.error;
  return entry.data as Reply;
}

/** A question asked afresh every time, never shared (a long wait on the daemon). */
export const fetchFresh = <Reply,>(api: CodeApi, procedure: string, input: object): Promise<Reply> => api.query<Reply>(procedure, input);

export type QueryOptions<Reply> = {
  enabled?: boolean;
  /** How long an answer counts as fresh, in ms. */
  staleTime?: number;
  /** Read again when the window gains focus (or when the predicate accepts the cached reply). */
  refetchOnFocus?: boolean | ((data: Reply | undefined) => boolean);
  /** The wait before the next read, from the last answer; false for none. */
  poll?: ((read: {status: 'ok' | 'error'; data: Reply | undefined}) => number | false) | null;
};

/** A `code` answer for a component: asked when shown and stale, polled while `poll` says so. */
export function useCode<Reply>(api: CodeApi, sessionId: string, procedure: string, input: object, {enabled = true, staleTime = 0, refetchOnFocus = false, poll = null}: QueryOptions<Reply> = {}): {data: Reply | undefined; error: unknown} {
  const key = keyOf(api, sessionId, procedure, input);
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled) return () => {};
    const entry = entryOf(key);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      retain(key, entry);
    };
  }, [key, enabled]);
  const snapshot = useCallback(() => enabled ? entries.get(key)?.revision ?? 0 : 0, [key, enabled]);
  const version = useSyncExternalStore(subscribe, snapshot);
  const [tick, setTick] = useState(0);
  /** What the answer's age was last weighed for: this reader starting to show it, or a poll. */
  const weighed = useRef('');
  useEffect(() => {
    if (!enabled) return void (weighed.current = '');
    const entry = entryOf(key);
    // An answer arriving draws this again (`version`), and is not itself a reason to ask: with no freshness given, every
    // answer was at once too old, and the daemon was asked back to back for as long as the reader stayed on screen.
    const showing = `${key}:${tick}`;
    const isStarting = weighed.current !== showing;
    weighed.current = showing;
    if (entry.stale || entry.at === 0 || (isStarting && Date.now() - entry.at >= staleTime)) void ask(key, entry, () => api.query(procedure, input));
  }, [key, enabled, version, tick]);
  useEffect(() => {
    if (!enabled || !poll) return;
    const entry = entryOf(key);
    if (entry.asking) return;
    const wait = poll({status: entry.error ? 'error' : 'ok', data: entry.data as Reply | undefined});
    if (wait === false) return;
    const timer = setTimeout(() => {
      entry.stale = true;
      setTick(value => value + 1);
    }, wait);
    return () => clearTimeout(timer);
  }, [key, enabled, version, !!poll]);
  const refetchGuard = useRef(refetchOnFocus);
  refetchGuard.current = refetchOnFocus;
  useEffect(() => {
    if (!enabled || !refetchOnFocus) return;
    const onFocus = () => {
      const entry = entryOf(key);
      if (typeof refetchGuard.current === 'function' && !refetchGuard.current(entry.data as Reply | undefined)) return;
      entry.stale = true;
      setTick(value => value + 1);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [key, enabled, Boolean(refetchOnFocus)]);
  const entry = enabled ? entries.get(key) : undefined;
  return {data: entry?.data as Reply | undefined, error: entry?.error};
}

/** How much of a shown run's output the card keeps: its last 8000 characters. */
const SHOWN_OUTPUT = 8000;

/** The output of the run the Code card shows, read with `code.runOutput` from where it was last read and only when the
 * run's `outputLength` moved, so reading the status again never sends output again. */
export function useRunOutput(api: CodeApi, run: Run | undefined): string {
  const [shown, setShown] = useState<{id: string; to: number; text: string}>();
  const latest = useRef(shown);
  latest.current = shown;
  useEffect(() => {
    if (!run) return;
    const known = latest.current?.id === run.id ? latest.current : undefined;
    if (known?.to === run.outputLength) return;
    let isCurrent = true;
    void api.query<{from: number; to: number; text: string} | null>('runOutput', {id: run.id, from: known?.to ?? 0}).then(answer => {
      if (!isCurrent || !answer) return;
      // Joined to what is shown when it follows on from it; else (the start of it was let go) it is the output.
      const before = latest.current?.id === run.id && latest.current.to === answer.from ? latest.current.text : '';
      setShown({id: run.id, to: answer.to, text: (before + answer.text).slice(-SHOWN_OUTPUT)});
    }, () => {});
    return () => void (isCurrent = false);
  }, [api, run?.id, run?.outputLength]);
  return shown && shown.id === run?.id ? shown.text : '';
}

/** For tests: forget every answer. */
export const forgetCode = (): void => entries.clear();
