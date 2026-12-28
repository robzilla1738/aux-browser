import {clampThinkingLevel, normalizeContext, type Api, type Model, type ModelThinkingLevel, type Usage} from '@earendil-works/pi-ai';
import {createHash} from 'node:crypto';
import {ONE_SHOT_CALL} from '../prompts/background.ts';
import {isRateLimited, isRetryable} from '../engine/session.ts';
import {computeRetryDelay, isTimeoutError, isUnreachableError, MAX_TIMEOUT_RETRIES, runWithMultiKeyRotation, sleepWithSignal, UNREACHABLE_WINDOW_MS} from './rate-limits.ts';

export const MODEL_UNAVAILABLE = 'The selected provider model is unavailable.';

type Selection = {provider: string; modelId: string};
export interface OneShotModels {
  accountId?: number | string;
  resolve(modelId: string, provider: string): Promise<{model: Model<Api>; apiKey?: string | undefined} | undefined>;
  streamSimple(model: Model<Api>, context: object, options: object): Promise<unknown> | unknown;
}
export interface OneShotReply {
  text: string;
  stopReason: string;
  errorMessage?: string;
  usage?: Usage;
}

/** Keep each background workflow on a stable provider cache route, without creating a native CLI chat. */
export function completionAffinity(model: {api?: string}, scope: string | undefined): {sessionId?: string} {
  return scope && model.api !== 'aux-provider-cli' ? {sessionId: createHash('sha256').update(scope).digest('hex')} : {};
}

type Sized = {contextWindow: number; maxTokens: number};
/** The room a judgment's answer keeps: the model's output size, at most a quarter of its window. */
export const answerRoom = (model: Sized) => Math.max(1, Math.min(model.maxTokens, Math.floor(model.contextWindow / 4)));
// Keep the usual provider margin on large windows and scale it on local models.
const requestRoom = (model: Sized, system: string) =>
  model.contextWindow - Math.min(8192, Math.ceil(model.contextWindow / 8)) - Math.ceil(Buffer.byteLength(system) / 4);
/** The tokens of input a one-shot may send `model`: its window less the answer's room, the system prompt and the provider
 * layer's margin. */
export const inputTokens = (model: Sized, system: string) => Math.max(0, requestRoom(model, system) - answerRoom(model));

/** Asks `selection`'s model once. A selection the account cannot use now is refused with `MODEL_UNAVAILABLE`. `text` may be
 * made for the model resolved (sized with `inputTokens`); `maxTokens: null` leaves the answer the model's own output size;
 * `maxTokens: 'fit'` reserves the space actually used by a sized code request (three bytes per token). */
export async function oneShot(models: OneShotModels, selection: Selection, {system, text, maxTokens = ONE_SHOT_CALL.maxTokens, reasoning = ONE_SHOT_CALL.reasoning, signal, cacheScope, temperature, serviceTier, responseSchema}:
  {system: string; text: string | ((model: Model<Api>) => string); maxTokens?: number | null | 'fit'; reasoning?: string; signal?: AbortSignal | undefined; cacheScope?: string; temperature?: number | undefined; serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | undefined; responseSchema?: {name: string; schema: Record<string, unknown>; strict?: boolean} | undefined}): Promise<OneShotReply> {
  signal?.throwIfAborted();
  const resolved = await models.resolve(selection.modelId, selection.provider);
  signal?.throwIfAborted();
  if (!resolved) throw new Error(MODEL_UNAVAILABLE);
  // The provider layer takes the normalised transcript, the system prompt folded in as its first message.
  const input = typeof text === 'string' ? text : text(resolved.model), effort = clampThinkingLevel(resolved.model, reasoning as ModelThinkingLevel);
  // Reasoning models spend output tokens on thinking before emitting text; keep at least ONE_SHOT_CALL.maxTokens of headroom.
  const limit = maxTokens === 'fit'
    ? Math.min(resolved.model.maxTokens, requestRoom(resolved.model, system) - Math.ceil(Buffer.byteLength(input) / 3))
    : maxTokens === null ? null : effort !== 'off' ? Math.max(maxTokens, ONE_SHOT_CALL.maxTokens) : maxTokens;
  const context = normalizeContext({systemPrompt: system, messages: [{role: 'user', content: [{type: 'text', text: input}], timestamp: Date.now()}]});
  const reply = await runWithMultiKeyRotation(
    {
      accountId: models.accountId,
      provider: resolved.model.provider ?? selection.provider,
      api: resolved.model.api,
      rawApiKey: resolved.apiKey,
      signal,
    },
    async apiKey => {
      const stream = await models.streamSimple(resolved.model, context, {
        ...effort !== 'off' ? {reasoning: effort} : {},
        ...limit === null ? {} : {maxTokens: limit},
        ...temperature !== undefined ? {temperature} : {},
        ...serviceTier ? {serviceTier} : {},
        ...responseSchema ? {responseSchema} : {},
        ...completionAffinity(resolved.model, cacheScope),
        ...apiKey ? {apiKey} : {},
        ...signal ? {signal} : {},
      });
      return (stream as {result(): Promise<{content: {type: string; text?: string}[]; stopReason: string; errorMessage?: string; usage?: Usage}>}).result();
    },
  );
  return {text: reply.content.filter(part => part.type === 'text').map(part => part.text ?? '').join(''), stopReason: reply.stopReason,
    ...reply.errorMessage ? {errorMessage: reply.errorMessage} : {}, ...reply.usage ? {usage: reply.usage} : {}};
}

