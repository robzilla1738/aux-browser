import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {availableParallelism} from 'node:os';
import path from 'node:path';
import {workflowHotLoop} from '../prompts/conversion.ts';
import {STRUCTURED_OUTPUT_INSTRUCTION} from '../prompts/subagents.ts';
import {parseInputBlocks} from '../repl/input-blocks.ts';
import {createSandbox} from '../repl/sandbox.ts';
import {writeNewSessionTmpFile} from '../tools/session-tmp.ts';
import type {TaskResult} from './subagents.ts';
import {WORKFLOW_TEXT} from '../prompts/tool-results.ts';
import {checkpointWorkflow, type CheckpointSelection} from './workflow-checkpoint.ts';

export const workflowRestarted = (runId: string) => `Workflow ${runId} stopped during a daemon restart. Its agents are no longer running.`;
/** A run as the chat's `tool_state.coder.workflows` keeps it while it goes, for start-up to settle. */
export type SavedWorkflow = {background: boolean; taskIds: string[]; checkpoint?: CheckpointSelection};

/** The queue paces fan-out against the machine's capacity without limiting how many calls it can finish. */
export const WORKFLOW_LIMITS = {concurrency: Math.max(24, 2 * availableParallelism()), firstResponseMs: 180_000, blockedMs: 2_000, resultChars: 131_072} as const;

type Selection = {provider: string; modelId: string};
/** The running chat's own approval card for a child's request (the `workflow` call's suspension); answers the person's verdict. */
export type AskParent = (request: {scope: unknown; source: {taskId: string; requestId: string}}, signal: AbortSignal) => Promise<unknown>;
type AgentOptions = {id?: unknown; label?: unknown; phase?: unknown; model?: unknown; schema?: unknown};
type AgentAnswer = {ok: boolean; output: string; error?: string; structured?: unknown};
type AgentRecord = AgentAnswer & {label: string; phase?: string; taskId?: string};
export type WorkflowStatus = 'completed' | 'failed' | 'interrupted' | 'paused';

export interface LlmCompleteInput {
  prompt: string;
  system?: string | undefined;
  model?: Selection | undefined;
  schema?: Record<string, unknown> | undefined;
  signal?: AbortSignal | undefined;
}

export interface LlmCompleteResult {
  text: string;
  structured?: unknown;
}

export interface LlmAnswer {
  ok: boolean;
  text: string;
  structured?: unknown;
  error?: string;
}

interface PoolEntry {
  limit: number;
  active: number;
  queue: {resolve: () => void; reject: (error: Error) => void; signal?: AbortSignal | undefined; onAbort?: () => void}[];
}

/** Named FIFO concurrency pools shared across workflows (`within(poolName, {limit}, fn)`). */
export class WorkflowPoolRegistry {
  readonly #pools = new Map<string, PoolEntry>();
  readonly #leases = new Map<string, {poolName: string; released: boolean}>();
  #nextLease = 1;

  async acquire(poolName: string, limit: number, signal?: AbortSignal): Promise<string> {
    const cleanName = poolName.trim();
    if (!cleanName) throw new Error('Pool name must be non-empty.');
    const effectiveLimit = Math.floor(Number(limit));
    if (!Number.isFinite(effectiveLimit) || effectiveLimit < 1) {
      throw new Error(`Pool "${cleanName}" limit must be a positive integer, got ${JSON.stringify(limit)}.`);
    }
    signal?.throwIfAborted();

    let pool = this.#pools.get(cleanName);
    if (!pool) {
      pool = {limit: effectiveLimit, active: 0, queue: []};
      this.#pools.set(cleanName, pool);
    } else {
      pool.limit = effectiveLimit;
      this.#drainQueue(pool);
    }

    if (pool.active < pool.limit && pool.queue.length === 0) {
      pool.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: PoolEntry['queue'][number] = {resolve, reject, signal};
        if (signal) {
          const onAbort = () => {
            const idx = pool!.queue.indexOf(waiter);
            if (idx !== -1) pool!.queue.splice(idx, 1);
            reject(new Error(WORKFLOW_TEXT.stopped));
          };
          waiter.onAbort = onAbort;
          signal.addEventListener('abort', onAbort, {once: true});
        }
        pool!.queue.push(waiter);
      });
    }

    const leaseId = `lease-${this.#nextLease++}`;
    this.#leases.set(leaseId, {poolName: cleanName, released: false});
    return leaseId;
  }

  #drainQueue(pool: PoolEntry): void {
    while (pool.active < pool.limit && pool.queue.length > 0) {
      const next = pool.queue.shift()!;
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      if (next.signal?.aborted) continue;
      pool.active++;
      next.resolve();
    }
  }

  release(leaseId: string): void {
    const lease = this.#leases.get(leaseId);
    if (!lease || lease.released) return;
    lease.released = true;
    this.#leases.delete(leaseId);
    const pool = this.#pools.get(lease.poolName);
    if (!pool) return;
    pool.active = Math.max(0, pool.active - 1);
    this.#drainQueue(pool);
    if (pool.active === 0 && pool.queue.length === 0) {
      this.#pools.delete(lease.poolName);
    }
  }

  activeCount(poolName: string): number {
    return this.#pools.get(poolName)?.active ?? 0;
  }
}

