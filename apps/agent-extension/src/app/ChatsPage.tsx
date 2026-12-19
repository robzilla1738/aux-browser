import {ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Filter as Funnel, Folder, History, Layers, ListChecks, LoaderCircle, Search, X} from 'lucide-react';
import {openContinueInAux} from '../continue/native-sessions.ts';
import {lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Menu} from '../chat/composer/view/Menus.tsx';
import {ChatRows, ProjectTiles} from './AppSkeleton.tsx';
import {EmptyState} from '../settings/kit/Kit.tsx';
import {split, type Project} from '../settings/pages/projects.ts';
import {hasOpenMenu, MenuShortcut, menuShortcutAttrs} from '../kit/menu-keys.ts';
import {SelectionCheck} from '../kit/Selection.tsx';
import {useSelection} from '../kit/use-selection.ts';
import type {BusEvent} from '../platform/event-bus.ts';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {ChatRow, useSettling} from './ChatRow.tsx';
import {
  byDay,
  filtersFor,
  hasStatus,
  isActive,
  isNeedsYouChat,
  isSettledChat,
  isSnoozedChat,
  isWorkingChat,
  listRequest,
  matches,
  PAGE,
  partitionThreadGroups,
  POLL_MS,
  readChats,
  REREAD_AFTER_MS,
  SEARCH_WAIT_MS,
  type ChatItem,
  type Filter,
} from './chat-row.ts';
import type {AppEnv} from './env.ts';
import {CockpitLink, GitHubInboxLink, NewChat, SwarmsLink} from './page-parts.tsx';
import {ChatImport} from './ChatImport.tsx';

const ChatsSelection = lazy(() => import('./ChatsSelection.tsx').then(module => ({default: module.ChatsSelection})));
const account = (env: AppEnv) => ({accountId: Number(env.accountId)});

export type NeedsYouQueueItem = {
  sessionId: string;
  title: string;
  projectId: string | null;
  reason: 'approval' | 'secret' | 'answer' | 'error' | 'pr-ready';
  detail?: string;
  updatedAt: string;
};

/** Pure triage keyboard reducer for `ChatsPage` (`1–9`, `J/K`, `L`, `Enter`). */
export function resolveTriageKeyAction(
  key: string,
  state: {
    orderedIds: readonly string[];
    needsYouIds: readonly string[];
    focusedId: string | null;
    inNeedsYouView: boolean;
  },
):
  | {kind: 'open'; sessionId: string}
  | {kind: 'focus'; sessionId: string}
  | {kind: 'dismiss'; sessionId: string; nextFocusId: string | null}
  | null {
  if (/^[1-9]$/.test(key)) {
    const target = state.needsYouIds[Number(key) - 1];
    return target ? {kind: 'open', sessionId: target} : null;
  }
  const lower = key.toLowerCase();
  if (lower === 'j' || lower === 'k') {
    if (!state.orderedIds.length) return null;
    const idx = state.focusedId ? state.orderedIds.indexOf(state.focusedId) : -1;
    const nextIdx = lower === 'j'
      ? (idx < 0 ? 0 : Math.min(state.orderedIds.length - 1, idx + 1))
      : (idx < 0 ? state.orderedIds.length - 1 : Math.max(0, idx - 1));
    return {kind: 'focus', sessionId: state.orderedIds[nextIdx]!};
  }
  if (key === 'Enter' && state.focusedId && state.orderedIds.includes(state.focusedId)) {
    return {kind: 'open', sessionId: state.focusedId};
  }
  if (lower === 'l') {
    const needsSet = new Set(state.needsYouIds);
    const target = (state.focusedId && needsSet.has(state.focusedId) ? state.focusedId : null)
      ?? (state.inNeedsYouView ? state.needsYouIds[0] ?? null : null);
    if (!target) return null;
    const remaining = state.needsYouIds.filter(id => id !== target);
    const oldIdx = state.needsYouIds.indexOf(target);
    const nextFocusId = remaining[Math.min(oldIdx, remaining.length - 1)] ?? null;
    return {kind: 'dismiss', sessionId: target, nextFocusId};
  }
  return null;
}

/** Virtualize the Chats list once it grows beyond a standard first page + one expansion. */
export const CHATS_VIRTUALIZE_FROM = 45;
const CHAT_ROW_PX = 36;
const DAY_FIRST_PX = 20;
const DAY_NEXT_PX = 36;
const CHATS_OVERSCAN_PX = 360;

export type VirtualChatSection = {heading: string; ids: string[]; showHeading: boolean; chats: ChatItem[]};
export type VirtualChatSlice = {virtualized: boolean; before: number; after: number; sections: VirtualChatSection[]};

