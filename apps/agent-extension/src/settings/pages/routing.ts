import {t} from '../../strings/t.ts';

export type Rule = {id: string; enabled: boolean; host: string; path: string; subdomains: boolean; priority: number; profileId: string; spaceId: string};
export type RoutingProfile = {id: string; name: string; spaces: {id: string; name: string}[]};
export type RoutingState = {ok: boolean; error?: string; configuration: {revision: number | string; rules: Rule[]}; profiles: RoutingProfile[]};

export const RULE_LIMIT = 200;
export const canAddRule = (rules: readonly Rule[], profiles: readonly RoutingProfile[], isBusy: boolean): boolean => !isBusy && rules.length < RULE_LIMIT && profiles.length > 0;
export const newRule = (id: string, profiles: readonly RoutingProfile[]): Rule => ({id, enabled: true, host: '', path: '', subdomains: false, priority: 0, profileId: profiles[0]!.id, spaceId: ''});
/** A site is stored trimmed and lower-cased; changing the profile clears the Space. */
export const withField = (rule: Rule, change: Partial<Rule>): Rule => ({...rule, ...change, ...(change.host !== undefined ? {host: change.host.trim().toLowerCase()} : {}), ...(change.profileId !== undefined && change.profileId !== rule.profileId && change.spaceId === undefined ? {spaceId: ''} : {})});
export function movedUp(rules: readonly Rule[], index: number): Rule[] {
  if (index <= 0) return [...rules];
  const next = [...rules];
  [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
  return next;
}
export const hasChanges = (draft: readonly Rule[], saved: readonly Rule[]): boolean => JSON.stringify(draft) !== JSON.stringify(saved);

export type RouteTest = {ok: boolean; error?: string; handled: boolean; profileId?: string; spaceId?: string; ruleId?: string; spaceStatus?: string};
/** The test's result line. */
export function testLine(result: RouteTest, rules: readonly Rule[], profiles: readonly RoutingProfile[]): string {
  if (!result.handled) return t('No matching rule; uses the normal browser destination.');
  const profile = profiles.find(each => each.id === result.profileId);
  const space = profile?.spaces.find(each => each.id === result.spaceId)?.name ?? t('Current Space');
  const rule = rules.find(each => each.id === result.ruleId);
  return [t('Opens in {1}', space), rule ? `${rule.host}${rule.path}` : undefined, result.spaceStatus === 'requires-profile-load' ? t('Space checked when opened') : undefined].filter(Boolean).join(' · ');
}

export type Cleanup = {enabled: boolean; inactivityHours: number; spaceIds?: string[] | null};
export type CleanupState = {success: boolean; error?: string; ownerGeneration: number | string; revision: number | string; cleanup: Cleanup; spaces?: {id: string; name: string; order?: number}[]};

/** A reply that is not well formed is refused. */
export const isCleanupState = (reply: unknown): reply is CleanupState => {
  const state = reply as Partial<CleanupState> | null;
  return state?.cleanup !== undefined && typeof state.cleanup.enabled === 'boolean' && Number.isFinite(state.cleanup.inactivityHours) && state.ownerGeneration !== undefined && state.revision !== undefined;
};
/** The Spaces in their order, then by id. */
export const orderedSpaces = (spaces: CleanupState['spaces']) => [...(spaces ?? [])].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id.localeCompare(b.id));
export const hoursError = (typed: string): string | undefined => (/^\d+$/.test(typed.trim()) && Number(typed) >= 1 && Number(typed) <= 87600 ? undefined : t('Enter a whole number from 1 to 87,600.'));
/** With cleanup on, at least one Space that still exists must be ticked, unless it is all Spaces. */
export const spacesError = (cleanup: Cleanup, spaces: CleanupState['spaces']): string | undefined =>
  cleanup.enabled && cleanup.spaceIds != null && (cleanup.spaceIds.length === 0 || cleanup.spaceIds.some(id => !(spaces ?? []).some(space => space.id === id))) ? t('Select at least one available Space, or choose all Spaces.') : undefined;
