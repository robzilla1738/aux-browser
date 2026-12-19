// A browser window belongs to one Space. An account or even a Chromium profile may own several.
import path from 'node:path';
import {sql, type SQL} from 'drizzle-orm';
import {isTerminalTab} from '../../../vendor/aux-daemon/namespaces/code-terminal-slots.mjs';
import type {Daemon} from './daemon.ts';
import {FileJsonStoreBackend} from './data/json-file.ts';
import {DaemonError} from './errors.ts';

interface Address {
  profileId: string;
  spaceId: string;
  firstSpaceId: string;
  homeSpaceId: string;
}
type OwnerAddress = Omit<Address, 'profileId'> & {profileId: string | undefined};
export interface ChatSpace extends OwnerAddress {
  key: string;
  condition: SQL;
  includes(sessionId: string): boolean;
  readonly routineCondition: SQL;
  hasRoutine(id: string): boolean;
  ids(): Set<string>;
  hasProject(id: string): boolean;
  claimProject(id: string): void;
  readonly projectColumn: SQL;
  present<T>(chat: T): T;
}
interface ProjectOwner {spaceId?: string | null; profileId?: string | null}
interface Legacy {home?: string; profiles: Record<string, string>; profileBySpace?: Record<string, string>; projects?: Record<string, ProjectOwner>}
const projectIndexes = new WeakMap<FileJsonStoreBackend<Legacy>, Map<string, ProjectOwner>>();
const records = new WeakMap<Daemon, Map<number, FileJsonStoreBackend<Legacy>>>();
function legacy(daemon: Daemon, accountId: number) {
  const accounts = records.get(daemon) ?? new Map<number, FileJsonStoreBackend<Legacy>>();
  records.set(daemon, accounts);
  let store = accounts.get(accountId);
  if (!store) {
    store = new FileJsonStoreBackend<Legacy>(path.join(daemon.data.paths.accountRoot(accountId), 'chat-spaces.json'), {profiles: {}}, {
      write: work => daemon.boundary.sync(work),
    });
    accounts.set(accountId, store);
  }
  return store;
}

// Chats made before Space ownership was recorded stay put if the sidebar is reordered.
// Nothing in a chat is edited on read. Only an explicit Space remap can change this index.
function remember(daemon: Daemon, accountId: number, address: Address) {
  const store = legacy(daemon, accountId);
  const known = store.read();
  if (known.home && Object.hasOwn(known.profiles, address.profileId) && known.profileBySpace?.[address.spaceId] === address.profileId) return known;
  return store.withLock(raw => {
    const next = {...raw, home: raw.home ?? address.homeSpaceId, profiles: {[address.profileId]: address.firstSpaceId, ...raw.profiles},
      profileBySpace: {...raw.profileBySpace, [address.spaceId]: address.profileId}};
    return {next, result: next};
  });
}

export function remapChatSpace(daemon: Daemon, accountId: number, from: string, to: string) {
  const store = legacy(daemon, accountId);
  store.withLock(raw => {
    if (!raw.home) return {result: undefined};
    const profiles = Object.fromEntries(Object.entries(raw.profiles).map(([profile, space]) => [profile, space === from ? to : space]));
    const {[from]: previous, ...profileBySpace} = raw.profileBySpace ?? {};
    if (previous) profileBySpace[to] ??= previous;
    for (const project of Object.values(raw.projects ?? {})) if (project.spaceId === from) project.spaceId = to;
    return {next: {...raw, home: raw.home === from ? to : raw.home, profiles, profileBySpace}, result: undefined};
  });
  projectIndexes.delete(store);
}

interface ChatBinding {browserBinding?: unknown; toolState?: unknown; parentId?: unknown; branchedFrom?: unknown}

function savedBinding(daemon: Daemon, accountId: number, chat: ChatBinding) {
  const binding = chat.browserBinding as {profileId?: string; spaceId?: string} | null;
  const memory = (chat.toolState as {memory?: {space?: string}} | undefined)?.memory;
  let spaceId = binding?.spaceId || memory?.space, profileId = binding?.profileId;
  const source = chat.parentId ?? chat.branchedFrom;
  if (!spaceId && typeof source === 'string') {
    const parent = daemon.data.stateDb(accountId).get<ProjectOwner>(sql`select ${sql.raw(owner)} as spaceId, ${sql.raw(profile)} as profileId from sessions where id = ${source}`);
    profileId ??= parent?.profileId ?? undefined;
    spaceId = parent?.spaceId ?? undefined;
  }
  return {spaceId, profileId};
}

export function chatOwner(daemon: Daemon, accountId: number, chat: ChatBinding) {
  const {profileId, spaceId} = savedBinding(daemon, accountId, chat);
  const {home, profiles} = legacy(daemon, accountId).read();
  return {spaceId: spaceId ?? (profileId ? profiles[profileId] : home), homeSpaceId: home};
}