/** Slices day-grouped chat rows to the visible viewport band with top/bottom spacers when virtualized. */
export function sliceVisibleChatGroups(
  groups: readonly {heading: string; chats: ChatItem[]}[],
  viewStart: number,
  viewEnd: number,
  virtualize: boolean,
): VirtualChatSlice {
  if (!virtualize) {
    return {
      virtualized: false,
      before: 0,
      after: 0,
      sections: groups.map(group => ({heading: group.heading, ids: group.chats.map(c => c.id), showHeading: true, chats: group.chats})),
    };
  }
  const sections: VirtualChatSection[] = [];
  let y = 0;
  let firstY: number | undefined;
  let lastY = 0;
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi]!;
    const headHeight = gi === 0 ? DAY_FIRST_PX : DAY_NEXT_PX;
    const headStart = y;
    const headEnd = y + headHeight;
    y = headEnd;

    const showHeading = headEnd > viewStart && headStart < viewEnd;
    const rowStartY = y;
    const groupRowsHeight = group.chats.length * CHAT_ROW_PX;
    const groupEndY = rowStartY + groupRowsHeight;
    y = groupEndY;

    let visibleChats: ChatItem[] = [];
    if (groupEndY > viewStart && rowStartY < viewEnd && group.chats.length > 0) {
      const startIndex = Math.max(0, Math.floor((viewStart - rowStartY) / CHAT_ROW_PX));
      const endIndex = Math.min(group.chats.length, Math.ceil((viewEnd - rowStartY) / CHAT_ROW_PX));
      if (endIndex > startIndex) {
        visibleChats = group.chats.slice(startIndex, endIndex);
        const rowsFirstY = rowStartY + startIndex * CHAT_ROW_PX;
        const rowsLastY = rowStartY + endIndex * CHAT_ROW_PX;
        if (firstY === undefined) firstY = showHeading ? headStart : rowsFirstY;
        lastY = Math.max(lastY, rowsLastY);
      }
    }
    if (showHeading) {
      if (firstY === undefined) firstY = headStart;
      lastY = Math.max(lastY, headEnd);
    }
    if (showHeading || visibleChats.length > 0) {
      sections.push({
        heading: group.heading,
        ids: group.chats.map(c => c.id),
        showHeading,
        chats: visibleChats,
      });
    }
  }
  const totalHeight = y;
  const before = firstY ?? 0;
  const after = firstY === undefined ? totalHeight : Math.max(0, totalHeight - lastY);
  return {virtualized: true, before, after, sections};
}

/** Applies a daemon push event to the in-memory chat list, avoiding unnecessary HTTP rereads on status transitions. */
export function applyChatBusEvent(
  chats: readonly ChatItem[],
  event: BusEvent,
  accountId: number,
): {next: ChatItem[]; changed: boolean; reread: boolean} {
  const {name, data} = event;
  if (data.accountId !== undefined && Number(data.accountId) !== accountId) {
    return {next: chats as ChatItem[], changed: false, reread: false};
  }
  if (name === 'session:created') {
    return {next: chats as ChatItem[], changed: false, reread: true};
  }
  if (name === 'session:deleted') {
    const id = typeof data.sessionId === 'string' ? data.sessionId : '';
    if (!id) return {next: chats as ChatItem[], changed: false, reread: true};
    const filtered = chats.filter(chat => chat.id !== id);
    return {next: filtered, changed: filtered.length !== chats.length, reread: false};
  }
  if (name === 'session:updated' || name === 'session:status-changed') {
    const raw = (data.session && typeof data.session === 'object' ? data.session : data) as Record<string, unknown>;
    const id = typeof data.sessionId === 'string' ? data.sessionId : typeof raw.id === 'string' ? raw.id : '';
    if (!id) return {next: chats as ChatItem[], changed: false, reread: true};
    const index = chats.findIndex(chat => chat.id === id);
    if (raw.archivedAt) {
      if (index < 0) return {next: chats as ChatItem[], changed: false, reread: false};
      return {next: chats.filter(chat => chat.id !== id), changed: true, reread: false};
    }
    if (index < 0) {
      return {next: chats as ChatItem[], changed: false, reread: true};
    }
    const existing = chats[index]!;
    const patched: ChatItem = {...existing};
    let dirty = false;
    if (typeof raw.status === 'string' && raw.status !== existing.status) { patched.status = raw.status; dirty = true; }
    if (typeof raw.title === 'string' && raw.title !== existing.title) { patched.title = raw.title; dirty = true; }
    if (typeof raw.updatedAt === 'string' && raw.updatedAt !== existing.updatedAt) { patched.updatedAt = raw.updatedAt; dirty = true; }
    if (typeof raw.unread === 'boolean' && raw.unread !== existing.unread) { patched.unread = raw.unread; dirty = true; }
    if (typeof raw.pinned === 'boolean' && raw.pinned !== existing.pinned) { patched.pinned = raw.pinned; dirty = true; }
    else if ('pinnedAt' in raw) {
      const pinned = Boolean(raw.pinnedAt);
      if (pinned !== Boolean(existing.pinned)) { patched.pinned = pinned; dirty = true; }
    }
    if ('suspension' in raw && raw.suspension !== existing.suspension) {
      patched.suspension = (raw.suspension as ChatItem['suspension']) ?? null;
      dirty = true;
    }
    if ('error' in raw && raw.error !== existing.error) {
      patched.error = (raw.error as ChatItem['error']) ?? null;
      dirty = true;
    }
    if (typeof raw.waiting === 'boolean' && raw.waiting !== existing.waiting) { patched.waiting = raw.waiting; dirty = true; }
    if (typeof raw.previewText === 'string' && raw.previewText !== existing.previewText) { patched.previewText = raw.previewText; dirty = true; }
    if ('settledAt' in raw && raw.settledAt !== existing.settledAt) { patched.settledAt = (raw.settledAt as string | null) ?? null; dirty = true; }
    if ('snoozedUntil' in raw && raw.snoozedUntil !== existing.snoozedUntil) { patched.snoozedUntil = (raw.snoozedUntil as string | null) ?? null; dirty = true; }
    if ('groupId' in raw && raw.groupId !== existing.groupId) { patched.groupId = (raw.groupId as string | null) ?? null; dirty = true; }
    if ('groupName' in raw && raw.groupName !== existing.groupName) { patched.groupName = (raw.groupName as string | null) ?? null; dirty = true; }
    if ('needsYouReason' in raw && raw.needsYouReason !== existing.needsYouReason) { patched.needsYouReason = (raw.needsYouReason as ChatItem['needsYouReason']) ?? null; dirty = true; }
    if (!dirty) return {next: chats as ChatItem[], changed: false, reread: false};
    const next = chats.slice();
    next[index] = patched;
    return {next, changed: true, reread: false};
  }
  return {next: chats as ChatItem[], changed: false, reread: false};
}

