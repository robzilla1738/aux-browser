// CLI thread orchestration procedures (`cli.threadStart`, `cli.threadSend`, `cli.threadStatus`)
// returning semantic exit codes for scripts and external agent orchestrators:
//   0   = completed cleanly
//   2   = paused / waiting for user input, approval, question, or secret
//   1   = error / aborted / failed
//   124 = timed out waiting (--wait)
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {statSync} from 'node:fs';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import {chats, loadAgentServer} from './chat-stores.ts';
import {classifyThreadExitCode, THREAD_EXIT_COMPLETED, THREAD_EXIT_ERROR, THREAD_EXIT_NEEDS_INPUT, THREAD_EXIT_TIMEOUT, waitForThreadSettlement, type ThreadOutcome, type ThreadSemanticExitCode} from './cli-thread-exit.ts';

export {classifyThreadExitCode, THREAD_EXIT_COMPLETED, THREAD_EXIT_ERROR, THREAD_EXIT_NEEDS_INPUT, THREAD_EXIT_TIMEOUT, waitForThreadSettlement, type ThreadOutcome, type ThreadSemanticExitCode};

function extractFinalReply(rows: readonly {msg: Record<string, unknown>}[]): {finalReply?: string; error?: string} {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const msg = rows[i]?.msg;
    if (!msg || msg.role !== 'assistant') continue;
    if (msg.stopReason === 'error' && typeof msg.errorMessage === 'string' && msg.errorMessage) {
      return {error: msg.errorMessage};
    }
    if (Array.isArray(msg.content)) {
      const text = (msg.content as {type?: string; text?: string}[])
        .filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text ?? '')
        .join('')
        .trim();
      if (text) return {finalReply: text};
    }
  }
  return {};
}

function summarizeSuspension(raw: unknown): {kind?: string; toolCallId?: string; message?: string} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const req = obj.request && typeof obj.request === 'object' ? obj.request as Record<string, unknown> : undefined;
  return {
    ...(typeof obj.kind === 'string' ? {kind: obj.kind} : {}),
    ...(typeof obj.toolCallId === 'string' ? {toolCallId: obj.toolCallId} : {}),
    ...(typeof req?.message === 'string' ? {message: req.message} : typeof req?.question === 'string' ? {message: req.question} : {}),
  };
}

const isFolder = (dir: string) => path.isAbsolute(dir) && statSync(dir, {throwIfNoEntry: false})?.isDirectory() === true;

export function threadOrchestrationProcedures(core: Core, daemon: Daemon, bindings: Bindings) {
  const store = chats(daemon, bindings);

  async function buildOutcome(accountId: number, sessionId: string, timedOut = false): Promise<ThreadOutcome> {
    const chat = store.get(accountId, sessionId);
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Thread not found'});
    const status = String(chat.status ?? 'idle');
    const suspension = summarizeSuspension(chat.suspension);
    const rows = await store.listAllMessageRows(accountId, sessionId).catch(() => []);
    const {finalReply, error} = extractFinalReply(rows);
    if (timedOut) {
      return {
        sessionId,
        status,
        exitCode: THREAD_EXIT_TIMEOUT,
        needsInput: false,
        ...(suspension ? {suspension} : {}),
        ...(finalReply ? {finalReply} : {}),
        error: 'Timed out waiting for thread to finish.',
      };
    }
    const {exitCode, needsInput} = classifyThreadExitCode(status, chat.suspension);
    return {
      sessionId,
      status,
      exitCode,
      needsInput,
      ...(suspension ? {suspension} : {}),
      ...(finalReply ? {finalReply} : {}),
      ...(error ? {error} : {}),
    };
  }

  async function waitForThread(
    accountId: number,
    sessionId: string,
    timeoutMs: number,
    server: {isRunning(a: number, s: string): boolean; waitForIdle(a: number, s: string): Promise<void>},
  ): Promise<boolean> {
    return await waitForThreadSettlement({
      accountId,
      sessionId,
      timeoutMs,
      getStatus: () => {
        const current = store.get(accountId, sessionId);
        return current ? String(current.status ?? 'idle') : undefined;
      },
      isRunning: () => server.isRunning(accountId, sessionId),
      waitForIdle: () => server.waitForIdle(accountId, sessionId),
      onSessionUpdated: listener => daemon.bus.on('session:updated', listener),
    });
  }

  return {
    threadStart: core.accountProcedure.input(z.object({
      prompt: z.string().max(65_536).optional(),
      title: z.string().max(256).optional(),
      projectId: z.string().min(1).max(128).optional(),
      cwd: z.string().min(1).max(4096).optional(),
      model: z.object({provider: z.string().min(1).max(128), modelId: z.string().min(1).max(512)}).optional(),
      permissionMode: z.enum(['read-only', 'guard', 'full-access']).optional(),
      wait: z.boolean().optional(),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
    })).mutation(async ({ctx, input}) => {
      daemon.boundary.assertOwner();
      if (input.cwd && !isFolder(input.cwd)) {
        throw new TRPCError({code: 'BAD_REQUEST', message: 'cwd must be an existing absolute folder.'});
      }
      const chat = store.insert(ctx.accountId, {
        ...(input.title ? {title: input.title} : {}),
        ...(input.projectId ? {projectId: input.projectId} : {}),
        ...(input.cwd ? {cwd: input.cwd} : {}),
        ...(input.model ? {model: {...input.model, thinkingLevel: 'medium', fastMode: false}} : {}),
        ...(input.permissionMode ? {permissionMode: input.permissionMode} : {}),
        trigger: {type: 'user', source: 'cli'},
      });

      if (input.prompt?.trim()) {
        const server = await loadAgentServer(daemon, bindings);
        const msg = {role: 'user', content: [{type: 'text', text: input.prompt.trim()}], timestamp: Date.now()};
        await server.begin(ctx.accountId, chat.id, msg as never);
        if (input.wait) {
          const timedOut = await waitForThread(ctx.accountId, chat.id, input.timeoutMs ?? 600_000, server);
          return buildOutcome(ctx.accountId, chat.id, timedOut);
        }
      }
      return buildOutcome(ctx.accountId, chat.id, false);
    }),

    threadSend: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1).max(128),
      message: z.string().min(1).max(65_536),
      steer: z.boolean().optional(),
      wait: z.boolean().optional(),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
    })).mutation(async ({ctx, input}) => {
      daemon.boundary.assertOwner();
      const chat = store.get(ctx.accountId, input.sessionId);
      if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Thread not found'});
      const server = await loadAgentServer(daemon, bindings);
      const msg = {role: 'user', content: [{type: 'text', text: input.message}], timestamp: Date.now()};
      if (input.steer && server.isRunning(ctx.accountId, chat.id)) {
        await server.steer(ctx.accountId, chat.id, msg as never);
      } else {
        await server.begin(ctx.accountId, chat.id, msg as never);
      }
      if (input.wait) {
        const timedOut = await waitForThread(ctx.accountId, chat.id, input.timeoutMs ?? 600_000, server);
        return buildOutcome(ctx.accountId, chat.id, timedOut);
      }
      return buildOutcome(ctx.accountId, chat.id, false);
    }),

    threadStatus: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1).max(128),
    })).query(async ({ctx, input}) => buildOutcome(ctx.accountId, input.sessionId, false)),
  };
}
