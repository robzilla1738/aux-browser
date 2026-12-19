// Per-account SQLite WAL + FTS5 storage for Aux Silent Audio Brain recordings, segments, bookmarks & embeddings.
// Keeps full recordings local on this Mac with instant sorting, filtering, tag/series browsing, and FTS5 snippets.
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {buildSnippet} from '../../../../vendor/aux-daemon/chat-search.mjs';
import {
  DEFAULT_SPEAKER_LABELS,
  type AudioBrainBookmark,
  type AudioBrainKind,
  type AudioBrainListFilter,
  type AudioBrainMeetingService,
  type AudioBrainPartialSegment,
  type AudioBrainSearchHit,
  type AudioBrainSegment,
  type AudioBrainSegmentEmbedding,
  type AudioBrainSession,
  type AudioBrainSessionDetail,
  type AudioBrainSource,
  type AudioBrainSpeakerLabels,
  type AudioBrainStatus,
  type AudioBrainSttBackend,
  type AudioBrainSummary,
} from './types.ts';

const spaceFilter = (legacy = false, prefix = '') => legacy
  ? `(${prefix}space_id = ? OR ${prefix}space_id IS NULL)` : `${prefix}space_id = ?`;

export interface AudioBrainStoreDeps {
  accountRoot(accountId: number): string;
  syncWrite<R>(work: () => R): R;
}

export interface CreateSessionInput {
  accountId: number;
  spaceId?: string | null;
  spaceName?: string;
  tabId?: number | null;
  url: string;
  pageTitle?: string;
  title?: string;
  kind?: AudioBrainKind;
  meetingService?: AudioBrainMeetingService | null;
  calendarEventUid?: string | null;
  calendarSeriesId?: string | null;
  calendarTitle?: string | null;
  attendees?: string[];
  micEnabled?: boolean;
  autoDistillMemory?: boolean;
  sttBackend?: AudioBrainSttBackend;
  startedAt?: number;
}

export interface AppendSegmentInput {
  sessionId: string;
  source: AudioBrainSource;
  text: string;
  elapsedMs: number;
  mediaTimeSec?: number | null;
  mediaDurationSec?: number | null;
  speaker?: string;
  createdAt?: number;
}

export interface UpdateSessionInput {
  title?: string;
  pinned?: boolean;
  tags?: string[];
  notesMarkdown?: string;
  speakerLabels?: Partial<AudioBrainSpeakerLabels>;
  autoDistillMemory?: boolean;
  micEnabled?: boolean;
  spaceId?: string | null;
  spaceName?: string;
  pageTitle?: string;
}

export interface AddBookmarkInput {
  sessionId: string;
  segmentId?: string | null;
  elapsedMs: number;
  mediaTimeSec?: number | null;
  label?: string;
  excerpt?: string;
}

interface SessionRow {
  id: string;
  account_id: number;
  space_id: string | null;
  space_name: string;
  tab_id: number | null;
  url: string;
  host: string;
  page_title: string;
  title: string;
  kind: string;
  meeting_service: string | null;
  calendar_event_uid: string | null;
  calendar_series_id: string | null;
  calendar_title: string | null;
  attendees_json: string;
  status: string;
  mic_enabled: number;
  auto_distill_memory: number;
  stt_backend: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number;
  pinned: number;
  tags_json: string;
  speaker_labels_json: string;
  notes_markdown: string;
  summary_json: string | null;
  memory_saved_path: string | null;
  memory_saved_at: number | null;
  memory_history_id: string | null;
  error_message: string | null;
  segment_count: number;
  bookmark_count: number;
  created_at: number;
  updated_at: number;
}

interface SegmentRow {
  id: string;
  session_id: string;
  seq: number;
  source: string;
  speaker: string;
  text: string;
  elapsed_ms: number;
  media_time_sec: number | null;
  media_duration_sec: number | null;
  embedding_sq8: string | null;
  embedding_scale: number | null;
  embedding_hash: string | null;
  created_at: number;
}

