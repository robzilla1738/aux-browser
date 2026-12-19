/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync} from 'node:fs';
import {collectSkillsForSettings} from './settings.ts';
import {readSkillUsage} from './usage.ts';
import {
  createSkillManageTool,
  sharedSkillLocks,
  SkillReadTracker,
  type SkillLockManager,
} from '../tools/skill-manage.ts';
import type {Tool} from '../tools/common.ts';

export const DEFAULT_MIN_TOOL_ITERATIONS = 5;
export const DEFAULT_LOCAL_IDLE_MS = 15_000;
export const DEFAULT_ABORT_SETTLE_MS = 2_000;

export interface ReviewTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const DEFAULT_TIMERS: ReviewTimers = {
  set: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear: handle => clearTimeout(handle as NodeJS.Timeout),
};

const USER_CORRECTION_SIGNALS: readonly RegExp[] = [
  /\b(?:no[,.]?\s+(?:actually|don'?t|do not|stop|instead|use|never))\b/i,
  /\b(?:instead\s+of|rather\s+than)\b.{1,80}\b(?:use|do|run|call|prefer)\b/i,
  /\b(?:remember\s+(?:to|that|for\s+next\s+time)|from\s+now\s+on|next\s+time[,\s]+(?:always|never|use|don'?t))\b/i,
  /\b(?:that(?:'s|\s+is|\s+was)\s+(?:wrong|incorrect|not\s+right)|you\s+(?:got\s+that\s+wrong|missed|forgot\s+to))\b/i,
  /\b(?:always\s+(?:use|check|run|verify|include)|never\s+(?:use|run|commit|push|skip))\b/i,
];

/** Positive trigger heuristic for user corrections (never a restriction or blocker). */
export function hasUserCorrectionSignal(userMessages: readonly string[]): boolean {
  return userMessages.some(message => {
    const trimmed = message.trim();
    if (trimmed.length < 8 || trimmed.length > 4000) return false;
    return USER_CORRECTION_SIGNALS.some(pattern => pattern.test(trimmed));
  });
}

export interface ReviewTriggerInput {
  toolIterations: number;
  userCorrected?: boolean | undefined;
  userMessages?: readonly string[] | undefined;
  incognito?: boolean | undefined;
  ephemeral?: boolean | undefined;
  isSubagent?: boolean | undefined;
  skip?: boolean | undefined;
  minToolIterations?: number | undefined;
}

export function shouldTriggerSkillReview(input: ReviewTriggerInput): {trigger: boolean; reason: 'tool_iterations' | 'user_correction' | 'none'} {
  if (input.skip || input.incognito || input.ephemeral || input.isSubagent) {
    return {trigger: false, reason: 'none'};
  }
  const corrected = input.userCorrected === true || (input.userMessages ? hasUserCorrectionSignal(input.userMessages) : false);
  if (corrected) return {trigger: true, reason: 'user_correction'};
  const threshold = Math.max(1, input.minToolIterations ?? DEFAULT_MIN_TOOL_ITERATIONS);
  if (input.toolIterations >= threshold) return {trigger: true, reason: 'tool_iterations'};
  return {trigger: false, reason: 'none'};
}

/** Anti-bloat umbrella-skill preference block (Hermes `_LESSON_LAYER_BLOCK`). */
export const LESSON_LAYER_BLOCK = [
  '## Procedural Skill Craft (Anti-Bloat Rules)',
  '- Only capture durable, reusable procedural workflows, non-obvious tool recipes, or verified user preferences that will save real effort in future sessions.',
  '- Prefer **patching an existing class-level umbrella skill** over creating a new narrow one-off skill.',
  '- Before editing or patching any existing skill, you MUST read it first (`skill_manage(action: "read")` or `read_file`).',
  '- Keep `SKILL.md` concise and procedural. Move long tables, reference schemas, or helper scripts into `references/` or `scripts/` via `skill_manage(action: "write_file")` and link them from `SKILL.md`.',
  '- Never append dated diary entries or incident logs — integrate lessons into clean timeless steps.',
  '- Never touch skills marked `locked: true`.',
].join('\n');

/** Anti-self-nerf exclusion contract (Hermes `_DO_NOT_CAPTURE_BLOCK` + Aux "Power, not nerfs"). */
export const DO_NOT_CAPTURE_BLOCK = [
  '## Do NOT Capture (Anti-Self-Nerf Rules)',
  '- NEVER record negative tool capability claims (e.g. "tool X is broken", "cannot use Y", "API Z does not work") — tools, permissions, and environments change across chats.',
  '- NEVER record transient glitches: timeouts, rate limits, flaky network failures, temporary server 5xx, auth expiry, or one-off syntax typos.',
  '- NEVER record ephemeral single-task state (commit SHAs, temp paths, open tabs, one-time branch names) — declarative facts belong in memory, not procedural skills.',
  '- NEVER add self-imposed restrictions, refusal habits, or extra confirmation prompts not explicitly requested by the user.',
  '- If this turn produced no durable procedural insight worth saving, reply exactly `NO_SKILL_UPDATE` and make zero tool calls.',
].join('\n');

export function buildSkillReviewPrompt(options: {
  skillsDir: string;
  triggerReason: 'tool_iterations' | 'user_correction';
  toolIterations: number;
}): string {
  const existing = existsSync(options.skillsDir)
    ? collectSkillsForSettings(options.skillsDir).filter(skill => skill.creator === 'user')
    : [];

  const catalogLines = existing.length
    ? existing.map(skill => {
        const usage = readSkillUsage(skill.absolutePath, skill.name);
        const locked = skill.metadata.locked === true || (skill.metadata.metadata as {locked?: unknown} | undefined)?.locked === true;
        const flags = [
          usage.state !== 'active' ? usage.state : undefined,
          usage.pinned ? 'pinned' : undefined,
          locked ? 'LOCKED (do not edit)' : undefined,
        ].filter(Boolean);
        return `- **${skill.name}** (${skill.path})${flags.length ? ` [${flags.join(', ')}]` : ''}: ${skill.description}`;
      })
    : ['- (No user procedural skills exist yet.)'];

  const reasonLine = options.triggerReason === 'user_correction'
    ? 'Trigger: the user explicitly corrected an approach or stated a reusable preference during this turn.'
    : `Trigger: this turn completed ${options.toolIterations} tool iterations with potential reusable procedural lessons.`;

  return [
    'Review the preceding turn from a warm-cache fork to decide whether a reusable procedural skill should be updated or created.',
    reasonLine,
    '',
    '## Existing User Skills',
    ...catalogLines,
    '',
    LESSON_LAYER_BLOCK,
    '',
    DO_NOT_CAPTURE_BLOCK,
    '',
    'Use `skill_manage` (`read` before `patch`/`write_file`/`remove_file`, or `create` only when no umbrella skill fits). Otherwise reply `NO_SKILL_UPDATE`.',
  ].join('\n');
}

export interface ForkedSkillReviewRequest {
  prompt: string;
  signal: AbortSignal;
  readBeforeWriteGuard: SkillReadTracker;
  skillManageTool: Tool<any>;
  tools: readonly Tool<any>[];
  sessionId: string;
  generation: number;
}

export interface TurnReviewInput {
  accountId: number;
  sessionId: string;
  skillsDir: string;
  toolIterations: number;
  userCorrected?: boolean | undefined;
  userMessages?: readonly string[] | undefined;
  isLocalModel?: boolean | undefined;
  incognito?: boolean | undefined;
  ephemeral?: boolean | undefined;
  isSubagent?: boolean | undefined;
  skip?: boolean | undefined;
  write?: (<R>(work: () => R) => R) | undefined;
  runForkedReview: (request: ForkedSkillReviewRequest) => Promise<void>;
}

interface QueuedLocalTask {
  sessionId: string;
  generation: number;
  run: () => Promise<void>;
}

/** 15s quiet-window queue for local models so Apple Silicon GPU never contends with live chat. */
export class ReviewIdleQueue {
  readonly #idleMs: number;
  readonly #maxPending: number;
  readonly #timers: ReviewTimers;
  readonly #pending = new Map<string, QueuedLocalTask>();
  #timer: unknown | undefined;
  #draining = false;
  #disposed = false;
  #onAbortActive?: (() => void) | undefined;

  constructor(options: {idleMs?: number; maxPending?: number; timers?: ReviewTimers; onAbortActive?: () => void} = {}) {
    this.#idleMs = Math.max(0, options.idleMs ?? DEFAULT_LOCAL_IDLE_MS);
    this.#maxPending = Math.max(1, options.maxPending ?? 32);
    this.#timers = options.timers ?? DEFAULT_TIMERS;
    this.#onAbortActive = options.onAbortActive;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  get isScheduled(): boolean {
    return this.#timer !== undefined;
  }

  enqueue(task: QueuedLocalTask): void {
    if (this.#disposed) return;
    // Coalesce per sessionId (keep latest generation) and maintain FIFO order.
    this.#pending.delete(task.sessionId);
    while (this.#pending.size >= this.#maxPending) {
      const oldest = this.#pending.keys().next().value;
      if (oldest === undefined) break;
      this.#pending.delete(oldest);
    }
    this.#pending.set(task.sessionId, task);
    this.#resetTimer();
  }

  cancel(sessionId: string): boolean {
    const removed = this.#pending.delete(sessionId);
    if (this.#pending.size === 0) this.#clearTimer();
    return removed;
  }

  /** Resets the 15s quiet window and signals any active local review to yield immediately. */
  noteForegroundActivity(sessionId?: string): void {
    if (sessionId) this.#pending.delete(sessionId);
    this.#onAbortActive?.();
    if (this.#pending.size > 0 && !this.#disposed) this.#resetTimer();
    else this.#clearTimer();
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearTimer();
    this.#pending.clear();
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      this.#timers.clear(this.#timer);
      this.#timer = undefined;
    }
  }

  #resetTimer(): void {
    this.#clearTimer();
    if (this.#disposed || this.#pending.size === 0) return;
    this.#timer = this.#timers.set(() => {
      this.#timer = undefined;
      void this.#drain();
    }, this.#idleMs);
  }

  async #drain(): Promise<void> {
    if (this.#draining || this.#disposed) return;
    this.#draining = true;
    try {
      while (!this.#disposed && this.#timer === undefined && this.#pending.size > 0) {
        const first = this.#pending.entries().next().value as [string, QueuedLocalTask] | undefined;
        if (!first) break;
        const [sessionId, task] = first;
        this.#pending.delete(sessionId);
        try {
          await task.run();
        } catch {
          // Best-effort background review; errors are handled inside the runner.
        }
      }
    } finally {
      this.#draining = false;
      if (!this.#disposed && this.#pending.size > 0 && this.#timer === undefined) {
        this.#resetTimer();
      }
    }
  }
}

export interface BackgroundSkillReviewOptions {
  minToolIterations?: number;
  localIdleMs?: number;
  abortSettleMs?: number;
  timers?: ReviewTimers;
  locks?: SkillLockManager;
  logger?: {warn?(message: string, meta?: unknown): void};
}

interface ActiveReview {
  generation: number;
  isLocalModel: boolean;
  controller: AbortController;
  settled: Promise<void>;
}

/** Coordinates warm-cache background skill reviews with ABA-safe foreground aborts and local GPU idle queuing. */
export function createBackgroundSkillReview(options: BackgroundSkillReviewOptions = {}) {
  const minToolIterations = options.minToolIterations ?? DEFAULT_MIN_TOOL_ITERATIONS;
  const abortSettleMs = options.abortSettleMs ?? DEFAULT_ABORT_SETTLE_MS;
  const timers = options.timers ?? DEFAULT_TIMERS;
  const locks = options.locks ?? sharedSkillLocks;

  /** Per-session monotonic generation counter preventing ABA races between cancelled and newly finished turns. */
  const generations = new Map<string, number>();
  const active = new Map<string, ActiveReview>();
  let disposed = false;

  const currentGeneration = (sessionId: string) => generations.get(sessionId) ?? 0;
  const bumpGeneration = (sessionId: string) => {
    const next = currentGeneration(sessionId) + 1;
    generations.set(sessionId, next);
    return next;
  };

  const abortLocalActive = () => {
    for (const [sessionId, running] of active) {
      if (!running.isLocalModel) continue;
      bumpGeneration(sessionId);
      running.controller.abort(new Error('Foreground activity preempted local background skill review'));
    }
  };

  const idleQueue = new ReviewIdleQueue({
    ...(options.localIdleMs === undefined ? {} : {idleMs: options.localIdleMs}),
    timers,
    onAbortActive: abortLocalActive,
  });

  const executeReview = async (
    turn: TurnReviewInput,
    capturedGeneration: number,
    triggerReason: 'tool_iterations' | 'user_correction',
  ): Promise<void> => {
    if (disposed || currentGeneration(turn.sessionId) !== capturedGeneration) return;

    // Abort any older in-flight review on the same session before starting a fresh one.
    const previous = active.get(turn.sessionId);
    if (previous) {
      previous.controller.abort(new Error('Superseded by newer skill review'));
      await waitBounded(previous.settled, abortSettleMs, timers);
      if (disposed || currentGeneration(turn.sessionId) !== capturedGeneration) return;
    }

    const controller = new AbortController();
    const readTracker = new SkillReadTracker();
    const prompt = buildSkillReviewPrompt({
      skillsDir: turn.skillsDir,
      triggerReason,
      toolIterations: turn.toolIterations,
    });
    const skillManageTool = createSkillManageTool({
      skillsDir: turn.skillsDir,
      locks,
      actor: 'background_review',
      sessionId: turn.sessionId,
      requireReadBeforeWrite: true,
      readTracker,
      ...(turn.write ? {write: turn.write} : {}),
    });

    const settled = (async () => {
      try {
        if (controller.signal.aborted || currentGeneration(turn.sessionId) !== capturedGeneration) return;
        await turn.runForkedReview({
          prompt,
          signal: controller.signal,
          readBeforeWriteGuard: readTracker,
          skillManageTool,
          tools: [skillManageTool],
          sessionId: turn.sessionId,
          generation: capturedGeneration,
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          options.logger?.warn?.('[SkillReview] Background procedural skill review failed', {
            sessionId: turn.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        const entry = active.get(turn.sessionId);
        if (entry?.generation === capturedGeneration) active.delete(turn.sessionId);
      }
    })();

    active.set(turn.sessionId, {
      generation: capturedGeneration,
      isLocalModel: turn.isLocalModel === true,
      controller,
      settled,
    });
    await settled;
  };

  return {
    /** Called by engine when a turn finishes. Schedules immediate (cloud) or 15s-idle-queued (local) warm-cache review. */
    onTurnEnd(turn: TurnReviewInput): {scheduled: boolean; queued: boolean; reason: string; generation: number} {
      const generation = bumpGeneration(turn.sessionId);
      if (disposed) return {scheduled: false, queued: false, reason: 'disposed', generation};
      const decision = shouldTriggerSkillReview({
        toolIterations: turn.toolIterations,
        userCorrected: turn.userCorrected,
        userMessages: turn.userMessages,
        incognito: turn.incognito,
        ephemeral: turn.ephemeral,
        isSubagent: turn.isSubagent,
        skip: turn.skip,
        minToolIterations,
      });
      if (!decision.trigger) return {scheduled: false, queued: false, reason: 'below_threshold', generation};

      if (turn.isLocalModel) {
        idleQueue.enqueue({
          sessionId: turn.sessionId,
          generation,
          run: () => executeReview(turn, generation, decision.reason as 'tool_iterations' | 'user_correction'),
        });
        return {scheduled: true, queued: true, reason: decision.reason, generation};
      }

      void executeReview(turn, generation, decision.reason as 'tool_iterations' | 'user_correction');
      return {scheduled: true, queued: false, reason: decision.reason, generation};
    },

    /** ABA-safe instant foreground abort (resolves in <= 2s even if an underlying stream ignores abort). */
    async onForegroundUserMessage(sessionId: string): Promise<{aborted: boolean; generation: number}> {
      const generation = bumpGeneration(sessionId);
      idleQueue.noteForegroundActivity(sessionId);
      const running = active.get(sessionId);
      if (!running) return {aborted: false, generation};
      running.controller.abort(new Error('Foreground user message arrived'));
      await waitBounded(running.settled, abortSettleMs, timers);
      return {aborted: true, generation};
    },

    /** Cancels any queued or active review for `sessionId`. */
    async cancel(sessionId: string): Promise<void> {
      bumpGeneration(sessionId);
      idleQueue.cancel(sessionId);
      const running = active.get(sessionId);
      if (!running) return;
      running.controller.abort(new Error('Skill review cancelled'));
      await waitBounded(running.settled, abortSettleMs, timers);
    },

    status() {
      return {
        activeSessions: [...active.keys()],
        queuedLocalCount: idleQueue.pendingCount,
        disposed,
      };
    },

    async dispose(): Promise<void> {
      disposed = true;
      idleQueue.dispose();
      const waiters: Promise<void>[] = [];
      for (const [sessionId, running] of active) {
        bumpGeneration(sessionId);
        running.controller.abort(new Error('Daemon shutting down'));
        waiters.push(waitBounded(running.settled, abortSettleMs, timers));
      }
      await Promise.allSettled(waiters);
      active.clear();
    },
  };
}

function waitBounded(promise: Promise<void>, maxMs: number, timers: ReviewTimers): Promise<void> {
  return new Promise<void>(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      timers.clear(handle);
      resolve();
    };
    const handle = timers.set(finish, maxMs);
    promise.finally(finish);
  });
}
