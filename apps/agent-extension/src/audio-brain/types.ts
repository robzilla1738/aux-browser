// Client-side types and structured prompt builders for Aux Silent Audio Brain UI.

export type AudioBrainKind = 'meeting' | 'video' | 'podcast' | 'livestream' | 'audio';
export type AudioBrainStatus = 'recording' | 'paused' | 'distilling' | 'completed' | 'error';
export type AudioBrainSort = 'newest' | 'oldest' | 'duration_desc' | 'duration_asc' | 'title_asc';

export interface AudioBrainActionItem {
  text: string;
  owner?: string;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  due?: string;
}

export interface AudioBrainSummary {
  overview: string;
  decisions: string[];
  actionItems: AudioBrainActionItem[];
  openQuestions: string[];
  keyMoments: Array<{segmentId?: string; elapsedMs: number; mediaTimeSec?: number | null; label: string}>;
  speakers: string[];
  generatedAt: string;
  model: string;
}

export interface AudioBrainSegment {
  id: string;
  sessionId: string;
  seq: number;
  source: 'tab' | 'mic';
  speaker: string;
  text: string;
  elapsedMs: number;
  mediaTimeSec: number | null;
  mediaDurationSec: number | null;
  createdAt: number;
}

export interface AudioBrainPartial {
  sessionId: string;
  source: 'tab' | 'mic';
  speaker: string;
  text: string;
  elapsedMs: number;
  mediaTimeSec: number | null;
  updatedAt: number;
}

export interface AudioBrainBookmark {
  id: string;
  sessionId: string;
  segmentId: string | null;
  elapsedMs: number;
  mediaTimeSec: number | null;
  label: string;
  excerpt: string;
  createdAt: number;
}

