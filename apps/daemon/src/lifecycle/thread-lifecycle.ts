// Server-owned thread lifecycle (settled, snoozed with wake triggers, thread groups, auto-settle, and Needs You queue).
import {randomUUID} from 'node:crypto';
import {FileJsonStoreBackend} from '../data/json-file.ts';

export const SNOOZE_WAKE_TRIGGERS = ['timer', 'error', 'approval', 'pr'] as const;
export type SnoozeWakeOn = (typeof SNOOZE_WAKE_TRIGGERS)[number];
export type NeedsYouReason = 'approval' | 'secret' | 'answer' | 'error' | 'pr-ready';

export interface ThreadLifecycleRecord {
  settledAt?: string | null | undefined;
  snoozedUntil?: string | null | undefined;
  snoozeWakeOn?: SnoozeWakeOn[] | undefined;
  groupId?: string | null | undefined;
  groupName?: string | null | undefined;
  needsYouDismissedAt?: string | null | undefined;
}

export interface ThreadGroupRecord {
  id: string;
  name: string;
  createdAt: string;
}

export interface ThreadLifecycleSettings {
  autoSettleOnPrMerge?: boolean;
  autoSettleIdleDays?: number | null;
}

export interface ThreadLifecycleAccountData {
  threads: Record<string, ThreadLifecycleRecord>;
  groups: Record<string, ThreadGroupRecord>;
}

export interface ThreadLifecycleFile {
  version: 1;
  accounts: Record<string, ThreadLifecycleAccountData>;
}

export interface PrSummary {
  number: number;
  url: string;
  state: 'open' | 'draft' | 'merged' | 'closed' | string;
  checks?: 'passing' | 'failing' | 'pending' | null;
  review?: 'approved' | 'changes-requested' | 'review-required' | null;
  unresolvedComments?: number;
}

export interface LifecycleSessionLike {
  id: string;
  title?: string | null;
  projectId?: string | null;
  status?: string;
  archivedAt?: string | Date | null;
  pinnedAt?: string | Date | null;
  pinned?: boolean;
  ephemeral?: boolean;
  incognito?: boolean;
  cwd?: string | null;
  updatedAt?: string | Date | null;
  readAt?: string | Date | null;
  seenAt?: string | Date | null;
  suspension?: {
    kind?: string;
    response?: unknown;
    error?: unknown;
    request?: Record<string, unknown>;
  } | null;
  latestRun?: {
    finishedAt?: string | Date | null;
    abortedAt?: string | Date | null;
    abortReason?: {kind?: string; error?: string} | null;
    finalAssistantMessage?: Array<{failure?: {class?: string; resetAt?: string}}> | null;
  } | null;
  error?: {title?: string} | null;
  previewText?: string | null;
}

export interface NeedsYouItem {
  sessionId: string;
  title: string;
  projectId: string | null;
  reason: NeedsYouReason;
  detail?: string;
  updatedAt: string;
  groupId?: string | null;
  groupName?: string | null;
  pr?: PrSummary;
}

export interface SettleCleanupSummary {
  stoppedServers: boolean;
  hooksRun: number;
  removedWorktree?: string | null;
}

const DEFAULT_WAKE_ON: readonly SnoozeWakeOn[] = ['timer', 'error', 'approval'];
const FAILURE_ABORT_KINDS = new Set(['daemon-restart', 'shutdown', 'error']);
const SWEEP_INTERVAL_MS = 30_000;
const DAY_MS = 86_400_000;

const toMs = (value: string | Date | null | undefined): number => {
  if (value === null || value === undefined) return NaN;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
};

const toIso = (value: string | Date | null | undefined, fallbackMs: number): string => {
  const ms = toMs(value);
  return new Date(Number.isFinite(ms) ? ms : fallbackMs).toISOString();
};

export function normalizeWakeOn(wakeOn?: readonly SnoozeWakeOn[] | null): SnoozeWakeOn[] {
  if (!Array.isArray(wakeOn) || wakeOn.length === 0) return [...DEFAULT_WAKE_ON];
  const valid = new Set<SnoozeWakeOn>();
  for (const item of wakeOn) {
    if ((SNOOZE_WAKE_TRIGGERS as readonly string[]).includes(item)) valid.add(item);
  }
  return valid.size > 0 ? [...valid] : [...DEFAULT_WAKE_ON];
}

