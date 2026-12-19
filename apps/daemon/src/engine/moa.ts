// Opt-in `/moa <prompt>` Multi-Model Synthesis (Mixture-of-Agents):
// Fans out a prompt to selected or configured models in parallel via `oneShot`, then synthesizes
// one unified answer with structured expandable source attribution (`auxMoa`).
import type {Usage} from '@earendil-works/pi-ai';
import {oneShot, type OneShotModels, type OneShotReply} from '../models/one-shot.ts';

export interface MoaModelSelection {
  provider: string;
  modelId: string;
  displayName?: string;
}

export interface MoaModelResponse {
  provider: string;
  modelId: string;
  displayName: string;
  text: string;
  durationMs: number;
  status: 'ok' | 'error';
  error?: string;
  usage?: Usage;
}

export interface MoaAttribution {
  prompt: string;
  synthesizer: {provider: string; modelId: string; displayName: string};
  synthesizerFallback?: boolean;
  synthesizerError?: string;
  requestedSynthesizer?: {provider: string; modelId: string; displayName: string};
  durationMs: number;
  models: MoaModelResponse[];
}

export interface MoaResult {
  answer: string;
  attribution: MoaAttribution;
  usage?: Usage;
}

const MEMBER_SYSTEM = [
  'Answer the user request directly, accurately, and concisely.',
  'Include concrete facts, code, or trade-offs where helpful. Skip filler.',
].join(' ');

const SYNTHESIZER_SYSTEM = [
  'You are synthesizing answers from multiple independent AI models to produce one superior, unified response.',
  'Combine the strongest verified details from each model, resolve contradictions explicitly, drop repetition, and deliver one clean final answer.',
  'Do not mention internal prompt mechanics; focus on giving the clearest, most accurate answer possible.',
].join(' ');

