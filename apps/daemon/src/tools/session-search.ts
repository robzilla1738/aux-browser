/* See THIRD_PARTY.md for applicable source credits. */
import type {DatabaseSync} from 'node:sqlite';
import {Type} from 'typebox';
import {buildSnippet, createChatSearch, searchTokens} from '../../../../vendor/aux-daemon/chat-search.mjs';
import {text, type Tool, type ToolResult} from './common.ts';

export const SESSION_SEARCH_TOOL_NAME = 'session_search';

const MAX_TOOL_ARG_PREVIEW_CHARS = 240;
const MAX_TURN_TEXT_CHARS = 4_000;
const MAX_HYDRATED_TOTAL_CHARS = 14_000;
const RELATIVE_TIME_RE = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mon|month|months|y|yr|yrs|year|years)$/i;

const UNIT_MS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 7 * 86_400_000,
  wk: 7 * 86_400_000,
  wks: 7 * 86_400_000,
  week: 7 * 86_400_000,
  weeks: 7 * 86_400_000,
  mo: 30 * 86_400_000,
  mon: 30 * 86_400_000,
  month: 30 * 86_400_000,
  months: 30 * 86_400_000,
  y: 365 * 86_400_000,
  yr: 365 * 86_400_000,
  yrs: 365 * 86_400_000,
  year: 365 * 86_400_000,
  years: 365 * 86_400_000,
};

/** Parses relative time bounds (`"24h"`, `"7d"`, `"2w"`, `"30m"`), ISO strings, or epoch timestamps into epoch ms. */
export function parseRelativeTimeBound(input: string | number | undefined, now = Date.now()): number | null {
  if (input === undefined || input === null) return null;
  if (typeof input === 'number' && Number.isFinite(input)) return normalizeEpochMs(input);
  const trimmed = String(input).trim();
  if (!trimmed) return null;
  const rel = RELATIVE_TIME_RE.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = UNIT_MS[rel[2]!.toLowerCase()];
    if (Number.isFinite(amount) && unit) return Math.max(0, Math.round(now - amount * unit));
  }
  if (/^\d+$/.test(trimmed)) return normalizeEpochMs(Number(trimmed));
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Normalizes both Unix seconds (Drizzle timestamp columns) and epoch ms into ms. */
export const normalizeEpochMs = (value: number | null | undefined): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
};