export function isSnoozeActive(record: ThreadLifecycleRecord | undefined, nowMs: number): boolean {
  if (!record?.snoozedUntil) return false;
  const until = toMs(record.snoozedUntil);
  return Number.isFinite(until) && until > nowMs;
}

export function isReadyToReviewPr(pr: PrSummary | null | undefined): boolean {
  if (!pr || pr.state !== 'open') return false;
  if (pr.checks === 'failing' || pr.checks === 'pending') return false;
  if (pr.review === 'changes-requested') return false;
  return pr.review === 'approved' || pr.review === 'review-required' || pr.checks === 'passing';
}

export function shouldAutoWake(
  record: ThreadLifecycleRecord | undefined,
  event: SnoozeWakeOn,
  nowMs: number,
): boolean {
  if (!record?.snoozedUntil) return false;
  const triggers = normalizeWakeOn(record.snoozeWakeOn);
  if (event === 'timer') {
    if (!triggers.includes('timer')) return false;
    const until = toMs(record.snoozedUntil);
    return Number.isFinite(until) && until <= nowMs;
  }
  return triggers.includes(event);
}

/** Classifies whether a session needs the user's attention and why (approval, secret card, answer, error, or ready PR). */
export function classifyNeedsYou(
  session: LifecycleSessionLike,
  pr: PrSummary | null | undefined,
): {reason: NeedsYouReason; priority: number; detail?: string} | null {
  if (session.archivedAt) return null;
  const pendingSuspension =
    session.status === 'suspended' &&
    session.suspension &&
    session.suspension.response === undefined &&
    session.suspension.error === undefined
      ? session.suspension
      : null;

  if (pendingSuspension) {
    const kind = pendingSuspension.kind;
    if (kind === 'secret-request') {
      const label = typeof pendingSuspension.request?.label === 'string' ? pendingSuspension.request.label : undefined;
      return {reason: 'secret', priority: 0, ...(label ? {detail: label} : {})};
    }
    if (kind === 'approval' || kind === 'action-confirmation') {
      const message =
        typeof pendingSuspension.request?.message === 'string'
          ? pendingSuspension.request.message
          : typeof session.previewText === 'string' && session.previewText
            ? session.previewText
            : undefined;
      return {reason: 'approval', priority: 0, ...(message ? {detail: message} : {})};
    }
    if (kind === 'ask-user-question') {
      const detail = typeof session.previewText === 'string' && session.previewText ? session.previewText : undefined;
      return {reason: 'answer', priority: 0, ...(detail ? {detail} : {})};
    }
  }

  const run = session.latestRun;
  const endMs = toMs(run?.finishedAt ?? run?.abortedAt ?? session.updatedAt);
  const seen = [session.readAt, session.seenAt].some(at => {
    const ms = toMs(at);
    return Number.isFinite(ms) && Number.isFinite(endMs) && ms >= endMs;
  });

  const isFailedAbort =
    session.status === 'aborted' && FAILURE_ABORT_KINDS.has(run?.abortReason?.kind ?? '');
  const isUsageLimited =
    session.status !== 'running' &&
    session.status !== 'suspended' &&
    run?.finalAssistantMessage?.at?.(-1)?.failure?.class === 'usage_limit';

  if (session.status === 'errored' || isFailedAbort || isUsageLimited) {
    if (!seen || isUsageLimited || session.status === 'errored') {
      const detail = session.error?.title || run?.abortReason?.error || undefined;
      return {reason: 'error', priority: 1, ...(detail ? {detail} : {})};
    }
  }

  if (session.status !== 'running' && isReadyToReviewPr(pr)) {
    return {
      reason: 'pr-ready',
      priority: 2,
      detail: `PR #${pr!.number}`,
    };
  }

  return null;
}

