// Widgets live only on this device, under the account's control home. A run replaces one
// cache row. Restorable versions hold only the authored spec, never credentials or results.
import type {DatabaseSync} from 'node:sqlite';
import {widgetData, widgetModelResult, type Widget, type WidgetSpec} from '../../../shared/widgets.ts';
import {applyTuning, DatabaseVersionError, userVersion} from '../data/sqlite.ts';
import {notFound} from '../errors.ts';

export type SavedWidget = {widget: Widget; credential: string | null};
export type WidgetStore = ReturnType<typeof openWidgetStore>;

// Old rows may have saved a JSON reply as a caption. Upgrade on read so
// every reader sees the same content, without rewriting revisions or history.
function readWidget(body: string): Widget {
  const widget = JSON.parse(body) as Widget;
  if (widget.summary) {
    const result = widgetModelResult(widget.kind, widget.summary);
    if (result.modelData !== undefined) {
      widget.modelData = result.modelData;
      delete widget.summary;
    }
  }
  if (widget.data !== undefined) widget.data = widgetData(widget.kind, widget.data);
  if (widget.source.data !== undefined) widget.source.data = widgetData(widget.kind, widget.source.data);
  return widget;
}

export function openWidgetStore(file: string, open: (file: string) => DatabaseSync) {
  const db = open(file);
  try {
    const version = userVersion(db);
    if (version > 2) throw new DatabaseVersionError(file, version, 2);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON');
    applyTuning(db);
    if (!version) db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE library (enabled INTEGER NOT NULL);
      INSERT INTO library VALUES (1);
      CREATE TABLE widgets (id TEXT PRIMARY KEY, body TEXT NOT NULL, credential TEXT, due INTEGER);
      CREATE INDEX upcoming ON widgets(due) WHERE due IS NOT NULL;
      CREATE TABLE versions (
        id TEXT NOT NULL REFERENCES widgets(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
        at INTEGER NOT NULL, spec TEXT NOT NULL, PRIMARY KEY(id, revision)
      );
      PRAGMA user_version = 1;
      COMMIT;
    `);
    if (version < 2) db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE widget_state (
        id TEXT PRIMARY KEY REFERENCES widgets(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, sealed TEXT NOT NULL
      );
      PRAGMA user_version = 2;
      COMMIT;
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  const read = (id: string): SavedWidget => {
    const row = db.prepare('SELECT body, credential FROM widgets WHERE id = ?').get(id) as {body: string; credential: string | null} | undefined;
    if (!row) throw notFound('This widget was removed.');
    return {widget: readWidget(row.body), credential: row.credential};
  };
  const history = (widget: Widget): Widget => ({...widget, versions: db.prepare(
    'SELECT revision, at FROM versions WHERE id = ? ORDER BY revision DESC').all(widget.id) as NonNullable<Widget['versions']>});
  const enabled = () => !!db.prepare('SELECT enabled FROM library').get()?.enabled;
  const all = () => db.prepare('SELECT body FROM widgets ORDER BY rowid').all().map(row => readWidget(String(row.body)));
  return {
    read, enabled, all, history,
    has: (id: string) => !!db.prepare('SELECT 1 FROM widgets WHERE id = ?').get(id),
    list: () => ({enabled: enabled(), widgets: db.prepare(
      'SELECT w.body, s.version FROM widgets AS w LEFT JOIN widget_state AS s ON w.id = s.id ORDER BY w.rowid'
    ).all().map(row => {
      const widget = history(readWidget(String(row.body)));
      if (widget.kind === 'custom' && row.version != null) widget.stateVersion = Number(row.version);
      return widget;
    })}),
    state: (id: string) => db.prepare('SELECT version, sealed FROM widget_state WHERE id = ?').get(id) as
      {version: number; sealed: string} | undefined,
    putState(id: string, version: number, sealed: string) {
      db.prepare(`INSERT INTO widget_state (id, version, sealed) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET version=excluded.version, sealed=excluded.sealed`).run(id, version, sealed);
    },
    setEnabled(value: boolean) { db.prepare('UPDATE library SET enabled = ?').run(Number(value)); },
    pending: () => db.prepare('SELECT id, due FROM widgets WHERE due IS NOT NULL ORDER BY due').all() as {id: string; due: number}[],
    version(id: string, revision: number): WidgetSpec {
      const entry = db.prepare('SELECT spec FROM versions WHERE id = ? AND revision = ?').get(id, revision);
      if (!entry) throw notFound('This widget version isn’t available.');
      return JSON.parse(String(entry.spec)) as WidgetSpec;
    },
    archive({id, revision, updatedAt}: Widget, spec: WidgetSpec) {
      db.prepare('INSERT INTO versions VALUES (?, ?, ?, ?)').run(id, revision, updatedAt, JSON.stringify(spec));
    },
    put({widget, credential}: SavedWidget) {
      db.prepare(`INSERT INTO widgets (id, body, credential, due) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body, credential=excluded.credential, due=excluded.due`)
        .run(widget.id, JSON.stringify(widget), credential, widget.nextAt ?? null);
    },
    remove(id: string) {
      if (!db.prepare('DELETE FROM widgets WHERE id = ?').run(id).changes) throw notFound('This widget was removed.');
    },
    transaction<T>(work: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