const SEARCH_ECHO_PATTERNS: readonly RegExp[] = [
  /^\s*session_search\b/i,
  /\bsession_search\s*[\({]/i,
  /\[session_search\s+(?:discovery|scroll|read|browse|search_in_session)\b/i,
  /^Found \d+ matching session\(s\) for /m,
  /^## Top Match \(hydrated\)/m,
];

/** Returns true when hit text is merely an echo of an earlier `session_search` invocation or formatted result. */
export function isSearchEcho(content: string): boolean {
  if (!content) return false;
  const sample = content.slice(0, 600);
  return SEARCH_ECHO_PATTERNS.some(pattern => pattern.test(sample));
}

export type SessionSearchMode = 'discovery' | 'scroll' | 'search_in_session' | 'read' | 'browse';

export type SessionSearchArgs = {
  mode?: SessionSearchMode;
  query?: string;
  session_id?: string;
  around_message_id?: string;
  window?: number;
  offset?: number;
  limit?: number;
  since?: string;
  until?: string;
  archived?: boolean;
  include_current?: boolean;
  include_routines?: boolean;
};

export interface SessionSearchToolOptions {
  /** Current Space/account's SQLite database (`state.db`). */
  database: () => DatabaseSync | null;
  accountId: number;
  /** Current chat id (excluded from discovery unless `include_current: true`). */
  currentSessionId?: string | undefined;
  visibleSessionIds?: (() => Set<string> | undefined) | undefined;
  /** Whether the calling chat itself is incognito (never leaks other incognito/ephemeral chats either way). */
  incognito?: boolean | undefined;
  /** Optional shared `createChatSearch` instance; created lazily if omitted. */
  chatSearch?: ReturnType<typeof createChatSearch> | undefined;
  now?: (() => number) | undefined;
}

const SESSION_SEARCH_PARAMETERS = Type.Object({
  mode: Type.Optional(Type.Union([
    Type.Literal('discovery'),
    Type.Literal('scroll'),
    Type.Literal('search_in_session'),
    Type.Literal('read'),
    Type.Literal('browse'),
  ])),
  query: Type.Optional(Type.String({description: 'Search query (DISCOVERY across Space chats, or SEARCH-IN-SESSION when paired with session_id).'})),
  session_id: Type.Optional(Type.String({description: 'Target chat session id for SCROLL, SEARCH-IN-SESSION, or READ.'})),
  around_message_id: Type.Optional(Type.String({description: 'Turn id, message id, or `row:<id>` to center SCROLL around.'})),
  window: Type.Optional(Type.Integer({minimum: 0, maximum: 20, description: 'Number of turns before/after the target turn (default 2 for top hit, 3 for scroll).'})),
  offset: Type.Optional(Type.Integer({minimum: 0, description: '0-based offset for READ or BROWSE.'})),
  limit: Type.Optional(Type.Integer({minimum: 1, maximum: 50, description: 'Maximum results or turns to return.'})),
  since: Type.Optional(Type.String({description: 'Lower time bound, e.g. "24h", "7d", "2w", or ISO date.'})),
  until: Type.Optional(Type.String({description: 'Upper time bound, e.g. "24h", "7d", or ISO date.'})),
  archived: Type.Optional(Type.Boolean({description: 'Include archived chats (default false).'})),
  include_current: Type.Optional(Type.Boolean({description: 'Include the current chat in DISCOVERY results (default false).'})),
  include_routines: Type.Optional(Type.Boolean({description: 'Include routine runs in DISCOVERY/BROWSE (default true, always demoted below interactive chats).'})),
});

export const SESSION_SEARCH_DESCRIPTION =
  'Search, browse, and read past chats in the current Space (excluding incognito and ephemeral chats). ' +
  'Supports DISCOVERY (`query`), SCROLL (`session_id` + `around_message_id`), SEARCH-IN-SESSION (`session_id` + `query`), ' +
  'READ (`session_id`), and BROWSE (no query/session_id), plus relative time bounds (`since: "24h" | "7d" | "2w"`). ' +
  'Interactive chats always rank above routine runs, search echoes are filtered, and the top hit is adaptively hydrated.';

interface SessionMetaRow {
  id: string;
  title: string;
  parentId: string | null;
  incognito: number;
  ephemeral: number;
  archivedAt: number | null;
  routineId: string | null;
  trigger: string | null;
  projectId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface TurnRow {
  id: number;
  sessionId: string;
  turnId: string;
  userMessage: string | null;
  steeringMessages: string | null;
  finalAssistantMessage: string | null;
  activityMessages: string | null;
  trailingMessages: string | null;
  startedAt: number;
  lastMessageTimestamp: number;
}

function resolveMode(args: SessionSearchArgs): SessionSearchMode {
  if (args.mode) return args.mode;
  if (args.session_id && args.around_message_id) return 'scroll';
  if (args.session_id && args.query?.trim()) return 'search_in_session';
  if (args.session_id) return 'read';
  if (args.query?.trim()) return 'discovery';
  return 'browse';
}

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {name: string}[];
  return new Set(rows.map(row => row.name));
}

function isRoutineSession(meta: Pick<SessionMetaRow, 'routineId' | 'trigger'>): boolean {
  if (meta.routineId) return true;
  if (!meta.trigger) return false;
  try {
    const parsed = JSON.parse(meta.trigger) as {type?: unknown};
    return parsed?.type === 'routine';
  } catch {
    return false;
  }
}

function sessionMetaSelect(db: DatabaseSync): string {
  const cols = getTableColumns(db, 'sessions');
  return [
    'id',
    cols.has('title') ? 'coalesce(title, \'Untitled\') AS title' : `'Untitled' AS title`,
    'parent_id AS parentId',
    'incognito',
    'ephemeral',
    'archived_at AS archivedAt',
    cols.has('routine_id') ? 'routine_id AS routineId' : 'NULL AS routineId',
    cols.has('trigger') ? 'trigger' : 'NULL AS trigger',
    cols.has('project_id') ? 'project_id AS projectId' : 'NULL AS projectId',
    cols.has('created_at') ? 'coalesce(created_at, 0) AS createdAt' : '0 AS createdAt',
    cols.has('updated_at') ? 'coalesce(updated_at, 0) AS updatedAt' : '0 AS updatedAt',
  ].join(', ');
}

function loadSessionMeta(db: DatabaseSync, sessionIds: readonly string[]): Map<string, SessionMetaRow> {
  const out = new Map<string, SessionMetaRow>();
  if (!sessionIds.length) return out;
  const select = sessionMetaSelect(db);
  const placeholders = sessionIds.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT ${select} FROM sessions WHERE id IN (${placeholders})`).all(...sessionIds) as unknown as SessionMetaRow[];
  for (const row of rows) out.set(row.id, row);
  return out;
}

function createSessionMetaLookup(db: DatabaseSync): (sessionId: string) => SessionMetaRow | null {
  const stmt = db.prepare(`SELECT ${sessionMetaSelect(db)} FROM sessions WHERE id = ?`);
  const cache = new Map<string, SessionMetaRow | null>();
  return sessionId => {
    if (cache.has(sessionId)) return cache.get(sessionId) ?? null;
    const row = (stmt.get(sessionId) as SessionMetaRow | undefined) ?? null;
    cache.set(sessionId, row);
    return row;
  };
}

function loadEligibleSession(db: DatabaseSync, sessionId: string, archived: boolean): SessionMetaRow | null {
  const row = loadSessionMeta(db, [sessionId]).get(sessionId);
  if (!row) return null;
  if (row.parentId !== null || row.incognito !== 0 || row.ephemeral !== 0) return null;
  if (!archived && row.archivedAt !== null) return null;
  return row;
}

function loadSessionTurns(db: DatabaseSync, sessionId: string): TurnRow[] {
  const cols = getTableColumns(db, 'session_turns');
  const select = [
    'id',
    'session_id AS sessionId',
    `coalesce(turn_id, 'row:' || id) AS turnId`,
    'user_message AS userMessage',
    cols.has('steering_messages') ? 'steering_messages AS steeringMessages' : 'NULL AS steeringMessages',
    'final_assistant_message AS finalAssistantMessage',
    cols.has('activity_messages') ? 'activity_messages AS activityMessages' : 'NULL AS activityMessages',
    cols.has('trailing_messages') ? 'trailing_messages AS trailingMessages' : 'NULL AS trailingMessages',
    cols.has('started_at') ? 'coalesce(started_at, 0) AS startedAt' : '0 AS startedAt',
    cols.has('last_message_timestamp') ? 'coalesce(last_message_timestamp, 0) AS lastMessageTimestamp' : '0 AS lastMessageTimestamp',
  ].join(', ');
  return db.prepare(`SELECT ${select} FROM session_turns WHERE session_id = ? ORDER BY id ASC`).all(sessionId) as unknown as TurnRow[];
}

function parseJsonArray(raw: string | null): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

function extractMessageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is {type: string; text: string} => !!part && typeof part === 'object' && (part as {type?: unknown}).type === 'text' && typeof (part as {text?: unknown}).text === 'string')
    .map(part => part.text)
    .join('\n');
}

function previewArgs(args: unknown, maxChars = MAX_TOOL_ARG_PREVIEW_CHARS): string {
  if (args === undefined || args === null) return '{}';
  const raw = typeof args === 'string' ? args : JSON.stringify(args);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars - 1)}…`;
}

function capText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function formatIsoDate(ts: number): string {
  const ms = normalizeEpochMs(ts);
  return ms > 0 ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : 'unknown-date';
}

function extractTurnContent(turn: TurnRow): {user: string; assistant: string; tools: string[]; messageIds: string[]} {
  const userParts: string[] = [];
  const messageIds: string[] = [turn.turnId, `row:${turn.id}`];

  for (const msg of [...parseJsonArray(turn.userMessage), ...parseJsonArray(turn.steeringMessages)]) {
    if (typeof msg.id === 'string') messageIds.push(msg.id);
    if (msg.role === 'user' || msg.role === 'steering') {
      const value = extractMessageText(msg).trim();
      if (value) userParts.push(value);
    }
  }

  const assistantParts: string[] = [];
  for (const msg of parseJsonArray(turn.finalAssistantMessage)) {
    if (typeof msg.id === 'string') messageIds.push(msg.id);
    const value = extractMessageText(msg).trim();
    if (value) assistantParts.push(value);
  }

  const tools: string[] = [];
  for (const msg of [...parseJsonArray(turn.activityMessages), ...parseJsonArray(turn.trailingMessages)]) {
    if (typeof msg.id === 'string') messageIds.push(msg.id);
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const part of msg.content as Record<string, unknown>[]) {
        if (part?.type === 'toolCall' && typeof part.name === 'string') {
          if (part.name === SESSION_SEARCH_TOOL_NAME) continue; // Filter search echoes in hydrated previews.
          tools.push(`${part.name}(${previewArgs(part.arguments)})`);
        } else if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          if (!isSearchEcho(part.text)) assistantParts.push(part.text.trim());
        }
      }
    } else if (msg.role === 'toolResult' && typeof msg.toolName === 'string') {
      if (msg.toolName === SESSION_SEARCH_TOOL_NAME) continue;
      const body = extractMessageText(msg).trim();
      if (body && !isSearchEcho(body)) {
        tools.push(`[${msg.toolName} result] ${capText(body.replace(/\s+/g, ' '), MAX_TOOL_ARG_PREVIEW_CHARS)}`);
      }
    }
  }

  return {
    user: userParts.join('\n'),
    assistant: assistantParts.join('\n'),
    tools,
    messageIds,
  };
}

