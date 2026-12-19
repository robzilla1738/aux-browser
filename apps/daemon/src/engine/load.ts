import {DaemonError} from '../errors.ts';
import {isRetiredModelChoice} from '../models/selection.ts';
import {chatContext, restoredQueues} from '../data/chat-store.ts';
import {cacheLifetime, type CacheRetention} from './compaction.ts';

type Message = Record<string, unknown> & {role?: string; timestamp?: number};
export interface StoredChat {
  id: string;
  status: string;
  harnessId: string;
  systemPrompt: string;
  incognito: boolean;
  projectId: string | null;
  parentId: string | null;
  trigger: {type?: string; auxRemoteResearch?: boolean} | null;
  model: {provider?: string; modelId?: string; [key: string]: unknown};
  runtimeConfig: {strictModelSelection?: boolean; [key: string]: unknown};
  queuedMessages: unknown;
  triggerIdempotencyKey?: string | null;
  steeringMessages: unknown;
  /** The id of the compaction row the chat's context starts from (0: none). */
  latestCompactionMessageOffset?: number;
}

/** Harnesses whose prompt is never cached. */
export const UNCACHED_HARNESSES = Object.freeze(['orchestrator', 'worker']);

/** A section older prompts had and no prompt is built with now: a cached prompt that has it is rebuilt (5.2). */
export const LEGACY_CONTEXT_AWARENESS_HEADING = '## Context Awareness';

export interface PromptCheck {
  /** Whether Aux's agent record (name, reply style) changed since the cached prompt was built. */
  agentChanged?: (chat: StoredChat) => boolean;
  /** Whether this is the setup conversation. */
  isSetup?: (chat: StoredChat) => boolean;
  /** The account's memory folder, which a setup chat's prompt must not mention. */
  memoryDir?: string;
  /** Whether the cached prompt's Folder access section no longer names the folders the chat may read and write. */
  accessChanged?: (chat: StoredChat) => boolean;
  customAgentChanged?: (chat: StoredChat) => boolean;
  /** Whether the cached prompt's swarm part (a coordinator's contract, a joined member's role) is not the chat's now. */
  swarmChanged?: (chat: StoredChat) => boolean;
  /** Whether the cached prompt's Files section no longer names the folder the chat works in. */
  filesChanged?: (chat: StoredChat) => boolean;
}

/** Why the cached prompt is rebuilt, or null when it is used as stored (5.2). A side chat uses its parent's. */
export function promptRebuildReason(chat: StoredChat, check: PromptCheck = {}): string | null {
  if (UNCACHED_HARNESSES.includes(chat.harnessId)) return 'harness';
  if (!chat.systemPrompt) return 'none';
  if (chat.systemPrompt.includes(LEGACY_CONTEXT_AWARENESS_HEADING)) return 'context-awareness';
  if (check.agentChanged?.(chat)) return 'agent';
  if (check.accessChanged?.(chat)) return 'access';
  if (check.customAgentChanged?.(chat)) return 'custom-agent';
  if (check.swarmChanged?.(chat)) return 'swarm';
  if (check.filesChanged?.(chat)) return 'files';
  if (check.isSetup?.(chat) && check.memoryDir && chat.systemPrompt.includes(check.memoryDir)) return 'memory';
  return null;
}

export interface PromptSource {
  check?: PromptCheck;
  /** Builds the prompt (Aux's `buildSystemPrompt` with the scans). */
  build(chat: StoredChat): Promise<string> | string;
  /** The parent of a side chat. */
  parent?(chat: StoredChat): StoredChat | undefined;
  /** Stores a rebuilt prompt on the chat, when the chat is still in `projectId`. */
  store?(chatId: string, prompt: string, projectId: string | null): void;
}

/** The chat's system prompt: cached, its parent's for a side chat, or rebuilt and stored back (5.2). */
export async function chatSystemPrompt(chat: StoredChat, source: PromptSource): Promise<string> {
  const parent = chat.trigger?.type === 'sidechat' && chat.parentId ? source.parent?.(chat) : undefined;
  if (parent) return chatSystemPrompt(parent, source);
  if (promptRebuildReason(chat, source.check) === null) return chat.systemPrompt;
  const prompt = await source.build(chat);
  if (!UNCACHED_HARNESSES.includes(chat.harnessId)) source.store?.(chat.id, prompt, chat.projectId);
  return prompt;
}

export type ModelFailure = {kind: 'unavailable' | 'auth' | 'no-key' | 'not-found'; provider: string; modelId: string};
/** `selection` is what resolution settled on; `routed` when it picked another model than asked (left unstored). */
export type Resolution<M> = {model: M; selection: StoredChat['model']; routed?: boolean} | {failure: ModelFailure};
export interface ModelSource<M> {
  /** The account's model for a selection, or why there is none. `selection` is what resolution settled on (normalised). */
  resolve(selection: StoredChat['model']): Resolution<M>;
  defaultSelection(): StoredChat['model'];
  /** Stores a selection on the chat. */
  store(chatId: string, selection: StoredChat['model']): void;
  /** A sub-agent whose model was chosen explicitly. */
  explicitSubagent?(chat: StoredChat): boolean;
}

/** The text a chat fails with when no model can be found for it (5.4). */
export function modelFailureText({kind, provider, modelId}: ModelFailure): string {
  switch (kind) {
    case 'unavailable': return `Requested model ${provider}/${modelId} is unavailable. Connect its provider or select a model this account can use.`;
    case 'auth': return `Authentication failed for ${provider}. Sign in to it again in Settings › Models.`;
    case 'no-key': return `No API key found for ${provider}. Add one in Settings › Models.`;
    case 'not-found': return `Model not found: ${provider}/${modelId}`;
  }
}

/** Preserve the destination of the chat. Only the retired automatic placeholder adopts the account default. */
export function resolveChatModel<M>(chat: StoredChat, source: ModelSource<M>): M {
  const own = source.resolve(chat.model);
  if ('model' in own) {
    if (!own.routed && JSON.stringify(own.selection) !== JSON.stringify(chat.model)) source.store(chat.id, own.selection);
    return own.model;
  }
  // Migrate the retired automatic choice once. A concrete selection stays on its chosen connection.
  if (isRetiredModelChoice(chat.model)) {
    const fallback = source.resolve(source.defaultSelection());
    if ('model' in fallback) {
      source.store(chat.id, fallback.selection);
      return fallback.model;
    }
  }
  // The person's choice the account can't run now: a refusal with words they can act on, not the daemon's failure.
  throw Object.assign(new DaemonError(own.failure.kind === 'not-found' ? 'NOT_FOUND' : 'PRECONDITION_FAILED', modelFailureText(own.failure), {appCode: 'MODEL_UNAVAILABLE'}), {failure: own.failure});
}

export function cacheRetentionOf(chat: Pick<StoredChat, 'trigger'>, model: {api: string; baseUrl: string; compat?: unknown}): CacheRetention {
  const interactive = !['subagent', 'routine', 'standalone-routine', 'agent'].includes(chat.trigger?.type ?? '');
  return interactive && cacheLifetime(model, 'long') > cacheLifetime(model) ? 'long' : 'short';
}

/** What a loaded chat starts with: the context, and its queues, which its next run delivers or `continue` sends. */
export function loadedState(chat: Pick<StoredChat, 'queuedMessages' | 'steeringMessages' | 'latestCompactionMessageOffset'>, rows: readonly {id: string; msg: Message}[]) {
  const context = chatContext(rows, chat.latestCompactionMessageOffset), queues = restoredQueues(context, chat);
  return {context, ...queues};
}
