import type {DatabaseSync} from 'node:sqlite';
import type {EventBus} from '../bus.ts';
import {nanoid} from '../ids.ts';

export interface SessionTab {
  id: string;
  sessionId: string;
  ownership: 'owned' | 'borrowed';
  source: string;
  targetId: string;
  url: string;
  data: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}
type Row = {id: string; session_id: string; ownership: SessionTab['ownership']; source: string; target_id: string; url: string; data: string; created_at: number; updated_at: number};
const fromRow = (row: Row | undefined): SessionTab | undefined => row && {id: row.id, sessionId: row.session_id, ownership: row.ownership, source: row.source, targetId: row.target_id, url: row.url,
  data: JSON.parse(row.data) as Record<string, unknown>, createdAt: new Date(row.created_at * 1000), updatedAt: new Date(row.updated_at * 1000)};
const seconds = () => Math.floor(Date.now() / 1000);

export function createSessionTabs({database, bus}: {database: (accountId: number) => DatabaseSync; bus: EventBus}) {
  // Events leave in the order of the changes: the chat's, then its parent's, before the next change's.
  let sent: Promise<unknown> = Promise.resolve();
  const announce = (accountId: number, sessionId: string) => {
    const parent = (database(accountId).prepare('SELECT parent_id FROM sessions WHERE id = ?').get(sessionId) as {parent_id: string | null} | undefined)?.parent_id;
    sent = sent.then(() => bus.emit('session:tabs-updated', {accountId, sessionId})).then(() => parent ? bus.emit('session:tabs-updated', {accountId, sessionId: parent}) : undefined).catch(() => {});
  };
  const get = (accountId: number, sessionTabId: string) => fromRow(database(accountId).prepare('SELECT * FROM session_tabs WHERE id = ?').get(sessionTabId) as Row | undefined);
  return {
    get,
    list: (accountId: number, sessionId: string, {includeChildSessions = false}: {includeChildSessions?: boolean} = {}) =>
      (database(accountId).prepare(includeChildSessions
        ? 'SELECT * FROM session_tabs WHERE session_id = ? OR session_id IN (SELECT id FROM sessions WHERE parent_id = ?) ORDER BY created_at, rowid'
        : 'SELECT * FROM session_tabs WHERE session_id = ? ORDER BY created_at, rowid').all(...(includeChildSessions ? [sessionId, sessionId] : [sessionId])) as Row[]).map(row => fromRow(row)!),
    getByTargetId: (accountId: number, sessionId: string, targetId: string) => fromRow(database(accountId).prepare('SELECT * FROM session_tabs WHERE session_id = ? AND target_id = ?').get(sessionId, targetId) as Row | undefined),
    /** Which chat holds a browser target, if any. */
    resolveByTargetId(accountId: number, targetId: string) {
      const row = database(accountId).prepare('SELECT id, session_id FROM session_tabs WHERE target_id = ? ORDER BY updated_at DESC LIMIT 1').get(targetId) as {id: string; session_id: string} | undefined;
      return row ? {sessionId: row.session_id, sessionTabId: row.id} : null;
    },
    /** The targets of the tabs that chats running now hold: the pages the agent is at work in. */
    workingTargets: (accountId: number, visible?: ReadonlySet<string>) => [...new Set((database(accountId).prepare(
      "SELECT session_tabs.target_id, session_tabs.session_id FROM session_tabs JOIN sessions ON sessions.id = session_tabs.session_id WHERE sessions.status = 'running'")
      .all() as {target_id: string; session_id: string}[]).filter(row => !visible || visible.has(row.session_id)).map(row => row.target_id))],
    /** These chats and every parent above them, each once: what the sidebar groups a chat's tabs by. */
    lineage(accountId: number, sessionIds: Iterable<string>) {
      const read = database(accountId).prepare('SELECT parent_id, trigger FROM sessions WHERE id = ?');
      const found = new Map<string, {id: string; parentId: string | null; trigger: unknown}>();
      for (const start of sessionIds) {
        for (let id: string | null = start; id && !found.has(id);) {
          const row = read.get(id) as {parent_id: string | null; trigger: string | null} | undefined;
          if (!row) break;
          found.set(id, {id, parentId: row.parent_id, trigger: row.trigger ? JSON.parse(row.trigger) : null});
          id = row.parent_id;
        }
      }
      return [...found.values()];
    },
    /** A target may be held once per chat: a second insert of it is refused. */
    insert(accountId: number, tab: Pick<SessionTab, 'sessionId' | 'ownership' | 'source' | 'targetId' | 'url'> & {data?: Record<string, unknown>}): SessionTab {
      const id = nanoid(), now = seconds();
      database(accountId).prepare('INSERT INTO session_tabs (id, session_id, ownership, source, target_id, url, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, tab.sessionId, tab.ownership, tab.source, tab.targetId, tab.url, JSON.stringify(tab.data ?? {}), now, now);
      announce(accountId, tab.sessionId);
      return get(accountId, id)!;
    },
    update(accountId: number, sessionTabId: string, changes: Partial<Pick<SessionTab, 'url' | 'data' | 'ownership' | 'source'>>): SessionTab | null {
      const current = get(accountId, sessionTabId);
      if (!current) return null;
      const now = seconds(), next = {...current, ...changes, updatedAt: new Date(now * 1000)};
      database(accountId).prepare('UPDATE session_tabs SET url = ?, data = ?, ownership = ?, source = ?, updated_at = ? WHERE id = ?')
        .run(next.url, JSON.stringify(next.data), next.ownership, next.source, now, sessionTabId);
      // The row is read once, and a change to nothing but the page snapshot kept in `data` is not news to the side
      // panel, which would fetch every tab again (as today's release: vendor/aux-daemon/speed.mjs).
      const {snapshot: _before, ...before} = current.data, {snapshot: _after, ...after} = next.data;
      if (next.url !== current.url || next.ownership !== current.ownership || next.source !== current.source || JSON.stringify(before) !== JSON.stringify(after))
        announce(accountId, current.sessionId);
      return next;
    },
    remove(accountId: number, sessionTabId: string): boolean {
      const current = get(accountId, sessionTabId);
      if (!current) return false;
      const db = database(accountId);
      db.prepare('DELETE FROM session_tabs WHERE id = ?').run(sessionTabId);
      db.prepare('UPDATE sessions SET active_tab_target_id = NULL WHERE id = ? AND active_tab_target_id = ?').run(current.sessionId, current.targetId);
      announce(accountId, current.sessionId);
      return true;
    },
  };
}
export type SessionTabs = ReturnType<typeof createSessionTabs>;
