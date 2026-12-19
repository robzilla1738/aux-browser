// Shared types for Aux Silent Audio Brain (Zero-Bot On-Device Meeting & Video Brain).

export type AudioBrainKind = 'meeting' | 'video' | 'podcast' | 'livestream' | 'audio';

export type AudioBrainMeetingService =
  | 'google-meet'
  | 'teams'
  | 'zoom'
  | 'slack-huddle'
  | 'webex'
  | 'other';

export type AudioBrainStatus = 'recording' | 'paused' | 'distilling' | 'completed' | 'error';

export type AudioBrainSource = 'tab' | 'mic';

export type AudioBrainSttBackend = 'apple-on-device' | 'whisper-local' | 'custom-api';

export type AudioBrainSort =
  | 'newest'
  | 'oldest'
  | 'duration_desc'
  | 'duration_asc'
  | 'title_asc'
  | 'space';

export interface AudioBrainSpeakerLabels {
  tab: string;
  mic: string;
  custom?: Record<string, string>;
}

export interface AudioBrainActionItem {
  text: string;
  owner?: string;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  due?: string;
}

export interface AudioBrainKeyMomentSummary {
  segmentId?: string;
  elapsedMs: number;
  mediaTimeSec?: number | null;
  label: string;
}

export interface AudioBrainSummary {
  overview: string;
  decisions: string[];
  actionItems: AudioBrainActionItem[];
  openQuestions: string[];
  keyMoments: AudioBrainKeyMomentSummary[];
  speakers: string[];
  generatedAt: string;
  model: string;
}

export interface AudioBrainSegment {
  id: string;
  sessionId: string;
  seq: number;
  source: AudioBrainSource;
  speaker: string;
  text: string;
  elapsedMs: number;
  mediaTimeSec: number | null;
  mediaDurationSec: number | null;
  createdAt: number;
}

export interface AudioBrainPartialSegment {
  sessionId: string;
  source: AudioBrainSource;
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
  meetingService: AudioBrainMeetingService | null;
  calendarEventUid: string | null;
  calendarSeriesId: string | null;
  calendarTitle: string | null;
  attendees: string[];
  status: AudioBrainStatus;
  micEnabled: boolean;
  autoDistillMemory: boolean;
  sttBackend: AudioBrainSttBackend;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  pinned: boolean;
  tags: string[];
  speakerLabels: AudioBrainSpeakerLabels;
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
  partials: AudioBrainPartialSegment[];
}

export interface AudioBrainListFilter {
  includeLegacy?: boolean;
  sort?: AudioBrainSort;
  pinFirst?: boolean;
  spaceId?: string | null;
  kind?: AudioBrainKind | 'videos_all' | 'all';
  pinnedOnly?: boolean;
  tag?: string;
  seriesId?: string;
  query?: string;
  limit?: number;
  offset?: number;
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
  source: AudioBrainSource;
  speaker: string;
  elapsedMs: number;
  mediaTimeSec: number | null;
  excerpt: string;
  contextBefore: string;
  contextAfter: string;
  score: number;
  matchKind: 'exact' | 'semantic' | 'hybrid';
}

export interface AudioBrainSegmentEmbedding {
  segmentId: string;
  vectorSq8: string;
  scale: number;
  textHash: string;
}

export const DEFAULT_SPEAKER_LABELS: AudioBrainSpeakerLabels = {
  tab: 'Call',
  mic: 'You',
};

export function formatClockMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatMediaSeconds(seconds: number | null | undefined, fallbackElapsedMs = 0): string {
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
    return formatClockMs(Math.round(seconds * 1000));
  }
  return formatClockMs(fallbackElapsedMs);
}