/** Parses optional `--models p1/m1,p2/m2` prefix out of `/moa` arguments. */
export function parseMoaArgs(raw: string): {prompt: string; explicitModels: MoaModelSelection[]} {
  const trimmed = raw.trim();
  const flagMatch = /^--models(?:=|\s+)([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!flagMatch) return {prompt: trimmed, explicitModels: []};
  const specs = flagMatch[1]!.split(',').map(part => part.trim()).filter(Boolean);
  const explicitModels: MoaModelSelection[] = [];
  for (const spec of specs) {
    const slash = spec.indexOf('/');
    if (slash > 0 && slash < spec.length - 1) {
      explicitModels.push({provider: spec.slice(0, slash), modelId: spec.slice(slash + 1)});
    }
  }
  return {prompt: (flagMatch[2] ?? '').trim(), explicitModels};
}

function mergeUsage(list: readonly (Usage | undefined)[]): Usage | undefined {
  const valid = list.filter((item): item is Usage => !!item && typeof item.totalTokens === 'number');
  if (!valid.length) return undefined;
  return valid.reduce<Usage>((acc, item) => ({
    input: acc.input + item.input,
    output: acc.output + item.output,
    cacheRead: acc.cacheRead + item.cacheRead,
    cacheWrite: acc.cacheWrite + item.cacheWrite,
    totalTokens: acc.totalTokens + item.totalTokens,
    cost: {
      input: acc.cost.input + item.cost.input,
      output: acc.cost.output + item.cost.output,
      cacheRead: acc.cost.cacheRead + item.cost.cacheRead,
      cacheWrite: acc.cost.cacheWrite + item.cost.cacheWrite,
      total: acc.cost.total + item.cost.total,
    },
  }), {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
}

function dedupeModels(list: readonly MoaModelSelection[]): MoaModelSelection[] {
  const seen = new Set<string>();
  const out: MoaModelSelection[] = [];
  for (const item of list) {
    const key = `${item.provider}/${item.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export async function runMoa(options: {
  prompt: string;
  models: readonly MoaModelSelection[];
  synthesizer?: MoaModelSelection | undefined;
  modelManager: OneShotModels;
  signal?: AbortSignal | undefined;
  cacheScope?: string | undefined;
  /** A model's name as the model picker shows it, for a member or synthesizer chosen without one. */
  nameOf?: (provider: string, modelId: string) => string | undefined;
  callModel?: (selection: MoaModelSelection, args: {system: string; text: string; maxTokens: number | null; reasoning: string; signal?: AbortSignal; cacheScope?: string}) => Promise<OneShotReply>;
}): Promise<MoaResult> {
  const prompt = options.prompt.trim();
  if (!prompt) throw new Error('Enter a prompt after /moa.');

  const selections = dedupeModels(options.models).slice(0, 8);
  if (selections.length === 0) {
    throw new Error('No configured models available for multi-model synthesis.');
  }

  const startedAt = Date.now();
  const invoke = options.callModel
    ?? ((selection: MoaModelSelection, args: {system: string; text: string; maxTokens: number | null; reasoning: string; signal?: AbortSignal; cacheScope?: string}) =>
      oneShot(options.modelManager, selection, args));

  // Fan out to all selected models in parallel.
  const settled = await Promise.all(selections.map(async (selection): Promise<MoaModelResponse> => {
    const modelStart = Date.now();
    const displayName = selection.displayName ?? options.nameOf?.(selection.provider, selection.modelId) ?? `${selection.provider}/${selection.modelId}`;
    try {
      const reply = await invoke(selection, {
        system: MEMBER_SYSTEM,
        text: prompt,
        maxTokens: null,
        reasoning: 'low',
        ...(options.signal ? {signal: options.signal} : {}),
        ...(options.cacheScope ? {cacheScope: `${options.cacheScope}:moa:${selection.provider}:${selection.modelId}`} : {}),
      });
      if (reply.stopReason === 'error' && !reply.text.trim()) {
        return {
          provider: selection.provider,
          modelId: selection.modelId,
          displayName,
          text: '',
          durationMs: Math.max(0, Date.now() - modelStart),
          status: 'error',
          error: reply.errorMessage ?? 'Model returned an error.',
          ...(reply.usage ? {usage: reply.usage} : {}),
        };
      }
      return {
        provider: selection.provider,
        modelId: selection.modelId,
        displayName,
        text: reply.text.trim(),
        durationMs: Math.max(0, Date.now() - modelStart),
        status: 'ok',
        ...(reply.usage ? {usage: reply.usage} : {}),
      };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return {
        provider: selection.provider,
        modelId: selection.modelId,
        displayName,
        text: '',
        durationMs: Math.max(0, Date.now() - modelStart),
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  options.signal?.throwIfAborted();
  const succeeded = settled.filter(item => item.status === 'ok' && item.text.length > 0);
  if (succeeded.length === 0) {
    const firstErr = settled.find(item => item.error)?.error ?? 'All selected models failed.';
    throw new Error(`Multi-model synthesis failed: ${firstErr}`);
  }

  const synthChoice: MoaModelSelection = options.synthesizer
    ?? {provider: succeeded[0]!.provider, modelId: succeeded[0]!.modelId, displayName: succeeded[0]!.displayName};
  const synthDisplay = synthChoice.displayName ?? options.nameOf?.(synthChoice.provider, synthChoice.modelId) ?? `${synthChoice.provider}/${synthChoice.modelId}`;

  let answer = succeeded[0]!.text;
  let synthUsage: Usage | undefined;
  let finalSynthesizer = {provider: succeeded[0]!.provider, modelId: succeeded[0]!.modelId, displayName: succeeded[0]!.displayName};
  let synthesizerFallback = false;
  let synthesizerError: string | undefined;

  if (succeeded.length >= 2) {
    const synthesisInput = [
      `Original prompt:\n${prompt}`,
      '',
      ...succeeded.map((item, idx) => `--- Model ${idx + 1}: ${item.displayName} ---\n${item.text}`),
      '',
      'Synthesize the best unified answer to the original prompt.',
    ].join('\n');
    try {
      const synthReply = await invoke(synthChoice, {
        system: SYNTHESIZER_SYSTEM,
        text: synthesisInput,
        maxTokens: null,
        reasoning: 'medium',
        ...(options.signal ? {signal: options.signal} : {}),
        ...(options.cacheScope ? {cacheScope: `${options.cacheScope}:moa:synth`} : {}),
      });
      if (synthReply.stopReason !== 'error' && synthReply.text.trim()) {
        answer = synthReply.text.trim();
        synthUsage = synthReply.usage;
        finalSynthesizer = {provider: synthChoice.provider, modelId: synthChoice.modelId, displayName: synthDisplay};
      } else {
        synthesizerFallback = true;
        synthesizerError = synthReply.errorMessage ?? 'Synthesizer returned an empty response.';
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      synthesizerFallback = true;
      synthesizerError = error instanceof Error ? error.message : String(error);
    }
  } else {
    // Only one model succeeded: attribute truthfully to the model that produced the answer.
    finalSynthesizer = {provider: succeeded[0]!.provider, modelId: succeeded[0]!.modelId, displayName: succeeded[0]!.displayName};
  }

  const totalUsage = mergeUsage([...settled.map(item => item.usage), synthUsage]);
  return {
    answer,
    attribution: {
      prompt,
      synthesizer: finalSynthesizer,
      ...(synthesizerFallback ? {
        synthesizerFallback: true,
        synthesizerError: synthesizerError ?? 'Synthesizer failed.',
        requestedSynthesizer: {provider: synthChoice.provider, modelId: synthChoice.modelId, displayName: synthDisplay},
      } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      models: settled,
    },
    ...(totalUsage ? {usage: totalUsage} : {}),
  };
}
