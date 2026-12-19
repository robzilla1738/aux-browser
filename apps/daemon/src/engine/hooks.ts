// Clean internal hook registries for cross-module extensions (extra agent tools, discovered nested
// instructions, and post-turn warm-cache background skill review) without circular dependencies.
import type {DatabaseSync} from 'node:sqlite';
import type {AgentMessage, AgentTool} from '@earendil-works/pi-agent-core';
import type {Usage} from '@earendil-works/pi-ai';
import type {ToolContext} from '../tools/common.ts';
import type {AccessMode} from './permissions.ts';

export interface DiscoveredInstruction {
  path: string;
  relativePath: string;
  content: string;
  kind: 'AGENTS.md' | 'CLAUDE.md';
}

export interface ExtraToolContext {
  accountId: number;
  sessionId: string;
  chat: unknown;
  cwd: string;
  taskDir: string;
  memoryDir: string;
  access: AccessMode;
  isReadOnly: boolean;
  isOnboarding: boolean;
  isBare: boolean;
  suspend: (kind: 'ask-user-question' | 'action-confirmation' | 'approval' | 'secret-request', toolCallId: string, request: unknown, options?: {signal?: AbortSignal}) => Promise<unknown>;
  write?: <R>(work: () => R) => R;
  knownInstructions: Set<string>;
  onInstructionsDiscovered: (items: readonly DiscoveredInstruction[]) => void;
  toolContext?: ToolContext | undefined;
  skillsDir?: string | undefined;
  database?: (() => DatabaseSync | null) | undefined;
  visibleSessionIds?: (() => Set<string> | undefined) | undefined;
  incognito?: boolean | undefined;
}

export type ExtraToolProvider = (ctx: ExtraToolContext) => readonly AgentTool<any>[];

export interface ForkedReviewOptions {
  prompt: string;
  signal: AbortSignal;
  readBeforeWriteGuard?: boolean;
  sessionId?: string;
  generation?: number;
  tools?: AgentTool<any>[];
  maxSteps?: number;
}

export interface ForkedReviewResult {
  text: string;
  usage?: Usage | undefined;
  stopReason?: string | undefined;
}

export interface PostTurnReviewContext {
  accountId?: number | undefined;
  sessionId: string;
  generation: number;
  toolIterations: number;
  hadUserCorrection: boolean;
  model: {provider: string; id: string; api: string; baseUrl?: string | undefined};
  isLocalModel: boolean;
  messages: readonly AgentMessage[];
  runForkedReview: (options: ForkedReviewOptions) => Promise<ForkedReviewResult>;
}

export interface PostTurnReviewHook {
  onTurnEnd(turn: PostTurnReviewContext): void | Promise<void>;
  onForegroundUserMessage(sessionId: string): void;
  cancel?(sessionId: string): void;
}

const extraToolProviders = new Map<string, ExtraToolProvider>();
const postTurnReviewHooks = new Map<string, PostTurnReviewHook>();

/** Registers an extra-tool provider (e.g. `session_search`, `skill_manage`, `lsp_*`) appended to chat toolsets. */
export function registerExtraTools(id: string, provider: ExtraToolProvider): () => void {
  extraToolProviders.set(id, provider);
  return () => {
    if (extraToolProviders.get(id) === provider) extraToolProviders.delete(id);
  };
}

export function unregisterExtraTools(id: string): void {
  extraToolProviders.delete(id);
}

/** Collects extra tools from registered providers in deterministic registration-id order. */
export function collectExtraTools(ctx: ExtraToolContext): AgentTool<any>[] {
  if (!extraToolProviders.size) return [];
  const tools: AgentTool<any>[] = [];
  const ids = [...extraToolProviders.keys()].sort();
  for (const id of ids) {
    const provider = extraToolProviders.get(id);
    if (!provider) continue;
    try {
      const provided = provider(ctx);
      if (Array.isArray(provided)) tools.push(...provided);
    } catch {
      // Fail open so one optional extension provider never breaks chat loading.
    }
  }
  return tools;
}

/** Registers a post-turn warm-cache review hook (e.g. background procedural skill learning). */
export function registerPostTurnReview(id: string, hook: PostTurnReviewHook): () => void {
  postTurnReviewHooks.set(id, hook);
  return () => {
    if (postTurnReviewHooks.get(id) === hook) postTurnReviewHooks.delete(id);
  };
}

export function unregisterPostTurnReview(id: string): void {
  postTurnReviewHooks.delete(id);
}

export function hasPostTurnReviewHooks(): boolean {
  return postTurnReviewHooks.size > 0;
}

export function notifyPostTurnEnd(turn: PostTurnReviewContext): void {
  for (const hook of [...postTurnReviewHooks.values()]) {
    try {
      void Promise.resolve(hook.onTurnEnd(turn)).catch(() => {});
    } catch {}
  }
}

export function notifyForegroundUserMessage(sessionId: string): void {
  for (const hook of [...postTurnReviewHooks.values()]) {
    try {
      hook.onForegroundUserMessage(sessionId);
    } catch {}
  }
}

export function cancelPostTurnReview(sessionId: string): void {
  for (const hook of [...postTurnReviewHooks.values()]) {
    try {
      hook.cancel?.(sessionId);
    } catch {}
  }
}