// Use one predicate for lists, search, individual routes and live events. Older children and
// branches may have only their parent's marker. Resolve that before any first-Space fallback.
const inherited = (marker: (table: string) => string) => `coalesce(${marker('sessions')},
  case when coalesce(sessions.parent_id, sessions.branched_from) is not null then (
    with recursive ancestors(id, owner) as (
      select coalesce(sessions.parent_id, sessions.branched_from), null
      union
      select coalesce(p.parent_id, p.branched_from), ${marker('p')}
      from sessions p join ancestors a on p.id=a.id where a.owner is null
    ) select owner from ancestors where owner is not null limit 1
  ) end)`;
const profile = inherited(table => `nullif(json_extract(${table}.browser_binding, '$.profileId'), '')`);
const owner = inherited(table => `coalesce(nullif(json_extract(${table}.browser_binding, '$.spaceId'), ''),
  nullif(json_extract(${table}.tool_state, '$.memory.space'), ''))`);

export function chatSpace(daemon: Daemon, accountId: number, raw: string | null | undefined): ChatSpace | undefined {
  if (raw == null) return undefined;
  let address: Address;
  try { address = JSON.parse(raw); } catch { throw new DaemonError('BAD_REQUEST', 'Invalid chat Space'); }
  if (!address || ![address.profileId, address.spaceId, address.firstSpaceId, address.homeSpaceId].every(value => typeof value === 'string' && value.trim() && !value.includes('/') && !value.includes('\\') && !value.includes('\0'))) {
    throw new DaemonError('BAD_REQUEST', 'Incomplete chat Space');
  }
  const {profileId, spaceId} = address;
  const bound = daemon.data.accounts.getAccountIdForProfile(profileId);
  if (bound !== undefined && bound !== accountId) throw new DaemonError('NOT_FOUND', 'Account not found');
  const record = remember(daemon, accountId, address);
  const firstSpaceId = record.profiles[profileId]!, homeSpaceId = record.home!;
  return scopeOf(daemon, accountId, {profileId, spaceId, firstSpaceId, homeSpaceId});
}

function sessionIds(daemon: Daemon, accountId: number, condition: SQL) {
  return new Set(daemon.data.stateDb(accountId).all<{id: string}>(sql`select id from sessions where ${condition}`).map(row => row.id));
}

// Calls made by the chat itself (including the Settings tool) use the same
// ownership as a browser tab, even after a different window gains focus.
export function sessionSpace(daemon: Daemon, accountId: number, chat: ChatBinding): ChatSpace | undefined {
  const saved = savedBinding(daemon, accountId, chat);
  if (!saved.spaceId && !saved.profileId) return undefined; // Standalone CLI task.
  const {home, profiles, profileBySpace} = legacy(daemon, accountId).read();
  // A restored chat can arrive before its original local profile. Keep its
  // Space even in that case, and use the profile the browser reported for it.
  const profileId = saved.profileId || (saved.spaceId && profileBySpace?.[saved.spaceId]);
  const firstSpaceId = profileId && profiles[profileId];
  const spaceId = saved.spaceId || firstSpaceId;
  if (!spaceId) return undefined;
  return scopeOf(daemon, accountId, {profileId, spaceId, firstSpaceId: firstSpaceId ?? '', homeSpaceId: home ?? ''});
}

// A Project predating the index belongs to its oldest root chat. Preserve that decision
// across archives and deletions, without changing the chats or their working directories.
function projectIndex(daemon: Daemon, accountId: number, store: FileJsonStoreBackend<Legacy>) {
  const cached = projectIndexes.get(store);
  if (cached) return cached;
  const known = new Map(Object.entries(store.read().projects ?? {}));
  const missing = daemon.data.stateDb(accountId).all<ProjectOwner & {id: string}>(sql`
    select p.id, ${sql.raw(profile)} as profileId, ${sql.raw(owner)} as spaceId
    from projects p left join sessions on sessions.rowid = (
      select rowid from sessions where project_id = p.id and parent_id is null order by created_at, rowid limit 1
    ) where p.id not in (select value from json_each(${JSON.stringify([...known.keys()])}))`);
  if (missing.length) {
    for (const {id, ...binding} of missing) known.set(id, binding);
    store.withLock(raw => ({next: {...raw, projects: Object.fromEntries(known)}, result: undefined}));
  }
  projectIndexes.set(store, known);
  return known;
}

