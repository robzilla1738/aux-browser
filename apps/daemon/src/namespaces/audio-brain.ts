// The `audioBrain` namespace: Zero-Bot On-Device Meeting & Video Brain (Silent Audio Brain).
// Manages live & saved local recordings, real-time streaming transcripts, Granola-style notes,
// key moments, sorting/filtering/cross-recording FTS5 search, CoreML semantic jump-to-timestamp,
// Space Memory auto-distillation, and clean Markdown export.
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {exportFilename, formatSummaryMarkdown, formatTimestampUrl, formatTranscriptMarkdown} from '../audio-brain/export.ts';
import {audioBrainService} from '../audio-brain/service.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

const kindSchema = z.enum(['meeting', 'video', 'podcast', 'livestream', 'audio']);
const filterKindSchema = z.enum(['all', 'meeting', 'videos_all', 'video', 'podcast', 'livestream', 'audio']);
const serviceSchema = z.enum(['google-meet', 'teams', 'zoom', 'slack-huddle', 'webex', 'other']);
const sortSchema = z.enum(['newest', 'oldest', 'duration_desc', 'duration_asc', 'title_asc', 'space']);
const sourceSchema = z.enum(['tab', 'mic']);
const sttBackendSchema = z.enum(['apple-on-device', 'whisper-local', 'custom-api']);

const startSessionInput = z.object({
  spaceId: z.string().min(1).max(128).nullable().optional(),
  spaceName: z.string().max(128).optional(),
  tabId: z.number().int().nullable().optional(),
  url: z.string().max(4096),
  pageTitle: z.string().max(512).optional(),
  title: z.string().max(512).optional(),
  kind: kindSchema.optional(),
  meetingService: serviceSchema.nullable().optional(),
  calendarEventUid: z.string().max(256).nullable().optional(),
  calendarSeriesId: z.string().max(256).nullable().optional(),
  calendarTitle: z.string().max(512).nullable().optional(),
  attendees: z.array(z.string().max(200)).max(50).optional(),
  micEnabled: z.boolean().optional(),
  autoDistillMemory: z.boolean().optional(),
  sttBackend: sttBackendSchema.optional(),
  startedAt: z.number().int().nonnegative().optional(),
});

const appendSegmentInput = z.object({
  sessionId: z.string().min(1).max(128),
  source: sourceSchema,
  text: z.string().max(16_000),
  elapsedMs: z.number().nonnegative(),
  mediaTimeSec: z.number().nonnegative().nullable().optional(),
  mediaDurationSec: z.number().nonnegative().nullable().optional(),
  speaker: z.string().max(128).optional(),
});

const updatePartialInput = z.object({
  sessionId: z.string().min(1).max(128),
  source: sourceSchema,
  text: z.string().max(16_000),
  elapsedMs: z.number().nonnegative(),
  mediaTimeSec: z.number().nonnegative().nullable().optional(),
});

const sessionIdInput = z.object({
  sessionId: z.string().min(1).max(128),
});

const stopSessionInput = z.object({
  sessionId: z.string().min(1).max(128),
  durationMs: z.number().nonnegative().optional(),
  reason: z.enum(['user', 'tab-closed', 'navigated', 'error']).optional(),
  errorMessage: z.string().max(1000).nullable().optional(),
  distill: z.boolean().optional(),
});

const updateSessionInput = z.object({
  sessionId: z.string().min(1).max(128),
  title: z.string().min(1).max(512).optional(),
  pinned: z.boolean().optional(),
  tags: z.array(z.string().max(48)).max(24).optional(),
  notesMarkdown: z.string().max(200_000).optional(),
  speakerLabels: z.object({
    tab: z.string().min(1).max(80).optional(),
    mic: z.string().min(1).max(80).optional(),
  }).strict().optional(),
  autoDistillMemory: z.boolean().optional(),
  micEnabled: z.boolean().optional(),
  spaceId: z.string().min(1).max(128).nullable().optional(),
  spaceName: z.string().max(128).optional(),
  pageTitle: z.string().max(512).optional(),
});