interface BookmarkRow {
  id: string;
  session_id: string;
  segment_id: string | null;
  elapsed_ms: number;
  media_time_sec: number | null;
  label: string;
  excerpt: string;
  created_at: number;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA cache_size = -4000;

CREATE TABLE IF NOT EXISTS audio_brain_sessions (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  space_id TEXT,
  space_name TEXT NOT NULL DEFAULT '',
  tab_id INTEGER,
  url TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  page_title TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'meeting',
  meeting_service TEXT,
  calendar_event_uid TEXT,
  calendar_series_id TEXT,
  calendar_title TEXT,
  attendees_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'recording',
  mic_enabled INTEGER NOT NULL DEFAULT 0,
  auto_distill_memory INTEGER NOT NULL DEFAULT 1,
  stt_backend TEXT NOT NULL DEFAULT 'apple-on-device',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]',
  speaker_labels_json TEXT NOT NULL DEFAULT '{"tab":"Call","mic":"You"}',
  notes_markdown TEXT NOT NULL DEFAULT '',
  summary_json TEXT,
  memory_saved_path TEXT,
  memory_saved_at INTEGER,
  memory_history_id TEXT,
  error_message TEXT,
  segment_count INTEGER NOT NULL DEFAULT 0,
  bookmark_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ab_sessions_started ON audio_brain_sessions(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ab_sessions_space ON audio_brain_sessions(space_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ab_sessions_status ON audio_brain_sessions(status);
CREATE INDEX IF NOT EXISTS idx_ab_sessions_series ON audio_brain_sessions(calendar_series_id);

CREATE TABLE IF NOT EXISTS audio_brain_segments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES audio_brain_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'tab',
  speaker TEXT NOT NULL DEFAULT 'Call',
  text TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  media_time_sec REAL,
  media_duration_sec REAL,
  embedding_sq8 TEXT,
  embedding_scale REAL,
  embedding_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ab_segments_session_seq ON audio_brain_segments(session_id, seq);

CREATE TABLE IF NOT EXISTS audio_brain_bookmarks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES audio_brain_sessions(id) ON DELETE CASCADE,
  segment_id TEXT,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  media_time_sec REAL,
  label TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ab_bookmarks_session ON audio_brain_bookmarks(session_id, elapsed_ms);

CREATE VIRTUAL TABLE IF NOT EXISTS audio_brain_fts USING fts5(
  session_id UNINDEXED,
  segment_id UNINDEXED,
  field_kind UNINDEXED,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

const ECHO_WINDOW_MS = 1_500;
const MAX_TAGS = 24;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function normalizeForEcho(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Detects near-identical acoustic echo bleed across tab and mic streams within ECHO_WINDOW_MS. */
export function isAcousticEcho(a: string, b: string): boolean {
  const na = normalizeForEcho(a);
  const nb = normalizeForEcho(b);
  if (na.length < 10 || nb.length < 10) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return ratio >= 0.72;
  }
  const wa = new Set(na.split(' '));
  const wb = new Set(nb.split(' '));
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  const union = wa.size + wb.size - shared;
  return union > 0 && shared / union >= 0.8;
}

/** Builds an FTS5 MATCH expression safely from arbitrary user text. */
export function buildFtsQuery(raw: string): string | null {
  const terms = raw
    .normalize('NFC')
    .replace(/["'`*():^~+-]/g, ' ')
    .split(/\s+/)
    .map(term => term.trim())
    .filter(Boolean)
    .slice(0, 12);
  if (!terms.length) return null;
  return terms.map(term => `"${term.replace(/"/g, '""')}"*`).join(' AND ');
}

function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = raw.trim().replace(/\s+/g, ' ').slice(0, 48);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function mapSession(row: SessionRow): AudioBrainSession {
  const speakerLabels = parseJson<AudioBrainSpeakerLabels>(row.speaker_labels_json, DEFAULT_SPEAKER_LABELS);
  return {
    id: row.id,
    accountId: row.account_id,
    spaceId: row.space_id,
    spaceName: row.space_name,
    tabId: row.tab_id,
    url: row.url,
    host: row.host,
    pageTitle: row.page_title,
    title: row.title,
    kind: (row.kind as AudioBrainKind) || 'meeting',
    meetingService: (row.meeting_service as AudioBrainMeetingService | null) ?? null,
    calendarEventUid: row.calendar_event_uid,
    calendarSeriesId: row.calendar_series_id,
    calendarTitle: row.calendar_title,
    attendees: parseJson<string[]>(row.attendees_json, []),
    status: (row.status as AudioBrainStatus) || 'completed',
    micEnabled: row.mic_enabled === 1,
    autoDistillMemory: row.auto_distill_memory === 1,
    sttBackend: (row.stt_backend as AudioBrainSttBackend) || 'apple-on-device',
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    pinned: row.pinned === 1,
    tags: parseJson<string[]>(row.tags_json, []),
    speakerLabels: {
      tab: speakerLabels.tab || DEFAULT_SPEAKER_LABELS.tab,
      mic: speakerLabels.mic || DEFAULT_SPEAKER_LABELS.mic,
      ...(speakerLabels.custom ? {custom: speakerLabels.custom} : {}),
    },
    notesMarkdown: row.notes_markdown,
    summary: parseJson<AudioBrainSummary | null>(row.summary_json, null),
    memorySavedPath: row.memory_saved_path,
    memorySavedAt: row.memory_saved_at,
    memoryHistoryId: row.memory_history_id,
    errorMessage: row.error_message,
    segmentCount: row.segment_count,
    bookmarkCount: row.bookmark_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSegment(row: SegmentRow): AudioBrainSegment {
  return {
    id: row.id,
    sessionId: row.session_id,
    seq: row.seq,
    source: row.source === 'mic' ? 'mic' : 'tab',
    speaker: row.speaker,
    text: row.text,
    elapsedMs: row.elapsed_ms,
    mediaTimeSec: row.media_time_sec,
    mediaDurationSec: row.media_duration_sec,
    createdAt: row.created_at,
  };
}

function mapBookmark(row: BookmarkRow): AudioBrainBookmark {
  return {
    id: row.id,
    sessionId: row.session_id,
    segmentId: row.segment_id,
    elapsedMs: row.elapsed_ms,
    mediaTimeSec: row.media_time_sec,
    label: row.label,
    excerpt: row.excerpt,
    createdAt: row.created_at,
  };
}

function summaryIndexText(summary: AudioBrainSummary | null): string {
  if (!summary) return '';
  return [
    summary.overview,
    ...summary.decisions,
    ...summary.actionItems.map(item => `${item.text} ${item.owner ?? ''}`),
    ...summary.openQuestions,
  ].filter(Boolean).join('\n');
}

export function createAudioBrainStore(deps: AudioBrainStoreDeps) {
  const dbs = new Map<number, DatabaseSync>();
  // Live interim partials stay in memory (never bloat SQLite with flickering partials).
  const partials = new Map<string, Map<AudioBrainSource, AudioBrainPartialSegment>>();

  function dbFor(accountId: number): DatabaseSync {
    let db = dbs.get(accountId);
    if (db) return db;
    const dir = deps.accountRoot(accountId);
    const file = path.join(dir, 'audio-brain.sqlite');
    deps.syncWrite(() => {
      mkdirSync(dir, {recursive: true});
      db = new DatabaseSync(file);
      db.exec(SCHEMA_SQL);
    });
    dbs.set(accountId, db!);
    return db!;
  }

  function replaceSessionFieldFts(db: DatabaseSync, sessionId: string, fieldKind: 'title' | 'notes' | 'summary', content: string) {
    db.prepare('DELETE FROM audio_brain_fts WHERE session_id = ? AND field_kind = ?').run(sessionId, fieldKind);
    const trimmed = content.trim();
    if (trimmed) {
      db.prepare('INSERT INTO audio_brain_fts(session_id, segment_id, field_kind, content) VALUES (?, ?, ?, ?)')
        .run(sessionId, '', fieldKind, trimmed);
    }
  }

  function getSessionRow(db: DatabaseSync, sessionId: string): SessionRow | undefined {
    return db.prepare('SELECT * FROM audio_brain_sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
  }

  return {
    createSession(input: CreateSessionInput): AudioBrainSession {
      const db = dbFor(input.accountId);
      const now = input.startedAt ?? Date.now();
      const id = randomUUID();
      const host = hostOf(input.url);
      const title = (input.title || input.calendarTitle || input.pageTitle || host || 'Untitled recording').trim();
      const kind: AudioBrainKind = input.kind ?? 'meeting';
      const defaultTabLabel = kind === 'meeting' ? 'Call' : 'Audio';
      const speakerLabels: AudioBrainSpeakerLabels = {tab: defaultTabLabel, mic: 'You'};
      const attendees = (input.attendees ?? []).map(a => a.trim()).filter(Boolean).slice(0, 50);

      deps.syncWrite(() => {
        db.prepare(`
          INSERT INTO audio_brain_sessions (
            id, account_id, space_id, space_name, tab_id, url, host, page_title, title, kind,
            meeting_service, calendar_event_uid, calendar_series_id, calendar_title, attendees_json,
            status, mic_enabled, auto_distill_memory, stt_backend, started_at, duration_ms,
            pinned, tags_json, speaker_labels_json, notes_markdown, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recording', ?, ?, ?, ?, 0, 0, '[]', ?, '', ?, ?)
        `).run(
          id,
          input.accountId,
          input.spaceId ?? null,
          input.spaceName ?? '',
          input.tabId ?? null,
          input.url,
          host,
          input.pageTitle ?? '',
          title,
          kind,
          input.meetingService ?? null,
          input.calendarEventUid ?? null,
          input.calendarSeriesId ?? null,
          input.calendarTitle ?? null,
          JSON.stringify(attendees),
          input.micEnabled ? 1 : 0,
          input.autoDistillMemory === false ? 0 : 1,
          input.sttBackend ?? 'apple-on-device',
          now,
          JSON.stringify(speakerLabels),
          now,
          now,
        );
        replaceSessionFieldFts(db, id, 'title', [title, input.calendarTitle ?? '', input.pageTitle ?? '', attendees.join(' ')].join(' '));
      });
      return mapSession(getSessionRow(db, id)!);
    },

    getSession(accountId: number, sessionId: string): AudioBrainSession | null {
      const row = getSessionRow(dbFor(accountId), sessionId);
      return row ? mapSession(row) : null;
    },

    getSessionDetail(accountId: number, sessionId: string): AudioBrainSessionDetail | null {
      const db = dbFor(accountId);
      const row = getSessionRow(db, sessionId);
      if (!row) return null;
      const segRows = db.prepare('SELECT * FROM audio_brain_segments WHERE session_id = ? ORDER BY seq ASC')
        .all(sessionId) as unknown as SegmentRow[];
      const markRows = db.prepare('SELECT * FROM audio_brain_bookmarks WHERE session_id = ? ORDER BY elapsed_ms ASC, created_at ASC')
        .all(sessionId) as unknown as BookmarkRow[];
      const livePartials = partials.get(sessionId);
      return {
        ...mapSession(row),
        segments: segRows.map(mapSegment),
        bookmarks: markRows.map(mapBookmark),
        partials: livePartials ? [...livePartials.values()] : [],
      };
    },

    getActiveSessions(accountId: number): AudioBrainSession[] {
      const rows = dbFor(accountId).prepare(
        `SELECT * FROM audio_brain_sessions WHERE status IN ('recording', 'paused') ORDER BY started_at DESC`,
      ).all() as unknown as SessionRow[];
      return rows.map(mapSession);
    },

    findActiveByTab(accountId: number, tabId: number): AudioBrainSession | null {
      const row = dbFor(accountId).prepare(
        `SELECT * FROM audio_brain_sessions WHERE tab_id = ? AND status IN ('recording', 'paused') ORDER BY started_at DESC LIMIT 1`,
      ).get(tabId) as SessionRow | undefined;
      return row ? mapSession(row) : null;
    },

    findBestSessionForSpace(accountId: number, spaceId?: string | null, includeLegacy = false): AudioBrainSession | null {
      const row = dbFor(accountId).prepare(`
        SELECT * FROM audio_brain_sessions ${spaceId ? 'WHERE ' + spaceFilter(includeLegacy) : ''}
        ORDER BY status IN ('recording', 'paused') DESC, started_at DESC LIMIT 1
      `).get(...spaceId ? [spaceId] : []) as SessionRow | undefined;
      return row ? mapSession(row) : null;
    },

    updatePartial(
      accountId: number,
      sessionId: string,
      source: AudioBrainSource,
      text: string,
      elapsedMs: number,
      mediaTimeSec: number | null = null,
    ): AudioBrainPartialSegment | null {
      const session = this.getSession(accountId, sessionId);
      if (!session) return null;
      const trimmed = text.trim();
      let bucket = partials.get(sessionId);
      if (!trimmed) {
        bucket?.delete(source);
        return null;
      }
      if (!bucket) {
        bucket = new Map();
        partials.set(sessionId, bucket);
      }
      const speaker = source === 'mic' ? session.speakerLabels.mic : session.speakerLabels.tab;
      const entry: AudioBrainPartialSegment = {
        sessionId,
        source,
        speaker,
        text: trimmed,
        elapsedMs: Math.max(0, Math.round(elapsedMs)),
        mediaTimeSec: typeof mediaTimeSec === 'number' && Number.isFinite(mediaTimeSec) ? mediaTimeSec : null,
        updatedAt: Date.now(),
      };
      bucket.set(source, entry);
      return entry;
    },

    clearPartials(sessionId: string, source?: AudioBrainSource): void {
      if (!source) {
        partials.delete(sessionId);
        return;
      }
      partials.get(sessionId)?.delete(source);
    },

    appendSegment(accountId: number, input: AppendSegmentInput): {segment: AudioBrainSegment | null; deduplicated: boolean} {
      const db = dbFor(accountId);
      const row = getSessionRow(db, input.sessionId);
      if (!row) throw new Error('Audio Brain recording not found.');
      const trimmed = input.text.replace(/\s+/g, ' ').trim();
      if (!trimmed) return {segment: null, deduplicated: false};

      const elapsedMs = Math.max(0, Math.round(input.elapsedMs));
      // Acoustic echo-bleed guard across tab vs mic channels within 1.5s.
      const opposite: AudioBrainSource = input.source === 'mic' ? 'tab' : 'mic';
      const recentOpposite = db.prepare(
        `SELECT text, elapsed_ms FROM audio_brain_segments
         WHERE session_id = ? AND source = ? AND ABS(elapsed_ms - ?) <= ?
         ORDER BY seq DESC LIMIT 3`,
      ).all(input.sessionId, opposite, elapsedMs, ECHO_WINDOW_MS) as unknown as Array<{text: string; elapsed_ms: number}>;
      if (recentOpposite.some(prev => isAcousticEcho(prev.text, trimmed))) {
        partials.get(input.sessionId)?.delete(input.source);
        return {segment: null, deduplicated: true};
      }

      const labels = parseJson<AudioBrainSpeakerLabels>(row.speaker_labels_json, DEFAULT_SPEAKER_LABELS);
      const speaker = (input.speaker || (input.source === 'mic' ? labels.mic : labels.tab) || (input.source === 'mic' ? 'You' : 'Call')).trim();
      const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audio_brain_segments WHERE session_id = ?')
        .get(input.sessionId) as {max_seq: number};
      const seq = (seqRow?.max_seq ?? 0) + 1;
      const id = randomUUID();
      const now = input.createdAt ?? Date.now();
      const mediaTimeSec = typeof input.mediaTimeSec === 'number' && Number.isFinite(input.mediaTimeSec) ? input.mediaTimeSec : null;
      const mediaDurationSec = typeof input.mediaDurationSec === 'number' && Number.isFinite(input.mediaDurationSec) ? input.mediaDurationSec : null;

      deps.syncWrite(() => {
        db.prepare(`
          INSERT INTO audio_brain_segments (
            id, session_id, seq, source, speaker, text, elapsed_ms, media_time_sec, media_duration_sec, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.sessionId, seq, input.source, speaker, trimmed, elapsedMs, mediaTimeSec, mediaDurationSec, now);
        db.prepare(`
          UPDATE audio_brain_sessions
          SET segment_count = segment_count + 1,
              duration_ms = MAX(duration_ms, ?),
              updated_at = ?
          WHERE id = ?
        `).run(elapsedMs, now, input.sessionId);
        db.prepare('INSERT INTO audio_brain_fts(session_id, segment_id, field_kind, content) VALUES (?, ?, ?, ?)')
          .run(input.sessionId, id, 'segment', `${speaker}: ${trimmed}`);
      });

      partials.get(input.sessionId)?.delete(input.source);
      return {
        deduplicated: false,
        segment: {
          id,
          sessionId: input.sessionId,
          seq,
          source: input.source,
          speaker,
          text: trimmed,
          elapsedMs,
          mediaTimeSec,
          mediaDurationSec,
          createdAt: now,
        },
      };
    },

    updateSession(accountId: number, sessionId: string, patch: UpdateSessionInput): AudioBrainSession {
      const db = dbFor(accountId);
      const existing = getSessionRow(db, sessionId);
      if (!existing) throw new Error('Audio Brain recording not found.');
      const current = mapSession(existing);
      const now = Date.now();

      const nextTitle = patch.title !== undefined ? (patch.title.trim() || current.title) : current.title;
      const nextPinned = patch.pinned !== undefined ? patch.pinned : current.pinned;
      const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : current.tags;
      const nextNotes = patch.notesMarkdown !== undefined ? patch.notesMarkdown : current.notesMarkdown;
      const nextAutoDistill = patch.autoDistillMemory !== undefined ? patch.autoDistillMemory : current.autoDistillMemory;
      const nextMic = patch.micEnabled !== undefined ? patch.micEnabled : current.micEnabled;
      const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : current.spaceId;
      const nextSpaceName = patch.spaceName !== undefined ? patch.spaceName : current.spaceName;
      const nextPageTitle = patch.pageTitle !== undefined ? patch.pageTitle : current.pageTitle;
      const nextSpeakers: AudioBrainSpeakerLabels = {
        tab: patch.speakerLabels?.tab?.trim() || current.speakerLabels.tab,
        mic: patch.speakerLabels?.mic?.trim() || current.speakerLabels.mic,
        ...(patch.speakerLabels?.custom ? {custom: patch.speakerLabels.custom} : current.speakerLabels.custom ? {custom: current.speakerLabels.custom} : {}),
      };

      deps.syncWrite(() => {
        db.prepare(`
          UPDATE audio_brain_sessions
          SET title = ?, pinned = ?, tags_json = ?, notes_markdown = ?, speaker_labels_json = ?,
              auto_distill_memory = ?, mic_enabled = ?, space_id = ?, space_name = ?, page_title = ?, updated_at = ?
          WHERE id = ?
        `).run(
          nextTitle,
          nextPinned ? 1 : 0,
          JSON.stringify(nextTags),
          nextNotes,
          JSON.stringify(nextSpeakers),
          nextAutoDistill ? 1 : 0,
          nextMic ? 1 : 0,
          nextSpaceId,
          nextSpaceName,
          nextPageTitle,
          now,
          sessionId,
        );

        // Propagate speaker label renames cleanly to existing segments of that channel.
        if (patch.speakerLabels?.tab && nextSpeakers.tab !== current.speakerLabels.tab) {
          db.prepare('UPDATE audio_brain_segments SET speaker = ? WHERE session_id = ? AND source = ? AND speaker = ?')
            .run(nextSpeakers.tab, sessionId, 'tab', current.speakerLabels.tab);
        }
        if (patch.speakerLabels?.mic && nextSpeakers.mic !== current.speakerLabels.mic) {
          db.prepare('UPDATE audio_brain_segments SET speaker = ? WHERE session_id = ? AND source = ? AND speaker = ?')
            .run(nextSpeakers.mic, sessionId, 'mic', current.speakerLabels.mic);
        }
        if (patch.title !== undefined || patch.tags !== undefined) {
          replaceSessionFieldFts(
            db,
            sessionId,
            'title',
            [nextTitle, current.calendarTitle ?? '', nextPageTitle, current.attendees.join(' '), nextTags.join(' ')].join(' '),
          );
        }
        if (patch.notesMarkdown !== undefined) {
          replaceSessionFieldFts(db, sessionId, 'notes', nextNotes);
        }
      });

      return mapSession(getSessionRow(db, sessionId)!);
    },

    setStatus(
      accountId: number,
      sessionId: string,
      status: AudioBrainStatus,
      options: {endedAt?: number | null; durationMs?: number; errorMessage?: string | null} = {},
    ): AudioBrainSession {
      const db = dbFor(accountId);
      const existing = getSessionRow(db, sessionId);
      if (!existing) throw new Error('Audio Brain recording not found.');
      const now = Date.now();
      const endedAt = options.endedAt !== undefined ? options.endedAt : (status === 'completed' || status === 'error' ? (existing.ended_at ?? now) : existing.ended_at);
      const durationMs = options.durationMs !== undefined ? Math.max(existing.duration_ms, Math.round(options.durationMs)) : existing.duration_ms;
      const errorMessage = options.errorMessage !== undefined ? options.errorMessage : (status === 'error' ? existing.error_message : null);
      if (status !== 'recording') partials.delete(sessionId);

      deps.syncWrite(() => {
        db.prepare(`
          UPDATE audio_brain_sessions
          SET status = ?, ended_at = ?, duration_ms = ?, error_message = ?, updated_at = ?
          WHERE id = ?
        `).run(status, endedAt, durationMs, errorMessage, now, sessionId);
      });
      return mapSession(getSessionRow(db, sessionId)!);
    },

    setSummary(
      accountId: number,
      sessionId: string,
      summary: AudioBrainSummary,
      memoryInfo?: {path: string; savedAt: number; historyId?: string | null},
    ): AudioBrainSession {
      const db = dbFor(accountId);
      const existing = getSessionRow(db, sessionId);
      if (!existing) throw new Error('Audio Brain recording not found.');
      const now = Date.now();

      deps.syncWrite(() => {
        db.prepare(`
          UPDATE audio_brain_sessions
          SET summary_json = ?,
              status = CASE WHEN status = 'distilling' THEN 'completed' ELSE status END,
              memory_saved_path = COALESCE(?, memory_saved_path),
              memory_saved_at = COALESCE(?, memory_saved_at),
              memory_history_id = COALESCE(?, memory_history_id),
              updated_at = ?
          WHERE id = ?
        `).run(
          JSON.stringify(summary),
          memoryInfo?.path ?? null,
          memoryInfo?.savedAt ?? null,
          memoryInfo?.historyId ?? null,
          now,
          sessionId,
        );
        replaceSessionFieldFts(db, sessionId, 'summary', summaryIndexText(summary));
      });
      return mapSession(getSessionRow(db, sessionId)!);
    },

    addBookmark(accountId: number, input: AddBookmarkInput): AudioBrainBookmark {
      const db = dbFor(accountId);
      const existing = getSessionRow(db, input.sessionId);
      if (!existing) throw new Error('Audio Brain recording not found.');
      const id = randomUUID();
      const now = Date.now();
      const elapsedMs = Math.max(0, Math.round(input.elapsedMs));
      const mediaTimeSec = typeof input.mediaTimeSec === 'number' && Number.isFinite(input.mediaTimeSec) ? input.mediaTimeSec : null;
      const label = (input.label?.trim() || 'Key moment').slice(0, 160);
      let segmentId = input.segmentId ?? null;
      let excerpt = (input.excerpt ?? '').trim();

      if (!excerpt) {
        const nearest = segmentId
          ? db.prepare('SELECT id, text FROM audio_brain_segments WHERE id = ?').get(segmentId) as {id: string; text: string} | undefined
          : db.prepare('SELECT id, text FROM audio_brain_segments WHERE session_id = ? ORDER BY ABS(elapsed_ms - ?) ASC, seq DESC LIMIT 1')
              .get(input.sessionId, elapsedMs) as {id: string; text: string} | undefined;
        if (nearest) {
          segmentId ??= nearest.id;
          excerpt = nearest.text.slice(0, 240);
        }
      }

      deps.syncWrite(() => {
        db.prepare(`
          INSERT INTO audio_brain_bookmarks (id, session_id, segment_id, elapsed_ms, media_time_sec, label, excerpt, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.sessionId, segmentId, elapsedMs, mediaTimeSec, label, excerpt, now);
        db.prepare('UPDATE audio_brain_sessions SET bookmark_count = bookmark_count + 1, updated_at = ? WHERE id = ?')
          .run(now, input.sessionId);
        db.prepare('INSERT INTO audio_brain_fts(session_id, segment_id, field_kind, content) VALUES (?, ?, ?, ?)')
          .run(input.sessionId, segmentId ?? '', 'bookmark', `${label} ${excerpt}`.trim());
      });

      return {id, sessionId: input.sessionId, segmentId, elapsedMs, mediaTimeSec, label, excerpt, createdAt: now};
    },

    removeBookmark(accountId: number, sessionId: string, bookmarkId: string): boolean {
      const db = dbFor(accountId);
      let removed = false;
      deps.syncWrite(() => {
        const res = db.prepare('DELETE FROM audio_brain_bookmarks WHERE id = ? AND session_id = ?').run(bookmarkId, sessionId);
        removed = Number(res.changes) > 0;
        if (removed) {
          db.prepare('UPDATE audio_brain_sessions SET bookmark_count = MAX(0, bookmark_count - 1), updated_at = ? WHERE id = ?')
            .run(Date.now(), sessionId);
        }
      });
      return removed;
    },

    deleteSession(accountId: number, sessionId: string): boolean {
      const db = dbFor(accountId);
      partials.delete(sessionId);
      let deleted = false;
      deps.syncWrite(() => {
        db.prepare('DELETE FROM audio_brain_fts WHERE session_id = ?').run(sessionId);
        const res = db.prepare('DELETE FROM audio_brain_sessions WHERE id = ?').run(sessionId);
        deleted = Number(res.changes) > 0;
      });
      return deleted;
    },

    listSessions(accountId: number, filter: AudioBrainListFilter = {}): {sessions: AudioBrainSession[]; total: number} {
      const db = dbFor(accountId);
      const where: string[] = [];
      const params: Array<string | number> = [];

      if (filter.spaceId) {
        where.push(spaceFilter(filter.includeLegacy, 's.'));
        params.push(filter.spaceId);
      }
      if (filter.kind && filter.kind !== 'all') {
        if (filter.kind === 'videos_all') {
          where.push(`s.kind IN ('video', 'podcast', 'livestream', 'audio')`);
        } else {
          where.push('s.kind = ?');
          params.push(filter.kind);
        }
      }
      if (filter.pinnedOnly) {
        where.push('s.pinned = 1');
      }
      if (filter.seriesId) {
        where.push('s.calendar_series_id = ?');
        params.push(filter.seriesId);
      }
      if (filter.tag) {
        where.push(`EXISTS (SELECT 1 FROM json_each(s.tags_json) AS t WHERE lower(t.value) = lower(?))`);
        params.push(filter.tag.trim());
      }
      const ftsQuery = filter.query ? buildFtsQuery(filter.query) : null;
      if (filter.query?.trim()) {
        if (ftsQuery) {
          where.push(`s.id IN (SELECT DISTINCT session_id FROM audio_brain_fts WHERE audio_brain_fts MATCH ?)`);
          params.push(ftsQuery);
        } else {
          where.push(`(lower(s.title) LIKE lower(?) OR lower(s.notes_markdown) LIKE lower(?))`);
          const like = `%${filter.query.trim()}%`;
          params.push(like, like);
        }
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const pinPrefix = filter.pinFirst !== false ? 's.pinned DESC, ' : '';
      const sortSql = (() => {
        switch (filter.sort) {
          case 'oldest': return `${pinPrefix}s.started_at ASC`;
          case 'duration_desc': return `${pinPrefix}s.duration_ms DESC, s.started_at DESC`;
          case 'duration_asc': return `${pinPrefix}s.duration_ms ASC, s.started_at DESC`;
          case 'title_asc': return `${pinPrefix}lower(s.title) ASC, s.started_at DESC`;
          case 'space': return `${pinPrefix}lower(COALESCE(NULLIF(s.space_name, ''), 'zzz')) ASC, s.started_at DESC`;
          case 'newest':
          default: return `${pinPrefix}s.started_at DESC`;
        }
      })();

      const totalRow = db.prepare(`SELECT COUNT(*) AS count FROM audio_brain_sessions s ${whereSql}`).get(...params) as {count: number};
      const limit = Math.min(Math.max(1, filter.limit ?? 100), 500);
      const offset = Math.max(0, filter.offset ?? 0);
      const rows = db.prepare(`SELECT s.* FROM audio_brain_sessions s ${whereSql} ORDER BY ${sortSql} LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as unknown as SessionRow[];
      return {sessions: rows.map(mapSession), total: totalRow?.count ?? 0};
    },

    /** Cross-recording FTS5 search returning matched snippets with direct jump timestamps. */
    searchLibrary(
      accountId: number,
      query: string,
      options: {sessionId?: string; spaceId?: string | null; includeLegacy?: boolean; kind?: AudioBrainKind | 'videos_all' | 'all'; limit?: number} = {},
    ): AudioBrainSearchHit[] {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const db = dbFor(accountId);
      const fts = buildFtsQuery(trimmed);
      if (!fts) return [];
      const limit = Math.min(Math.max(1, options.limit ?? 30), 100);
      const where: string[] = ['audio_brain_fts MATCH ?'];
      const params: Array<string | number> = [fts];
      if (options.sessionId) {
        where.push('f.session_id = ?');
        params.push(options.sessionId);
      }
      if (options.spaceId) {
        where.push(spaceFilter(options.includeLegacy, 's.'));
        params.push(options.spaceId);
      }
      if (options.kind && options.kind !== 'all') {
        if (options.kind === 'videos_all') {
          where.push(`s.kind IN ('video', 'podcast', 'livestream', 'audio')`);
        } else {
          where.push('s.kind = ?');
          params.push(options.kind);
        }
      }

      const rows = db.prepare(`
        SELECT
          f.session_id, f.segment_id, f.field_kind, f.content,
          bm25(audio_brain_fts) AS rank,
          s.title AS session_title, s.kind AS session_kind, s.space_id, s.space_name, s.started_at, s.url, s.tab_id,
          seg.speaker, seg.elapsed_ms, seg.media_time_sec
        FROM audio_brain_fts f
        JOIN audio_brain_sessions s ON s.id = f.session_id
        LEFT JOIN audio_brain_segments seg ON seg.id = f.segment_id AND f.segment_id <> ''
        WHERE ${where.join(' AND ')}
        ORDER BY rank ASC, s.started_at DESC
        LIMIT ?
      `).all(...params, limit) as unknown as Array<{
        session_id: string;
        segment_id: string;
        field_kind: 'title' | 'summary' | 'notes' | 'segment' | 'bookmark';
        content: string;
        rank: number;
        session_title: string;
        session_kind: AudioBrainKind;
        space_id: string | null;
        space_name: string;
        started_at: number;
        url: string;
        tab_id: number | null;
        speaker: string | null;
        elapsed_ms: number | null;
        media_time_sec: number | null;
      }>;

      const needle = trimmed.toLowerCase().split(/\s+/)[0] ?? '';
      return rows.map(row => {
        const pos = needle ? row.content.toLowerCase().indexOf(needle) : 0;
        const snippet = buildSnippet(row.content, pos >= 0 ? pos : 0);
        return {
          sessionId: row.session_id,
          sessionTitle: row.session_title,
          sessionKind: row.session_kind,
          spaceId: row.space_id,
          spaceName: row.space_name,
          startedAt: row.started_at,
          url: row.url,
          tabId: row.tab_id,
          fieldKind: row.field_kind,
          segmentId: row.segment_id || null,
          speaker: row.speaker,
          elapsedMs: row.elapsed_ms ?? 0,
          mediaTimeSec: row.media_time_sec,
          snippet,
          score: Number.isFinite(row.rank) ? 1 / (1 + Math.max(0, -row.rank)) : 0.5,
        };
      });
    },

    listTagsAndSeries(accountId: number, spaceId?: string | null, includeLegacy = false): {
      tags: Array<{name: string; count: number}>;
      series: Array<{id: string; title: string; count: number}>;
    } {
      const db = dbFor(accountId);
      const scopeSql = spaceId ? 'WHERE ' + spaceFilter(includeLegacy) : '';
      const params = spaceId ? [spaceId] : [];
      const rows = db.prepare(`SELECT tags_json, calendar_series_id, calendar_title, title FROM audio_brain_sessions ${scopeSql}`)
        .all(...params) as unknown as Array<{tags_json: string; calendar_series_id: string | null; calendar_title: string | null; title: string}>;

      const tagCounts = new Map<string, {name: string; count: number}>();
      const seriesCounts = new Map<string, {id: string; title: string; count: number}>();
      for (const row of rows) {
        for (const tag of parseJson<string[]>(row.tags_json, [])) {
          const key = tag.toLowerCase();
          const cur = tagCounts.get(key);
          if (cur) cur.count++;
          else tagCounts.set(key, {name: tag, count: 1});
        }
        if (row.calendar_series_id) {
          const cur = seriesCounts.get(row.calendar_series_id);
          if (cur) cur.count++;
          else seriesCounts.set(row.calendar_series_id, {id: row.calendar_series_id, title: row.calendar_title || row.title, count: 1});
        }
      }
      return {
        tags: [...tagCounts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
        series: [...seriesCounts.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title)),
      };
    },

    getSegmentRowsWithEmbeddings(accountId: number, sessionId: string): Array<AudioBrainSegment & {
      embeddingSq8: string | null;
      embeddingScale: number | null;
      embeddingHash: string | null;
    }> {
      const rows = dbFor(accountId).prepare('SELECT * FROM audio_brain_segments WHERE session_id = ? ORDER BY seq ASC')
        .all(sessionId) as unknown as SegmentRow[];
      return rows.map(row => ({
        ...mapSegment(row),
        embeddingSq8: row.embedding_sq8,
        embeddingScale: row.embedding_scale,
        embeddingHash: row.embedding_hash,
      }));
    },

    saveSegmentEmbeddings(accountId: number, updates: readonly AudioBrainSegmentEmbedding[]): void {
      if (!updates.length) return;
      const db = dbFor(accountId);
      deps.syncWrite(() => {
        const stmt = db.prepare(
          'UPDATE audio_brain_segments SET embedding_sq8 = ?, embedding_scale = ?, embedding_hash = ? WHERE id = ?',
        );
        for (const item of updates) {
          stmt.run(item.vectorSq8, item.scale, item.textHash, item.segmentId);
        }
      });
    },

    close(): void {
      partials.clear();
      for (const db of dbs.values()) {
        try {
          db.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      dbs.clear();
    },
  };
}

export type AudioBrainStore = ReturnType<typeof createAudioBrainStore>;