export interface RetryOneShotOptions {
  system: string;
  text: string | ((model: Model<Api>) => string);
  maxTokens?: number | null | 'fit';
  reasoning?: string;
  signal?: AbortSignal | undefined;
  cacheScope?: string;
  temperature?: number | undefined;
  serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | undefined;
  responseSchema?: {name: string; schema: Record<string, unknown>; strict?: boolean} | undefined;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  unreachableWindowMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

/** Retries a stateless one-shot completion on transient provider/network failures with ±25% jitter,
 * a 15m Retry-After cap, max 3 timeout retries, and a separate unreachable recovery window. */
export async function retryOneShot(
  models: OneShotModels,
  selection: Selection,
  options: RetryOneShotOptions,
): Promise<OneShotReply> {
  const maxRetries = options.maxRetries ?? 3;
  const policy = {baseDelayMs: options.baseDelayMs ?? 1500, maxDelayMs: options.maxDelayMs ?? 30_000};
  const unreachableWindowMs = options.unreachableWindowMs ?? UNREACHABLE_WINDOW_MS;
  const sleep = options.sleep ?? sleepWithSignal;
  const now = options.now ?? (() => Date.now());
  let generalAttempts = 0;
  let timeoutAttempts = 0;
  let unreachableAttempts = 0;
  let unreachableSince: number | undefined;

  while (true) {
    options.signal?.throwIfAborted();
    let reply: OneShotReply | undefined;
    let thrown: unknown;
    try {
      reply = await oneShot(models, selection, options);
    } catch (error) {
      thrown = error;
    }
    if (options.signal?.aborted) {
      if (thrown) throw thrown;
      return reply!;
    }
    const errorMessage = thrown !== undefined
      ? (thrown instanceof Error ? thrown.message : String(thrown))
      : reply?.stopReason === 'error'
        ? (reply.errorMessage ?? 'Provider request failed.')
        : undefined;
    if (errorMessage === undefined) return reply!;
    if (errorMessage === MODEL_UNAVAILABLE || !isRetryable(errorMessage)) {
      if (thrown !== undefined) throw thrown;
      return reply!;
    }

    let attemptIndex: number;
    if (isUnreachableError(errorMessage)) {
      unreachableSince ??= now();
      if (now() - unreachableSince >= unreachableWindowMs) {
        if (thrown !== undefined) throw thrown;
        return reply!;
      }
      unreachableAttempts += 1;
      attemptIndex = unreachableAttempts;
    } else if (isTimeoutError(errorMessage)) {
      timeoutAttempts += 1;
      generalAttempts += 1;
      if (timeoutAttempts > MAX_TIMEOUT_RETRIES || generalAttempts > maxRetries) {
        if (thrown !== undefined) throw thrown;
        return reply!;
      }
      attemptIndex = generalAttempts;
    } else {
      generalAttempts += 1;
      if (generalAttempts > maxRetries) {
        if (thrown !== undefined) throw thrown;
        return reply!;
      }
      attemptIndex = generalAttempts;
    }

    const delayMs = computeRetryDelay(errorMessage, policy, attemptIndex, {
      rateLimited: isRateLimited(errorMessage),
      ...(options.random ? {random: options.random} : {}),
    });
    if (unreachableSince !== undefined && isUnreachableError(errorMessage)) {
      const remaining = unreachableWindowMs - (now() - unreachableSince);
      if (remaining <= 0) {
        if (thrown !== undefined) throw thrown;
        return reply!;
      }
      await sleep(Math.min(delayMs, remaining), options.signal);
    } else {
      await sleep(delayMs, options.signal);
    }
  }
}