const listInput = z.object({
  sort: sortSchema.optional(),
  pinFirst: z.boolean().optional(),
  spaceId: z.string().min(1).max(128).nullable().optional(),
  kind: filterKindSchema.optional(),
  pinnedOnly: z.boolean().optional(),
  tag: z.string().min(1).max(64).optional(),
  seriesId: z.string().min(1).max(256).optional(),
  query: z.string().max(512).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
});

const searchInput = z.object({
  query: z.string().min(1).max(512),
  sessionId: z.string().min(1).max(128).optional(),
  spaceId: z.string().min(1).max(128).nullable().optional(),
  kind: filterKindSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const semanticJumpInput = z.object({
  sessionId: z.string().min(1).max(128),
  query: z.string().min(1).max(512),
  seek: z.boolean().optional(),
  play: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const seekInput = z.object({
  sessionId: z.string().min(1).max(128),
  seconds: z.number().nonnegative(),
  play: z.boolean().optional(),
});

const addBookmarkInput = z.object({
  sessionId: z.string().min(1).max(128),
  segmentId: z.string().min(1).max(128).nullable().optional(),
  elapsedMs: z.number().nonnegative(),
  mediaTimeSec: z.number().nonnegative().nullable().optional(),
  label: z.string().max(160).optional(),
  excerpt: z.string().max(500).optional(),
});

const removeBookmarkInput = z.object({
  sessionId: z.string().min(1).max(128),
  bookmarkId: z.string().min(1).max(128),
});

const distillInput = z.object({
  sessionId: z.string().min(1).max(128),
  saveToMemory: z.boolean().optional(),
});

const exportInput = z.object({
  sessionId: z.string().min(1).max(128),
  mode: z.enum(['summary', 'transcript', 'full']).optional(),
});

const tagsInput = z.object({
  spaceId: z.string().min(1).max(128).nullable().optional(),
});

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const svc = audioBrainService(daemon, bindings);
  const scoped = core.accountProcedure.use(async ({ctx, getRawInput, next}) => {
    if (ctx.chatSpace) {
      const {sessionId} = await getRawInput() as {sessionId?: string};
      if (sessionId) {
        const session = svc.store.getSession(ctx.accountId, sessionId);
        if (!session || (session.spaceId ?? ctx.chatSpace.homeSpaceId) !== ctx.chatSpace.spaceId) {
          throw new DaemonError('NOT_FOUND', 'Audio Brain recording not found.');
        }
      }
    }
    return next();
  });

  return {
    list: scoped.input(listInput).query(({ctx, input}) => {
      return svc.store.listSessions(ctx.accountId, {
        ...(input.sort !== undefined ? {sort: input.sort} : {}),
        ...(input.pinFirst !== undefined ? {pinFirst: input.pinFirst} : {}),
        ...(ctx.chatSpace ? {spaceId: ctx.chatSpace.spaceId, includeLegacy: ctx.chatSpace.spaceId === ctx.chatSpace.homeSpaceId} : input.spaceId !== undefined ? {spaceId: input.spaceId} : {}),
        ...(input.kind !== undefined ? {kind: input.kind} : {}),
        ...(input.pinnedOnly !== undefined ? {pinnedOnly: input.pinnedOnly} : {}),
        ...(input.tag !== undefined ? {tag: input.tag} : {}),
        ...(input.seriesId !== undefined ? {seriesId: input.seriesId} : {}),
        ...(input.query !== undefined ? {query: input.query} : {}),
        ...(input.limit !== undefined ? {limit: input.limit} : {}),
        ...(input.offset !== undefined ? {offset: input.offset} : {}),
      });
    }),

    get: scoped.input(sessionIdInput).query(({ctx, input}) => {
      const detail = svc.store.getSessionDetail(ctx.accountId, input.sessionId);
      if (!detail) throw new DaemonError('NOT_FOUND', 'Audio Brain recording not found.');
      return detail;
    }),

    active: scoped.query(({ctx}) => {
      const {chatSpace} = ctx;
      const sessions = svc.store.getActiveSessions(ctx.accountId);
      return {sessions: chatSpace ? sessions.filter(session => (session.spaceId ?? chatSpace.homeSpaceId) === chatSpace.spaceId) : sessions};
    }),

    tags: scoped.input(tagsInput).query(({ctx, input}) => {
      return svc.store.listTagsAndSeries(ctx.accountId, ctx.chatSpace?.spaceId ?? input.spaceId, !!ctx.chatSpace && ctx.chatSpace.spaceId === ctx.chatSpace.homeSpaceId);
    }),

    sttBackends: core.publicProcedure.query(() => {
      return svc.sttBackends();
    }),

    search: scoped.input(searchInput).query(({ctx, input}) => {
      const hits = svc.store.searchLibrary(ctx.accountId, input.query, {
        ...(input.sessionId !== undefined ? {sessionId: input.sessionId} : {}),
        ...(ctx.chatSpace ? {spaceId: ctx.chatSpace.spaceId, includeLegacy: ctx.chatSpace.spaceId === ctx.chatSpace.homeSpaceId} : input.spaceId !== undefined ? {spaceId: input.spaceId} : {}),
        ...(input.kind !== undefined ? {kind: input.kind} : {}),
        ...(input.limit !== undefined ? {limit: input.limit} : {}),
      });
      return {hits};
    }),

    semanticJump: scoped.input(semanticJumpInput).mutation(async ({ctx, input}) => {
      return svc.semanticJump(ctx.accountId, input.sessionId, input.query, {
        ...(input.seek !== undefined ? {seek: input.seek} : {}),
        ...(input.play !== undefined ? {play: input.play} : {}),
        ...(input.limit !== undefined ? {limit: input.limit} : {}),
      });
    }),

    seek: scoped.input(seekInput).mutation(async ({ctx, input}) => {
      const session = svc.store.getSession(ctx.accountId, input.sessionId);
      if (!session) throw new DaemonError('NOT_FOUND', 'Audio Brain recording not found.');
      const timestampUrl = formatTimestampUrl(session.url, input.seconds);
      if (session.tabId === null) {
        return {ok: false, timestampUrl, error: 'Original tab is closed.'};
      }
      const res = await svc.seekTab(ctx.accountId, session.tabId, input.seconds, input.play !== false);
      return {...res, timestampUrl};
    }),

    startSession: scoped.input(startSessionInput).mutation(({ctx, input}) => {
      const session = svc.store.createSession({
        accountId: ctx.accountId,
        url: input.url,
        ...(ctx.chatSpace ? {spaceId: ctx.chatSpace.spaceId} : input.spaceId !== undefined ? {spaceId: input.spaceId} : {}),
        ...(input.spaceName !== undefined ? {spaceName: input.spaceName} : {}),
        ...(input.tabId !== undefined ? {tabId: input.tabId} : {}),
        ...(input.pageTitle !== undefined ? {pageTitle: input.pageTitle} : {}),
        ...(input.title !== undefined ? {title: input.title} : {}),
        ...(input.kind !== undefined ? {kind: input.kind} : {}),
        ...(input.meetingService !== undefined ? {meetingService: input.meetingService} : {}),
        ...(input.calendarEventUid !== undefined ? {calendarEventUid: input.calendarEventUid} : {}),
        ...(input.calendarSeriesId !== undefined ? {calendarSeriesId: input.calendarSeriesId} : {}),
        ...(input.calendarTitle !== undefined ? {calendarTitle: input.calendarTitle} : {}),
        ...(input.attendees !== undefined ? {attendees: input.attendees} : {}),
        ...(input.micEnabled !== undefined ? {micEnabled: input.micEnabled} : {}),
        ...(input.autoDistillMemory !== undefined ? {autoDistillMemory: input.autoDistillMemory} : {}),
        ...(input.sttBackend !== undefined ? {sttBackend: input.sttBackend} : {}),
        ...(input.startedAt !== undefined ? {startedAt: input.startedAt} : {}),
      });
      svc.emitUpdate(ctx.accountId, session.id, 'started', {tabId: session.tabId});
      return {session};
    }),

    appendSegment: scoped.input(appendSegmentInput).mutation(({ctx, input}) => {
      try {
        const result = svc.store.appendSegment(ctx.accountId, {
          sessionId: input.sessionId,
          source: input.source,
          text: input.text,
          elapsedMs: input.elapsedMs,
          ...(input.mediaTimeSec !== undefined ? {mediaTimeSec: input.mediaTimeSec} : {}),
          ...(input.mediaDurationSec !== undefined ? {mediaDurationSec: input.mediaDurationSec} : {}),
          ...(input.speaker !== undefined ? {speaker: input.speaker} : {}),
        });
        if (result.segment) {
          svc.emitUpdate(ctx.accountId, input.sessionId, 'segment', {segment: result.segment});
        }
        return result;
      } catch (error) {
        throw new DaemonError('NOT_FOUND', error instanceof Error ? error.message : String(error));
      }
    }),

    updatePartial: scoped.input(updatePartialInput).mutation(({ctx, input}) => {
      const partial = svc.store.updatePartial(
        ctx.accountId,
        input.sessionId,
        input.source,
        input.text,
        input.elapsedMs,
        input.mediaTimeSec ?? null,
      );
      svc.emitUpdate(ctx.accountId, input.sessionId, 'partial', {partial});
      return {partial};
    }),

    pauseSession: scoped.input(sessionIdInput).mutation(({ctx, input}) => {
      try {
        const session = svc.store.setStatus(ctx.accountId, input.sessionId, 'paused');
        svc.emitUpdate(ctx.accountId, session.id, 'paused');
        return {session};
      } catch (error) {
        throw new DaemonError('NOT_FOUND', error instanceof Error ? error.message : String(error));
      }
    }),

    resumeSession: scoped.input(sessionIdInput).mutation(({ctx, input}) => {
      try {
        const session = svc.store.setStatus(ctx.accountId, input.sessionId, 'recording');
        svc.emitUpdate(ctx.accountId, session.id, 'resumed');
        return {session};
      } catch (error) {
        throw new DaemonError('NOT_FOUND', error instanceof Error ? error.message : String(error));
      }
    }),

    stopSession: scoped.input(stopSessionInput).mutation(async ({ctx, input}) => {
      let session;
      try {
        const nextStatus = input.reason === 'error' ? 'error' : 'completed';
        session = svc.store.setStatus(ctx.accountId, input.sessionId, nextStatus, {
          endedAt: Date.now(),
          ...(input.durationMs !== undefined ? {durationMs: input.durationMs} : {}),
          ...(input.errorMessage !== undefined ? {errorMessage: input.errorMessage} : {}),
        });
      } catch (error) {
        throw new DaemonError('NOT_FOUND', error instanceof Error ? error.message : String(error));
      }
      svc.emitUpdate(ctx.accountId, session.id, 'stopped', {reason: input.reason ?? 'user'});

      const detail = svc.store.getSessionDetail(ctx.accountId, session.id);
      const hasContent = Boolean(detail && (detail.segments.length > 0 || detail.notesMarkdown.trim().length > 0));
      const shouldDistill = input.distill !== false && input.reason !== 'error' && hasContent;
      if (shouldDistill) {
        void svc.distill(ctx.accountId, session.id).catch(err => {
          daemon.logger.warn('[AudioBrain] Post-call distillation failed', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      return {session, distilling: shouldDistill};
    }),

    updateSession: scoped.input(updateSessionInput).mutation(({ctx, input}) => {
      try {
        const {sessionId, ...patch} = input;
        const session = svc.store.updateSession(ctx.accountId, sessionId, {
          ...(patch.title !== undefined ? {title: patch.title} : {}),
          ...(patch.pinned !== undefined ? {pinned: patch.pinned} : {}),
          ...(patch.tags !== undefined ? {tags: patch.tags} : {}),
          ...(patch.notesMarkdown !== undefined ? {notesMarkdown: patch.notesMarkdown} : {}),
          ...(patch.speakerLabels !== undefined ? {
            speakerLabels: {
              ...(patch.speakerLabels.tab !== undefined ? {tab: patch.speakerLabels.tab} : {}),
              ...(patch.speakerLabels.mic !== undefined ? {mic: patch.speakerLabels.mic} : {}),
            },
          } : {}),
          ...(patch.autoDistillMemory !== undefined ? {autoDistillMemory: patch.autoDistillMemory} : {}),
          ...(patch.micEnabled !== undefined ? {micEnabled: patch.micEnabled} : {}),
          ...(!ctx.chatSpace && patch.spaceId !== undefined ? {spaceId: patch.spaceId} : {}),
          ...(patch.spaceName !== undefined ? {spaceName: patch.spaceName} : {}),
          ...(patch.pageTitle !== undefined ? {pageTitle: patch.pageTitle} : {}),
        });
        svc.emitUpdate(ctx.accountId, session.id, 'updated');
        return {session};
      } catch (error) {
        throw new DaemonError('NOT_FOUND', error instanceof Error ? error.message : String(error));
      }
    }),

    addBookmark: scoped.input(addBookmarkInput).mutation(({ctx, input}) => {
      try {
        const bookmark = svc.store.addBookmark(ctx.accountId, {
          sessionId: input.sessionId,
          elapsedMs: input.elapsedMs,
          ...(input.segmentId !== undefined ? {segmentId: input.segmentId} : {}),
          ...(input.mediaTimeSec !== undefined ? {mediaTimeSec: input.mediaTimeSec} : {}),
          ...(input.label !== undefined ? {label: input.label} : {}),
          ...(input.excerpt !== undefined ? {excerpt: input.excerpt} : {}),
        });
        svc.emitUpdate(ctx.accountId, input.sessionId, 'bookmark-added', {bookmark});
        return {bookmark};
      } catch (error) {
        throw new DaemonError('NOT_FOUND', error instanceof Error ? error.message : String(error));
      }
    }),

    removeBookmark: scoped.input(removeBookmarkInput).mutation(({ctx, input}) => {
      const removed = svc.store.removeBookmark(ctx.accountId, input.sessionId, input.bookmarkId);
      if (removed) svc.emitUpdate(ctx.accountId, input.sessionId, 'bookmark-removed', {bookmarkId: input.bookmarkId});
      return {removed};
    }),

    distill: scoped.input(distillInput).mutation(async ({ctx, input}) => {
      try {
        return await svc.distill(ctx.accountId, input.sessionId, {
          ...(input.saveToMemory !== undefined ? {saveToMemory: input.saveToMemory} : {}),
        });
      } catch (error) {
        throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
      }
    }),

    exportMarkdown: scoped.input(exportInput).query(({ctx, input}) => {
      const detail = svc.store.getSessionDetail(ctx.accountId, input.sessionId);
      if (!detail) throw new DaemonError('NOT_FOUND', 'Audio Brain recording not found.');
      const mode = input.mode ?? 'full';
      const markdown = mode === 'summary'
        ? formatSummaryMarkdown(detail)
        : formatTranscriptMarkdown(detail, mode === 'full');
      return {
        filename: exportFilename(detail.title, detail.startedAt),
        markdown,
      };
    }),

    delete: scoped.input(sessionIdInput).mutation(({ctx, input}) => {
      const spaceId = svc.store.getSession(ctx.accountId, input.sessionId)?.spaceId;
      const deleted = svc.store.deleteSession(ctx.accountId, input.sessionId);
      if (deleted) svc.emitUpdate(ctx.accountId, input.sessionId, 'deleted', {spaceId});
      return {deleted};
    }),
  } as ProcedureRecord;
}