const STATUSES = [
  {value: '', label: t('Any status'), shortcutKey: 'a'},
  {value: 'running', label: t('Running'), shortcutKey: 'r'},
  {value: 'suspended', label: t('Waiting'), shortcutKey: 'w'},
  {value: 'errored', label: t('Failed'), shortcutKey: 'f'},
] as const;

export function ChatsPage({env, initialFilter = 'all', initialSelection}: {env: AppEnv; initialFilter?: Filter; initialSelection?: readonly string[]}) {
  const [chats, setChats] = useState<ChatItem[] | 'failed'>();
  const [needsYouQueue, setNeedsYouQueue] = useState<NeedsYouQueueItem[] | null>(null);
  const [projects, setProjects] = useState<Project[]>();
  const [shown, setShown] = useState(PAGE);
  const [hasMore, setMore] = useState(false);
  const [filter, setFilter] = useState<Filter>(initialFilter);
  const [status, setStatus] = useState('');
  const [workingOpen, setWorkingOpen] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useEffect(() => void (document.title = t('Chats')), []);
  const [typed, setTyped] = useState('');
  const [isSearching, setSearching] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const isReturningToSearch = useRef(false);
  const [order, setOrder] = useState<'desc' | 'asc'>('desc');
  const [search, setSearch] = useState('');
  const [asked, setAsked] = useState(0);
  const [needsYouAsked, setNeedsYouAsked] = useState(0);
  /** Every channel a chat that was read came from, for the chips: kept while a filter narrows what is read. */
  const [channels, setChannels] = useState<string[]>(() => (initialFilter.startsWith('channel:') ? [initialFilter.slice('channel:'.length)] : []));
  /** Which search, filter, status and order the list on show was read for. */
  const wanted = JSON.stringify([search, filter, status, order]);
  const [readFor, setReadFor] = useState<string>();
  // What was typed is searched for after a pause.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  // Fetch server-owned Needs You queue alongside chat previews.
  useEffect(() => {
    let isCurrent = true;
    void env.daemon.query('sessions.needsYou', account(env)).then(
      raw => {
        if (!isCurrent) return;
        const items = (raw as {items?: NeedsYouQueueItem[]} | undefined)?.items;
        if (Array.isArray(items)) setNeedsYouQueue(items);
      },
      () => {
        if (isCurrent) setNeedsYouQueue(null);
      },
    );
    return () => void (isCurrent = false);
  }, [env.accountId, asked, needsYouAsked]);
  // A filter is over the whole list: the daemon filters what it can itself, and the rest is read on until enough match (chat-row.ts).
  useEffect(() => {
    let isCurrent = true;
    const daemonStatus = status === 'settled' || status === 'snoozed' ? '' : status;
    const request = {...listRequest(Number(env.accountId), search, {filter, status: daemonStatus}), order};
    const needsLocalFilter = filter !== 'all' || status === 'settled' || status === 'snoozed';
    void readChats(
      rows => env.daemon.query('sessions.listPreviewItems', {...request, ...rows}) as Promise<ChatItem[]>,
      shown,
      needsLocalFilter ? chat => matches(chat, filter) : undefined,
    ).then(
      read => {
        if (!isCurrent) return;
        setChats(read.chats);
        setMore(read.hasMore);
        setReadFor(wanted);
        setChannels(known => (read.channels.every(channel => known.includes(channel)) ? known : [...new Set([...known, ...read.channels])]));
      },
      () => (isCurrent ? (setChats(current => (Array.isArray(current) ? current : 'failed')), setReadFor(wanted)) : undefined),
    );
    return () => void (isCurrent = false);
  }, [shown, wanted, asked]);
  useEffect(() => void env.daemon.query('projects.list', account(env)).then(list => setProjects(split(list as Project[]).active), () => setProjects([])), []);
  useEffect(() => {
    if (!isSearching && isReturningToSearch.current) searchButton.current?.focus();
    isReturningToSearch.current = false;
  }, [isSearching]);
  const list = Array.isArray(chats) ? chats : [];
  const active = isActive(list);
  const hasPushBus = typeof env.subscribe === 'function';
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const statusRef = useRef(status);
  statusRef.current = status;
  // Event-driven updates replace the 5s polling loop whenever the daemon event bus is available; fall back to POLL_MS
  // only when running without a push subscription.
  useEffect(() => {
    if (!active || hasPushBus) return;
    const timer = setInterval(() => (document.hasFocus() ? setAsked(count => count + 1) : undefined), POLL_MS);
    return () => clearInterval(timer);
  }, [active, hasPushBus]);
  // Push events patch known chats in place immediately; structural changes schedule a debounced list reread,
  // while in-place status/field patches only refresh the lightweight server Needs You queue.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let needsYouTimer: ReturnType<typeof setTimeout> | undefined;
    const accountId = Number(env.accountId);
    const again = () => {
      clearTimeout(timer);
      clearTimeout(needsYouTimer);
      timer = setTimeout(() => setAsked(count => count + 1), REREAD_AFTER_MS);
    };
    const refreshNeedsYou = () => {
      clearTimeout(needsYouTimer);
      needsYouTimer = setTimeout(() => setNeedsYouAsked(count => count + 1), REREAD_AFTER_MS);
    };
    const handleEvent = (event: BusEvent) => {
      const current = chatsRef.current;
      if (!Array.isArray(current)) return again();
      const applied = applyChatBusEvent(current, event, accountId);
      if (applied.changed) {
        setChats(prev => (prev === current ? applied.next : Array.isArray(prev) ? applyChatBusEvent(prev, event, accountId).next : prev));
      }
      if (
        applied.reread ||
        (applied.changed && hasMoreRef.current && (event.name === 'session:deleted' || applied.next.length !== current.length || Boolean(statusRef.current)))
      ) {
        again();
      } else if (applied.changed) {
        refreshNeedsYou();
      }
    };
    const stop = env.subscribe?.(['session:created', 'session:deleted', 'session:status-changed', 'session:updated'], handleEvent, again);
    window.addEventListener('focus', again);
    return () => (stop?.(), clearTimeout(timer), clearTimeout(needsYouTimer), window.removeEventListener('focus', again));
  }, [env.subscribe, env.accountId]);

  const now = useMemo(() => Date.now(), [list, needsYouQueue]);
  const settledCount = useMemo(() => list.filter(isSettledChat).length, [list]);
  const snoozedCount = useMemo(() => list.filter(chat => !isSettledChat(chat) && isSnoozedChat(chat, now)).length, [list, now]);

  // Combine server Needs You queue with local fallback (when server queue hasn't loaded yet).
  const needsYouIds = useMemo(() => {
    if (needsYouQueue) return needsYouQueue.map(item => item.sessionId);
    return list.filter(chat => isNeedsYouChat(chat, now)).map(chat => chat.id);
  }, [needsYouQueue, list, now]);
  const needsYouCount = needsYouIds.length;

  const visible = useMemo(() => {
    if (filter === 'needs-you') {
      const byId = new Map(list.map(chat => [chat.id, chat]));
      const ordered: ChatItem[] = [];
      for (const id of needsYouIds) {
        const existing = byId.get(id);
        if (existing) ordered.push(existing);
        else {
          const item = needsYouQueue?.find(entry => entry.sessionId === id);
          if (item) {
            ordered.push({
              id: item.sessionId,
              title: item.title,
              projectId: item.projectId,
              updatedAt: item.updatedAt,
              status: item.reason === 'error' ? 'errored' : item.reason === 'pr-ready' ? 'idle' : 'suspended',
              needsYouReason: item.reason,
              ...(item.detail ? {previewText: item.detail} : {}),
            });
          }
        }
      }
      return ordered;
    }
    if (status === 'settled') return list.filter(chat => isSettledChat(chat) && matches(chat, filter, now));
    if (status === 'snoozed') return list.filter(chat => !isSettledChat(chat) && isSnoozedChat(chat, now) && matches(chat, filter, now));
    return list.filter(chat => !isSettledChat(chat) && !isSnoozedChat(chat, now) && matches(chat, filter, now) && hasStatus(chat, status));
  }, [list, filter, status, now, needsYouIds, needsYouQueue]);

  // Collapsible Working shelf shown ONLY when running threads exist (excluded from day groups below).
  const showWorkingShelf = filter !== 'needs-you' && status !== 'settled' && status !== 'snoozed' && !search.trim();
  const workingChats = useMemo(
    () => (showWorkingShelf ? visible.filter(isWorkingChat) : []),
    [showWorkingShelf, visible],
  );
  const nonWorkingVisible = useMemo(
    () => (workingChats.length ? visible.filter(chat => !isWorkingChat(chat)) : visible),
    [visible, workingChats.length],
  );
  const {grouped: threadGroups, ungrouped: ungroupedChats} = useMemo(
    () => (filter === 'needs-you' ? {grouped: [], ungrouped: nonWorkingVisible} : partitionThreadGroups(nonWorkingVisible)),
    [filter, nonWorkingVisible],
  );

  const orderedVisibleIds = useMemo(() => {
    const ids: string[] = [];
    if (workingOpen) for (const chat of workingChats) ids.push(chat.id);
    for (const group of threadGroups) {
      if (!collapsedGroups[group.id]) for (const chat of group.chats) ids.push(chat.id);
    }
    for (const chat of ungroupedChats) ids.push(chat.id);
    return ids;
  }, [workingChats, workingOpen, threadGroups, collapsedGroups, ungroupedChats]);

  const isReading = readFor !== wanted;
  const visibleIds = useMemo(() => (Array.isArray(chats) ? visible.map(chat => chat.id) : undefined), [chats, visible]);
  const selecting = useSelection(visibleIds, initialSelection);
  const reread = useCallback(() => setAsked(count => count + 1), []);
  const dayNow = useMemo(() => Date.now(), [ungroupedChats]);
  const groups = useMemo(() => byDay(ungroupedChats, dayNow), [ungroupedChats, dayNow]);

  const dismissNeedsYou = useCallback(
    (sessionId: string, nextFocusId: string | null) => {
      setNeedsYouQueue(prev => (prev ? prev.filter(item => item.sessionId !== sessionId) : prev));
      setFocusedId(nextFocusId);
      void env.daemon.mutate('sessions.dismissNeedsYou', {accountId: Number(env.accountId), sessionId}).then(
        () => {
          env.toaster.show({kind: 'success', title: t('Dismissed from Needs you')});
          reread();
        },
        error => {
          env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not dismiss thread.')});
          reread();
        },
      );
    },
    [env, reread],
  );

  /** Shows chats settled or not at once, before the daemon answers; settled ones leave Needs you too. */
  const showSettled = useCallback((ids: readonly string[], settled: boolean) => {
    const changing = new Set(ids), settledAt = settled ? new Date().toISOString() : null;
    setChats(current => (Array.isArray(current) ? current.map(chat => (changing.has(chat.id) ? {...chat, settledAt} : chat)) : current));
    if (settled) setNeedsYouQueue(queue => queue && queue.filter(item => !changing.has(item.sessionId)));
  }, []);
  const groupDroppedThread = useCallback(
    (draggedId: string, targetId: string) => {
      void env.daemon.mutate('sessions.setGroup', {
        accountId: Number(env.accountId),
        sessionId: draggedId,
        groupId: 'new',
        targetSessionId: targetId,
      }).then(
        () => {
          env.toaster.show({kind: 'success', title: t('Threads grouped')});
          reread();
        },
        error => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not group threads.')}),
      );
    },
    [env, reread],
  );

  const ungroupAll = useCallback(
    (groupChats: readonly ChatItem[]) => {
      void Promise.all(
        groupChats.map(chat => env.daemon.mutate('sessions.setGroup', {accountId: Number(env.accountId), sessionId: chat.id, groupId: null})),
      ).then(reread, error => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not ungroup threads.')}));
    },
    [env, reread],
  );

  // Keyboard triage (`1–9`, `J/K`, `L`, `Enter`) when not typing in an input or modal.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (hasOpenMenu() || (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]'))) return;
      const action = resolveTriageKeyAction(event.key, {
        orderedIds: orderedVisibleIds,
        needsYouIds,
        focusedId,
        inNeedsYouView: filter === 'needs-you',
      });
      if (!action) return;
      event.preventDefault();
      if (action.kind === 'open') env.openChat(action.sessionId);
      else if (action.kind === 'focus') setFocusedId(action.sessionId);
      else if (action.kind === 'dismiss') dismissNeedsYou(action.sessionId, action.nextFocusId);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [orderedVisibleIds, needsYouIds, focusedId, filter, env, dismissNeedsYou]);
  const settle = useSettling(env, orderedVisibleIds, {onShow: showSettled, reread});
  /** An answered Needs you row leaves the queue, and its chat works again, before the list is read anew. */
  const needsYouResolved = useMemo(() => ({
    onResolved(id: string) {
      setNeedsYouQueue(queue => queue && queue.filter(item => item.sessionId !== id));
      setChats(current => (Array.isArray(current) ? current.map(chat => (chat.id === id ? {...chat, status: 'running', suspension: null, needsYouReason: null, inbox: {status: 'working', since: Date.now()}} : chat)) : current));
    },
  }), []);
  useEffect(() => {
    if (!focusedId) return;
    const row = [...document.querySelectorAll<HTMLElement>('.app-chat')].find(each => each.dataset.row === focusedId);
    row?.querySelector<HTMLElement>('.app-chat__link')?.focus();
  }, [focusedId]);

  // Virtualize large chat lists (>45 visible ungrouped rows) so hundreds of chats mount only the viewport band.
  const shouldVirtualize = filter !== 'needs-you' && ungroupedChats.length > CHATS_VIRTUALIZE_FROM;
  const listRef = selecting.list.ref;
  const [viewBand, setViewBand] = useState<{start: number; end: number}>(() => ({
    start: 0,
    end: (typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800) + CHATS_OVERSCAN_PX,
  }));
  useEffect(() => {
    if (!shouldVirtualize) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const node = listRef.current;
      const viewport = window.innerHeight || 800;
      const rect = node?.getBoundingClientRect();
      const top = rect && (rect.height > 0 || rect.top !== 0) ? rect.top : 0;
      const start = Math.max(0, -top - CHATS_OVERSCAN_PX);
      const end = Math.max(viewport + CHATS_OVERSCAN_PX, -top + viewport + CHATS_OVERSCAN_PX);
      setViewBand(prev => (Math.abs(prev.start - start) < 40 && Math.abs(prev.end - end) < 40 ? prev : {start, end}));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener('scroll', schedule, {passive: true, capture: true});
    window.addEventListener('resize', schedule, {passive: true});
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', schedule, {capture: true});
      window.removeEventListener('resize', schedule);
    };
  }, [shouldVirtualize]);
  const slice = useMemo(
    () => sliceVisibleChatGroups(groups, viewBand.start, viewBand.end, shouldVirtualize),
    [groups, viewBand.start, viewBand.end, shouldVirtualize],
  );

  const rowLifecycleProps = (chat: ChatItem, triageIndex?: number) => ({
    triageIndex,
    isFocused: focusedId === chat.id,
    onDropOnThread: groupDroppedThread,
    ...settle.rowProps(chat.id),
  });

  return (
    <div className="app-chats">
      <NewChat env={env} projectId={null} {...(projects ? {projects} : {})} />
      <section className="app-chats__projects" aria-label={t('Projects')}>
        <div className="app-chats__heading">
          <h2>{t('Projects')}</h2>
          <div className="app-inbox-actions">
            <SwarmsLink env={env} />
            <CockpitLink env={env} />
            {projects?.length ? <GitHubInboxLink env={env} /> : null}
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => env.navigate(`/u/${env.accountId}/projects?mode=create`)}>{t('New project')}</button>
          </div>
        </div>
        {!projects ? <ProjectTiles /> : projects.length ? (
          <nav className="app-tiles">
            {projects.map(project => (
              <a key={project.id} className="app-tile" href={`#/u/${env.accountId}/projects/${encodeURIComponent(project.id)}`}>
                <Folder size={18} strokeWidth={1.5} aria-hidden data-project-color={project.color ?? 'mono'} />
                <span>{project.name}</span>
              </a>
            ))}
          </nav>
        ) : (
          <p className="app-chats__no-projects">{t('Keep related chats, files and instructions together in a project.')}</p>
        )}
      </section>
      <div className="app-filters">
        <div role="radiogroup" aria-label={t('Show chats')} className="app-chips">
          {filtersFor(channels, needsYouCount).map(each => (
            <button
              key={each.id}
              type="button"
              role="radio"
              aria-checked={filter === each.id}
              data-chip={each.id}
              onClick={() => (setFilter(each.id), setShown(PAGE), setFocusedId(null))}
            >
              {each.label}
            </button>
          ))}
        </div>
        {isSearching ? (
          <input
            className="kit-input app-search"
            type="search"
            autoFocus
            aria-label={t('Search chats')}
            placeholder={t('Search…')}
            value={typed}
            onChange={event => setTyped(event.target.value)}
            onBlur={() => (typed ? undefined : setSearching(false))}
            onKeyDown={event => (event.key === 'Escape' ? (setTyped(''), (isReturningToSearch.current = true), setSearching(false)) : undefined)}
          />
        ) : (
          <button ref={searchButton} type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Search chats')} title={t('Search chats')} onClick={() => setSearching(true)}>
            <Search size={16} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Continue from another tool…')} title={t('Continue from another tool…')} onClick={() => openContinueInAux()}>
          <History size={16} strokeWidth={1.75} aria-hidden />
        </button>
        <Menu label={t('Filter')} icon={Funnel} iconSize={16} isIconOnly width={200} triggerClassName="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill">
          <div role="radiogroup" aria-label={t('Status')}>
            {STATUSES.map(each => (
              <button key={each.value} type="button" role="radio" aria-checked={status === each.value} className="kit-menu__item" {...menuShortcutAttrs(each.shortcutKey)} onClick={() => (setStatus(each.value), setShown(PAGE))}>
                {each.label}
                {status === each.value ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
                <MenuShortcut shortcutKey={each.shortcutKey} />
              </button>
            ))}
            {settledCount > 0 || status === 'settled' || snoozedCount > 0 || status === 'snoozed' ? (
              <hr className="kit-menu__separator" />
            ) : null}
            {settledCount > 0 || status === 'settled' ? (
              <button type="button" role="radio" aria-checked={status === 'settled'} className="kit-menu__item" {...menuShortcutAttrs('s')} onClick={() => (setStatus('settled'), setFilter('all'), setShown(PAGE))}>
                {t('Settled · {1}', settledCount)}
                {status === 'settled' ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
                <MenuShortcut shortcutKey="s" />
              </button>
            ) : null}
            {snoozedCount > 0 || status === 'snoozed' ? (
              <button type="button" role="radio" aria-checked={status === 'snoozed'} className="kit-menu__item" {...menuShortcutAttrs('z')} onClick={() => (setStatus('snoozed'), setFilter('all'), setShown(PAGE))}>
                {t('Snoozed · {1}', snoozedCount)}
                {status === 'snoozed' ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
                <MenuShortcut shortcutKey="z" />
              </button>
            ) : null}
          </div>
        </Menu>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={order === 'desc' ? t('Newest first') : t('Oldest first')} title={order === 'desc' ? t('Newest first') : t('Oldest first')} onClick={() => (setOrder(order === 'desc' ? 'asc' : 'desc'), setShown(PAGE))}>
          {order === 'desc' ? <ArrowDown size={16} strokeWidth={1.75} aria-hidden /> : <ArrowUp size={16} strokeWidth={1.75} aria-hidden />}
        </button>
        <button ref={selecting.opener} type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill kit-selection-toggle" aria-label={t('Select chats')} title={t('Select chats')} aria-pressed={selecting.isOn} onClick={() => (selecting.isOn ? selecting.stop() : selecting.start())}>
          <ListChecks size={16} strokeWidth={1.75} aria-hidden />
        </button>
        <ChatImport env={env} />
      </div>
      {chats === undefined || (isReading && !visible.length && chats !== 'failed') ? (
        <ChatRows days />
      ) : chats === 'failed' ? (
        <EmptyState title={t('Couldn’t load chats')} description={t('Please try again.')}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => (setChats(undefined), setAsked(asked + 1))}>
            {t('Retry')}
          </button>
        </EmptyState>
      ) : !visible.length ? (
        filter === 'needs-you' ? (
          <EmptyState title={t('All caught up')} description={t('No threads are waiting on you right now.')}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setFilter('all')}>
              {t('Show all chats')}
            </button>
          </EmptyState>
        ) : search || filter !== 'all' || status ? (
          <EmptyState title={t('No matching chats')} description={t('Try another search or filter.')} />
        ) : (
          <p className="app-chats__none">{t('No chats here yet')}</p>
        )
      ) : (
        <div className="app-list" data-virtualized={slice.virtualized || undefined} data-settle-drag={settle.isDragging || undefined} {...selecting.list}>
          {filter === 'needs-you' ? (
            <section className="app-triage" aria-label={t('Needs you')}>
              <div className="app-triage__head">
                <h2 className="app-day">{t('Needs you')}</h2>
                <span className="app-triage__hint" aria-hidden>{t('1–9 open · J/K move · L dismiss')}</span>
              </div>
              {visible.map((chat, idx) => (
                <ChatRow
                  key={chat.id}
                  env={env}
                  chat={chat}
                  onChanged={reread}
                  selecting={selecting}
                  inlineNeedsYou={needsYouResolved}
                  {...rowLifecycleProps(chat, idx < 9 ? idx + 1 : undefined)}
                />
              ))}
            </section>
          ) : (
            <>
              {workingChats.length > 0 ? (
                <section className="app-working-shelf" aria-label={t('Working')}>
                  <button
                    type="button"
                    className="app-shelf-toggle"
                    aria-expanded={workingOpen}
                    onClick={() => setWorkingOpen(open => !open)}
                  >
                    {workingOpen ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden />}
                    <LoaderCircle className="app-shelf-toggle__spin" size={13} strokeWidth={2} aria-hidden />
                    <span>{t('Working · {1}', workingChats.length)}</span>
                  </button>
                  {workingOpen ? (
                    <div className="app-working-shelf__rows">
                      {workingChats.map(chat => (
                        <ChatRow
                          key={chat.id}
                          env={env}
                          chat={chat}
                          onChanged={reread}
                          selecting={selecting}
                          {...rowLifecycleProps(chat)}
                        />
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}
              {threadGroups.map(group => {
                const isOpen = !collapsedGroups[group.id];
                return (
                  <section key={group.id} className="app-thread-group" aria-label={group.name}>
                    <div className="app-thread-group__head">
                      <button
                        type="button"
                        className="app-shelf-toggle"
                        aria-expanded={isOpen}
                        onClick={() => setCollapsedGroups(prev => ({...prev, [group.id]: !prev[group.id]}))}
                      >
                        {isOpen ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden />}
                        <Layers size={13} strokeWidth={1.75} aria-hidden />
                        <span>{group.name}</span>
                        <span className="app-shelf-toggle__count">{group.chats.length}</span>
                      </button>
                      <button
                        type="button"
                        className="kit-button kit-button--ghost kit-button--icon-xs app-thread-group__ungroup"
                        aria-label={t('Ungroup {1}', group.name)}
                        title={t('Ungroup {1}', group.name)}
                        onClick={() => ungroupAll(group.chats)}
                      >
                        <X size={13} strokeWidth={1.75} aria-hidden />
                      </button>
                    </div>
                    {isOpen ? (
                      <div className="app-thread-group__rows">
                        {group.chats.map(chat => (
                          <ChatRow
                            key={chat.id}
                            env={env}
                            chat={chat}
                            onChanged={reread}
                            selecting={selecting}
                            {...rowLifecycleProps(chat)}
                          />
                        ))}
                      </div>
                    ) : null}
                  </section>
                );
              })}
              {slice.before > 0 ? <div className="app-list__spacer" aria-hidden style={{height: slice.before}} /> : null}
              {slice.sections.map(group => (
                <section key={group.heading} aria-label={group.heading}>
                  {group.showHeading ? (
                    <h2 className="app-day">
                      <label>
                        <SelectionCheck label={t('Select all in {1}', group.heading)} state={selecting.groupState(group.ids)} isOn={selecting.isOn} onPress={() => selecting.toggleGroup(group.ids)} />
                        {group.heading}
                      </label>
                    </h2>
                  ) : null}
                  {group.chats.map(chat => (
                    <ChatRow
                      key={chat.id}
                      env={env}
                      chat={chat}
                      onChanged={reread}
                      selecting={selecting}
                      {...rowLifecycleProps(chat)}
                    />
                  ))}
                </section>
              ))}
              {slice.after > 0 ? <div className="app-list__spacer" aria-hidden style={{height: slice.after}} /> : null}
            </>
          )}
          {hasMore ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--sm app-more" onClick={() => setShown(shown + PAGE)}>
              {t('Show more')}
            </button>
          ) : null}
        </div>
      )}
      {selecting.isOn ? (
        <Suspense fallback={null}>
          <ChatsSelection env={env} selecting={selecting} chats={visible} onRemoved={ids => (setChats(current => (Array.isArray(current) ? current.filter(chat => !ids.includes(chat.id)) : current)), reread())} onRestored={reread} />
        </Suspense>
      ) : null}
    </div>
  );
}
