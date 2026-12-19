import {createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent} from '@earendil-works/pi-ai';
import type {StreamFn} from '@earendil-works/pi-agent-core';
import {zeroUsage} from '../data/turns.ts';
import {captureRateLimitHeaders, parseRetryAfterMs} from '../models/rate-limits.ts';

export interface Preemptible {
  streamFn: StreamFn;
  /** Ends the call that is streaming, if any. True when there was one. */
  preempt(): boolean;
}

export interface AwakeClock {
  /** Advance the clock sample and return cumulative awake milliseconds since creation/reset. */
  sample(): number;
  /** Current cumulative awake milliseconds without advancing. */
  awakeMs(): number;
  /** Total wall-clock milliseconds skipped as host sleep gaps. */
  sleepSkippedMs(): number;
  /** Reset cumulative awake time to 0 at the current wall/monotonic instant. */
  reset(): void;
}

export interface WatchdogOptions {
  enabled?: boolean;
  /** Window before the first token/delta arrives (ms). */
  firstTokenWindowMs?: number;
  /** Tighter window between subsequent chunks (ms). */
  chunkWindowMs?: number;
  /** Polling interval for watchdog checks (ms). */
  pollMs?: number;
  /** Whether to skip host sleep gaps (defaults to true for both cloud and local models). */
  sleepAware?: boolean;
  /** Wall-clock single-tick jump above which the gap is classified as host sleep (ms). */
  sleepGapMs?: number;
  /** Grace period to wait for stream EOF after a terminal finish_reason arrives before completing cleanly (ms). */
  terminalGraceMs?: number;
  now?: () => number;
  monotonicMs?: () => number;
}

export const DEFAULT_FIRST_TOKEN_CLOUD_MS = 180_000;
export const DEFAULT_FIRST_TOKEN_LOCAL_OR_REASONING_MS = 300_000;
export const DEFAULT_CHUNK_CLOUD_MS = 90_000;
export const DEFAULT_CHUNK_LOCAL_MS = 180_000;
export const DEFAULT_SLEEP_GAP_MS = 15_000;
export const DEFAULT_TERMINAL_GRACE_MS = 5_000;

/** macOS sleep-aware awake clock: ignores wall-clock jumps caused by host sleep/lid-close.
 * On macOS `process.hrtime.bigint()` uses `mach_absolute_time`, which pauses during system sleep
 * while `Date.now()` advances across the sleep gap. */
export function createAwakeClock(options: {
  now?: () => number;
  monotonicMs?: () => number;
  sleepGapMs?: number;
} = {}): AwakeClock {
  const now = options.now ?? (() => Date.now());
  const monotonicMs = options.monotonicMs ?? (options.now ? undefined : () => Number(process.hrtime.bigint() / 1_000_000n));
  const sleepGapMs = options.sleepGapMs ?? DEFAULT_SLEEP_GAP_MS;
  let lastWall = now();
  let lastMono = monotonicMs ? monotonicMs() : 0;
  let awake = 0;
  let skipped = 0;

  return {
    sample(): number {
      const currentWall = now();
      const wallDelta = Math.max(0, currentWall - lastWall);
      lastWall = currentWall;
      if (monotonicMs) {
        const currentMono = monotonicMs();
        const monoDelta = Math.max(0, currentMono - lastMono);
        lastMono = currentMono;
        if (wallDelta > sleepGapMs && wallDelta - monoDelta > sleepGapMs / 2) {
          awake += monoDelta;
          skipped += wallDelta - monoDelta;
        } else {
          awake += wallDelta;
        }
      } else if (wallDelta > sleepGapMs) {
        // Without a separate monotonic source, a single tick jump > sleepGapMs indicates host sleep.
        skipped += wallDelta;
      } else {
        awake += wallDelta;
      }
      return awake;
    },
    awakeMs(): number {
      return awake;
    },
    sleepSkippedMs(): number {
      return skipped;
    },
    reset(): void {
      lastWall = now();
      if (monotonicMs) lastMono = monotonicMs();
      awake = 0;
    },
  };
}

/** Detect models served locally on this Mac (Ollama, LM Studio, MLX, vLLM, loopback baseUrl). */
export function isLocalModel(model: {provider?: string; baseUrl?: string; id?: string}): boolean {
  const provider = (model.provider ?? '').toLowerCase();
  if (/^(?:ollama|lmstudio|lm-studio|llama|llamacpp|mlx|vllm|local)/.test(provider)) return true;
  const baseUrl = (model.baseUrl ?? '').toLowerCase();
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/.test(baseUrl)) return true;
  return false;
}

