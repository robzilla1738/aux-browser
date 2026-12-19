// What a chat reads of the account's settings (`settings.getAll`): a new chat's defaults and the context meter's
// compaction settings. Kept apart from the chat store so a page that only needs these (New Tab) does not load it.
import type {AccessMode} from './access.ts';
import type {CompactionSettings} from './context-meter.ts';
import type {ModelChoice} from './models.ts';
import {PREFERRED_THINKING_LEVEL} from '../../../../shared/thinking-level.ts';

export type NewChatDefaults = {model?: ModelChoice; permissionMode?: AccessMode};
/** The settings keys a chat reads (these functions and the follow-up behaviour): a change to any other key is not its. */
export const CHAT_SETTINGS: ReadonlySet<string> = new Set(['defaultModel', 'defaultPermissionMode', 'compaction', 'experimental', 'followUpBehavior']);
const ACCESS_MODES: readonly string[] = ['read-only', 'guard', 'full-access'];

/** The account's new-chat defaults from `settings.getAll`; what is missing or malformed is left out, and a model saved
 * without a level asks for High, fitted to the model where it is shown and run. */
export function defaultsOf(all: unknown): NewChatDefaults {
  const settings = (all ?? {}) as {defaultModel?: Partial<ModelChoice>; defaultPermissionMode?: unknown};
  const model = settings.defaultModel;
  return {
    ...(model && typeof model.provider === 'string' && model.provider !== 'aux-best-available' && typeof model.modelId === 'string' ? {model: {provider: model.provider, modelId: model.modelId, thinkingLevel: model.thinkingLevel ?? PREFERRED_THINKING_LEVEL, fastMode: model.fastMode ?? false}} : {}),
    ...(typeof settings.defaultPermissionMode === 'string' && ACCESS_MODES.includes(settings.defaultPermissionMode) ? {permissionMode: settings.defaultPermissionMode as AccessMode} : {}),
  };
}

export function compactionOf(all: unknown): CompactionSettings {
  const settings = (all ?? {}) as {compaction?: {enabled?: unknown; thresholdPercent?: unknown; modelThresholdTokens?: unknown}};
  const compaction = settings.compaction ?? {};
  return {
    enabled: compaction.enabled === true,
    ...(typeof compaction.thresholdPercent === 'number' ? {thresholdPercent: compaction.thresholdPercent} : {}),
    ...(compaction.modelThresholdTokens && typeof compaction.modelThresholdTokens === 'object' ? {modelThresholdTokens: compaction.modelThresholdTokens as Record<string, number>} : {}),
  };
}