export const sharedWorkflowPools = new WorkflowPoolRegistry();

/** Minimal JSON Schema validator for direct `llm()` structured responses (zero external dependency). */
export function validateJsonSchema(value: unknown, schema: Record<string, unknown>, at = '$'): string | null {
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    return `${at}: expected constant ${JSON.stringify(schema.const)}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value))) {
    return `${at}: value must be one of ${JSON.stringify(schema.enum)}`;
  }
  const expectedType = schema.type;
  if (typeof expectedType === 'string') {
    const ok =
      (expectedType === 'null' && value === null)
      || (expectedType === 'boolean' && typeof value === 'boolean')
      || (expectedType === 'string' && typeof value === 'string')
      || (expectedType === 'number' && typeof value === 'number' && Number.isFinite(value))
      || (expectedType === 'integer' && typeof value === 'number' && Number.isInteger(value))
      || (expectedType === 'array' && Array.isArray(value))
      || (expectedType === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value));
    if (!ok) return `${at}: expected type "${expectedType}", got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`;
  } else if (Array.isArray(expectedType)) {
    const anyMatch = expectedType.some(t => typeof t === 'string' && validateJsonSchema(value, {type: t}, at) === null);
    if (!anyMatch) return `${at}: expected one of types ${JSON.stringify(expectedType)}`;
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return `${at}: string length < minLength (${schema.minLength})`;
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return `${at}: string length > maxLength (${schema.maxLength})`;
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${at}: number < minimum (${schema.minimum})`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${at}: number > maximum (${schema.maximum})`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${at}: array length < minItems (${schema.minItems})`;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${at}: array length > maxItems (${schema.maxItems})`;
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const err = validateJsonSchema(value[i], schema.items as Record<string, unknown>, `${at}[${i}]`);
        if (err) return err;
      }
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !(key in record)) return `${at}: missing required property "${key}"`;
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties as Record<string, Record<string, unknown>>
      : undefined;
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (key in record && propSchema && typeof propSchema === 'object') {
          const err = validateJsonSchema(record[key], propSchema, `${at}.${key}`);
          if (err) return err;
        }
      }
    }
    if (schema.additionalProperties === false && props) {
      for (const key of Object.keys(record)) {
        if (!(key in props)) return `${at}: unexpected property "${key}"`;
      }
    }
  }
  return null;
}

function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(trimmed);
  return JSON.parse(fenced ? fenced[1]! : trimmed);
}

export interface WorkflowHost {
  /** The chat's task folder (`task/u/<a>/sessions/<id>`). */
  taskDir: string;
  /** Account-local state, unavailable to the guest script and its subagents. */
  checkpointDirectory?: string | undefined;
  closing?(): boolean;
  /** The write boundary's `sync`, for the run folder's files. */
  write<R>(work: () => R): R;
  /** Starts one child for an agent call (12.2) and answers its task id. */
  start(input: {runId: string; index: number; taskId?: string | undefined; prompt: string; label: string; phase?: string | undefined; model?: Selection | undefined; schema?: Record<string, unknown> | undefined}): Promise<string>;
  /** Sends a follow-up prompt to a persistent worker child started via `agent.start()`. */
  resume?(input: {runId: string; taskId: string; prompt: string; schema?: Record<string, unknown> | undefined}): Promise<void>;
  /** Direct single-shot LLM completion for `llm(prompt, opts)` without spawning a subagent. */
  complete?(input: LlmCompleteInput): Promise<LlmCompleteResult>;
  /** Optional shared FIFO pool registry for `within(poolName, {limit}, fn)` (defaults to `sharedWorkflowPools`). */
  pools?: WorkflowPoolRegistry | undefined;
  recover?(input: {runId: string; taskId: string}): Promise<TaskResult | undefined>;
  /** What a child with a `schema` recorded through `structured_output`, if it did. */
  structured(taskId: string): {value: unknown} | undefined;
  /** Resolves once the child is no longer running, with its result (12.4). */
  settle(taskId: string, signal: AbortSignal): Promise<TaskResult>;
  /** Whether the child has given any answer yet. */
  answered(taskId: string): Promise<boolean>;
  stop(taskId: string): Promise<void>;
  /** A child waits on an approval (12.5): the person is asked through the chat that runs the workflow, and the verdict
   * goes down to the child. */
  approval(taskId: string, pending: NonNullable<TaskResult['pendingApproval']>, options: {ask?: AskParent | undefined; signal: AbortSignal}): Promise<void>;
  /** A background run ended: the chat is told (a system message of kind `workflow`). */
  notify(text: string, details: Record<string, unknown>): Promise<void>;
  /** Starts a background run and keeps it until it ends; answers false, starting nothing, once the daemon is closing. */
  track(run: () => Promise<unknown>, stop: () => void): boolean;
  /** Saves a run on the chat while it goes; `undefined` when it has ended. */
  remember(runId: string, run: SavedWorkflow | undefined): void;
}

const GUEST_API = String.raw`
const __agentCall = (prompt, options) => __workflow.agent(String(prompt), options ?? {});
__agentCall.start = async (promptOrOptions, maybeOptions) => {
  const hasPrompt = typeof promptOrOptions === 'string';
  const initPrompt = hasPrompt ? promptOrOptions : undefined;
  const opts = hasPrompt ? (maybeOptions ?? {}) : (promptOrOptions ?? {});
  const created = await __workflow.workerStart(initPrompt, opts);
  const handle = {
    get id() { return __workflow.workerTaskId(created.handleId); },
    get closed() { return __workflow.workerClosed(created.handleId); },
    initial: created.initial,
    ask: (prompt, askOpts) => __workflow.workerAsk(created.handleId, String(prompt), askOpts ?? {}),
    stop: () => __workflow.workerStop(created.handleId),
    close: () => __workflow.workerClose(created.handleId),
  };
  return handle;
};
globalThis.agent = __agentCall;
globalThis.llm = (prompt, options) => __workflow.llm(String(prompt), options ?? {});
globalThis.within = async (poolName, options, fn) => {
  const name = String(poolName ?? '').trim();
  if (!name) throw new Error('within() requires a non-empty pool name.');
  const opts = typeof options === 'function' ? {} : (options ?? {});
  const body = typeof options === 'function' ? options : fn;
  if (typeof body !== 'function') throw new TypeError('within() requires a callback function.');
  const leaseId = await __workflow.poolAcquire(name, opts.limit ?? 1);
  try {
    return await body();
  } finally {
    await __workflow.poolRelease(leaseId);
  }
};
globalThis.phase = title => __workflow.phase(String(title), globalThis.__workflow_meta ?? null);
globalThis.parallel = async (tasks, options) => {
  const jobs = Array.from(tasks ?? []);
  const work = jobs.entries();
  const results = new Array(jobs.length);
  const requested = Math.floor(Number(options?.concurrency)) || jobs.length;
  const workers = Math.min(jobs.length, Math.max(1, requested));
  const run = async () => {
    for (const [index, job] of work) results[index] = await job();
  };
  await Promise.all(Array.from({length: workers}, run));
  return results;
};
`;
/** `export const meta = …` names the run; in the guest the value is kept where the host can read it. */
const META = /^(\s*)export\s+(?:const|let|var)\s+meta\s*=/m;

const parseArgs = (args: unknown) => {
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return args; }
};
const modelOf = (model: unknown): Selection | undefined | Error => {
  if (model === undefined || model === null || model === '') return undefined;
  const [provider, ...rest] = String(model).split('/'), modelId = rest.join('/');
  return provider?.trim() && modelId.trim() ? {provider: provider.trim(), modelId: modelId.trim()} : new Error(`model must be "provider/modelId", not ${JSON.stringify(model)}`);
};
const resultText = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value === undefined ? null : value, null, 2) ?? String(value);

/** The text the model reads (12.9, as recorded): the first line, the run folder, the error, the agents and the result. */
export function workflowText({runId, name, status, agents, phases, durationMs, runDir, result, error}: {runId: string; name?: string | undefined; status: WorkflowStatus;
  agents: AgentRecord[]; phases: number; durationMs: number; runDir: string; result?: unknown; error?: string | undefined}): string {
  const lines = [`Workflow ${name ? `"${name}"` : runId} ${status} — ${agents.filter(agent => agent.ok).length}/${agents.length} agents ok across ${phases} phase(s) in ${Math.round(durationMs / 1000)}s.`, `Run dir: ${runDir}`];
  if (error !== undefined) lines.push(`Error: ${error}`);
  if (agents.length) lines.push('', 'Agents:');
  for (const agent of agents) lines.push(`- [${agent.label}]${agent.phase ? ` (${agent.phase})` : ''} ${agent.ok ? 'ok' : `failed${agent.error ? `: ${agent.error}` : ''}`}`);
  if (status === 'completed') lines.push('', 'Result:', resultText(result));
  const text = lines.join('\n');
  return text.length <= WORKFLOW_LIMITS.resultChars ? text
    : `${text.slice(0, WORKFLOW_LIMITS.resultChars)}\n… [cut at ${WORKFLOW_LIMITS.resultChars} characters; the whole result is in ${path.join(runDir, 'result.json')}]`;
}

/** Runs `workflow(script, args?, background)`; answers the tool's text and details. */
export async function runWorkflow(host: WorkflowHost, input: {script: string; args?: unknown; background?: boolean; ask?: AskParent | undefined; checkpoint?: CheckpointSelection | undefined}, signal?: AbortSignal): Promise<{text: string; details: Record<string, unknown>}> {
  const args = parseArgs(input.args);
  if (input.checkpoint && (!host.checkpointDirectory || !host.recover)) throw Error('This chat does not have workflow checkpoints.');
  const saved = input.checkpoint && host.checkpointDirectory
    ? checkpointWorkflow({directory: host.checkpointDirectory, write: host.write}, {checkpoint: input.checkpoint, script: input.script, args})
    : undefined;
  const runId = saved?.runId ?? `wf-${randomBytes(4).toString('hex')}`, runDir = path.join(host.taskDir, 'tmp', 'workflows', runId);
  if (saved?.result) return saved.result;
  if (saved && !saved.acquire()) return {text: `Workflow ${runId} is already running.`, details: {runId, runDir, status: 'running'}};
  try {
    if (!saved?.existed || !existsSync(path.join(runDir, 'script.js')))
      host.write(() => writeNewSessionTmpFile(host.taskDir, 'script.js', input.script, 'workflows', runId));
  } catch (error) {
    saved?.release();
    throw error;
  }
  const background = !!input.background, stopper = new AbortController();
  // A background run outlives the call that started it, so it has no card of its own to raise.
  const run = () => execute(host, {runId, runDir, background, script: input.script, args, ask: background ? undefined : input.ask, saved, selection: input.checkpoint}, stopper.signal)
    .finally(() => saved?.release());
  if (background) {
    if (!host.track(async () => {
      const {text, details} = await run();
      if (!saved || !stopper.signal.aborted || !host.closing?.()) await host.notify(text, details);
    }, () => stopper.abort())) {
      saved?.release();
      throw new Error(WORKFLOW_TEXT.closing);
    }
    return {text: `Workflow launched in background (run ${runId}).\nArtifacts: ${runDir}\nYou'll receive a follow-up message when it finishes.`, details: {runId, runDir, background: true}};
  }
  const stop = () => stopper.abort();
  signal?.addEventListener('abort', stop, {once: true});
  if (signal?.aborted) stop();
  try {
    return await run();
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

async function execute(host: WorkflowHost, {runId, runDir, background, script, args, ask, saved, selection}: {
  runId: string; runDir: string; background: boolean; script: string; args: unknown; ask: AskParent | undefined;
  saved?: ReturnType<typeof checkpointWorkflow> | undefined; selection?: CheckpointSelection | undefined;
}, signal: AbortSignal) {
  const started = Date.now(), agents: AgentRecord[] = [], phasesMarked = new Set<string>(), live = new Set<string>(), taskIds: string[] = [];
  const pools = host.pools ?? sharedWorkflowPools;
  const heldLeases = new Set<string>();
  const remember = () => host.remember(runId, {background, taskIds, ...(selection ? {checkpoint: selection} : {})});
  remember();
  let running = 0, current: string | undefined, result: unknown, pauseReason: string | undefined;
  const waiting: (() => void)[] = [];
  const slot = async () => {
    while (running >= WORKFLOW_LIMITS.concurrency) await new Promise<void>(resolve => waiting.push(resolve));
    running++;
  };
  const release = () => {
    running--;
    waiting.shift()?.();
  };
  // A chat waits on one answer at a time, so the children's approvals are asked in the order they came.
  let asking: Promise<unknown> = Promise.resolve();
  const ended = new AbortController(), open = AbortSignal.any([signal, ended.signal]);
  const approval = (taskId: string, pending: NonNullable<TaskResult['pendingApproval']>) => {
    const asked = asking.then(() => open.aborted ? undefined : host.approval(taskId, pending, {ask, signal: open}));
    asking = asked.catch(() => {});
    return asked;
  };

  async function settleWithApprovals(taskId: string, runSignal: AbortSignal): Promise<{settled: TaskResult; silent: boolean}> {
    let silent = false;
    const timer = setTimeout(() => void host.answered(taskId).then(answered => {
      if (answered || !live.has(taskId)) return;
      silent = true;
      return host.stop(taskId);
    }).catch(() => {}), WORKFLOW_LIMITS.firstResponseMs);
    try {
      let settled = await host.settle(taskId, runSignal);
      for (let asked: string | undefined; settled.status === 'suspended' && settled.pendingApproval && settled.pendingApproval.requestId !== asked && !runSignal.aborted; settled = await host.settle(taskId, runSignal)) {
        asked = settled.pendingApproval.requestId;
        await approval(taskId, settled.pendingApproval);
      }
      return {settled, silent};
    } finally {
      clearTimeout(timer);
    }
  }

  async function agent(prompt: string, options: AgentOptions): Promise<AgentAnswer> {
    const record: AgentRecord = {label: typeof options.label === 'string' && options.label.trim() ? options.label.trim() : `agent ${agents.length + 1}`,
      ...typeof options.phase === 'string' ? {phase: options.phase} : current ? {phase: current} : {}, ok: false, output: ''};
    agents.push(record);
    const fail = (error: string): AgentAnswer => (record.error = error, {ok: false, output: '', error});
    const index = agents.length;
    const model = modelOf(options.model);
    if (model instanceof Error) return fail(model.message);
    // 12.7: with `schema`, the child answers through `structured_output`, told so after its prompt.
    const schema = options.schema;
    if (schema !== undefined && (typeof schema !== 'object' || schema === null || Array.isArray(schema))) return fail('schema must be a JSON Schema object.');
    await slot();
    let possibleEffect: {id: string; taskId: string} | undefined;
    const pause = (step: {id: string; taskId: string}) => {
      pauseReason ??= `Review checkpoint step “${step.id}” in task ${step.taskId}. It may have acted before it stopped.`;
      return fail(pauseReason);
    };
    try {
      if (signal.aborted) return fail(WORKFLOW_TEXT.stopped);
      if (pauseReason) return fail(pauseReason);
      const step = saved?.step(options.id, {prompt, label: options.label ?? null, phase: record.phase, model, schema}).step;
      const use = (answer: AgentAnswer, persist = true) => {
        Object.assign(record, answer);
        if (persist && saved && step) saved.saveAnswer(step, answer);
        return answer;
      };
      if (step?.answer) {
        record.taskId = step.taskId;
        return use(step.answer, false);
      }
      const finish = (settled: TaskResult, taskId: string) => {
        if (settled.error || settled.status !== 'idle') return !signal.aborted && step ? pause(step) : fail(settled.error ?? WORKFLOW_TEXT.endedAs(settled.status));
        possibleEffect = undefined;
        const output = settled.result, structured = schema ? host.structured(taskId) : undefined;
        if (schema && !structured) return use({ok: false, output, error: 'The agent completed the turn without submitting a result through structured_output.'});
        return use({ok: true, output, ...structured ? {structured: structured.value} : {}});
      };
      if (step?.dispatched) {
        record.taskId = step.taskId;
        possibleEffect = step;
        const prior = await host.recover?.({runId, taskId: step.taskId});
        if (prior?.status === 'idle' && !prior.error) return finish(prior, step.taskId);
        return pause(step);
      }
      if (saved && step) {
        saved.markDispatched(step);
        possibleEffect = step;
      }
      const taskId = await host.start({runId, index, taskId: step?.taskId, prompt: schema ? `${prompt}\n\n${STRUCTURED_OUTPUT_INSTRUCTION}` : prompt,
        label: record.label, phase: record.phase, model, ...schema ? {schema: schema as Record<string, unknown>} : {}});
      if (step && taskId !== step.taskId) throw Error('The workflow child did not keep its reserved identity.');
      record.taskId = taskId;
      live.add(taskId);
      taskIds.push(taskId);
      remember();
      if (signal.aborted) {
        await host.stop(taskId);
        live.delete(taskId);
        return fail(WORKFLOW_TEXT.stopped);
      }
      try {
        const {settled, silent} = await settleWithApprovals(taskId, signal);
        if (silent) return step ? pause(step) : fail(WORKFLOW_TEXT.noFirstResponse(WORKFLOW_LIMITS.firstResponseMs / 1000));
        // Anything else a child waits on (a question, a confirmation), or an approval nothing answered, ends it.
        if (settled.status === 'suspended') {
          await host.stop(taskId);
          return step ? pause(step) : fail(settled.pendingApproval ? WORKFLOW_TEXT.approvalUnanswered : WORKFLOW_TEXT.needsUser);
        }
        return finish(settled, taskId);
      } finally {
        live.delete(taskId);
      }
    } catch (error) {
      return possibleEffect && !signal.aborted ? pause(possibleEffect) : fail(error instanceof Error ? error.message : String(error));
    } finally {
      release();
    }
  }

  // Persistent multi-turn `agent.start()` workers (`worker.ask()`, `worker.stop()`, `worker.close()`).
  interface WorkerState {
    handleId: string;
    label: string;
    phase?: string | undefined;
    model?: Selection | undefined;
    taskId?: string | undefined;
    closed: boolean;
    turnController?: AbortController | undefined;
    queue: Promise<unknown>;
  }
  const workers = new Map<string, WorkerState>();
  let nextWorker = 1;

  async function runWorkerTurn(worker: WorkerState, prompt: string, turnOptions: AgentOptions = {}): Promise<AgentAnswer> {
    const schema = turnOptions.schema;
    if (schema !== undefined && (typeof schema !== 'object' || schema === null || Array.isArray(schema))) {
      return {ok: false, output: '', error: 'schema must be a JSON Schema object.'};
    }
    const record: AgentRecord = {
      label: worker.label,
      ...(worker.phase ? {phase: worker.phase} : current ? {phase: current} : {}),
      ok: false,
      output: '',
    };
    agents.push(record);
    const index = agents.length;
    const fail = (error: string): AgentAnswer => (record.error = error, {ok: false, output: '', error});

    await slot();
    const turnStop = new AbortController();
    worker.turnController = turnStop;
    const combinedSignal = AbortSignal.any([signal, turnStop.signal]);
    try {
      if (worker.closed) return fail('Worker is closed.');
      if (combinedSignal.aborted) return fail(WORKFLOW_TEXT.stopped);
      const effectivePrompt = schema ? `${prompt}\n\n${STRUCTURED_OUTPUT_INSTRUCTION}` : prompt;
      if (!worker.taskId) {
        const taskId = await host.start({
          runId,
          index,
          prompt: effectivePrompt,
          label: worker.label,
          phase: record.phase,
          model: worker.model,
          ...(schema ? {schema: schema as Record<string, unknown>} : {}),
        });
        worker.taskId = taskId;
        taskIds.push(taskId);
        remember();
      } else {
        if (!host.resume) return fail('This host does not support multi-turn persistent worker resume().');
        await host.resume({
          runId,
          taskId: worker.taskId,
          prompt: effectivePrompt,
          ...(schema ? {schema: schema as Record<string, unknown>} : {}),
        });
      }
      const taskId = worker.taskId;
      record.taskId = taskId;
      live.add(taskId);
      if (combinedSignal.aborted) {
        await host.stop(taskId);
        return fail(WORKFLOW_TEXT.stopped);
      }
      try {
        const {settled, silent} = await settleWithApprovals(taskId, combinedSignal);
        if (silent) return fail(WORKFLOW_TEXT.noFirstResponse(WORKFLOW_LIMITS.firstResponseMs / 1000));
        if (settled.status === 'suspended') {
          await host.stop(taskId);
          return fail(settled.pendingApproval ? WORKFLOW_TEXT.approvalUnanswered : WORKFLOW_TEXT.needsUser);
        }
        if (settled.error || settled.status !== 'idle') return fail(settled.error ?? WORKFLOW_TEXT.endedAs(settled.status));
        const output = settled.result;
        const structured = schema ? host.structured(taskId) : undefined;
        if (schema && !structured) {
          const answer: AgentAnswer = {ok: false, output, error: 'The agent completed the turn without submitting a result through structured_output.'};
          Object.assign(record, answer);
          return answer;
        }
        const answer: AgentAnswer = {ok: true, output, ...(structured ? {structured: structured.value} : {})};
        Object.assign(record, answer);
        return answer;
      } finally {
        live.delete(taskId);
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    } finally {
      if (worker.turnController === turnStop) worker.turnController = undefined;
      release();
    }
  }

  async function workerStart(initialPrompt: string | undefined, options: AgentOptions): Promise<{handleId: string; initial?: AgentAnswer}> {
    const model = modelOf(options.model);
    if (model instanceof Error) throw model;
    const handleId = `worker-${nextWorker++}`;
    const label = typeof options.label === 'string' && options.label.trim() ? options.label.trim() : handleId;
    const worker: WorkerState = {
      handleId,
      label,
      phase: typeof options.phase === 'string' ? options.phase : current,
      model,
      closed: false,
      queue: Promise.resolve(),
    };
    workers.set(handleId, worker);
    if (initialPrompt !== undefined) {
      const initial = await workerAsk(handleId, initialPrompt, options);
      return {handleId, initial};
    }
    return {handleId};
  }

  function workerAsk(handleId: string, prompt: string, options: AgentOptions): Promise<AgentAnswer> {
    const worker = workers.get(handleId);
    if (!worker) return Promise.resolve({ok: false, output: '', error: `Unknown worker handle "${handleId}".`});
    if (worker.closed) return Promise.resolve({ok: false, output: '', error: `Worker "${worker.label}" is closed.`});
    const turn = worker.queue.then(() => runWorkerTurn(worker, prompt, options));
    worker.queue = turn.catch(() => undefined);
    return turn;
  }

  async function workerStop(handleId: string): Promise<void> {
    const worker = workers.get(handleId);
    if (!worker) return;
    worker.turnController?.abort(new Error('Worker stopped.'));
    if (worker.taskId) {
      await host.stop(worker.taskId).catch(() => undefined);
      live.delete(worker.taskId);
    }
  }

  async function workerClose(handleId: string): Promise<void> {
    const worker = workers.get(handleId);
    if (!worker || worker.closed) return;
    worker.closed = true;
    await workerStop(handleId);
  }

  // Direct schema-validated `llm(prompt, options?)`.
  async function llm(prompt: string, options: {system?: unknown; model?: unknown; schema?: unknown} = {}): Promise<LlmAnswer> {
    if (!host.complete) {
      return {ok: false, text: '', error: 'Direct llm() completion is not configured on this workflow host.'};
    }
    if (signal.aborted) return {ok: false, text: '', error: WORKFLOW_TEXT.stopped};
    const model = modelOf(options.model);
    if (model instanceof Error) return {ok: false, text: '', error: model.message};
    const schema = options.schema;
    if (schema !== undefined && (typeof schema !== 'object' || schema === null || Array.isArray(schema))) {
      return {ok: false, text: '', error: 'schema must be a JSON Schema object.'};
    }
    const system = typeof options.system === 'string' && options.system.trim() ? options.system : undefined;
    try {
      const completed = await host.complete({
        prompt,
        ...(system ? {system} : {}),
        ...(model ? {model} : {}),
        ...(schema ? {schema: schema as Record<string, unknown>} : {}),
        signal,
      });
      if (!schema) {
        return {ok: true, text: completed.text, ...(completed.structured !== undefined ? {structured: completed.structured} : {})};
      }
      let value: unknown = completed.structured;
      if (value === undefined) {
        try {
          value = extractJsonFromText(completed.text);
        } catch (error) {
          return {
            ok: false,
            text: completed.text,
            error: `llm() response was not valid JSON for schema: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      const validationError = validateJsonSchema(value, schema as Record<string, unknown>);
      if (validationError) {
        return {ok: false, text: completed.text, error: `Schema validation failed: ${validationError}`};
      }
      return {ok: true, text: completed.text, structured: value};
    } catch (error) {
      return {ok: false, text: '', error: error instanceof Error ? error.message : String(error)};
    }
  }

  const phase = (title: string, meta: {phases?: {title?: unknown}[]} | null) => {
    const declared = (meta?.phases ?? []).map(entry => entry?.title);
    if (meta && !declared.includes(title)) throw new Error(`Unknown phase "${title}": declare it in meta.phases (${declared.map(name => JSON.stringify(name)).join(', ')}).`);
    current = title;
    phasesMarked.add(title);
  };

  const poolAcquire = async (poolName: string, limit: number) => {
    const leaseId = await pools.acquire(poolName, limit, signal);
    heldLeases.add(leaseId);
    return leaseId;
  };
  const poolRelease = (leaseId: string) => {
    heldLeases.delete(leaseId);
    pools.release(leaseId);
  };

  let parsedScript: ReturnType<typeof parseInputBlocks>;
  try {
    parsedScript = parseInputBlocks(script);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const durationMs = Date.now() - started;
    const answer = {
      text: workflowText({runId, status: 'failed', agents, phases: 0, durationMs, runDir, error: message}),
      details: {runId, runDir, ...(selection ? {status: 'failed', checkpoint: selection} : {})},
    };
    host.remember(runId, undefined);
    return answer;
  }

  const sandbox = await createSandbox({timeoutMs: Infinity, blockedMs: WORKFLOW_LIMITS.blockedMs,
    blockedMessage: workflowHotLoop(WORKFLOW_LIMITS.blockedMs),
    globals: {
      __workflow: {
        agent,
        phase,
        llm,
        workerStart,
        workerAsk,
        workerStop,
        workerClose,
        workerTaskId: (id: string) => workers.get(id)?.taskId ?? null,
        workerClosed: (id: string) => workers.get(id)?.closed ?? true,
        poolAcquire,
        poolRelease,
        finish: (value: unknown) => void (result = value),
      },
      __workflow_args: args,
      inputs: Object.freeze(parsedScript.inputs),
    }});
  const stopChildren = () => {
    for (const worker of workers.values()) {
      worker.closed = true;
      worker.turnController?.abort(new Error(WORKFLOW_TEXT.stopped));
    }
    void Promise.all([...live].map(id => host.stop(id).catch(() => {})));
  };
  signal.addEventListener('abort', stopChildren, {once: true});
  type Meta = {name?: unknown; phases?: unknown[]};
  let error: string | undefined, meta = null as Meta | null;
  try {
    await sandbox.run(GUEST_API);
    const body = parsedScript.code.replace(META, '$1const meta = globalThis.__workflow_meta =');
    const step = await sandbox.run(`__workflow.finish(await (async (args) => {\n${body}\n})(__workflow_args));`, {signal});
    error = step.error;
    meta = (sandbox.getGlobal('__workflow_meta') ?? null) as Meta | null;
  } finally {
    signal.removeEventListener('abort', stopChildren);
    // Clean up any persistent workers still open and release any leaked pool leases.
    await Promise.allSettled([...workers.keys()].map(id => workerClose(id)));
    for (const leaseId of [...heldLeases]) poolRelease(leaseId);
    // 12.7: a card still asked for a child is dismissed with the run.
    ended.abort(new Error(WORKFLOW_TEXT.ended));
    sandbox.dispose();
  }
  const status: WorkflowStatus = pauseReason ? 'paused' : signal.aborted ? 'interrupted' : error === undefined ? 'completed' : 'failed';
  const name = typeof meta?.name === 'string' && meta.name.trim() ? meta.name.trim() : undefined;
  const phases = Array.isArray(meta?.phases) ? meta.phases.length : phasesMarked.size, durationMs = Date.now() - started;
  if (!saved || status === 'completed') host.write(() => writeNewSessionTmpFile(host.taskDir, 'result.json', JSON.stringify({runId, ...name ? {name} : {}, status, phases, durationMs, agents,
    ...status === 'completed' ? {result: result ?? null} : {}, ...error === undefined ? {} : {error}}, null, 2), 'workflows', runId));
  const answer = {text: workflowText({runId, name, status, agents, phases, durationMs, runDir, result, error: pauseReason ?? (status === 'interrupted' ? WORKFLOW_TEXT.stopped : error)}),
    details: {runId, runDir, ...(selection ? {status, checkpoint: selection} : {})}};
  if (saved && status === 'completed') saved.finish(answer);
  if (!saved || !background || !signal.aborted || !host.closing?.()) host.remember(runId, undefined);
  return answer;
}
