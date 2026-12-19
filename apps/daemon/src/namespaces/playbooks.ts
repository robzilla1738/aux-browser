// The `playbooks` namespace: compiling completed Aux chats into parameterized Fast Actions,
// recording live Teach sessions across browser tabs & Mac apps, running compiled Playbooks for
// $0 LLM tokens with single-step self-healing repair, and 1-click repair rollback.
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chats} from './chat-stores.ts';
import {previewChatPlaybook, type TranscriptMessage} from '../computer/playbook-compiler.ts';
import {
  computerPlaybooks,
  toPublicPlaybook,
  type CompiledPlaybook,
  type CompiledStep,
  type ParamValue,
  type PlaybookParam,
  type PublicPlaybookRepairEntry,
} from '../computer/playbooks.ts';
import {
  collectBrowserOrigins,
  createLiveBrowserExecutor,
  createLiveMacExecutor,
  createLiveRepairModel,
  createLiveShellFileExecutor,
  runCompiledPlaybook,
  type PlaybookRunnerDeps,
  type PlaybookRunResult,
} from '../computer/playbook-runner.ts';
import {teachManager} from '../computer/playbook-teach.ts';

export const NEEDS_BINDINGS = true;

const paramValueSchema = z.union([z.string(), z.number(), z.boolean()]);
const paramLocationSchema = z.union([
  z.tuple([z.number().int().nonnegative(), z.string().min(1)]),
  z.tuple([z.number().int().nonnegative(), z.string().min(1), z.string().min(1)]),
]);

const playbookParamSchema = z.object({
  name: z.string().min(1).max(80),
  label: z.string().min(1).max(160),
  type: z.enum(['string', 'number', 'boolean']),
  kind: z.enum(['date', 'filename', 'path', 'query', 'url', 'email', 'text', 'number', 'boolean']).optional(),
  defaultValue: paramValueSchema.optional(),
  required: z.boolean().optional(),
  locations: z.array(paramLocationSchema).optional(),
}).strict();

const stepExpectSchema = z.object({
  textIncludes: z.string().optional(),
  textGone: z.string().optional(),
  urlIncludes: z.string().optional(),
  titleIncludes: z.string().optional(),
  value: paramValueSchema.optional(),
  windowTitle: z.string().optional(),
  ms: z.number().int().nonnegative().optional(),
}).strict();

const browserTargetSchema = z.object({
  role: z.string().min(1),
  name: z.string(),
  within: z.object({role: z.string().optional(), text: z.string().optional()}).strict().optional(),
  text: z.string().optional(),
  placeholder: z.string().optional(),
  exact: z.boolean().optional(),
}).strict();

const browserStepSchema = z.object({
  domain: z.literal('browser'),
  action: z.enum(['open', 'navigate', 'click', 'type', 'select', 'press', 'hover', 'scroll', 'wait']),
  url: z.string().optional(),
  target: browserTargetSchema.optional(),
  text: z.string().optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().optional(),
  ms: z.number().int().nonnegative().optional(),
  optional: z.boolean().optional(),
  intent: z.string().min(1),
  expect: stepExpectSchema.optional(),
  retryMs: z.number().int().nonnegative().optional(),
}).strict();

const macStepSchema = z.object({
  domain: z.literal('mac'),
  action: z.enum(['open', 'press', 'setValue', 'replaceText', 'select', 'menu', 'keys', 'wait', 'focus', 'click', 'window']),
  bundleId: z.string().min(1),
  app: z.string().optional(),
  windowTitle: z.string().optional(),
  elementId: z.string().optional(),
  name: z.string().optional(),
  role: z.string().optional(),
  within: z.string().optional(),
  nth: z.number().int().positive().optional(),
  identifier: z.string().optional(),
  menu: z.union([z.string(), z.array(z.string())]).optional(),
  value: paramValueSchema.optional(),
  text: z.string().optional(),
  keys: z.array(z.string()).optional(),
  windowOp: z.string().optional(),
  optional: z.boolean().optional(),
  intent: z.string().min(1),
  expect: stepExpectSchema.optional(),
  retryMs: z.number().int().nonnegative().optional(),
}).strict();

const shellStepSchema = z.object({
  domain: z.literal('shell'),
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  expectExitCode: z.number().int().optional(),
  optional: z.boolean().optional(),
  intent: z.string().min(1),
}).strict();

const fileStepSchema = z.object({
  domain: z.literal('file'),
  op: z.enum(['write', 'append', 'copy', 'move', 'mkdir']),
  path: z.string().min(1),
  destination: z.string().optional(),
  content: z.string().optional(),
  optional: z.boolean().optional(),
  intent: z.string().min(1),
}).strict();

export const compiledStepSchema = z.discriminatedUnion('domain', [
  browserStepSchema,
  macStepSchema,
  shellStepSchema,
  fileStepSchema,
]);