function formatHydratedTurns(turns: readonly TurnRow[], highlightTurnId?: string, budgetChars = MAX_HYDRATED_TOTAL_CHARS): string {
  const blocks: string[] = [];
  let used = 0;
  for (const turn of turns) {
    const content = extractTurnContent(turn);
    const marker = highlightTurnId && (turn.turnId === highlightTurnId || `row:${turn.id}` === highlightTurnId) ? ' [MATCH]' : '';
    const lines = [`### Turn ${turn.turnId} (${formatIsoDate(turn.lastMessageTimestamp || turn.startedAt)})${marker}`];
    if (content.user) lines.push(`User: ${capText(content.user, MAX_TURN_TEXT_CHARS)}`);
    if (content.tools.length) {
      const shownTools = content.tools.slice(0, 8).map(item => `  - ${item}`);
      if (content.tools.length > 8) shownTools.push(`  - (+${content.tools.length - 8} more tool events)`);
      lines.push('Tools:', ...shownTools);
    }
    if (content.assistant) lines.push(`Assistant: ${capText(content.assistant, MAX_TURN_TEXT_CHARS)}`);
    const block = lines.join('\n');
    if (used + block.length > budgetChars && blocks.length > 0) {
      blocks.push('… [remaining turns omitted to keep context compact; use mode="scroll" or "read" to inspect more]');
      break;
    }
    blocks.push(block);
    used += block.length;
  }
  return blocks.join('\n\n');
}

