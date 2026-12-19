import {useEffect, useReducer, useRef, useState} from 'react';
import {messageOf} from '../../../settings/toasts.ts';
import {matching, type MenuItem} from '../menus.ts';
import {pullRequestItems, type PullRequestList, type PullRequestReason} from '../references.ts';

export type PullRequestSource = (query: string) => Promise<PullRequestList>;
/** The list's state: loading, the rows, or why it has none (gh missing or signed out), or what failed. */
export type PullRequestsState = {status: 'loading' | 'ready' | 'error'; reason?: PullRequestReason; error?: string; retry(): void};

const KEPT_MS = 30_000, QUIET_MS = 150, TYPING_MS = 150;
type Kept = {at: number; list?: PullRequestList; error?: string};

export function usePullRequests(source: PullRequestSource | undefined, query: string | undefined): {isOpen: boolean; items: MenuItem[]; state: PullRequestsState} {
  const [, answered] = useReducer((count: number) => count + 1, 0);
  const kept = useRef(new Map<string, Kept>());
  const shown = useRef<PullRequestList>(undefined);
  const offersNone = useRef(false);
  const [slow, setSlow] = useState<string>();
  const [attempt, retried] = useReducer((count: number) => count + 1, 0);
  useEffect(() => () => {
    kept.current = new Map();
    shown.current = undefined;
    offersNone.current = false;
  }, [source]);
  const isAsking = source !== undefined && query !== undefined && !offersNone.current;
  const key = query?.trim() ?? '';
  useEffect(() => {
    if (!isAsking) return;
    const cached = kept.current.get(key);
    if (cached && !cached.error && Date.now() - cached.at < KEPT_MS) return;
    const ask = setTimeout(() => {
      kept.current.set(key, {at: Date.now()});
      void source(key).then(list => {
        kept.current.set(key, {at: Date.now(), list});
        if (list.reason === 'no-repository' || list.reason === 'not-github') offersNone.current = true;
        else shown.current = list;
        answered();
      }, (failure: unknown) => (kept.current.set(key, {at: Date.now(), error: messageOf(failure)}), answered()));
    }, key ? TYPING_MS : 0);
    const wait = setTimeout(() => setSlow(key), QUIET_MS);
    return () => (clearTimeout(ask), clearTimeout(wait));
  }, [isAsking, source, key, attempt]);
  const entry = kept.current.get(key);
  // Until the answer for these words comes, the last answer narrowed to them stands in, so the rows don't blink.
  const items = entry?.list ? pullRequestItems(entry.list.pullRequests) : shown.current ? matching(pullRequestItems(shown.current.pullRequests), key) : [];
  const state: PullRequestsState = {
    status: entry?.error !== undefined ? 'error' : entry?.list ? 'ready' : 'loading',
    ...(entry?.list?.reason ? {reason: entry.list.reason} : {}),
    ...(entry?.error !== undefined ? {error: entry.error} : {}),
    retry: () => (kept.current.delete(key), retried()),
  };
  const isOpen = isAsking && !offersNone.current && (entry?.list !== undefined || entry?.error !== undefined || items.length > 0 || slow === key);
  return {isOpen, items, state};
}