function publicRepair(entry: PlaybookRunResult['repairEntry']): PublicPlaybookRepairEntry | undefined {
  if (!entry) return undefined;
  return {
    id: entry.id,
    repairedAt: entry.repairedAt,
    stepIndex: entry.stepIndex,
    reason: entry.reason,
    summary: entry.summary,
    insertedCount: entry.insertedCount,
    ...(entry.model ? {model: entry.model} : {}),
  };
}

/** Shared execution path for `playbooks.run`, Routines, CLI, Command Bar, Mini, and Remote Control. */
export async function executeSavedPlaybook(
  daemon: Daemon,
  bindings: Bindings,
  accountId: number,
  options: {
    id: string;
    params?: Record<string, ParamValue> | undefined;
    selfHeal?: boolean | undefined;
    space?: string | undefined;
    runId?: string | undefined;
    signal?: AbortSignal | undefined;
    overrideDeps?: Partial<PlaybookRunnerDeps> | undefined;
  },
): Promise<Omit<PlaybookRunResult, 'repairEntry'> & {repairEntry?: PublicPlaybookRepairEntry | undefined}> {
  const store = computerPlaybooks(daemon, accountId);
  const playbook: CompiledPlaybook | undefined = await store.get(options.id);
  if (!playbook) throw new DaemonError('NOT_FOUND', `Playbook not found: ${options.id}`);

  const domains = new Set(playbook.steps.map(step => step.domain));
  const space = options.space?.trim() || playbook.space || 'home';
  const scopeOrigins = collectBrowserOrigins(playbook.steps, playbook.target);
  const [browser, mac] = await Promise.all([
    options.overrideDeps?.browser ?? (domains.has('browser') ? createLiveBrowserExecutor(daemon, accountId, space, scopeOrigins) : undefined),
    options.overrideDeps?.mac ?? (domains.has('mac') ? createLiveMacExecutor(daemon, accountId) : undefined),
  ]);
  const shellFile = options.overrideDeps?.shellFile ?? ((domains.has('shell') || domains.has('file')) ? createLiveShellFileExecutor(daemon) : undefined);
  const repairModel = options.overrideDeps?.repairModel ?? createLiveRepairModel(daemon, bindings, accountId);

  const result = await runCompiledPlaybook(
    playbook,
    {
      params: options.params,
      selfHeal: options.selfHeal,
      runId: options.runId,
      signal: options.signal,
    },
    {
      browser,
      mac,
      shellFile,
      repairModel,
      store,
      onProgress: event => {
        const payload = {accountId, ...event};
        void daemon.bus.emit('playbooks:run-progress' as never, payload as never).catch(() => {});
        // Mirror on `session:playbook-run` so paired phones on `/ws/event-bus?pattern=session:*` receive live progress.
        void daemon.bus.emit('session:playbook-run' as never, payload as never).catch(() => {});
      },
      ...options.overrideDeps,
    },
  );
  void daemon.bus.emit('playbooks:changed' as never, {accountId, playbookId: playbook.id} as never).catch(() => {});
  const {repairEntry, ...rest} = result;
  return {...rest, ...(repairEntry ? {repairEntry: publicRepair(repairEntry)} : {})};
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const storeOf = (accountId: number) => computerPlaybooks(daemon, accountId);
  const sessions = chats(daemon, bindings);
  const teach = teachManager(daemon);
  const notifyChanged = (accountId: number, playbookId?: string) => {
    void daemon.bus.emit('playbooks:changed' as never, {accountId, ...(playbookId ? {playbookId} : {})} as never).catch(() => {});
  };

  return {
    list: core.accountProcedure
      .input(z.object({space: z.string().min(1).optional()}))
      .query(async ({ctx, input}) => {
        const entries = await storeOf(ctx.accountId).list(input.space ? {space: input.space} : undefined);
        return entries.map(toPublicPlaybook);
      }),

    get: core.accountProcedure
      .input(z.object({id: z.string().min(1)}))
      .query(async ({ctx, input}) => {
        const entry = await storeOf(ctx.accountId).get(input.id);
        return entry ? toPublicPlaybook(entry) : null;
      }),

    save: core.accountProcedure
      .input(z.object({
        id: z.string().min(1).optional(),
        name: z.string().min(1).max(200),
        description: z.string().max(500).optional(),
        kind: z.enum(['browser', 'mac', 'workflow']).optional(),
        space: z.string().min(1).max(128).optional(),
        target: z.string().max(300).optional(),
        params: z.array(playbookParamSchema).optional(),
        steps: z.array(compiledStepSchema).min(1),
      }))
      .mutation(async ({ctx, input}) => {
        const saved = await storeOf(ctx.accountId).save({
          ...input,
          params: input.params as PlaybookParam[] | undefined,
          steps: input.steps as CompiledStep[],
        });
        notifyChanged(ctx.accountId, saved.id);
        return toPublicPlaybook(saved);
      }),

    delete: core.accountProcedure
      .input(z.object({id: z.string().min(1)}))
      .mutation(async ({ctx, input}) => {
        const result = await storeOf(ctx.accountId).forget(input.id);
        if (result.ok) notifyChanged(ctx.accountId, input.id);
        return result;
      }),

    previewFromChat: core.accountProcedure
      .input(z.object({sessionId: z.string().min(1), summaryOnly: z.boolean().optional()}))
      .query(async ({ctx, input}) => {
        const session = sessions.get(ctx.accountId, input.sessionId);
        if (!session) throw new DaemonError('NOT_FOUND', 'Chat not found.');
        const rows = await sessions.listAllMessageRows(ctx.accountId, input.sessionId);
        const messages = rows.map(row => row.msg as TranscriptMessage);
        const binding = session.browserBinding as {spaceId?: string} | null | undefined;
        const space = binding?.spaceId || ((session.toolState as {memory?: {space?: string}} | undefined)?.memory?.space) || 'home';
        const preview = previewChatPlaybook(messages, {title: typeof session.title === 'string' ? session.title : undefined, space});
        if (!input.summaryOnly || !preview.draft) return preview;
        // The chat dialog displays each step's intent and icon. Saving compiles from the transcript.
        const steps = preview.draft.steps.map(({domain, intent}) => ({domain, intent}));
        return {...preview, draft: {...preview.draft, steps}};
      }),

    compileFromChat: core.accountProcedure
      .input(z.object({
        sessionId: z.string().min(1),
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(500).optional(),
        params: z.array(playbookParamSchema).optional(),
        steps: z.array(compiledStepSchema).min(1).optional(),
      }))
      .mutation(async ({ctx, input}) => {
        const session = sessions.get(ctx.accountId, input.sessionId);
        if (!session) throw new DaemonError('NOT_FOUND', 'Chat not found.');
        const rows = await sessions.listAllMessageRows(ctx.accountId, input.sessionId);
        const messages = rows.map(row => row.msg as TranscriptMessage);
        const binding = session.browserBinding as {spaceId?: string} | null | undefined;
        const space = binding?.spaceId || ((session.toolState as {memory?: {space?: string}} | undefined)?.memory?.space) || 'home';
        const preview = previewChatPlaybook(messages, {title: typeof session.title === 'string' ? session.title : undefined, space});
        const steps = (input.steps as CompiledStep[] | undefined) ?? preview.draft?.steps;
        if (!steps?.length) throw new DaemonError('BAD_REQUEST', 'This chat has no verified repeatable steps to compile.');
        const saved = await storeOf(ctx.accountId).save({
          name: input.name ?? preview.draft?.name ?? 'Compiled fast action',
          description: input.description ?? preview.draft?.description,
          kind: preview.draft?.kind,
          space,
          target: preview.draft?.target,
          params: (input.params as PlaybookParam[] | undefined) ?? preview.draft?.params ?? [],
          steps,
          source: {type: 'chat', chatId: input.sessionId, compiledAt: Date.now()},
        });
        notifyChanged(ctx.accountId, saved.id);
        return toPublicPlaybook(saved);
      }),

    run: core.accountProcedure
      .input(z.object({
        id: z.string().min(1),
        params: z.record(z.string(), paramValueSchema).optional(),
        selfHeal: z.boolean().optional(),
        space: z.string().min(1).optional(),
        runId: z.string().min(1).max(128).optional(),
      }))
      .mutation(async ({ctx, input}) => executeSavedPlaybook(daemon, bindings, ctx.accountId, {
        id: input.id,
        params: input.params,
        selfHeal: input.selfHeal,
        space: input.space,
        runId: input.runId,
        signal: ctx.req?.signal,
      })),

    revertRepair: core.accountProcedure
      .input(z.object({id: z.string().min(1), repairId: z.string().min(1).optional()}))
      .mutation(async ({ctx, input}) => {
        try {
          const {ok, playbook} = await storeOf(ctx.accountId).revertRepair(input.id, input.repairId);
          notifyChanged(ctx.accountId, playbook.id);
          return {ok, playbook: toPublicPlaybook(playbook)};
        } catch (error) {
          throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
        }
      }),

    teachStatus: core.accountProcedure
      .query(({ctx}) => teach.status(ctx.accountId)),

    teachStart: core.accountProcedure
      .input(z.object({space: z.string().min(1).max(128).optional()}))
      .mutation(({ctx, input}) => teach.start(ctx.accountId, input.space)),

    teachRecord: core.accountProcedure
      .input(z.object({step: compiledStepSchema}))
      .mutation(({ctx, input}) => teach.record(ctx.accountId, input.step as CompiledStep)),

    teachStop: core.accountProcedure
      .input(z.object({name: z.string().min(1).max(200).optional(), description: z.string().max(500).optional()}))
      .mutation(async ({ctx, input}) => {
        const result = await teach.stop(ctx.accountId, input);
        if (result.saved && result.playbook) {
          notifyChanged(ctx.accountId, result.playbook.id);
          return {saved: true, playbook: toPublicPlaybook(result.playbook)};
        }
        return {saved: false};
      }),

    teachCancel: core.accountProcedure
      .mutation(({ctx}) => teach.cancel(ctx.accountId)),
  } as ProcedureRecord;
}
