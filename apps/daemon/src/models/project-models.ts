import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import {isRetiredModelChoice} from './selection.ts';
import {PREFERRED_THINKING_LEVEL} from '../../../shared/thinking-level.ts';

const provider = z.string().trim().min(1).max(256);
const model = z.object({provider, modelId: z.string().trim().min(1).max(512)});
export const projectModelPolicy = z.object({preferred: model.nullable(), allowedProviders: z.array(provider).max(50)});
export const projectModelPolicies = z.record(z.string(), projectModelPolicy);
export type ProjectModelPolicy = z.infer<typeof projectModelPolicy>;

export function projectModelPolicyOf(bindings: Bindings, accountId: number, projectId: unknown): ProjectModelPolicy | undefined {
  if (typeof projectId !== 'string') return undefined;
  const saved = bindings.settings(accountId).get('projectModelPolicies') as Record<string, ProjectModelPolicy> | undefined;
  return saved && Object.hasOwn(saved, projectId) ? saved[projectId] : undefined;
}

export function allowsProjectProvider(policy: ProjectModelPolicy | undefined, selection: unknown) {
  const chosen = (selection as {provider?: unknown} | undefined)?.provider;
  return !policy?.allowedProviders.length || (typeof chosen === 'string' && policy.allowedProviders.includes(chosen));
}

export function requireProjectProvider(policy: ProjectModelPolicy | undefined, selection: unknown) {
  if (allowsProjectProvider(policy, selection)) return;
  throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Choose a provider allowed in this Project.'});
}

/** The thinking level a model chosen without one asks for: the account default's, else `high`; the engine fits it to the
 * model when the chat runs (engine/server.ts, `fitThinkingLevel`). */
export function accountThinkingLevel(bindings: Bindings, accountId: number): string {
  const level = (bindings.settings(accountId).get('defaultModel') as {thinkingLevel?: unknown} | undefined)?.thinkingLevel;
  return typeof level === 'string' ? level : PREFERRED_THINKING_LEVEL;
}

export function selectProjectModel(bindings: Bindings, accountId: number, projectId: unknown, explicit?: unknown) {
  const policy = projectModelPolicyOf(bindings, accountId, projectId), settings = bindings.settings(accountId);
  const preferred = policy?.preferred && {...policy.preferred, thinkingLevel: accountThinkingLevel(bindings, accountId), fastMode: false};
  const selected = explicit && !isRetiredModelChoice(explicit) ? explicit : preferred ?? settings.get('defaultModel');
  requireProjectProvider(policy, selected);
  return selected;
}