export function selectNeedsYouQueue(
  sessions: readonly LifecycleSessionLike[],
  records: Readonly<Record<string, ThreadLifecycleRecord>>,
  options: {
    nowMs?: number;
    excludeSessionId?: string | undefined;
    prFor?: (session: LifecycleSessionLike) => PrSummary | null | undefined;
  } = {},
): NeedsYouItem[] {
  const nowMs = options.nowMs ?? Date.now();
  const candidates: Array<{item: NeedsYouItem; priority: number; updatedMs: number}> = [];

  for (const session of sessions) {
    if (session.archivedAt) continue;
    if (options.excludeSessionId && session.id === options.excludeSessionId) continue;
    const record = records[session.id];
    if (record?.settledAt) continue;
    if (isSnoozeActive(record, nowMs)) continue;

    const pr = options.prFor?.(session) ?? null;
    const match = classifyNeedsYou(session, pr);
    if (!match) continue;

    const updatedMs = toMs(session.updatedAt);
    const dismissedMs = toMs(record?.needsYouDismissedAt);
    // A dismissal suppresses the item until the thread updates again.
    if (Number.isFinite(dismissedMs) && dismissedMs >= (Number.isFinite(updatedMs) ? updatedMs : 0)) {
      continue;
    }

    const updatedAt = toIso(session.updatedAt, nowMs);
    candidates.push({
      priority: match.priority,
      updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
      item: {
        sessionId: session.id,
        title: session.title || 'New chat',
        projectId: session.projectId ?? null,
        reason: match.reason,
        ...(match.detail ? {detail: match.detail} : {}),
        updatedAt,
        ...(record?.groupId ? {groupId: record.groupId, groupName: record.groupName ?? null} : {}),
        ...(pr ? {pr} : {}),
      },
    });
  }

  candidates.sort((a, b) => a.priority - b.priority || b.updatedMs - a.updatedMs || a.item.sessionId.localeCompare(b.item.sessionId));
  return candidates.map(entry => entry.item);
}