function turnTimestampMs(turn: TurnRow, fallbackMs: number): number {
  const ts = normalizeEpochMs(turn.lastMessageTimestamp || turn.startedAt);
  return ts > 0 ? ts : fallbackMs;
}

export function createSessionSearchTool(options: SessionSearchToolOptions): Tool<SessionSearchArgs> {
  const search = options.chatSearch ?? createChatSearch(() => options.database());
  const nowFn = options.now ?? Date.now;

  return {
    name: SESSION_SEARCH_TOOL_NAME,
    label: 'Search chats',
    description: SESSION_SEARCH_DESCRIPTION,
    parameters: SESSION_SEARCH_PARAMETERS,
    async execute(_toolCallId, args): Promise<ToolResult> {
      const db = options.database();
      if (!db || ('isOpen' in db && !(db as {isOpen?: boolean}).isOpen)) {
        return {...text('Error: Space chat database is currently unavailable.'), isError: true};
      }

      const now = nowFn();
      const mode = resolveMode(args);
      const visible = options.visibleSessionIds?.();
      const archived = args.archived === true;
      const includeRoutines = args.include_routines !== false;
      const sinceMs = parseRelativeTimeBound(args.since, now);
      const untilMs = parseRelativeTimeBound(args.until, now);
      if (args.since && sinceMs === null) {
        return {...text(`Error: invalid \`since\` bound "${args.since}". Use values like "24h", "7d", "2w", or an ISO date.`), isError: true};
      }
      if (args.until && untilMs === null) {
        return {...text(`Error: invalid \`until\` bound "${args.until}". Use values like "24h", "7d", "2w", or an ISO date.`), isError: true};
      }

      if (mode === 'browse') {
        const limit = Math.min(50, Math.max(1, args.limit ?? 15));
        const offset = Math.max(0, args.offset ?? 0);
        const cols = getTableColumns(db, 'sessions');
        const orderCol = cols.has('updated_at') ? 'updated_at DESC, rowid DESC' : 'rowid DESC';
        const rows = db.prepare(`SELECT ${sessionMetaSelect(db)} FROM sessions WHERE parent_id IS NULL AND incognito = 0 AND ephemeral = 0 AND (? = 1 OR archived_at IS NULL) ORDER BY ${orderCol}`)
          .all(archived ? 1 : 0) as unknown as SessionMetaRow[];
        const filtered = rows
          .filter(meta => {
            if (visible && !visible.has(meta.id)) return false;
            if (!args.include_current && options.currentSessionId && meta.id === options.currentSessionId) return false;
            const routine = isRoutineSession(meta);
            if (!includeRoutines && routine) return false;
            const ts = normalizeEpochMs(meta.updatedAt || meta.createdAt);
            if (sinceMs !== null && ts > 0 && ts < sinceMs) return false;
            if (untilMs !== null && ts > 0 && ts > untilMs) return false;
            return true;
          })
          // Routine demotion: interactive chats listed before routine runs.
          .sort((a, b) => {
            const ra = isRoutineSession(a) ? 1 : 0;
            const rb = isRoutineSession(b) ? 1 : 0;
            if (ra !== rb) return ra - rb;
            return normalizeEpochMs(b.updatedAt || b.createdAt) - normalizeEpochMs(a.updatedAt || a.createdAt);
          });

        const page = filtered.slice(offset, offset + limit);
        if (!page.length) {
          return text('[session_search browse] No matching chats found in this Space.', {mode, count: 0, total: filtered.length});
        }
        const countStmt = db.prepare('SELECT count(*) AS count FROM session_turns WHERE session_id = ?');
        const lines = [
          `[session_search browse] Showing ${page.length} of ${filtered.length} Space chat(s):`,
          ...page.map(meta => {
            const turns = Number((countStmt.get(meta.id) as {count?: number} | undefined)?.count ?? 0);
            const tag = isRoutineSession(meta) ? ' [routine]' : '';
            return `- ${meta.id} | "${meta.title}"${tag} | ${turns} turn(s) | updated ${formatIsoDate(meta.updatedAt || meta.createdAt)}`;
          }),
        ];
        return text(lines.join('\n'), {
          mode,
          total: filtered.length,
          sessions: page.map(meta => ({sessionId: meta.id, title: meta.title, isRoutine: isRoutineSession(meta), updatedAt: normalizeEpochMs(meta.updatedAt || meta.createdAt)})),
        });
      }

      if (mode === 'scroll' || mode === 'read' || mode === 'search_in_session') {
        if (!args.session_id?.trim()) {
          return {...text(`Error: mode "${mode}" requires \`session_id\`.`), isError: true};
        }
        const meta = loadEligibleSession(db, args.session_id.trim(), archived);
        if (!meta || (visible && !visible.has(meta.id))) {
          return {...text(`Error: session "${args.session_id}" was not found or is not accessible in this Space.`), isError: true};
        }
        const turns = loadSessionTurns(db, meta.id);

        if (mode === 'read') {
          const offset = Math.max(0, args.offset ?? 0);
          const limit = Math.min(50, Math.max(1, args.limit ?? 10));
          const slice = turns.slice(offset, offset + limit);
          const header = `[session_search read] "${meta.title}" (${meta.id}) — turns ${offset + 1}-${offset + slice.length} of ${turns.length}`;
          return text(
            slice.length ? `${header}\n\n${formatHydratedTurns(slice)}` : `${header}\n\n(No turns in this range.)`,
            {mode, sessionId: meta.id, title: meta.title, totalTurns: turns.length, returned: slice.length},
          );
        }

        if (mode === 'scroll') {
          if (!args.around_message_id?.trim()) {
            return {...text('Error: mode "scroll" requires `around_message_id` (a turn id, message id, or `row:<id>`).'), isError: true};
          }
          const target = args.around_message_id.trim();
          const index = turns.findIndex(turn => {
            if (turn.turnId === target || `row:${turn.id}` === target || String(turn.id) === target) return true;
            return extractTurnContent(turn).messageIds.includes(target);
          });
          if (index === -1) {
            return {...text(`Error: message/turn "${target}" was not found in session "${meta.id}".`), isError: true};
          }
          const radius = Math.min(20, Math.max(0, args.window ?? 3));
          const start = Math.max(0, index - radius);
          const end = Math.min(turns.length, index + radius + 1);
          const slice = turns.slice(start, end);
          const header = `[session_search scroll] "${meta.title}" (${meta.id}) around ${target} — turns ${start + 1}-${end} of ${turns.length}`;
          return text(`${header}\n\n${formatHydratedTurns(slice, turns[index]!.turnId)}`, {
            mode,
            sessionId: meta.id,
            title: meta.title,
            centerTurnId: turns[index]!.turnId,
            startIndex: start,
            endIndex: end,
            totalTurns: turns.length,
          });
        }

        // SEARCH-IN-SESSION
        const query = args.query?.trim() ?? '';
        if (!query) return {...text('Error: mode "search_in_session" requires `query`.'), isError: true};
        const limit = Math.min(50, Math.max(1, args.limit ?? 15));
        const {long, short} = searchTokens(query);
        const firstToken = [...long, ...short].map(token => token.toLowerCase())[0] ?? '';
        const matches: {turnId: string; role: string; snippet: string}[] = [];
        const seenTurns = new Set<string>();
        for (const hit of search.hits(options.accountId, query, {archived, includeActivity: true, includeTitles: false, sessionId: meta.id})) {
          if (isSearchEcho(hit.text)) continue;
          if (seenTurns.has(hit.turnId)) continue;
          seenTurns.add(hit.turnId);
          const at = Math.max(0, hit.text.toLowerCase().indexOf(firstToken));
          matches.push({turnId: hit.turnId, role: hit.role, snippet: buildSnippet(hit.text, at)});
          if (matches.length >= limit) break;
        }
        if (!matches.length) {
          return text(`[session_search search_in_session] No matches for ${JSON.stringify(query)} in "${meta.title}" (${meta.id}).`, {
            mode, sessionId: meta.id, matches: [],
          });
        }
        const lines = [
          `[session_search search_in_session] ${matches.length} match(es) for ${JSON.stringify(query)} in "${meta.title}" (${meta.id}):`,
          ...matches.map(match => `- turn ${match.turnId} (${match.role}): ${match.snippet}`),
          '',
          'Use mode="scroll" with session_id and around_message_id=<turnId> to read surrounding context.',
        ];
        return text(lines.join('\n'), {mode, sessionId: meta.id, title: meta.title, matches});
      }

      // DISCOVERY mode
      const query = args.query?.trim() ?? '';
      if (!query) return {...text('Error: DISCOVERY mode requires a non-empty `query`.'), isError: true};
      const limit = Math.min(50, Math.max(1, args.limit ?? 8));
      const {long, short} = searchTokens(query);
      const firstToken = [...long, ...short].map(token => token.toLowerCase())[0] ?? '';

      interface SessionCandidate {
        sessionId: string;
        meta: SessionMetaRow;
        isRoutine: boolean;
        updatedMs: number;
        bestTurnId: string;
        bestRole: string;
        bestSnippet: string;
        hitCount: number;
        titleMatched: boolean;
        roleBonus: number;
        newestTurnRowId: number;
      }

      const getMeta = createSessionMetaLookup(db);
      const interactiveCandidates = new Map<string, SessionCandidate>();
      const routineCandidates = new Map<string, SessionCandidate>();
      const MAX_INTERACTIVE_CANDIDATES = Math.max(limit * 8, 80);
      const MAX_ROUTINE_CANDIDATES = Math.max(limit * 4, 40);

      const acceptHit = (hit: {sessionId: string; turnRowId: number | null; turnId: string; role: string; text: string}) => {
        if (visible && !visible.has(hit.sessionId)) return;
        if (!args.include_current && options.currentSessionId && hit.sessionId === options.currentSessionId) return;
        if (hit.role !== 'title' && isSearchEcho(hit.text)) return;

        const meta = getMeta(hit.sessionId);
        if (!meta) return;
        if (meta.parentId !== null || meta.incognito !== 0 || meta.ephemeral !== 0) return;
        if (!archived && meta.archivedAt !== null) return;
        const routine = isRoutineSession(meta);
        if (!includeRoutines && routine) return;
        const updatedMs = normalizeEpochMs(meta.updatedAt || meta.createdAt);
        if (sinceMs !== null && updatedMs > 0 && updatedMs < sinceMs) return;
        if (untilMs !== null && updatedMs > 0 && updatedMs > untilMs) return;

        const bucket = routine ? routineCandidates : interactiveCandidates;
        const bucketLimit = routine ? MAX_ROUTINE_CANDIDATES : MAX_INTERACTIVE_CANDIDATES;
        const existing = bucket.get(hit.sessionId);
        if (!existing && bucket.size >= bucketLimit) return;

        const at = Math.max(0, hit.text.toLowerCase().indexOf(firstToken));
        const snippet = buildSnippet(hit.text, at);
        const roleWeight = hit.role === 'title' ? 3 : hit.role === 'user' || hit.role === 'assistant' ? 2 : 1;
        if (!existing) {
          bucket.set(hit.sessionId, {
            sessionId: hit.sessionId,
            meta,
            isRoutine: routine,
            updatedMs,
            bestTurnId: hit.turnId,
            bestRole: hit.role,
            bestSnippet: snippet,
            hitCount: 1,
            titleMatched: hit.role === 'title',
            roleBonus: roleWeight,
            newestTurnRowId: hit.turnRowId ?? 0,
          });
        } else {
          existing.hitCount++;
          if (hit.role === 'title') {
            existing.titleMatched = true;
          } else if (existing.bestRole === 'title' || roleWeight > existing.roleBonus) {
            existing.roleBonus = Math.max(existing.roleBonus, roleWeight);
            existing.bestTurnId = hit.turnId;
            existing.bestRole = hit.role;
            existing.bestSnippet = snippet;
          }
          if ((hit.turnRowId ?? 0) > existing.newestTurnRowId) existing.newestTurnRowId = hit.turnRowId ?? 0;
        }
      };

      // Pass 1: Title matches always run unconditionally so high-volume turn logs can never starve title hits.
      for (const hit of search.hits(options.accountId, query, {archived, includeActivity: false, includeTurns: false, includeTitles: true})) {
        acceptHit(hit);
      }

      // Pass 2: Turn matches stream with separate interactive/routine budgets and eager time/routine filtering so
      // routine floods or newer chats cannot starve older or interactive matches.
      let trailingAfterFull = 0;
      for (const hit of search.hits(options.accountId, query, {archived, includeActivity: true, includeTurns: true, includeTitles: false})) {
        acceptHit(hit);
        const interactiveFull = interactiveCandidates.size >= MAX_INTERACTIVE_CANDIDATES;
        const routineFull = !includeRoutines || routineCandidates.size >= MAX_ROUTINE_CANDIDATES;
        if (interactiveFull && routineFull && ++trailingAfterFull >= 200) break;
      }

      const scored: Array<SessionCandidate & {score: number}> = [];
      for (const candidate of [...interactiveCandidates.values(), ...routineCandidates.values()]) {
        const score =
          (candidate.titleMatched ? 40 : 0)
          + Math.min(candidate.hitCount, 10) * 5
          + candidate.roleBonus * 4;
        scored.push({...candidate, score});
      }

      if (!scored.length) {
        return text(`[session_search discovery] No matching chats found for ${JSON.stringify(query)}.`, {mode, query, results: []});
      }

      // Routine demotion: interactive chats ALWAYS rank above routine runs regardless of hit density.
      scored.sort((a, b) => {
        if (a.isRoutine !== b.isRoutine) return a.isRoutine ? 1 : -1;
        if (b.score !== a.score) return b.score - a.score;
        if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
        return b.newestTurnRowId - a.newestTurnRowId;
      });

      const top = scored.slice(0, limit);

      // Adaptive hydration: expand full surrounding turn window ONLY on the #1 hit.
      const primary = top[0]!;
      const primaryTurns = loadSessionTurns(db, primary.sessionId);
      const hydrateRadius = Math.min(10, Math.max(0, args.window ?? 2));
      let centerIdx = primaryTurns.findIndex(turn => turn.turnId === primary.bestTurnId || `row:${turn.id}` === primary.bestTurnId);
      if (centerIdx === -1) centerIdx = Math.max(0, primaryTurns.length - 1);
      const hStart = Math.max(0, centerIdx - hydrateRadius);
      const hEnd = Math.min(primaryTurns.length, centerIdx + hydrateRadius + 1);
      const hydratedTurns = primaryTurns.slice(hStart, hEnd).filter(turn => {
        const ts = turnTimestampMs(turn, primary.updatedMs);
        if (sinceMs !== null && ts > 0 && ts < sinceMs) return false;
        if (untilMs !== null && ts > 0 && ts > untilMs) return false;
        return true;
      });

      const sections = [
        `[session_search discovery] Found ${scored.length} matching Space chat(s) for ${JSON.stringify(query)} (showing top ${top.length}):`,
        '',
        `## Top Match (hydrated): "${primary.meta.title}" (${primary.sessionId})${primary.isRoutine ? ' [routine]' : ''}`,
        `Updated: ${formatIsoDate(primary.updatedMs)} | Matches: ${primary.hitCount} | Matched turn: ${primary.bestTurnId} (${primary.bestRole})`,
        hydratedTurns.length ? formatHydratedTurns(hydratedTurns, primary.bestTurnId) : primary.bestSnippet,
      ];

      if (top.length > 1) {
        sections.push('', '## Other Matches (compact — call mode="scroll" or "read" to inspect)');
        for (const item of top.slice(1)) {
          const tag = item.isRoutine ? ' [routine]' : '';
          sections.push(
            `- ${item.sessionId} | "${item.meta.title}"${tag} | ${formatIsoDate(item.updatedMs)} | turn ${item.bestTurnId} (${item.bestRole}, ${item.hitCount} hit(s)): ${item.bestSnippet}`,
          );
        }
      }

      return text(sections.join('\n'), {
        mode,
        query,
        totalMatches: scored.length,
        results: top.map((item, idx) => ({
          sessionId: item.sessionId,
          title: item.meta.title,
          isRoutine: item.isRoutine,
          updatedAt: item.updatedMs,
          bestTurnId: item.bestTurnId,
          bestRole: item.bestRole,
          hitCount: item.hitCount,
          hydrated: idx === 0,
        })),
      });
    },
  };
}
