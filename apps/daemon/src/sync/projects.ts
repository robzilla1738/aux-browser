import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {openEntity, sealEntity} from './sync-crypto.ts';

export const PROJECTS = 'projects';
export type ProjectRecord = {id: string; name: string; icon: string; color: string; workspaceKind: 'managed' | 'external'; archivedAt: string | null; createdAt: string; updatedAt: string};
type Row = {id: string; name: string; icon: string; color: string; workspace_path: string; archived_at: number | null; created_at: number; updated_at: number};

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const secondsOf = (text: string) => Math.floor(Date.parse(text) / 1000);
const isDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
/** A remote entry of the record's shape. */
export const isProjectRecord = (value: unknown): value is ProjectRecord => {
  const record = value as ProjectRecord;
  return !!record && typeof record === 'object' && typeof record.id === 'string' && record.id.length > 0 && !/[\/\\\u0000]/.test(record.id) && record.id !== '.' && record.id !== '..' && typeof record.name === 'string'
    && typeof record.icon === 'string' && typeof record.color === 'string' && (record.archivedAt === null || isDate(record.archivedAt))
    && isDate(record.createdAt) && isDate(record.updatedAt);
};

/** The account's Project rows in state.db, as the record sync reads and writes them. */
export function projectRows(database: () => DatabaseSync, projectsRoot: () => string) {
  return {
    list: (): Row[] => database().prepare('SELECT id, name, icon, color, workspace_path, archived_at, created_at, updated_at FROM projects').all() as Row[],
    record(row: Row): ProjectRecord {
      return {id: row.id, name: row.name, icon: row.icon, color: row.color,
        workspaceKind: path.dirname(path.resolve(row.workspace_path)) === path.resolve(projectsRoot()) ? 'managed' : 'external',
        archivedAt: row.archived_at === null ? null : iso(row.archived_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at)};
    },
    /** An existing row takes the record's fields (its folder never changes); a new one gets the default folder. */
    apply(record: ProjectRecord, existing: boolean) {
      const archived = record.archivedAt === null ? null : secondsOf(record.archivedAt);
      if (existing) {
        database().prepare('UPDATE projects SET name = ?, icon = ?, color = ?, archived_at = ?, updated_at = ? WHERE id = ?')
          .run(record.name, record.icon || 'folder', record.color || 'mono', archived, secondsOf(record.updatedAt), record.id);
        return;
      }
      let folder = path.join(projectsRoot(), record.id);
      for (let index = 2; existsSync(folder); index++) folder = path.join(projectsRoot(), `${record.id}-${index}`);
      mkdirSync(folder, {recursive: true});
      database().prepare('INSERT INTO projects (id, name, icon, color, workspace_path, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(record.id, record.name, record.icon || 'folder', record.color || 'mono', folder, archived, secondsOf(record.createdAt), secondsOf(record.updatedAt));
    },
    /** Deleted elsewhere: the row only. The folder stays, and its chats stay, unlinked (`ON DELETE SET NULL`). */
    remove: (id: string) => void database().prepare('DELETE FROM projects WHERE id = ?').run(id),
  };
}

/** The stored snapshot's ids: a JSON array of strings, anything else none. */
export function snapshotIds(text: string | undefined): string[] {
  try {
    const ids = JSON.parse(text ?? '[]') as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** What a Project's record is on the service. */
export type SealedProject = {id: string; updatedAt: string; sealed: string};
type Sealer = {userId: string; generation: number; key: Uint8Array};
/** The limits the service held a Project to while it could read it (sync.ts at 717): a record past them is refused here. */
const stamp = z.string().datetime({offset: true});
const projectContent = z.object({name: z.string().min(1).max(500), icon: z.string().min(1).max(500), color: z.string().min(1).max(100), workspaceKind: z.enum(['managed', 'external']),
  archivedAt: stamp.nullable(), createdAt: stamp}).strict();
/** Sealed with its time bound in (sync-crypto.ts `bound`): the service cannot replay an older record under a newer time. */
function sealProject({userId, generation, key}: Sealer, {id, updatedAt, ...rest}: ProjectRecord): SealedProject {
  const checked = projectContent.safeParse(rest);
  if (!checked.success) throw new Error(`This Project can't be synced: ${[...new Set(checked.error.issues.map(issue => issue.path.join('.')))].join(', ')} out of bounds.`);
  return {id, updatedAt, sealed: sealEntity(key, {userId, generation, kind: 'project', id, bound: updatedAt}, checked.data)};
}
/** A remote entry as a record: opened when sealed (undefined when it does not open), or a readable one from before. */
function remoteRecord(sealer: Sealer, entry: unknown): {record?: ProjectRecord; legacy?: true} {
  const value = entry as Partial<SealedProject>;
  if (value && typeof value === 'object' && typeof value.sealed === 'string' && typeof value.id === 'string') {
    try {
      const opened = openEntity(sealer.key, {userId: sealer.userId, generation: sealer.generation, kind: 'project', id: value.id, bound: String(value.updatedAt)}, value.sealed) as object;
      const record = {...opened, id: value.id, updatedAt: value.updatedAt};
      return isProjectRecord(record) ? {record} : {};
    } catch {
      return {};
    }
  }
  return isProjectRecord(entry) ? {record: entry, legacy: true} : {};
}

export interface ProjectSyncDeps {
  json<T>(accountId: number, method: string, route: string, body?: unknown): Promise<T>;
  /** The account's signed-in user and the access token's sync generation, or undefined. */
  identity(accountId: number): {userId: string; generation: number} | undefined;
  /** The account's sync key, 32 bytes; refuses when this Mac has none. The caller's copy is wiped after use. */
  key(accountId: number): Promise<Buffer>;
  rows(accountId: number): ReturnType<typeof projectRows>;
  snapshot(accountId: number): string[];
  saveSnapshot(accountId: number, ids: string[]): void;
  /** Every local write goes through the write boundary. */
  write<R>(work: () => R): R;
  /** Chat sync: a Project deleted elsewhere is about to go here; Projects arrived. */
  chats?: {holdProject(accountId: number, projectId: string): Promise<void>; projectsArrived(accountId: number): Promise<void>};
}

/** One sync of the account's Project records; `isCurrent` is checked after every await (the account or its sync changed). */
export async function syncProjects(deps: ProjectSyncDeps, accountId: number, {push, isCurrent}: {push: boolean; isCurrent: () => boolean}): Promise<void> {
  const identity = deps.identity(accountId);
  if (!identity) throw Error('Sign in before Project sync.');
  const key = await deps.key(accountId);
  try {
    await pass(deps, accountId, {...identity, key}, {push, isCurrent});
  } finally {
    key.fill(0);
  }
}

async function pass(deps: ProjectSyncDeps, accountId: number, sealer: Sealer, {push, isCurrent}: {push: boolean; isCurrent: () => boolean}): Promise<void> {
  // `format=sealed`: this Mac opens sealed records (the service answers a build from before with an update request).
  const reply = await deps.json<unknown>(accountId, 'GET', '/projects?format=sealed');
  if (!isCurrent()) return;
  const remote = new Map<string, ProjectRecord>(), legacy = new Set<string>(), unreadable = new Set<string>();
  for (const entry of Array.isArray(reply) ? reply : []) {
    const {record, legacy: old} = remoteRecord(sealer, entry), id = (entry as {id?: unknown})?.id;
    if (record) {
      remote.set(record.id, record);
      if (old) legacy.add(record.id);
    } else if (typeof id === 'string') unreadable.add(id);
  }
  const rows = deps.rows(accountId), local = new Map(rows.list().map(row => [row.id, row])), last = new Set(deps.snapshot(accountId)), kept = new Set<string>();
  let arrived = false;
  const send = async (record: ProjectRecord) => {
    await deps.json(accountId, 'PUT', `/projects/${encodeURIComponent(record.id)}`, sealProject(sealer, record));
    return isCurrent();
  };
  const put = (row: Row) => send(rows.record(row));
  for (const id of new Set([...local.keys(), ...remote.keys(), ...unreadable])) {
    const here = local.get(id), there = remote.get(id);
    if (unreadable.has(id) && !there) {
      if (here || last.has(id)) kept.add(id);
      continue;
    }
    if (here && there) {
      const mine = here.updated_at, theirs = secondsOf(there.updatedAt);
      if (mine > theirs || (mine === theirs && legacy.has(id))) {
        if (push && !(await put(here))) return;
      } else if (theirs > mine) {
        deps.write(() => rows.apply(there, true));
        if (push && legacy.has(id) && !(await send(there))) return;
      }
      kept.add(id);
    } else if (here) {
      if (last.has(id)) {
        await deps.chats?.holdProject(accountId, id);
        if (!isCurrent()) return;
        deps.write(() => rows.remove(id));
      } else if (push) {
        if (!(await put(here))) return;
        kept.add(id);
      }
    } else if (there) {
      if (last.has(id)) {
        if (push) {
          await deps.json(accountId, 'DELETE', `/projects/${encodeURIComponent(id)}`);
          if (!isCurrent()) return;
        } else kept.add(id);
      } else {
        deps.write(() => rows.apply(there, false));
        kept.add(id);
        arrived = true;
        if (push && legacy.has(id) && !(await send(there))) return;
      }
    }
  }
  deps.write(() => deps.saveSnapshot(accountId, [...kept].sort()));
  if (arrived) await deps.chats?.projectsArrived(accountId);
}
