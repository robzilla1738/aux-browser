// The `canvas` tRPC namespace: interactive per-chat Canvas / Artifacts (HTML, SVG, Markdown, React/TSX/Tailwind)
// with multi-turn version history, unified diffs, direct user edits, and non-destructive version revert.
// Live updates emit `session:canvas-updated` on the daemon event bus (under the existing `session:*` prefix).
import path from 'node:path';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {CANVAS_KINDS, createCanvasStore, registerCanvasEventEmitter} from '../tools/canvas.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chats} from './chat-stores.ts';

export const NEEDS_BINDINGS = true;

const canvasKindSchema = z.enum(CANVAS_KINDS);
const sessionIdSchema = z.string().min(1).max(256);
const artifactIdSchema = z.string().min(1).max(80);

function mapError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (/not found|has no version/i.test(message)) throw new TRPCError({code: 'NOT_FOUND', message});
  if (/invalid|already exists|provide /i.test(message)) throw new TRPCError({code: 'BAD_REQUEST', message});
  throw new TRPCError({code: 'INTERNAL_SERVER_ERROR', message});
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const store = chats(daemon, bindings);
  const {paths} = daemon.data;

  // Wire daemon event bus emission for agent-initiated canvas mutations too.
  const unregister = registerCanvasEventEmitter(daemon.config.taskHome, event => {
    void daemon.bus.emit('session:canvas-updated', {...event}).catch(() => undefined);
  });
  daemon.onStop('intervals', unregister);

  const canvasFor = (accountId: number, sessionId: string) => {
    const chat = store.get(accountId, sessionId);
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: `Chat not found: ${sessionId}`});
    const sessionDir = path.join(paths.accountTaskRoot(accountId), 'sessions', sessionId);
    return createCanvasStore(sessionDir, {
      accountId,
      sessionId,
      write: work => daemon.boundary.sync(work),
    });
  };

  return {
    list: core.accountProcedure
      .input(z.object({sessionId: sessionIdSchema}))
      .query(({ctx, input}) => {
        try {
          return {artifacts: canvasFor(ctx.accountId, input.sessionId).list()};
        } catch (error) {
          mapError(error);
        }
      }),

    get: core.accountProcedure
      .input(z.object({
        sessionId: sessionIdSchema,
        artifactId: artifactIdSchema,
        version: z.number().int().min(1).optional(),
      }))
      .query(({ctx, input}) => {
        try {
          return canvasFor(ctx.accountId, input.sessionId).get(input.artifactId, input.version);
        } catch (error) {
          mapError(error);
        }
      }),

    versions: core.accountProcedure
      .input(z.object({
        sessionId: sessionIdSchema,
        artifactId: artifactIdSchema,
      }))
      .query(({ctx, input}) => {
        try {
          return canvasFor(ctx.accountId, input.sessionId).versions(input.artifactId);
        } catch (error) {
          mapError(error);
        }
      }),

    diff: core.accountProcedure
      .input(z.object({
        sessionId: sessionIdSchema,
        artifactId: artifactIdSchema,
        fromVersion: z.number().int().min(1),
        toVersion: z.number().int().min(1).optional(),
      }))
      .query(({ctx, input}) => {
        try {
          return canvasFor(ctx.accountId, input.sessionId).diff(input.artifactId, input.fromVersion, input.toVersion);
        } catch (error) {
          mapError(error);
        }
      }),

    update: core.accountProcedure
      .input(z.object({
        sessionId: sessionIdSchema,
        artifactId: artifactIdSchema.optional(),
        title: z.string().min(1).max(200).optional(),
        kind: canvasKindSchema.optional(),
        language: z.string().min(1).max(32).optional(),
        content: z.string().max(2_000_000),
        summary: z.string().max(500).optional(),
      }))
      .mutation(async ({ctx, input}) => {
        try {
          const {view} = await canvasFor(ctx.accountId, input.sessionId).update({
            artifactId: input.artifactId,
            title: input.title,
            kind: input.kind,
            language: input.language,
            content: input.content,
            summary: input.summary,
            author: 'user',
          });
          return view;
        } catch (error) {
          mapError(error);
        }
      }),

    revert: core.accountProcedure
      .input(z.object({
        sessionId: sessionIdSchema,
        artifactId: artifactIdSchema,
        version: z.number().int().min(1),
      }))
      .mutation(async ({ctx, input}) => {
        try {
          return await canvasFor(ctx.accountId, input.sessionId).revert(input.artifactId, input.version, 'user');
        } catch (error) {
          mapError(error);
        }
      }),
  } as unknown as ProcedureRecord;
}
