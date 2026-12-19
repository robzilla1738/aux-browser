// Agent tools for Silent Audio Brain: `audio_brain_transcript`, `audio_brain_search`, `audio_brain_jump`.
// Available in both native API chats and coding CLI turns (Claude Code, Codex, Muse) over Aux's MCP bridge.
import {Type} from 'typebox';
import {text, type Tool, type ToolResult} from '../tools/common.ts';
import type {LocalEmbedder} from './search.ts';
import {semanticJumpSearch} from './search.ts';
import type {AudioBrainStore} from './store.ts';
import {formatClockMs, formatMediaSeconds, type AudioBrainKind} from './types.ts';

export const AUDIO_BRAIN_TOOL_NAMES = [
  'audio_brain_transcript',
  'audio_brain_search',
  'audio_brain_jump',
] as const;

export interface AudioBrainToolDeps {
  accountId: number;
  spaceId?: string | null;
  includeLegacy?: boolean;
  store: AudioBrainStore;
  embedder?: LocalEmbedder | null;
  seekTab?: (tabId: number, seconds: number, play?: boolean) => Promise<{ok: boolean; currentTime?: number; error?: string}>;
}

const TranscriptParams = Type.Object({
  session_id: Type.Optional(Type.String({description: 'Recording ID. Omit to read the active live call/video or most recent recording in this Space.'})),
  last_seconds: Type.Optional(Type.Number({minimum: 5, maximum: 7200, description: 'Return only segments from the last N seconds (ideal for "what did she just say?").'})),
  speaker: Type.Optional(Type.String({description: 'Filter segments by speaker label (e.g. "You", "Call", or a custom name).'})),
  offset: Type.Optional(Type.Integer({minimum: 0, description: 'Zero-based segment offset for pagination.'})),
  limit: Type.Optional(Type.Integer({minimum: 1, maximum: 200, description: 'Maximum segments to return (default 80).'})),
  include_notes: Type.Optional(Type.Boolean({description: 'Include personal scratchpad notes and key moments (default true).'})),
  include_summary: Type.Optional(Type.Boolean({description: 'Include structured summary if available (default true).'})),
});

const SearchParams = Type.Object({
  query: Type.String({minLength: 1, description: 'Keywords or natural-language phrase to search across the current recording or Recordings Library.'}),
  session_id: Type.Optional(Type.String({description: 'Limit search to a specific recording ID. Omit to search across recordings in this Space/Library.'})),
  space_only: Type.Optional(Type.Boolean({description: 'Search recordings in this chat’s Space.'})),
  kind: Type.Optional(Type.Union([
    Type.Literal('all'),
    Type.Literal('meeting'),
    Type.Literal('videos_all'),
    Type.Literal('video'),
    Type.Literal('podcast'),
    Type.Literal('livestream'),
    Type.Literal('audio'),
  ])),
  limit: Type.Optional(Type.Integer({minimum: 1, maximum: 50, description: 'Maximum matches to return (default 12).'})),
});

const JumpParams = Type.Object({
  query: Type.Optional(Type.String({description: 'Natural-language description of the moment to jump to (e.g. "where they explain WAL locking").'})),
  seconds: Type.Optional(Type.Number({minimum: 0, description: 'Exact media timestamp in seconds to jump to directly.'})),
  segment_id: Type.Optional(Type.String({description: 'Specific transcript segment ID to jump to.'})),
  session_id: Type.Optional(Type.String({description: 'Recording ID. Omit to use the active live recording or most recent recording.'})),
  play: Type.Optional(Type.Boolean({description: 'Ensure media plays after seeking (default true).'})),
});