function scopeOf(daemon: Daemon, accountId: number, {profileId, spaceId, firstSpaceId, homeSpaceId}: OwnerAddress): ChatSpace {
  const store = legacy(daemon, accountId);
  const condition = profileId ? sql`(coalesce(${sql.raw(profile)}, ${profileId}) = ${profileId} and
    coalesce(${sql.raw(owner)}, case when ${sql.raw(profile)} is null then ${homeSpaceId} else ${firstSpaceId} end) = ${spaceId})`
    : sql`coalesce(${sql.raw(owner)}, case when ${sql.raw(profile)} is null then ${homeSpaceId}
        else (select value from json_each(${JSON.stringify(store.read().profiles)}) where key = ${sql.raw(profile)}) end) = ${spaceId}`;
  const includes = (id: string) => !!daemon.data.stateDb(accountId).get(sql`select 1 from sessions where id = ${id} and ${condition}`);
  // Parent chats own both child and standalone schedules. If a parent is
  // still syncing, never mistake it for an old parentless home schedule.
  const routineCondition = sql`(case when routines.parent_session_id is null then
    coalesce(json_extract(routines.metadata, '$.spaceId'), ${homeSpaceId}) = ${spaceId}
    else exists (select 1 from sessions where sessions.id = routines.parent_session_id and ${condition}) end)`;
  const hasRoutine = (id: string) => !!daemon.data.stateDb(accountId).get(sql`select 1 from routines where id = ${id} and ${routineCondition}`);
  const ids = () => sessionIds(daemon, accountId, condition);
  const projects = () => projectIndex(daemon, accountId, store);
  const hasProject = (id: string) => {
    const binding = projects().get(id);
    if (profileId && binding?.profileId && binding.profileId !== profileId) return false;
    return (binding?.spaceId ?? (binding?.profileId ? firstSpaceId : homeSpaceId)) === spaceId;
  };
  const claimProject = (id: string) => {
    const index = projects(), binding = {profileId: profileId ?? null, spaceId};
    store.withLock(raw => ({next: {...raw, projects: {...raw.projects, [id]: binding}}, result: undefined}));
    index.set(id, binding);
  };
  // In a mixed legacy Project, the other Space's chats stay visible as loose chats.
  // Apply this projection before pagination, grouping and per-Project limits.
  const present = <T>(chat: T) => {
    const id = (chat as {projectId?: unknown} | undefined)?.projectId;
    return typeof id === 'string' && !hasProject(id) ? {...chat, projectId: null} : chat;
  };
  return {profileId, spaceId, firstSpaceId, homeSpaceId, condition, includes, routineCondition, hasRoutine, ids, hasProject, claimProject, present,
    get projectColumn() {
      const home = spaceId === homeSpaceId;
      const exceptions = [...projects().keys()].filter(id => hasProject(id) !== home);
      if (!exceptions.length) return home ? sql`sessions.project_id` : sql`null`;
      return sql`case when sessions.project_id ${home ? sql`not in` : sql`in`} (select value from json_each(${JSON.stringify(exceptions)})) then sessions.project_id end`;
    },
    key: JSON.stringify([accountId, profileId, spaceId, firstSpaceId, homeSpaceId])};
}

export function checkChatInput(space: ChatSpace, path: string, raw: unknown) {
  const input = raw as {id?: unknown; projectId?: unknown; scope?: {kind?: string; id?: unknown}; targetSessionId?: unknown; chatId?: unknown;
    sessionId?: unknown; parentId?: unknown; parentSessionId?: unknown; routineId?: unknown; historyTransferFrom?: unknown; sessionIds?: unknown; browserBinding?: {profileId?: string}} | undefined;
  if (!input) return;
  const check = (id: unknown) => {
    if (typeof id === 'string' && !space.includes(id)) throw new DaemonError('NOT_FOUND', 'Session not found');
  };
  if (path.startsWith('code.') && typeof input.sessionId === 'string' && (input.sessionId === '~' || isTerminalTab(input.sessionId))) return;
  const project = (id: unknown) => {
    if (typeof id === 'string' && !space.hasProject(id)) throw new DaemonError('NOT_FOUND', 'Project not found');
  };
  if (path !== 'projects.defaultWorkspacePath') project(input.projectId);
  if (['projects.setWorkspace', 'projects.setModelPolicy', 'projects.setDictationVocabulary', 'projects.warmWorktree'].includes(path)) project(input.id);
  if (input.scope?.kind === 'project') project(input.scope.id);
  if (input.scope?.kind === 'session') check(input.scope.id);
  check(input.sessionId);
  check(input.chatId);
  check(input.targetSessionId);
  if (path.startsWith('routines.')) check(input.parentSessionId);
  if (typeof input.routineId === 'string' && !space.hasRoutine(input.routineId)) throw new DaemonError('NOT_FOUND', 'Routine not found');
  if (path.startsWith('sessions.')) {
    check(input.parentId);
    check(input.historyTransferFrom);
    if (path !== 'sessions.listPreviewItems' && Array.isArray(input.sessionIds)) input.sessionIds.forEach(check);
    if (input.browserBinding?.profileId && input.browserBinding.profileId !== space.profileId) {
      throw new DaemonError('NOT_FOUND', 'Browser profile not found');
    }
  }
}