/** True if the assistant message contains any non-empty visible text, tool call, or image block. */
export function hasVisibleReply(message: {content?: readonly unknown[]}): boolean {
  if (!Array.isArray(message.content)) return false;
  for (const part of message.content) {
    if (!part || typeof part !== 'object') continue;
    const item = part as {type?: string; text?: unknown};
    if (item.type === 'toolCall' || item.type === 'image') return true;
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0) return true;
  }
  return false;
}

/** True when a non-error stream ended with 0 visible text and 0 tool calls after streaming invisible deltas (thinking/whitespace). */
export function isInvisibleDeltaReply(message: AssistantMessage, sawActivity: boolean): boolean {
  if (message.stopReason !== 'stop') return false;
  if (hasVisibleReply(message)) return false;
  return sawActivity || message.content.length > 0;
}

/** What a reply cut short by a steer keeps of what had arrived. */
export function preemptedReply(partial: AssistantMessage, finished: ReadonlySet<number>): AssistantMessage {
  const content = partial.content.filter((part, index) => finished.has(index) || (index === partial.content.length - 1 && part.type === 'text'));
  while (content.at(-1)?.type === 'thinking') content.pop();
  return {...partial, content, stopReason: content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop'};
}

function responseWait(headers: Headers): number | undefined {
  return parseRetryAfterMs(headers);
}

function terminalReasonOf(message: AssistantMessage | undefined): 'stop' | 'length' | 'toolUse' | undefined {
  if (!message) return undefined;
  const raw = (message as {rawStopReason?: unknown}).rawStopReason;
  const stop = message.stopReason;
  if (raw && (stop === 'stop' || stop === 'length' || stop === 'toolUse')) return stop;
  return undefined;
}

/** `inner` is the session's model stream; the loop has no default of its own. */
export function preemptible(
  inner: StreamFn | undefined,
  {waitForProviderOnAbort = false, watchdog}: {waitForProviderOnAbort?: boolean; watchdog?: WatchdogOptions} = {},
): Preemptible {
  let current: (() => void) | undefined;
  const streamFn: StreamFn = (model, context, options = {}) => {
    if (!inner) throw Error('No model stream: the session needs its streamFn.');
    const call = new AbortController(), outer = options.signal, out = createAssistantMessageEventStream();
    let partial: AssistantMessage | undefined, ended = false;
    let watchdogTimer: ReturnType<typeof setInterval> | undefined;
    let watchdogFailed = false;
    let sawFirstDelta = false;
    let sawPendingStopReason = false;
    let sawTerminalChunk = false;
    let terminalObservedAt: number | undefined;
    let sawStreamActivity = false;
    let sawHttpResponse = false;
    const finished = new Set<number>();

    // Real pi-ai adapters (anthropic-messages, openai-completions, openai-responses) mutate
    // `partial.rawStopReason` and `partial.stopReason` IN PLACE when finish_reason / message_delta
    // arrives without emitting another event until EOF, so evaluate live `partial` dynamically.
    const isTerminalNow = (): boolean => {
      if (sawTerminalChunk) return true;
      if (!partial) return false;
      const term = terminalReasonOf(partial);
      if (term || (sawPendingStopReason && (partial.stopReason === 'stop' || partial.stopReason === 'length' || partial.stopReason === 'toolUse'))) {
        sawTerminalChunk = true;
        return true;
      }
      return false;
    };

    const clearWatchdog = () => {
      if (watchdogTimer !== undefined) {
        clearInterval(watchdogTimer);
        watchdogTimer = undefined;
      }
    };
    const finish = () => {
      if (ended) return;
      ended = true;
      current = undefined;
      clearWatchdog();
      outer?.removeEventListener('abort', follow);
    };
    const completeTerminal = (message: AssistantMessage, reason: 'stop' | 'length' | 'toolUse') => {
      if (ended) return;
      finish();
      const doneMessage: AssistantMessage = {...message, stopReason: reason};
      out.push({type: 'done', reason, message: doneMessage});
      out.end(doneMessage);
      call.abort();
    };
    const fail = (reason: 'aborted' | 'error', errorMessage: string) => {
      if (ended) return;
      finish();
      const message: AssistantMessage = {...(partial ?? {role: 'assistant', content: [], api: model.api, provider: model.provider,
        model: model.id, usage: zeroUsage(), timestamp: Date.now()}), stopReason: reason, errorMessage};
      out.push({type: 'error', reason, error: message});
      out.end(message);
    };
    const follow = () => {
      call.abort(outer?.reason);
      // CLI adapters drain their supervised process and Aux tool work before reporting the end.
      if (!waitForProviderOnAbort) fail('aborted', 'Request was aborted');
    };
    const cut = () => {
      if (ended || !partial) return false;
      const message = preemptedReply(partial, finished);
      finish();
      if (message.content.length === 0) {
        const aborted: AssistantMessage = {...message, stopReason: 'aborted', errorMessage: 'Request was preempted before visible output'};
        out.push({type: 'error', reason: 'aborted', error: aborted});
        out.end(aborted);
      } else {
        out.push({type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message});
        out.end(message);
      }
      call.abort();
      return true;
    };
    current = cut;
    if (outer?.aborted) {
      call.abort(outer.reason);
      fail('aborted', 'Request was aborted');
      return out;
    }
    outer?.addEventListener('abort', follow, {once: true});

    // Dual-window stall watchdog with macOS sleep-aware awake clock (skipped for provider-CLI streams).
    const isCliStream = model.api === 'aux-provider-cli';
    const watchdogEnabled = !isCliStream && watchdog?.enabled !== false;
    const local = isLocalModel(model);
    const reasoning = Boolean(model.reasoning) || (options.reasoning !== undefined && String(options.reasoning) !== 'off');
    const firstTokenWindowMs = watchdog?.firstTokenWindowMs
      ?? (local || reasoning ? DEFAULT_FIRST_TOKEN_LOCAL_OR_REASONING_MS : DEFAULT_FIRST_TOKEN_CLOUD_MS);
    const chunkWindowMs = watchdog?.chunkWindowMs
      ?? (local ? DEFAULT_CHUNK_LOCAL_MS : DEFAULT_CHUNK_CLOUD_MS);
    const terminalGraceMs = watchdog?.terminalGraceMs ?? DEFAULT_TERMINAL_GRACE_MS;
    const sleepAware = watchdog?.sleepAware ?? true;
    const now = watchdog?.now ?? (() => Date.now());
    const clock = sleepAware
      ? createAwakeClock({
        now,
        ...watchdog?.monotonicMs ? {monotonicMs: watchdog.monotonicMs} : {},
        ...watchdog?.sleepGapMs !== undefined ? {sleepGapMs: watchdog.sleepGapMs} : {},
      })
      : undefined;
    let lastProgressMs = clock ? clock.awakeMs() : now();

    const markProgress = () => {
      lastProgressMs = clock ? clock.sample() : now();
    };

    if (watchdogEnabled) {
      const shortest = Math.min(firstTokenWindowMs, chunkWindowMs, terminalGraceMs);
      const pollMs = watchdog?.pollMs ?? Math.min(2000, Math.max(10, Math.floor(shortest / 4)));
      watchdogTimer = setInterval(() => {
        if (ended) return;
        const currentMs = clock ? clock.sample() : now();
        if (isTerminalNow()) {
          // Terminal-chunk guard: finish_reason already arrived (possibly via in-place mutation of `partial`),
          // so never fail as a stall; wait `terminalGraceMs` from when terminal state was first observed.
          terminalObservedAt ??= currentMs;
          if (currentMs - terminalObservedAt >= terminalGraceMs && partial) {
            if (hasVisibleReply(partial)) {
              const reason = terminalReasonOf(partial) ?? (partial.content.some(p => p.type === 'toolCall') ? 'toolUse' : 'stop');
              completeTerminal(partial, reason);
            } else {
              fail('error', 'The provider stream ended without visible output (invisible deltas).');
              call.abort();
            }
          }
          return;
        }
        const elapsed = currentMs - lastProgressMs;
        const limit = sawFirstDelta ? chunkWindowMs : firstTokenWindowMs;
        if (elapsed >= limit) {
          watchdogFailed = true;
          const message = sawFirstDelta
            ? `Provider stream stalled after ${Math.round(elapsed / 1000)}s without chunks (timed out).`
            : `Provider timed out after ${Math.round(elapsed / 1000)}s waiting for first token.`;
          fail('error', message);
          call.abort();
        }
      }, pollMs);
      watchdogTimer.unref?.();
    }

    void (async () => {
      try {
        let status: number | undefined, wait: number | undefined, refused = false;
        const routeKey = `${model.provider}:${model.baseUrl ?? ''}:${model.id}`;
        // These HTTP adapters accept a fetch override. WebSocket, CLI and other transports keep
        // their own implementation. The provider still receives its exact response.
        const http = [
          'openai-completions',
          'openai-responses',
          'anthropic-messages',
          'azure-openai-responses',
          'openai-codex-responses',
          'mistral-conversations',
          'pi-messages',
        ].includes(model.api);
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const response = await (options.fetch ?? globalThis.fetch)(input, init);
          sawHttpResponse = true;
          status = response.status;
          captureRateLimitHeaders(model.provider, response.headers, {routeKey});
          wait = status === 429 ? responseWait(response.headers) : undefined;
          refused = response.headers.get('x-should-retry') === 'false';
          markProgress();
          return response;
        };
        const source = await inner(model, context, {...options, ...http ? {fetch} : {}, signal: call.signal});
        for await (const event of source as AsyncIterable<AssistantMessageEvent>) {
          if (ended) break;
          markProgress();
          if ('partial' in event) {
            partial = event.partial;
            if ((partial.stopReason as string | undefined) === 'pending') sawPendingStopReason = true;
            if (isTerminalNow()) terminalObservedAt ??= lastProgressMs;
          }
          if (
            event.type === 'text_start' || event.type === 'text_delta'
            || event.type === 'thinking_start' || event.type === 'thinking_delta'
            || event.type === 'toolcall_start' || event.type === 'toolcall_delta'
          ) {
            sawFirstDelta = true;
            sawStreamActivity = true;
          }
          if (event.type === 'text_end' || event.type === 'thinking_end' || event.type === 'toolcall_end') {
            finished.add(event.contentIndex);
            sawStreamActivity = true;
          }
          if (event.type === 'done' || event.type === 'error') {
            if (event.type === 'done') {
              if (!isCliStream && isInvisibleDeltaReply(event.message, sawStreamActivity || sawHttpResponse)) {
                fail('error', 'The provider stream ended without visible output (invisible deltas).');
                return;
              }
              finish();
              out.push(event);
              out.end(event.message);
              return;
            }
            // Terminal-chunk guard: if a real finish_reason already arrived before a trailing socket glitch, keep the reply.
            if (isTerminalNow() && partial && !refused && status !== 429 && status !== 401 && status !== 403 && !event.error.errorMessage?.includes('aborted')) {
              const reason = terminalReasonOf(partial) ?? (partial.content.some(p => p.type === 'toolCall') ? 'toolUse' : 'stop');
              if (hasVisibleReply(partial)) {
                completeTerminal(partial, reason);
                return;
              }
            }
            finish();
            if (event.error.stopReason === 'error') {
              let advice = '';
              if (refused) advice = ' Provider declined automatic retry.';
              else if (status === 429 && wait !== undefined) advice = ` (429 Retry-After-ms: ${wait})`;
              if (status === 401 || status === 403) advice += ` Check the ${model.provider} connection in Settings › Models.`;
              if (status === 429 && /insufficient.?(?:quota|credit)|quota exhausted|payment required/i.test(event.error.errorMessage ?? '')) advice += ` Check quota on your ${model.provider} connection.`;
              if (advice) {
                const error = {...event.error, errorMessage: (event.error.errorMessage || 'Provider request failed.') + advice};
                out.push({...event, error});
                out.end(error);
                return;
              }
            }
            out.push(event);
            out.end(event.error);
            return;
          }
          out.push(event);
        }
        if (ended) return;
        if (isTerminalNow() && partial && !call.signal.aborted && hasVisibleReply(partial)) {
          const reason = terminalReasonOf(partial) ?? (partial.content.some(p => p.type === 'toolCall') ? 'toolUse' : 'stop');
          completeTerminal(partial, reason);
          return;
        }
        if (watchdogFailed) return;
        if (call.signal.aborted) fail('aborted', 'Request was aborted');
        else fail('error', 'The provider stream ended early.');
      } catch (error) {
        if (ended || watchdogFailed) return;
        if (isTerminalNow() && partial && !call.signal.aborted && hasVisibleReply(partial)) {
          const reason = terminalReasonOf(partial) ?? (partial.content.some(p => p.type === 'toolCall') ? 'toolUse' : 'stop');
          completeTerminal(partial, reason);
          return;
        }
        if (call.signal.aborted) fail('aborted', 'Request was aborted');
        else fail('error', error instanceof Error ? error.message : String(error));
      }
    })();
    return out;
  };
  return {streamFn, preempt: () => current?.() ?? false};
}