export interface AudioBrainSession {
  id: string;
  accountId: number;
  spaceId: string | null;
  spaceName: string;
  tabId: number | null;
  url: string;
  host: string;
  pageTitle: string;
  title: string;
  kind: AudioBrainKind;
  meetingService: string | null;
  calendarEventUid: string | null;
  calendarSeriesId: string | null;
  calendarTitle: string | null;
  attendees: string[];
  status: AudioBrainStatus;
  micEnabled: boolean;
  autoDistillMemory: boolean;
  sttBackend: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  pinned: boolean;
  tags: string[];
  speakerLabels: {tab: string; mic: string};
  notesMarkdown: string;
  summary: AudioBrainSummary | null;
  memorySavedPath: string | null;
  memorySavedAt: number | null;
  memoryHistoryId: string | null;
  errorMessage: string | null;
  segmentCount: number;
  bookmarkCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AudioBrainSessionDetail extends AudioBrainSession {
  segments: AudioBrainSegment[];
  bookmarks: AudioBrainBookmark[];
  partials: AudioBrainPartial[];
}

export interface AudioBrainSearchHit {
  sessionId: string;
  sessionTitle: string;
  sessionKind: AudioBrainKind;
  spaceId: string | null;
  spaceName: string;
  startedAt: number;
  url: string;
  tabId: number | null;
  fieldKind: 'title' | 'summary' | 'notes' | 'segment' | 'bookmark';
  segmentId: string | null;
  speaker: string | null;
  elapsedMs: number;
  mediaTimeSec: number | null;
  snippet: string;
  score: number;
}

export interface AudioBrainJumpMatch {
  sessionId: string;
  segmentId: string;
  seq: number;
  source: 'tab' | 'mic';
  speaker: string;
  elapsedMs: number;
  mediaTimeSec: number | null;
  excerpt: string;
  contextBefore: string;
  contextAfter: string;
  score: number;
  matchKind: 'exact' | 'semantic' | 'hybrid';
}

export interface AudioBrainTabContext {
  tabId: number;
  spaceId: string | null;
  spaceName: string;
  activeSessionId: string | null;
  status: 'idle' | 'recording' | 'paused';
  micEnabled: boolean;
  meetingHint: {
    tabId: number;
    url: string;
    service?: string;
    calendarEvent?: {uid: string; seriesId?: string; title: string; startMs: number; endMs: number; attendees?: string[]};
    suggestedTitle?: string;
    kind?: AudioBrainKind;
    dismissed?: boolean;
  } | null;
  media: {hasMedia: boolean; currentTime: number | null; duration: number | null; paused: boolean; isLive: boolean; title: string} | null;
  nativeCapabilities: {speechAuthorized: string; micAuthorized: string; onDeviceSupported: boolean} | null;
}

export function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatTimestamp(mediaTimeSec: number | null | undefined, elapsedMs = 0): string {
  if (typeof mediaTimeSec === 'number' && Number.isFinite(mediaTimeSec) && mediaTimeSec >= 0) {
    return formatClock(Math.round(mediaTimeSec * 1000));
  }
  return formatClock(elapsedMs);
}

/** Formats a silent mid-call Ask Aux prompt carrying live transcript tail + Space context. */
export function buildSilentAskPrompt(question: string, detail: AudioBrainSessionDetail): string {
  const tail = detail.segments.slice(-18).map(s => `[${formatTimestamp(s.mediaTimeSec, s.elapsedMs)}] ${s.speaker}: ${s.text}`);
  if (detail.partials.length) {
    for (const p of detail.partials) {
      tail.push(`[${formatTimestamp(p.mediaTimeSec, p.elapsedMs)} · live] ${p.speaker}: ${p.text}`);
    }
  }
  const lines = [
    question.trim(),
    '',
    `[Audio Brain context — recording "${detail.title}" (session_id: ${detail.id}, status: ${detail.status}${detail.spaceName ? `, Space: ${detail.spaceName}` : ''})]`,
    detail.attendees.length ? `Attendees: ${detail.attendees.join(', ')}` : '',
    detail.notesMarkdown.trim() ? `My notes:\n${detail.notesMarkdown.trim().slice(0, 1200)}` : '',
    tail.length ? `Recent transcript:\n${tail.join('\n')}` : '',
    'Use `audio_brain_transcript`, `audio_brain_search`, `audio_brain_jump`, `memory_search`, and connected tools if you need earlier context.',
  ].filter(Boolean);
  return lines.join('\n');
}

/** Builds a ready-to-execute prompt for 1-click "Create Linear issues" in the recording's Space. */
export function buildLinearIssuesPrompt(detail: AudioBrainSessionDetail, singleItem?: AudioBrainActionItem): string {
  const items = singleItem ? [singleItem] : (detail.summary?.actionItems ?? []);
  const itemLines = items.length
    ? items.map((item, idx) => `${idx + 1}. ${item.text}${item.owner ? ` (Owner: ${item.owner})` : ''}${item.priority ? ` [Priority: ${item.priority}]` : ''}${item.due ? ` [Due: ${item.due}]` : ''}`)
    : ['(Extract concrete engineering/product action items from the recording transcript and notes.)'];
  return [
    singleItem
      ? `Create a Linear issue for this action item from "${detail.title}":`
      : `Create Linear issues for the action items from "${detail.title}":`,
    '',
    ...itemLines,
    '',
    detail.summary?.decisions.length ? `Key decisions for context:\n${detail.summary.decisions.map(d => `- ${d}`).join('\n')}` : '',
    `Recording ID: ${detail.id}${detail.spaceName ? ` · Space: ${detail.spaceName}` : ''}`,
    'Use my connected Linear integration/MCP or open Linear tab in this Space. Check existing issues first to avoid duplicates, and confirm before publishing if anything is ambiguous.',
  ].filter(Boolean).join('\n');
}

/** Builds a ready-to-send prompt for 1-click "Draft follow-up" in the recording's Space. */
export function buildFollowUpPrompt(detail: AudioBrainSessionDetail): string {
  const decisions = detail.summary?.decisions ?? [];
  const actions = detail.summary?.actionItems ?? [];
  const questions = detail.summary?.openQuestions ?? [];
  return [
    `Draft a concise, ready-to-send follow-up message summarizing "${detail.title}".`,
    '',
    detail.attendees.length ? `Recipients / Attendees: ${detail.attendees.join(', ')}` : '',
    detail.summary?.overview ? `Overview: ${detail.summary.overview}` : '',
    decisions.length ? `Decisions:\n${decisions.map(d => `- ${d}`).join('\n')}` : '',
    actions.length ? `Action items:\n${actions.map(i => `- ${i.text}${i.owner ? ` (@${i.owner})` : ''}${i.due ? ` — due ${i.due}` : ''}`).join('\n')}` : '',
    questions.length ? `Open questions:\n${questions.map(q => `- ${q}`).join('\n')}` : '',
    detail.notesMarkdown.trim() ? `My personal notes:\n${detail.notesMarkdown.trim().slice(0, 1500)}` : '',
    `Recording ID: ${detail.id} (use audio_brain_transcript if you need exact quotes). Keep it crisp, warm, and scannable.`,
  ].filter(Boolean).join('\n');
}