export function shouldAutoSettleIdle(
  session: LifecycleSessionLike,
  record: ThreadLifecycleRecord | undefined,
  idleDays: number | null | undefined,
  nowMs: number,
  pr?: PrSummary | null,
): boolean {
  if (!idleDays || !Number.isFinite(idleDays) || idleDays <= 0) return false;
  if (session.archivedAt || session.pinnedAt || session.pinned || session.ephemeral || session.incognito) return false;
  if (session.status === 'running' || session.status === 'suspended') return false;
  if (record?.settledAt || isSnoozeActive(record, nowMs)) return false;
  if (classifyNeedsYou(session, pr)) return false;
  const updatedMs = toMs(session.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  return nowMs - updatedMs >= idleDays * DAY_MS;
}

const emptyAccount = (): ThreadLifecycleAccountData => ({threads: {}, groups: {}});

const isEmptyRecord = (record: ThreadLifecycleRecord): boolean =>
  !record.settledAt && !record.snoozedUntil && !record.groupId && !record.needsYouDismissedAt;

/** How long what settling several chats cleans up waits: the Library's five-second Undo, and a second for its reply's way. */
export const SETTLE_UNDO_MS = 6000;

/** A chat's inbox entry (vendor/aux-daemon/stores/chatInbox.mjs): what it asks of the person, and since when. */
export interface InboxEntry {
  status: 'approval' | 'question' | 'failed' | 'working' | 'plan' | 'done';
  since: number;
  waiting?: true;
}

export interface ThreadLifecycleServiceOptions {
  store: FileJsonStoreBackend<ThreadLifecycleFile>;
  /** Each of the account's chats' inbox entry by id, added to list rows as `inbox`. */
  inboxFor?: (accountId: number) => ReadonlyMap<string, InboxEntry>;
  listSessions: (accountId: number) => LifecycleSessionLike[];
  getSession: (accountId: number, sessionId: string) => LifecycleSessionLike | undefined;
  accountIds: () => number[];
  getSettings: (accountId: number) => ThreadLifecycleSettings | undefined;
  prFor?: (accountId: number, session: LifecycleSessionLike) => PrSummary | null | undefined;
  onSettleCleanup?: (accountId: number, sessionId: string) => Promise<SettleCleanupSummary | undefined>;
  bus?: {
    on(event: string, listener: (payload: {data?: Record<string, unknown>}) => void): unknown;
    emit(event: string, data: Record<string, unknown>): unknown;
  };
  logger?: {warn?(message: string, details?: unknown): void};
  now?: () => number;
  schedule?: typeof setInterval;
  cancel?: typeof clearInterval;
}

export function createThreadLifecycleService(options: ThreadLifecycleServiceOptions) {
  const {store, listSessions, getSession, accountIds, getSettings, prFor, onSettleCleanup, bus, logger, inboxFor} = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? setInterval;
  const cancel = options.cancel ?? clearInterval;

  const accountKey = (accountId: number) => String(accountId);
  const readAccount = (accountId: number): ThreadLifecycleAccountData => {
    const file = store.read();
    return file.accounts[accountKey(accountId)] ?? emptyAccount();
  };

  const emitUpdated = (accountId: number, sessionId: string) => {
    const session = getSession(accountId, sessionId);
    if (!session) return;
    const record = readAccount(accountId).threads[sessionId];
    const enriched = attachLifecycle(session as unknown as Record<string, unknown>, record);
    try {
      void bus?.emit('session:updated', {accountId, sessionId, session: enriched});
    } catch {}
  };

  const mutateAccount = <R>(
    accountId: number,
    edit: (data: ThreadLifecycleAccountData) => {result: R; next?: ThreadLifecycleAccountData},
  ): R =>
    store.withLock(file => {
      const key = accountKey(accountId);
      const current = file.accounts[key] ?? emptyAccount();
      const outcome = edit(current);
      if (!outcome.next) return {result: outcome.result};
      return {
        result: outcome.result,
        next: {version: 1, accounts: {...file.accounts, [key]: outcome.next}},
      };
    });

  const pruneOrphanGroups = (
    threads: Record<string, ThreadLifecycleRecord>,
    groups: Record<string, ThreadGroupRecord>,
  ): Record<string, ThreadGroupRecord> => {
    const used = new Set(Object.values(threads).map(item => item.groupId).filter((id): id is string => Boolean(id)));
    const kept: Record<string, ThreadGroupRecord> = {};
    for (const [id, group] of Object.entries(groups)) {
      if (used.has(id)) kept[id] = group;
    }
    return kept;
  };

  const wakeDueTimers = (accountId: number): string[] => {
    const nowMs = now();
    const woken = mutateAccount<string[]>(accountId, current => {
      const ids: string[] = [];
      let nextThreads: Record<string, ThreadLifecycleRecord> | undefined;
      for (const [sessionId, record] of Object.entries(current.threads)) {
        if (!shouldAutoWake(record, 'timer', nowMs)) continue;
        ids.push(sessionId);
        nextThreads ??= {...current.threads};
        const updated: ThreadLifecycleRecord = {...record, snoozedUntil: null, snoozeWakeOn: undefined};
        if (isEmptyRecord(updated)) delete nextThreads[sessionId];
        else nextThreads[sessionId] = updated;
      }
      if (!nextThreads) return {result: []};
      return {result: ids, next: {threads: nextThreads, groups: current.groups}};
    });
    for (const sessionId of woken) emitUpdated(accountId, sessionId);
    return woken;
  };

  const wakeForEvent = (accountId: number, sessionId: string, event: SnoozeWakeOn, clearDismiss = false): boolean => {
    const nowMs = now();
    const changed = mutateAccount<boolean>(accountId, current => {
      const record = current.threads[sessionId];
      if (!record) return {result: false};
      const wakeSnooze = shouldAutoWake(record, event, nowMs);
      const shouldClearDismiss = clearDismiss && Boolean(record.needsYouDismissedAt);
      const unsettleOnActive = (event === 'approval' || event === 'error') && Boolean(record.settledAt);
      if (!wakeSnooze && !shouldClearDismiss && !unsettleOnActive) return {result: false};
      const updated: ThreadLifecycleRecord = {
        ...record,
        ...(wakeSnooze ? {snoozedUntil: null, snoozeWakeOn: undefined} : {}),
        ...(shouldClearDismiss ? {needsYouDismissedAt: null} : {}),
        ...(unsettleOnActive ? {settledAt: null} : {}),
      };
      const nextThreads = {...current.threads};
      if (isEmptyRecord(updated)) delete nextThreads[sessionId];
      else nextThreads[sessionId] = updated;
      return {result: true, next: {threads: nextThreads, groups: current.groups}};
    });
    if (changed) emitUpdated(accountId, sessionId);
    return changed;
  };

  const recordSettled = (accountId: number, sessionId: string, settled: boolean) => {
    const settledAt = settled ? new Date(now()).toISOString() : null;
    mutateAccount(accountId, current => {
      const existing = current.threads[sessionId] ?? {};
      const updated: ThreadLifecycleRecord = {
        ...existing,
        settledAt,
        ...(settled ? {snoozedUntil: null, snoozeWakeOn: undefined} : {}),
      };
      const nextThreads = {...current.threads};
      if (isEmptyRecord(updated)) delete nextThreads[sessionId];
      else nextThreads[sessionId] = updated;
      return {result: undefined, next: {threads: nextThreads, groups: current.groups}};
    });
    return settledAt;
  };

  const settle = async (accountId: number, sessionId: string, settled: boolean) => {
    const settledAt = recordSettled(accountId, sessionId, settled);
    let cleanup: SettleCleanupSummary | undefined;
    if (settled && onSettleCleanup) {
      cleanup = await onSettleCleanup(accountId, sessionId).catch(error => {
        logger?.warn?.('[lifecycle] settle cleanup failed', {accountId, sessionId, error});
        return undefined;
      });
    }
    emitUpdated(accountId, sessionId);
    return {sessionId, settledAt, ...(cleanup ? {cleanup} : {})};
  };

  /** Settles or unsettles several chats at once (the Library's drag across rows): `changed` are the chats whose state this
   * changed, the ones an undo takes back; chats already so, and ids that are not the account's chats, are left as they are.
   * What settling cleans up (a chat's dev servers, its merged worktree) waits out the undo's window, and is done only for
   * the chats still settled then, so an undo leaves them as they were. */
  const pendingCleanups = new Set<ReturnType<typeof setTimeout>>();
  const settleMany = async (accountId: number, sessionIds: readonly string[], settled: boolean) => {
    const threads = readAccount(accountId).threads;
    const changed = [...new Set(sessionIds)].filter(id => getSession(accountId, id) && Boolean(threads[id]?.settledAt) !== settled);
    for (const sessionId of changed) {
      recordSettled(accountId, sessionId, settled);
      emitUpdated(accountId, sessionId);
    }
    if (settled && changed.length && onSettleCleanup) {
      const cleanup = setTimeout(() => {
        pendingCleanups.delete(cleanup);
        const still = readAccount(accountId).threads;
        for (const sessionId of changed.filter(id => still[id]?.settledAt)) {
          void onSettleCleanup(accountId, sessionId).catch(error => logger?.warn?.('[lifecycle] settle cleanup failed', {accountId, sessionId, error}));
        }
      }, SETTLE_UNDO_MS);
      cleanup.unref?.();
      pendingCleanups.add(cleanup);
    }
    return {settled, changed};
  };

  const snooze = (
    accountId: number,
    sessionId: string,
    until: string | null,
    wakeOn?: readonly SnoozeWakeOn[],
  ) => {
    const normalizedWake = until ? normalizeWakeOn(wakeOn) : [];
    let snoozedUntil: string | null = null;
    if (until) {
      const untilMs = toMs(until);
      if (!Number.isFinite(untilMs)) throw new Error('Invalid snooze timestamp.');
      snoozedUntil = new Date(untilMs).toISOString();
    }
    mutateAccount(accountId, current => {
      const existing = current.threads[sessionId] ?? {};
      const updated: ThreadLifecycleRecord = {
        ...existing,
        snoozedUntil,
        snoozeWakeOn: snoozedUntil ? normalizedWake : undefined,
        ...(snoozedUntil ? {settledAt: null} : {}),
      };
      const nextThreads = {...current.threads};
      if (isEmptyRecord(updated)) delete nextThreads[sessionId];
      else nextThreads[sessionId] = updated;
      return {result: undefined, next: {threads: nextThreads, groups: current.groups}};
    });
    emitUpdated(accountId, sessionId);
    return {sessionId, snoozedUntil, snoozeWakeOn: normalizedWake};
  };

  const dismissNeedsYou = (accountId: number, sessionId: string) => {
    const session = getSession(accountId, sessionId);
    const updatedMs = toMs(session?.updatedAt);
    const dismissedAt = new Date(Math.max(now(), Number.isFinite(updatedMs) ? updatedMs : 0)).toISOString();
    mutateAccount(accountId, current => {
      const existing = current.threads[sessionId] ?? {};
      const nextThreads = {...current.threads, [sessionId]: {...existing, needsYouDismissedAt: dismissedAt}};
      return {result: undefined, next: {threads: nextThreads, groups: current.groups}};
    });
    emitUpdated(accountId, sessionId);
    return {sessionId, dismissedAt};
  };

  const setGroup = (
    accountId: number,
    sessionId: string,
    input: {groupId: string | null; groupName?: string | null | undefined; targetSessionId?: string | undefined},
  ) => {
    const result = mutateAccount<{groupId: string | null; groupName: string | null; sessionIds: string[]}>(
      accountId,
      current => {
        const nextThreads: Record<string, ThreadLifecycleRecord> = {...current.threads};
        const nextGroups: Record<string, ThreadGroupRecord> = {...current.groups};

        // Ungroup a single thread
        if (input.groupId === null && !input.targetSessionId) {
          const existing = nextThreads[sessionId];
          if (existing) {
            const updated: ThreadLifecycleRecord = {...existing, groupId: null, groupName: null};
            if (isEmptyRecord(updated)) delete nextThreads[sessionId];
            else nextThreads[sessionId] = updated;
          }
          return {
            result: {groupId: null, groupName: null, sessionIds: [sessionId]},
            next: {threads: nextThreads, groups: pruneOrphanGroups(nextThreads, nextGroups)},
          };
        }

        // Resolve target group (drag-onto-thread or explicit groupId/new group)
        let resolvedGroupId: string;
        let resolvedGroupName: string;
        const touched = new Set<string>([sessionId]);

        if (input.targetSessionId && input.targetSessionId !== sessionId) {
          touched.add(input.targetSessionId);
          const targetRec = nextThreads[input.targetSessionId];
          if (targetRec?.groupId && nextGroups[targetRec.groupId]) {
            resolvedGroupId = targetRec.groupId;
            resolvedGroupName = input.groupName?.trim() || nextGroups[resolvedGroupId]!.name;
          } else {
            resolvedGroupId = input.groupId && input.groupId !== 'new' ? input.groupId : `grp_${randomUUID().slice(0, 12)}`;
            const targetTitle = getSession(accountId, input.targetSessionId)?.title?.trim();
            resolvedGroupName = input.groupName?.trim() || targetTitle || 'Group';
          }
        } else {
          resolvedGroupId =
            input.groupId && input.groupId !== 'new' ? input.groupId : `grp_${randomUUID().slice(0, 12)}`;
          resolvedGroupName =
            input.groupName?.trim() ||
            nextGroups[resolvedGroupId]?.name ||
            getSession(accountId, sessionId)?.title?.trim() ||
            'Group';
        }

        nextGroups[resolvedGroupId] = {
          id: resolvedGroupId,
          name: resolvedGroupName,
          createdAt: nextGroups[resolvedGroupId]?.createdAt ?? new Date(now()).toISOString(),
        };

        // Propagate renamed group label to existing members
        for (const [id, rec] of Object.entries(nextThreads)) {
          if (rec.groupId === resolvedGroupId && rec.groupName !== resolvedGroupName) {
            nextThreads[id] = {...rec, groupName: resolvedGroupName};
            touched.add(id);
          }
        }

        for (const id of touched) {
          nextThreads[id] = {
            ...(nextThreads[id] ?? {}),
            groupId: resolvedGroupId,
            groupName: resolvedGroupName,
          };
        }

        const sessionIds = Object.entries(nextThreads)
          .filter(([, rec]) => rec.groupId === resolvedGroupId)
          .map(([id]) => id);

        return {
          result: {groupId: resolvedGroupId, groupName: resolvedGroupName, sessionIds},
          next: {threads: nextThreads, groups: pruneOrphanGroups(nextThreads, nextGroups)},
        };
      },
    );

    for (const id of result.sessionIds) emitUpdated(accountId, id);
    if (!result.sessionIds.includes(sessionId)) emitUpdated(accountId, sessionId);
    return result;
  };

  const needsYou = (accountId: number, excludeSessionId?: string, visible?: Set<string>) => {
    wakeDueTimers(accountId);
    const data = readAccount(accountId);
    const sessions = listSessions(accountId);
    const items = selectNeedsYouQueue(visible ? sessions.filter(session => visible.has(session.id)) : sessions, data.threads, {
      nowMs: now(),
      excludeSessionId,
      prFor: session => prFor?.(accountId, session) ?? null,
    });
    return {items, count: items.length};
  };

  const snapshot = (accountId: number, sessionId?: string, visible?: Set<string>) => {
    wakeDueTimers(accountId);
    const data = readAccount(accountId);
    const queue = needsYou(accountId, undefined, visible);
    const threads = visible ? Object.fromEntries(Object.entries(data.threads).filter(([id]) => visible.has(id))) : data.threads;
    const names = new Set(Object.values(threads).map(record => record.groupId));
    const groups = Object.values(data.groups).filter(group => !visible || names.has(group.id));
    if (sessionId) {
      const rec = data.threads[sessionId];
      return {
        threads: rec ? {[sessionId]: rec} : {},
        groups,
        needsYou: queue.items,
        needsYouCount: queue.count,
      };
    }
    return {
      threads,
      groups,
      needsYou: queue.items,
      needsYouCount: queue.count,
    };
  };

  const attachLifecycle = <T extends Record<string, unknown>>(
    item: T,
    record: ThreadLifecycleRecord | undefined,
    reason?: NeedsYouReason | null,
  ): T => {
    if (!record && !reason) return item;
    const extras: Record<string, unknown> = {};
    if (record?.settledAt) extras.settledAt = record.settledAt;
    if (record?.snoozedUntil && isSnoozeActive(record, now())) {
      extras.snoozedUntil = record.snoozedUntil;
      if (record.snoozeWakeOn?.length) extras.snoozeWakeOn = record.snoozeWakeOn;
    }
    if (record?.groupId) {
      extras.groupId = record.groupId;
      extras.groupName = record.groupName ?? null;
    }
    if (reason) extras.needsYouReason = reason;
    return Object.keys(extras).length ? {...item, ...extras} : item;
  };

  const enrichPreviewItems = <T extends LifecycleSessionLike & Record<string, unknown>>(
    accountId: number,
    items: readonly T[],
  ): T[] => {
    wakeDueTimers(accountId);
    const data = readAccount(accountId);
    const nowMs = now();
    const inbox = inboxFor?.(accountId);
    return items.map(item => {
      const record = data.threads[item.id];
      const entry = inbox?.get(item.id);
      if (entry) item = {...item, inbox: entry};
      const pr = prFor?.(accountId, item) ?? null;
      let reason: NeedsYouReason | null = null;
      if (!record?.settledAt && !isSnoozeActive(record, nowMs)) {
        const match = classifyNeedsYou(item, pr);
        if (match) {
          const dismissedMs = toMs(record?.needsYouDismissedAt);
          const updatedMs = toMs(item.updatedAt);
          const suppressed = Number.isFinite(dismissedMs) && dismissedMs >= (Number.isFinite(updatedMs) ? updatedMs : 0);
          if (!suppressed) reason = match.reason;
        }
      }
      return attachLifecycle(item, record, reason);
    });
  };

  const enrichSession = <T extends LifecycleSessionLike & Record<string, unknown>>(
    accountId: number,
    session: T | undefined,
  ): T | undefined => {
    if (!session) return session;
    const record = readAccount(accountId).threads[session.id];
    return attachLifecycle(session, record);
  };

  const sweepAccount = async (accountId: number): Promise<{woken: string[]; settled: string[]}> => {
    const woken = wakeDueTimers(accountId);
    const cfg = getSettings(accountId);
    const idleDays = cfg?.autoSettleIdleDays;
    const settled: string[] = [];
    if (idleDays && idleDays > 0) {
      const data = readAccount(accountId);
      const nowMs = now();
      for (const session of listSessions(accountId)) {
        const rec = data.threads[session.id];
        const pr = prFor?.(accountId, session) ?? null;
        if (shouldAutoSettleIdle(session, rec, idleDays, nowMs, pr)) {
          await settle(accountId, session.id, true);
          settled.push(session.id);
        }
      }
    }
    return {woken, settled};
  };

  const removeSession = (accountId: number, sessionId: string) => {
    mutateAccount(accountId, current => {
      if (!Object.hasOwn(current.threads, sessionId)) return {result: undefined};
      const nextThreads = {...current.threads};
      delete nextThreads[sessionId];
      return {result: undefined, next: {threads: nextThreads, groups: pruneOrphanGroups(nextThreads, current.groups)}};
    });
  };

  const handlePrEvent = async (
    accountId: number,
    sessionId: string,
    event: {kind: string; state?: string | undefined},
  ) => {
    if (event.kind === 'merged' || event.state === 'MERGED' || event.state === 'merged') {
      const cfg = getSettings(accountId);
      if (cfg?.autoSettleOnPrMerge !== false) {
        const session = getSession(accountId, sessionId);
        if (session && !session.archivedAt && session.status !== 'running' && session.status !== 'suspended') {
          await settle(accountId, sessionId, true);
          return;
        }
      }
    }
    wakeForEvent(accountId, sessionId, 'pr', true);
  };

  // Wire event listeners for auto-wake and auto-settle.
  if (bus?.on) {
    bus.on('session:deleted', ({data}) => {
      const accountId = Number(data?.accountId);
      const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : '';
      if (Number.isSafeInteger(accountId) && sessionId) removeSession(accountId, sessionId);
    });
    bus.on('session:status-changed', ({data}) => {
      const accountId = Number(data?.accountId);
      const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : '';
      const to = typeof data?.to === 'string' ? data.to : '';
      if (!Number.isSafeInteger(accountId) || !sessionId) return;
      if (to === 'errored') wakeForEvent(accountId, sessionId, 'error', true);
      else if (to === 'suspended') wakeForEvent(accountId, sessionId, 'approval', true);
      else if (to === 'running') {
        // An active run unsettles/wakes the thread so it appears in Working.
        const rec = readAccount(accountId).threads[sessionId];
        if (rec?.settledAt || rec?.snoozedUntil) {
          mutateAccount(accountId, current => {
            const existing = current.threads[sessionId];
            if (!existing) return {result: undefined};
            const updated: ThreadLifecycleRecord = {...existing, settledAt: null, snoozedUntil: null, snoozeWakeOn: undefined};
            const nextThreads = {...current.threads};
            if (isEmptyRecord(updated)) delete nextThreads[sessionId];
            else nextThreads[sessionId] = updated;
            return {result: undefined, next: {threads: nextThreads, groups: current.groups}};
          });
        }
      }
    });
    bus.on('message:added', ({data}) => {
      const accountId = Number(data?.accountId);
      const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : '';
      if (!Number.isSafeInteger(accountId) || !sessionId || data?.messageRole !== 'user') return;
      const rec = readAccount(accountId).threads[sessionId];
      if (rec?.settledAt || rec?.snoozedUntil) {
        mutateAccount(accountId, current => {
          const existing = current.threads[sessionId];
          if (!existing) return {result: undefined};
          const updated: ThreadLifecycleRecord = {...existing, settledAt: null, snoozedUntil: null, snoozeWakeOn: undefined};
          const nextThreads = {...current.threads};
          if (isEmptyRecord(updated)) delete nextThreads[sessionId];
          else nextThreads[sessionId] = updated;
          return {result: undefined, next: {threads: nextThreads, groups: current.groups}};
        });
        emitUpdated(accountId, sessionId);
      }
    });
    bus.on('code:pr-event', ({data}) => {
      const accountId = Number(data?.accountId);
      const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : '';
      const kind = typeof data?.kind === 'string' ? data.kind : '';
      const state = typeof data?.state === 'string' ? data.state : undefined;
      if (!Number.isSafeInteger(accountId) || !sessionId || !kind) return;
      void handlePrEvent(accountId, sessionId, {kind, state}).catch(error =>
        logger?.warn?.('[lifecycle] PR event handling failed', {accountId, sessionId, kind, error}),
      );
    });
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  const startSweep = () => {
    if (timer) return;
    timer = schedule(() => {
      for (const accountId of accountIds()) {
        void sweepAccount(accountId).catch(error =>
          logger?.warn?.('[lifecycle] sweep failed', {accountId, error}),
        );
      }
    }, SWEEP_INTERVAL_MS);
    timer.unref?.();
  };
  startSweep();

  const stop = () => {
    if (timer) {
      cancel(timer);
      timer = undefined;
    }
    for (const cleanup of pendingCleanups) clearTimeout(cleanup);
    pendingCleanups.clear();
  };

  return {
    snapshot,
    needsYou,
    settle,
    settleMany,
    snooze,
    dismissNeedsYou,
    setGroup,
    enrichPreviewItems,
    enrichSession,
    sweepAccount,
    handlePrEvent,
    wakeDueTimers,
    removeSession,
    stop,
  };
}
