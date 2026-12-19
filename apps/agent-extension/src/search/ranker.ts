import {FEATURE_NAMES, type CandidateFeatures, type IntentProbs, type LauncherSurface} from './types.ts';

export const W_BASE_CMD_T = [3.0, 2.2, 1.4, 0.9, 1.0, 0.35, 0.9, 0.85, 1.35, 1.15, 1.65, 0.45, 0.65, 0.55, 0.2, 0.25, 0.75, 0.25] as const;
export const W_BASE_MINI = [3.0, 2.2, 1.4, 0.9, 1.0, 0.35, 0.75, 0.85, 1.45, 1.2, 1.7, 0.55, 0.5, 0.45, 0.7, 0.6, 0.85, 0.55] as const;

export const featureVector = (features: CandidateFeatures): number[] => FEATURE_NAMES.map(name => {
  const value = Number(features[name]);
  if (!Number.isFinite(value)) throw new RangeError(`Candidate feature ${name} is not finite.`);
  return value;
});
const baseWeights = (surface: LauncherSurface) => surface === 'mini' ? W_BASE_MINI : W_BASE_CMD_T;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function scoreCandidate(features: CandidateFeatures, surface: LauncherSurface, deltaWeights?: readonly number[]): number {
  const vector = featureVector(features), base = baseWeights(surface);
  let score = 0;
  for (let at = 0; at < vector.length; at++) score += (base[at]! + (deltaWeights?.[at] ?? 0)) * vector[at]!;
  return score;
}

export function pairwiseUpdate(deltaWeights: readonly number[], winner: CandidateFeatures, displaced: CandidateFeatures, surface: LauncherSurface): number[] {
  if (scoreCandidate(winner, surface, deltaWeights) - scoreCandidate(displaced, surface, deltaWeights) >= 0.25) return [...deltaWeights];
  const winning = featureVector(winner), losing = featureVector(displaced);
  return winning.map((value, at) => clamp(deltaWeights[at]! * (1 - 0.01) + 0.04 * (value - losing[at]!), -1.5, 1.5));
}

export const updateAskBias = (current: number, override: 'to-ask' | 'to-search'): number =>
  clamp(current + (override === 'to-ask' ? -0.02 : 0.02), -0.12, 0.12);

export function decideAskRouting(params: {surface: LauncherSurface; intentProbs?: IntentProbs; pageAvailable: boolean; topLocalLexicalTier: number; hasQuickAnswer: boolean; opensAddress: boolean; askBias?: number; isScoped?: boolean}): 'none' | 'ask-aux' | 'ask-page' {
  const {surface, intentProbs, pageAvailable, topLocalLexicalTier, hasQuickAnswer, opensAddress, askBias = 0, isScoped = false} = params;
  if (!intentProbs || hasQuickAnswer || opensAddress || isScoped || topLocalLexicalTier >= 5) return 'none';
  if (surface === 'mini') return intentProbs[2] + intentProbs[3] >= 0.65 + askBias ? 'ask-aux' : 'none';
  if (pageAvailable && intentProbs[3] >= 0.82 + askBias) return 'ask-page';
  return intentProbs[2] >= 0.85 + askBias ? 'ask-aux' : 'none';
}
