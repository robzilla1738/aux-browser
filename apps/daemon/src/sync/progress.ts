import {lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export const FIRST_RESTORE_ATTENTION_MS = 2 * 60_000, FIRST_RESTORE_CHECK_MS = Object.freeze([2000, 60_000] as const);

export type Phase = 'agent' | 'chats';
export type PhaseStatus = {status: string; lastSynced: number | null; error: string | null; restore: {completed: number; total: number | null}; pending: number; hasRemoteData?: boolean;
  setAside?: number};
type Flags = {syncMemory?: boolean; syncApiKeys?: boolean; syncSettings?: boolean; syncChats?: boolean; syncSpaces?: boolean};
type State = {identity: string; status: string; lastSynced: number | null; hasRemoteData: boolean | null; error: string | null; completed: number; total: number | null; pending: number;
  records?: Map<string, boolean>; unlistedDeletes?: number; carried?: Map<string, boolean>};
/** Chat sync's index as progress reads it: the owner it is for, its key generation and each local chat's entry. */
export type ChatIndex = {identity: string; generation: number; sessions: Record<string, ChatEntry>};
export type ChatEntry = {cloudId: string; revision: number | null; deleted?: boolean; pendingDelete?: boolean};
export type ChatRecord = {id: string; revision: number; generation: number; deletedAt: string | null};
/** Whether this Mac holds a listed chat as the cloud has it: gone here for a deletion, else synced at its revision. */
export const chatRecordComplete = (index: ChatIndex, record: ChatRecord, local: ChatEntry | undefined) => record.deletedAt ? !local || !!local.deleted
  : record.generation === index.generation && !!local && !local.pendingDelete && !local.deleted && local.revision === record.revision;
export type RestoreRecord = {version: 1; identity: string; startedAt: number; completedAt: number | null; hasRemoteData?: boolean; outcome?: 'needs-attention'};
type Profile = {profileId: string; connectionId: string; browserMode: string; windowId?: number};
/** A phase as the first restore reads it: an agent or chats pass (`pending` a count), or an organization scope (`pending` its waiting entries by key). */
export type RestorePhase = {status?: string; hasRemoteData?: boolean; error?: string | null; restore?: {completed: number; total: number | null}; pending?: number | Record<string, unknown>; setAside?: number};

export type ProgressDeps = {
  /** The account's owner (its user, key generation and created time) as one string, or null when it is not signed in. */
  owner(accountId: number): string | null;
  restoreIdentity?(accountId: number): string | null;
  syncEnabled(accountId: number): boolean;
  flags(accountId: number): Flags;
  /** Agent-file conflicts waiting for the user. */
  conflicts(accountId: number): number;
  controlRoot(accountId: number): string;
  organization(accountId: number): {categories?: Partial<Record<'spaces' | 'settings', RestorePhase & {status: string}>>};
  profiles(accountId: number): Profile[];
  command(params: object, route: {accountId: number; profileId: string; browserMode: 'default'; windowId?: number}): Promise<unknown>;
  /** Background writers: closing stops new work; `run` is awaited at shutdown. */
  closing(): boolean;
  run(work: () => Promise<void>): Promise<void>;
  /** Runs a write through the daemon's write boundary (`daemon.boundary.sync`): first-restore.json. */
  write<R>(work: () => R): R;
  log(message: string, fields?: Record<string, unknown>): void;
  now?(): number;
};

export const CHATS_STILL_WAITING = 'Some chats are still waiting to restore. Retry after their current work finishes.';
/** What the chats phase says while the service is full for the account (chat sync's `SESSION_LIMIT`). */
export const CHATS_AT_LIMIT = 'Your Aux account holds the most chats it can back up (10,000). New chats stay on this Mac until you delete some.';
export const chatsSetAside = (count: number) => count === 1
  ? 'A chat from another Mac couldn’t be restored here. Aux tries it again later, or when you select Sync now.'
  : `${count} chats from other Macs couldn’t be restored here. Aux tries them again later, or when you select Sync now.`;
/** What it says of chats too large for the service this Mac is using. */
export const chatsTooLarge = (count: number) => count === 1 ? 'A chat is too large to back up. It stays on this Mac.' : `${count} chats are too large to back up. They stay on this Mac.`;
/** What it says while the account's storage on the service is full and holds chats' screenshots back (their chats are backed
 * up, each screenshot as a line of text, until there is room). */
export const chatsPicturesFull = (count: number) => count === 1
  ? 'Your Aux account’s storage is full, so a chat’s screenshots aren’t backed up yet. They stay on this Mac.'
  : `Your Aux account’s storage is full, so ${count} chats’ screenshots aren’t backed up yet. They stay on this Mac.`;
/** What it says of chats with a part other Macs couldn't read (a message with no time, say). */
export const chatsUnreadable = (count: number) => count === 1
  ? 'A chat can’t be backed up: part of it can’t be read on other Macs. It stays on this Mac.'
  : `${count} chats can’t be backed up: part of each can’t be read on other Macs. They stay on this Mac.`;
const GENERIC_ERROR = 'Sync couldn’t finish. It tries again on its own.';
/** A phase's error as the sidebar card says it: a sentence as written; the service's code (an upper-case word) as the wait
 * for the service; Node's own (`ERR_…`, `ENOSPC`), like any other failure (an engine's message, for the log), in the card's
 * words. The restore retries either way. */
export function cardError(error: string | null): string | null {
  if (!error || /^[A-Z].*[.!?…]$/s.test(error)) return error;
  return /^[A-Z][A-Z0-9_]+$/.test(error) && !/^(?:ERR_|E[A-Z]+$)/.test(error) ? 'Can’t reach your Aux account yet. Retrying…' : GENERIC_ERROR;
}
/** Sync now's chat discovery (sync-controls-contract: "actual chat discovery"): one tracked pass; a chat it had to leave (busy,
 * a deletion not yet acknowledged, or one the full service refused) keeps the phase pending, and the request says why.
 * Nothing when chats don't sync. */
export async function discoverNow(progress: Pick<SyncProgress, 'progress'>, accountId: number, discover: () => Promise<unknown>) {
  if (progress.progress(accountId).chats.status === 'off') return;
  await discover();
  const chats = progress.progress(accountId).chats;
  if (chats.status === 'pending') throw Error(chats.error ?? CHATS_STILL_WAITING);
}

export function discoveries(run: (accountId: number, retry: boolean) => Promise<void>) {
  const running = new Map<number, Promise<void>>(), retries = new Map<number, Promise<void>>();
  const discover = (accountId: number, retry = false): Promise<void> => {
    const active = running.get(accountId);
    if (active) {
      if (!retry) return active;
      let next = retries.get(accountId);
      if (!next) retries.set(accountId, next = active.catch(() => {}).then(() => {
        retries.delete(accountId);
        return discover(accountId, true);
      }));
      return next;
    }
    const pass = run(accountId, retry).finally(() => running.delete(accountId));
    running.set(accountId, pass);
    return pass;
  };
  return {discover, active: (accountId: number) => running.get(accountId)};
}

export function isRestored(phase: RestorePhase | undefined): boolean {
  if (phase?.status === 'synced') return true;
  if (phase?.status !== 'pending') return false;
  if (typeof phase.pending === 'object') return Object.values(phase.pending).every(entry => !['protected', 'bookmark-destination'].includes((entry as {reason?: string} | null)?.reason ?? ''));
  return phase.restore?.total != null && phase.restore.completed + (phase.setAside ?? 0) >= phase.restore.total;
}

/** One pure step of the first restore from its saved record and what the phases report now. `quietSince` is when a
 * phase last moved forward. */
export function firstRestoreStep(record: RestoreRecord | null, {enabled, phases, now, quietSince = null}: {enabled: boolean; phases: Record<string, RestorePhase | undefined>; now: number; quietSince?: number | null}) {
  if (!record) return {phase: 'none', active: false, record, save: false};
  if (record.completedAt !== null && record.outcome !== 'needs-attention') return {phase: 'complete', active: false, record, save: false};
  if (!enabled) return {phase: record.outcome ?? 'paused', active: false, record, save: false};
  const values = Object.values(phases);
  let next = record, save = false;
  if (!record.hasRemoteData && values.some(value => value?.hasRemoteData)) [next, save] = [{...record, hasRemoteData: true}, true];
  if (values.every(isRestored)) {
    const {outcome: _outcome, ...complete} = next;
    return {phase: 'complete', active: false, record: {...complete, completedAt: now}, save: true};
  }
  if (next.outcome === 'needs-attention') return {phase: 'needs-attention', active: false, record: next, save};
  if (quietSince !== null && now - quietSince >= FIRST_RESTORE_ATTENTION_MS) {
    return {phase: 'needs-attention', active: false, record: {...next, completedAt: now, outcome: 'needs-attention' as const}, save: true};
  }
  const waiting = values.filter(value => !isRestored(value));
  const phase = ['error', 'pending'].find(state => waiting.some(value => value?.status === state)) ?? 'syncing';
  return {phase, active: true, record: next, save};
}

export function createSyncProgress(deps: ProgressDeps) {
  const now = deps.now ?? Date.now;
  const passes = new Map<number, Partial<Record<Phase, State>>>();
  const publishers = new Map<number, {running: boolean; timer?: NodeJS.Timeout; rerun: boolean; presented: Map<string, {shown: string; connectionId: string}>; delay: number; shown: string | null}>();
  /** How far each account's open restore has come, in memory: how many phases it has had restored at once, the most each
   * has restored, and when either last rose. A pass that starts over, or fails where it failed before, moves nothing. */
  const watches = new Map<number, {restore: string; restored: number; most: Record<string, number>; since: number}>();
  /** The service full for the account's owner, and how many chats it refused, from chat sync. */
  const limits = new Map<number, {identity: string; refused: number}>();
  const waiting = new Map<number, {identity: string; setAside: Set<string>; tooLarge: number; unreadable: number; picturesFull: number}>();

  const identityOf = (accountId: number, phase: Phase) => {
    const owner = deps.owner(accountId);
    if (!owner || !deps.syncEnabled(accountId)) return null;
    const flags = deps.flags(accountId);
    if (phase === 'chats') return flags.syncChats !== false ? owner : null;
    return flags.syncMemory !== false || flags.syncApiKeys !== false || flags.syncSettings !== false ? owner : null;
  };
  const agentCategories = (accountId: number) => {
    const flags = deps.flags(accountId);
    return JSON.stringify([flags.syncMemory !== false, flags.syncApiKeys !== false, flags.syncSettings !== false]);
  };

  function progress(accountId: number): Record<Phase, PhaseStatus> {
    return Object.fromEntries((['agent', 'chats'] as const).map(phase => {
      const identity = identityOf(accountId, phase), state = passes.get(accountId)?.[phase];
      const status: PhaseStatus = identity && state?.identity === identity
        ? {status: state.status, lastSynced: state.lastSynced, error: state.error, restore: {completed: state.completed, total: state.total}, pending: state.pending, hasRemoteData: state.hasRemoteData === true}
        : {status: identity ? 'idle' : 'off', lastSynced: null, error: null, restore: {completed: 0, total: null}, pending: 0};
      const limit = phase === 'chats' && identity ? limits.get(accountId) : undefined, held = phase === 'chats' && identity ? waiting.get(accountId) : undefined;
      const settled = !['syncing', 'error'].includes(status.status);
      if (held?.identity === identity) {
        const listed = state?.identity === identity && state.records ? [...held.setAside].filter(id => state.records!.get(id) === false).length : 0;
        if (listed) status.setAside = listed;
        const unlisted = held.setAside.size - listed;
        const error = held.setAside.size ? chatsSetAside(held.setAside.size) : held.tooLarge ? chatsTooLarge(held.tooLarge) : held.unreadable ? chatsUnreadable(held.unreadable)
          : held.picturesFull ? chatsPicturesFull(held.picturesFull) : null;
        if (settled && error) Object.assign(status, {status: 'pending', error, pending: status.pending + unlisted + held.tooLarge + held.unreadable + held.picturesFull});
      }
      if (limit?.identity === identity && settled) Object.assign(status, {status: 'pending', error: CHATS_AT_LIMIT, pending: status.pending + limit.refused});
      return [phase, status];
    })) as Record<Phase, PhaseStatus>;
  }

  /** Runs one pass of `phase`, reporting how it went. `allowed` says whether the account may still sync once it ends. */
  async function track(accountId: number, phase: Phase, run: () => Promise<unknown>, allowed: () => boolean = () => true) {
    const identity = identityOf(accountId, phase);
    if (!identity) return;
    const phases = passes.get(accountId) ?? {}, before = phases[phase];
    const state: State = {identity, status: 'syncing', lastSynced: before?.identity === identity ? before.lastSynced : null,
      hasRemoteData: before?.identity === identity ? before.hasRemoteData : null, error: null, completed: 0, total: null, pending: 0,
      ...before?.identity === identity && before.records ? {carried: before.records} : {}};
    phases[phase] = state;
    passes.set(accountId, phases);
    const categories = phase === 'agent' ? agentCategories(accountId) : null;
    const current = () => identityOf(accountId, phase) === identity && phases[phase] === state;
    try {
      await run();
      if (!current()) return;
      // Categories changed during the pass: its result is the old set's.
      if (categories !== null && agentCategories(accountId) !== categories) return;
      if (phase === 'agent' && !allowed()) throw Error('Sync is paused for this account.');
      if (phase === 'agent') state.pending = deps.conflicts(accountId);
      state.status = state.pending ? 'pending' : 'synced';
      if (!state.pending) state.lastSynced = now();
    } catch (error) {
      if (current()) {
        state.status = 'error';
        state.error = (error as {code?: string}).code ?? (error as Error).message;
      }
      throw error;
    } finally {
      reconcile(accountId);
    }
  }

  /** The agent pass found remote data (or none), for the first restore. */
  function agentRemoteData(accountId: number, present: boolean) {
    const state = passes.get(accountId)?.agent;
    if (state?.identity === identityOf(accountId, 'agent') && state.hasRemoteData === null) state.hasRemoteData = present;
  }

  /** Chat discovery listed the Drive's chats: the restore's total and what is left. */
  function chatRecords(accountId: number, index: ChatIndex, records: ChatRecord[]) {
    const state = passes.get(accountId)?.chats;
    if (state?.identity !== index.identity || identityOf(accountId, 'chats') !== index.identity) return;
    state.records = new Map(records.map(record => [record.id, false]));
    if (state.hasRemoteData === null) state.hasRemoteData = records.some(record => !record.deletedAt && record.generation === index.generation);
    state.total = records.length;
    state.completed = 0;
    state.unlistedDeletes = unlistedDeletes(index, state.records);
    state.pending = records.length + state.unlistedDeletes;
  }
  /** Chat discovery listed only what changed since its last listing (`?since=`): the restore's count goes on from the last
   * pass's, or, after a restart, from what the index holds, with each changed chat counted again as it is handled. */
  function chatChanges(accountId: number, index: ChatIndex, records: ChatRecord[]) {
    const state = passes.get(accountId)?.chats;
    if (state?.identity !== index.identity || identityOf(accountId, 'chats') !== index.identity) return;
    state.records = new Map(state.carried ?? Object.values(index.sessions).filter(entry => entry.revision !== null && !entry.pendingDelete).map(entry => [entry.cloudId, true]));
    delete state.carried;
    for (const record of records) if (!state.records.has(record.id)) state.records.set(record.id, false);
    state.hasRemoteData ??= state.records.size > 0;
    state.total = state.records.size;
    state.completed = [...state.records.values()].filter(Boolean).length;
    state.unlistedDeletes = unlistedDeletes(index, state.records);
    state.pending = state.total - state.completed + state.unlistedDeletes;
  }
  /** Deletions made here, still to send, of chats the listing does not hold. A discovery's own work only sends deletions of
   * listed chats, so this is counted when the listing arrives and when the discovery ends, never once per record. */
  const unlistedDeletes = (index: ChatIndex, listed: Map<string, boolean>) => Object.values(index.sessions).filter(entry => entry.pendingDelete && !listed.has(entry.cloudId)).length;
  /** A chat record was handled, `local` being the entry that syncs as it now, if any (or, with no record, the local
   * deletions still waiting are counted again). */
  function chatCounts(accountId: number, index: ChatIndex, record?: ChatRecord, local?: ChatEntry) {
    const state = passes.get(accountId)?.chats;
    if (state?.identity !== index.identity || identityOf(accountId, 'chats') !== index.identity || !state.records) return;
    if (record) {
      const complete = chatRecordComplete(index, record, local);
      state.completed = Math.min(Math.max(state.completed + Number(complete) - Number(state.records.get(record.id) ?? false), 0), state.total ?? 0);
      state.records.set(record.id, complete);
    } else state.unlistedDeletes = unlistedDeletes(index, state.records);
    state.pending = Math.max(0, (state.total ?? 0) - state.completed) + (state.unlistedDeletes ?? 0);
  }

  const restoreFile = (accountId: number) => path.join(deps.controlRoot(accountId), 'first-restore.json');
  const restoreOwner = (accountId: number) => (deps.restoreIdentity ?? deps.owner)(accountId);
  function record(accountId: number, create = false): RestoreRecord | null {
    const identity = restoreOwner(accountId);
    if (!identity) return null;
    const file = restoreFile(accountId);
    let saved: RestoreRecord | undefined;
    try {
      if (lstatSync(file).isSymbolicLink()) throw Error('Invalid first-restore state file.');
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (saved && (saved.version !== 1 || typeof saved.identity !== 'string' || !Number.isFinite(saved.startedAt) || (saved.completedAt !== null && !Number.isFinite(saved.completedAt))
      || (saved.hasRemoteData !== undefined && typeof saved.hasRemoteData !== 'boolean') || (saved.outcome !== undefined && saved.outcome !== 'needs-attention'))) {
      throw Error('Unsupported first-restore state; preserved without overwrite.');
    }
    if (saved?.identity !== identity) {
      if (!create) return null;
      saved = {version: 1, identity, startedAt: now(), completedAt: null, hasRemoteData: false};
      save(accountId, saved);
    }
    return saved;
  }
  function save(accountId: number, saved: RestoreRecord) {
    if (deps.closing()) throw Error('Shutting down.');
    if (restoreOwner(accountId) !== saved.identity) throw Error('Account changed during first restore.');
    const file = restoreFile(accountId), temporary = `${file}.${randomUUID()}.tmp`;
    deps.write(() => {
      mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      writeFileSync(temporary, JSON.stringify(saved), {flag: 'wx', mode: 0o600});
      renameSync(temporary, file);
    });
  }

  function quietSince(accountId: number, saved: RestoreRecord, phases: Record<string, RestorePhase | undefined>, at: number) {
    const restore = `${saved.identity}:${saved.startedAt}`, restored = Object.values(phases).filter(isRestored).length;
    let watch = watches.get(accountId);
    if (watch?.restore !== restore) watches.set(accountId, watch = {restore, restored: -1, most: {}, since: at});
    let moved = restored > watch.restored;
    for (const [name, value] of Object.entries(phases)) {
      const completed = value?.restore?.completed ?? 0;
      if (completed > (watch.most[name] ?? 0)) [watch.most[name], moved] = [completed, true];
    }
    if (moved) [watch.restored, watch.since] = [Math.max(restored, watch.restored), at];
    return watch.since;
  }

  function evaluate(accountId: number, at = now()) {
    const saved = record(accountId), flags = deps.flags(accountId), enabled = deps.syncEnabled(accountId), phases: Record<string, RestorePhase | undefined> = {};
    if (saved?.completedAt === null || saved?.outcome) {
      const current = progress(accountId), organization = deps.organization(accountId);
      if (flags.syncMemory !== false || flags.syncApiKeys !== false || flags.syncSettings !== false) phases.agent = current.agent;
      if (flags.syncChats !== false) phases.chats = current.chats;
      if (flags.syncSpaces !== false) phases.spaces = organization.categories?.spaces ?? {status: 'idle'};
      if (flags.syncSettings !== false) phases.settings = organization.categories?.settings ?? {status: 'idle'};
    }
    const waiting = saved?.completedAt === null && enabled;
    if (!waiting) watches.delete(accountId);
    const step = firstRestoreStep(saved, {enabled, phases, now: at, quietSince: waiting ? quietSince(accountId, saved, phases, at) : null});
    const shown = step.record;
    if (step.phase === 'none') return {step, status: {active: false, status: 'none', phases: {}}};
    // The phases still to come, for a page that says what a restore waits for (setup's Restore step).
    const remaining = step.phase === 'complete' ? [] : Object.keys(phases).filter(name => !isRestored(phases[name]));
    if (step.phase === 'complete' || step.phase === 'needs-attention') {
      return {step, status: {active: false, status: step.phase, completedAt: shown!.completedAt, hasRemoteData: shown!.hasRemoteData === true, phases, remaining}};
    }
    if (step.phase === 'paused') return {step, status: {active: false, status: 'paused', phases, remaining}};
    return {step, status: {active: true, status: step.phase, phases, remaining, hasRemoteData: shown!.hasRemoteData === true,
      error: cardError(remaining.map(name => phases[name]?.error).find(Boolean) ?? null)}};
  }

  /** Shows the first restore on each default profile's sidebar card, and saves the step's record. */
  function reconcile(accountId: number) {
    if (deps.closing()) return;
    let publisher = publishers.get(accountId);
    if (!publisher) publishers.set(accountId, publisher = {running: false, rerun: false, presented: new Map(), delay: 0, shown: null});
    const self = publisher;
    clearTimeout(self.timer);
    if (self.running) {
      self.rerun = true;
      return;
    }
    self.running = true;
    let retry = false, changed = false;
    deps.run(async () => {
      const stamp = deps.owner(accountId);
      let restore: {active: boolean; status: string; error?: string | null};
      try {
        const {step, status} = evaluate(accountId);
        if (step.save) save(accountId, step.record!);
        restore = status;
      } catch (error) {
        deps.log('Initial restore state unavailable', {code: (error as {code?: string}).code ?? 'RESTORE_STATE_ERROR'});
        const active = !!deps.owner(accountId) && deps.syncEnabled(accountId);
        restore = {active, status: active ? 'error' : 'none', error: 'First restore needs attention.'};
      }
      retry = restore.active;
      // The card has six statuses and shows the active ones; one that needs attention is told it stopped.
      const params = {active: restore.active, status: restore.status === 'needs-attention' ? 'paused' : restore.status, ...restore.error ? {error: String(restore.error).slice(0, 512)} : {}};
      const shown = JSON.stringify(params);
      changed = shown !== self.shown;
      self.shown = shown;
      const due = deps.profiles(accountId).filter(profile => profile.browserMode === 'default' && (restore.active || self.presented.has(profile.profileId))
        && (self.presented.get(profile.profileId)?.shown !== shown || self.presented.get(profile.profileId)?.connectionId !== profile.connectionId));
      await Promise.all(due.map(async profile => {
        const valid = () => stamp === deps.owner(accountId) && deps.profiles(accountId).some(current => current.profileId === profile.profileId && current.connectionId === profile.connectionId && current.browserMode === 'default');
        if (!valid()) throw Error('Restore presentation owner changed');
        await deps.command({method: 'Aux.setFirstRestoreStatus', params}, {accountId, profileId: profile.profileId, browserMode: 'default', ...profile.windowId === undefined ? {} : {windowId: profile.windowId}});
        if (restore.active) self.presented.set(profile.profileId, {shown, connectionId: profile.connectionId});
        else self.presented.delete(profile.profileId);
      }));
    }).catch(error => {
      retry = !!deps.owner(accountId) && deps.syncEnabled(accountId);
      deps.log('Initial restore presentation deferred', {code: (error as {code?: string}).code ?? 'RESTORE_PRESENTATION_ERROR'});
    }).finally(() => {
      self.running = false;
      if (deps.closing()) return;
      if (self.rerun) {
        self.rerun = false;
        reconcile(accountId);
      } else if (retry) {
        self.delay = changed ? FIRST_RESTORE_CHECK_MS[0] : Math.min(Math.max(self.delay, FIRST_RESTORE_CHECK_MS[0]) * 2, FIRST_RESTORE_CHECK_MS[1]);
        self.timer = setTimeout(() => reconcile(accountId), self.delay);
        self.timer.unref?.();
      } else self.delay = 0;
    });
  }

  /** Chat sync found the service full for the owner, `refused` chats not backed up because of it; null when there is room. */
  function chatLimit(accountId: number, index: ChatIndex, refused: number | null) {
    if (refused === null) limits.delete(accountId);
    else limits.set(accountId, {identity: index.identity, refused});
  }
  /** What chat sync leaves waiting on this Mac for the owner. */
  function chatWaiting(accountId: number, index: ChatIndex, {setAside, tooLarge, unreadable, picturesFull}: {setAside: string[]; tooLarge: number; unreadable: number; picturesFull: number}) {
    if (!setAside.length && !tooLarge && !unreadable && !picturesFull) waiting.delete(accountId);
    else waiting.set(accountId, {identity: index.identity, setAside: new Set(setAside), tooLarge, unreadable, picturesFull});
  }

  return {
    progress, track, agentRemoteData, chatRecords, chatChanges, chatCounts, chatLimit, chatWaiting, reconcile,
    /** After the signed-in user is bound to the browser profile: a restore begins for this owner. */
    beginFirstRestore: (accountId: number) => void record(accountId, true),
    /** The account's sync key reached this Mac (recovered with its words): a restore that stopped waiting while every
     * encrypted phase was refused waits again, its quiet time counted from now, and the card shows it at once. */
    resumeFirstRestore(accountId: number) {
      const saved = record(accountId);
      if (saved?.outcome !== 'needs-attention') return reconcile(accountId);
      const {outcome: _outcome, ...waiting} = saved;
      watches.delete(accountId);
      save(accountId, {...waiting, completedAt: null});
      reconcile(accountId);
    },
    /** What sync.overview reads: nothing is written. */
    firstRestoreStatus: (accountId: number) => evaluate(accountId).status,
  };
}
export type SyncProgress = ReturnType<typeof createSyncProgress>;