export function createAudioBrainTools(deps: AudioBrainToolDeps): Tool<any>[] {
  const resolveTargetSession = (sessionId?: string) => {
    if (sessionId) {
      const session = deps.store.getSession(deps.accountId, sessionId);
      if (!session || (deps.spaceId && session.spaceId !== deps.spaceId && !(deps.includeLegacy && !session.spaceId))) return null;
      return deps.store.getSessionDetail(deps.accountId, sessionId);
    }
    const best = deps.store.findBestSessionForSpace(deps.accountId, deps.spaceId, deps.includeLegacy);
    return best ? deps.store.getSessionDetail(deps.accountId, best.id) : null;
  };

  const transcriptTool: Tool = {
    name: 'audio_brain_transcript',
    label: 'Read Audio Brain transcript',
    description: 'Read live or saved on-device meeting/video transcript segments, personal notes, key moments, and summary from Silent Audio Brain. Omit session_id to inspect the active call or most recent recording in this Space.',
    parameters: TranscriptParams,
    async execute(_id, rawArgs): Promise<ToolResult> {
      const args = rawArgs as {
        session_id?: string;
        last_seconds?: number;
        speaker?: string;
        offset?: number;
        limit?: number;
        include_notes?: boolean;
        include_summary?: boolean;
      };
      const detail = resolveTargetSession(args.session_id);
      if (!detail) {
        return text('No Audio Brain recording is active or saved yet in this account.', {found: false});
      }

      let segments = detail.segments;
      if (args.speaker?.trim()) {
        const needle = args.speaker.trim().toLowerCase();
        segments = segments.filter(s => s.speaker.toLowerCase().includes(needle));
      }
      if (typeof args.last_seconds === 'number' && Number.isFinite(args.last_seconds) && segments.length) {
        const latestMs = Math.max(detail.durationMs, segments.at(-1)!.elapsedMs);
        const floorMs = Math.max(0, latestMs - args.last_seconds * 1000);
        segments = segments.filter(s => s.elapsedMs >= floorMs);
      }

      const offset = Math.max(0, args.offset ?? 0);
      const limit = Math.min(200, Math.max(1, args.limit ?? 80));
      const slice = segments.slice(offset, offset + limit);

      const lines: string[] = [
        `Recording: "${detail.title}" (id: ${detail.id})`,
        `Status: ${detail.status} · Kind: ${detail.kind} · Duration: ${formatClockMs(detail.durationMs)}${detail.spaceName ? ` · Space: ${detail.spaceName}` : ''}`,
      ];
      if (detail.attendees.length) lines.push(`Attendees: ${detail.attendees.join(', ')}`);
      if (detail.url) lines.push(`URL: ${detail.url}`);

      if (args.include_summary !== false && detail.summary) {
        lines.push('', `Summary: ${detail.summary.overview}`);
        if (detail.summary.decisions.length) {
          lines.push('Decisions:', ...detail.summary.decisions.map(d => `- ${d}`));
        }
        if (detail.summary.actionItems.length) {
          lines.push('Action items:', ...detail.summary.actionItems.map(i => `- ${i.text}${i.owner ? ` (@${i.owner})` : ''}`));
        }
      }
      if (args.include_notes !== false && detail.notesMarkdown.trim()) {
        lines.push('', 'User notes:', detail.notesMarkdown.trim());
      }
      if (args.include_notes !== false && detail.bookmarks.length) {
        lines.push('', 'Key moments:', ...detail.bookmarks.map(m => `- [${formatMediaSeconds(m.mediaTimeSec, m.elapsedMs)}] ${m.label}${m.excerpt ? ` — ${m.excerpt}` : ''}`));
      }

      lines.push('', `Transcript segments (${slice.length} of ${segments.length}):`);
      for (const seg of slice) {
        const stamp = formatMediaSeconds(seg.mediaTimeSec, seg.elapsedMs);
        lines.push(`[${stamp}] ${seg.speaker}: ${seg.text}`);
      }
      if (detail.partials.length) {
        for (const p of detail.partials) {
          lines.push(`[${formatMediaSeconds(p.mediaTimeSec, p.elapsedMs)} · live] ${p.speaker}: ${p.text}`);
        }
      }
      if (!slice.length && !detail.partials.length) {
        lines.push('(No transcript segments yet.)');
      }

      return text(lines.join('\n'), {
        found: true,
        sessionId: detail.id,
        title: detail.title,
        status: detail.status,
        totalSegments: segments.length,
        returnedSegments: slice.length,
      });
    },
  };

  const searchTool: Tool = {
    name: 'audio_brain_search',
    label: 'Search Audio Brain recordings',
    description: 'Search live or saved Audio Brain transcripts, summaries, notes, and key moments using local FTS5 and on-device semantic matching.',
    parameters: SearchParams,
    async execute(_id, rawArgs): Promise<ToolResult> {
      const args = rawArgs as {
        query: string;
        session_id?: string;
        space_only?: boolean;
        kind?: AudioBrainKind | 'videos_all' | 'all';
        limit?: number;
      };
      const limit = Math.min(50, Math.max(1, args.limit ?? 12));

      // When scoped to one session, run hybrid semantic + lexical search for richer timestamp hits.
      if (args.session_id) {
        if (!resolveTargetSession(args.session_id)) return text('Recording not found in this Space.');
        const {matches, usedSemantic} = await semanticJumpSearch({
          accountId: deps.accountId,
          sessionId: args.session_id,
          query: args.query,
          limit,
          store: deps.store,
          embedder: deps.embedder ?? null,
        });
        if (!matches.length) {
          return text(`No matches for ${JSON.stringify(args.query)} in recording ${args.session_id}.`, {count: 0, usedSemantic});
        }
        const lines = [
          `Found ${matches.length} moment(s) for ${JSON.stringify(args.query)} (${usedSemantic ? 'semantic+lexical' : 'lexical'}):`,
          ...matches.map(m => `- [${formatMediaSeconds(m.mediaTimeSec, m.elapsedMs)}] ${m.speaker}: ${m.excerpt} (segment_id: ${m.segmentId}, score: ${m.score})`),
        ];
        return text(lines.join('\n'), {count: matches.length, matches, usedSemantic});
      }

      const hits = deps.store.searchLibrary(deps.accountId, args.query, {
        ...(deps.spaceId ? {spaceId: deps.spaceId, includeLegacy: deps.includeLegacy === true} : {}),
        ...(args.kind ? {kind: args.kind} : {}),
        limit,
      });
      if (!hits.length) {
        return text(`No Audio Brain recordings matched ${JSON.stringify(args.query)}.`, {count: 0});
      }
      const lines = [
        `Found ${hits.length} match(es) across Audio Brain recordings for ${JSON.stringify(args.query)}:`,
        ...hits.map(hit => {
          const stamp = formatMediaSeconds(hit.mediaTimeSec, hit.elapsedMs);
          return `- "${hit.sessionTitle}" (${hit.sessionId}) [${stamp} · ${hit.fieldKind}${hit.speaker ? ` · ${hit.speaker}` : ''}]: ${hit.snippet}`;
        }),
      ];
      return text(lines.join('\n'), {count: hits.length, hits});
    },
  };

  const jumpTool: Tool = {
    name: 'audio_brain_jump',
    label: 'Jump video to Audio Brain timestamp',
    description: 'Find the exact moment in a video, Loom, podcast, or recording by natural-language query or seconds, and seek the tab’s <video>/<audio> player directly to that timestamp.',
    parameters: JumpParams,
    async execute(_id, rawArgs): Promise<ToolResult> {
      const args = rawArgs as {
        query?: string;
        seconds?: number;
        segment_id?: string;
        session_id?: string;
        play?: boolean;
      };
      const detail = resolveTargetSession(args.session_id);
      if (!detail) {
        return text('No Audio Brain recording found to jump in.', {ok: false});
      }

      let targetSec: number | null = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? Math.max(0, args.seconds) : null;
      let matchedExcerpt = '';
      let matchedSpeaker = '';
      let matchedSegmentId: string | null = null;
      let matchKind = 'direct';

      if (targetSec === null && args.segment_id) {
        const seg = detail.segments.find(s => s.id === args.segment_id);
        if (!seg) {
          return text(`Segment ${args.segment_id} was not found in "${detail.title}".`, {ok: false});
        }
        targetSec = seg.mediaTimeSec ?? seg.elapsedMs / 1000;
        matchedExcerpt = seg.text;
        matchedSpeaker = seg.speaker;
        matchedSegmentId = seg.id;
        matchKind = 'segment';
      } else if (targetSec === null && args.query?.trim()) {
        const {matches, usedSemantic} = await semanticJumpSearch({
          accountId: deps.accountId,
          sessionId: detail.id,
          query: args.query,
          limit: 3,
          store: deps.store,
          embedder: deps.embedder ?? null,
        });
        const best = matches[0];
        if (!best) {
          return text(`Could not find a moment matching ${JSON.stringify(args.query)} in "${detail.title}".`, {ok: false, usedSemantic});
        }
        targetSec = best.mediaTimeSec ?? best.elapsedMs / 1000;
        matchedExcerpt = best.excerpt;
        matchedSpeaker = best.speaker;
        matchedSegmentId = best.segmentId;
        matchKind = best.matchKind;
      }

      if (targetSec === null) {
        return text('Provide either `query`, `seconds`, or `segment_id` to jump to a timestamp.', {ok: false});
      }

      const stamp = formatMediaSeconds(targetSec);
      let seekResult: {ok: boolean; currentTime?: number; error?: string} = {ok: false, error: 'Tab is not currently open for live seeking.'};
      if (detail.tabId !== null && deps.seekTab) {
        seekResult = await deps.seekTab(detail.tabId, targetSec, args.play !== false).catch(err => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }

      const summaryLine = seekResult.ok
        ? `Jumped "${detail.title}" to ${stamp} (${Math.round(targetSec)}s).`
        : `Found moment at ${stamp} (${Math.round(targetSec)}s) in "${detail.title}", but could not seek live tab: ${seekResult.error ?? 'unavailable'}.`;
      const body = [
        summaryLine,
        matchedExcerpt ? `${matchedSpeaker ? `${matchedSpeaker}: ` : ''}"${matchedExcerpt}"` : '',
      ].filter(Boolean).join('\n');

      return text(body, {
        ok: seekResult.ok,
        sessionId: detail.id,
        segmentId: matchedSegmentId,
        seconds: targetSec,
        timestamp: stamp,
        matchKind,
        seekError: seekResult.ok ? undefined : seekResult.error,
      });
    },
  };

  return [transcriptTool, searchTool, jumpTool];
}
