import {clampThinkingLevel, type Api, type Model, type ModelThinkingLevel} from '@earendil-works/pi-ai';
import {THINKING_ORDER} from '../../../shared/thinking-level.ts';
import {runWithMultiKeyRotation} from '../models/rate-limits.ts';
import {ONE_SHOT_CALL} from '../prompts/background.ts';

type Selection = {provider: string; modelId: string; thinkingLevel?: string};
type Reply = {content: {type: string; text?: string}[]; stopReason: string; errorMessage?: string};
export const QUICK_TOKENS = 2000;

export interface QuickDeps {
  model(accountId: number, sessionId: string): Selection | null | undefined;
  writer?(accountId: number): Selection | null | undefined;
  quickModel(selection: Selection): Promise<Selection | undefined>;
  resolve(accountId: number, modelId: string, provider: string): Promise<{model: object; apiKey?: string | undefined} | undefined>;
  complete(accountId: number, model: object, system: string, prompt: string, options: {maxTokens: number; reasoning?: string; apiKey?: string; signal?: AbortSignal; noTools: true}): Promise<Reply>;
  system: string;
}

type Request = {accountId: number; sessionId: string; prompt: string; verifyWriter?: boolean};

export async function quickCompletionWithModel(deps: QuickDeps, {accountId, sessionId, prompt, verifyWriter}: Request): Promise<{text: string; model: Selection & {name?: string}}> {
  const writer = deps.writer?.(accountId);
  if (verifyWriter && !writer) throw new Error('Choose a Git writing model first.');
  const selection = writer ?? deps.model(accountId, sessionId);
  if (!selection) throw new Error('This chat has no model to write with.');
  let used = writer ?? await deps.quickModel(selection).catch(() => undefined) ?? selection;
  let resolved = await deps.resolve(accountId, used.modelId, used.provider);
  if (!resolved && !writer && (used.modelId !== selection.modelId || used.provider !== selection.provider)) {
    used = selection;
    resolved = await deps.resolve(accountId, used.modelId, used.provider);
  }
  if (!resolved) throw new Error(writer ? `The writing model isn’t available: ${writer.modelId}` : `The chat’s model isn’t available: ${selection.modelId}`);
  const model = resolved.model as Partial<Model<Api>> & {availableThinkingLevels?: readonly string[]};
  const requested = writer?.thinkingLevel ?? ONE_SHOT_CALL.reasoning;
  const reasoning = resolveQuickReasoning(model, requested);
  const verifyTokens = reasoning === 'off' ? 20 : reasoning === 'minimal' || reasoning === 'low' ? ONE_SHOT_CALL.maxTokens : QUICK_TOKENS;
  const signal = AbortSignal.timeout(verifyWriter ? 30_000 : 90_000);
  const reply = await runWithMultiKeyRotation(
    {
      accountId,
      provider: model.provider || used.provider,
      api: model.api,
      rawApiKey: resolved.apiKey,
      signal,
    },
    apiKey => deps.complete(accountId, resolved.model, deps.system, prompt, {
      maxTokens: verifyWriter ? verifyTokens : QUICK_TOKENS,
      ...reasoning !== 'off' ? {reasoning} : {},
      signal,
      // A coding CLI answers it as a plain completion, without its own tools (provider-cli `noTools`).
      noTools: true,
      ...apiKey ? {apiKey} : {},
    }),
  );
  if (reply.stopReason === 'error') throw new Error(reply.errorMessage || 'The model couldn’t write it.');
  const text = reply.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');
  if (verifyWriter && !text.trim()) throw new Error('The writing model returned no text.');
  const info = resolved.model as {provider?: string; id?: string; name?: string};
  return {text, model: {provider: info.provider || used.provider, modelId: info.id || used.modelId, ...(info.name ? {name: info.name} : {})}};
}

export async function quickCompletion(deps: QuickDeps, input: Request): Promise<string> {
  return (await quickCompletionWithModel(deps, input)).text;
}

function resolveQuickReasoning(model: Partial<Model<Api>> & {availableThinkingLevels?: readonly string[]}, requested: string): string {
  if (!model.reasoning) return 'off';
  const levels = model.availableThinkingLevels;
  if (levels?.length) {
    if (levels.includes(requested)) return requested;
    const index = THINKING_ORDER.indexOf(requested);
    if (index >= 0) {
      return THINKING_ORDER.slice(index).find(level => levels.includes(level))
        ?? THINKING_ORDER.slice(0, index).reverse().find(level => levels.includes(level))
        ?? levels[0]
        ?? 'off';
    }
    return levels[0] ?? 'off';
  }
  const normalized = requested === 'ultra' ? 'max' : requested;
  return clampThinkingLevel(model as Model<Api>, normalized as ModelThinkingLevel);
}
