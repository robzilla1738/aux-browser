import assert from 'node:assert/strict';
import {test} from 'node:test';
import {decideAskRouting, pairwiseUpdate, scoreCandidate, updateAskBias, W_BASE_CMD_T, W_BASE_MINI} from './ranker.ts';
import type {CandidateFeatures} from './types.ts';

const features = (values: Partial<CandidateFeatures> = {}): CandidateFeatures => ({
  lexicalTier: 0, exactMatch: 0, prefixMatch: 0, wordPrefixMatch: 0, tokenCoverage: 0, abbreviationMatch: 0, urlHostMatch: 0, aliasMatch: 0, semanticCosine: 0,
  frecency: 0, prefixAffinity: 0, recency: 0, isOpenTab: 0, isActiveSpace: 0, isInstalledApp: 0, isProjectFile: 0, intentMatch: 0, invokingAppAffinity: 0, ...values,
});

test('the two surfaces have calibrated eighteen-feature base weights', () => {
  assert.equal(W_BASE_CMD_T.length, 18);
  assert.equal(W_BASE_MINI.length, 18);
  const item = features({lexicalTier: 4 / 6, exactMatch: 1, frecency: 0.5});
  assert.ok(scoreCandidate(item, 'cmd-t') > scoreCandidate(features({lexicalTier: 3 / 6}), 'cmd-t'));
  assert.ok(scoreCandidate(features({isInstalledApp: 1, isProjectFile: 1}), 'mini') > scoreCandidate(features({isOpenTab: 1}), 'mini'));
});

test('two picks adapt toward the chosen candidate and every weight remains bounded', () => {
  const chosen = features({lexicalTier: 4 / 6, frecency: 0.8, prefixAffinity: 0.85, recency: 0.7});
  const displaced = features({lexicalTier: 4 / 6, frecency: 0.7, prefixAffinity: 0.62, recency: 0.5, isOpenTab: 1});
  assert.ok(scoreCandidate(chosen, 'cmd-t') < scoreCandidate(displaced, 'cmd-t'));
  let delta = Array(18).fill(0);
  delta = pairwiseUpdate(delta, chosen, displaced, 'cmd-t');
  delta = pairwiseUpdate(delta, chosen, displaced, 'cmd-t');
  assert.ok(scoreCandidate(chosen, 'cmd-t', delta) > scoreCandidate(displaced, 'cmd-t', delta));
  assert.ok(Number.isFinite(scoreCandidate(chosen, 'cmd-t', delta)));
  const extremeWinner = features(Object.fromEntries(Array(18).fill(1).map((value, index) => [index === 0 ? 'lexicalTier' : ['exactMatch', 'prefixMatch', 'wordPrefixMatch', 'tokenCoverage', 'abbreviationMatch', 'urlHostMatch', 'aliasMatch', 'semanticCosine', 'frecency', 'prefixAffinity', 'recency', 'isOpenTab', 'isActiveSpace', 'isInstalledApp', 'isProjectFile', 'intentMatch', 'invokingAppAffinity'][index - 1]!, index === 0 ? 1 : value])));
  const extremeLoser = features();
  for (let at = 0; at < 500; at++) delta = pairwiseUpdate(delta, extremeWinner, extremeLoser, 'mini');
  assert.ok(Math.max(...delta.map(Math.abs)) <= 1.5);
});

test('Ask routing uses exact surface thresholds, bias and the exact-match shield', () => {
  const probs = [0, 0, 0.5, 0.2, 0, 0] as const;
  assert.equal(decideAskRouting({surface: 'mini', intentProbs: probs, pageAvailable: false, topLocalLexicalTier: 0, hasQuickAnswer: false, opensAddress: false}), 'ask-aux');
  assert.equal(decideAskRouting({surface: 'mini', intentProbs: probs, pageAvailable: false, topLocalLexicalTier: 0, hasQuickAnswer: false, opensAddress: false, askBias: 0.1}), 'none');
  assert.equal(decideAskRouting({surface: 'mini', intentProbs: probs, pageAvailable: false, topLocalLexicalTier: 5, hasQuickAnswer: false, opensAddress: false}), 'none');
  assert.equal(decideAskRouting({surface: 'cmd-t', intentProbs: [0, 0, 0, 0.82, 0, 0], pageAvailable: true, topLocalLexicalTier: 0, hasQuickAnswer: false, opensAddress: false}), 'ask-page');
  assert.equal(decideAskRouting({surface: 'cmd-t', intentProbs: [0, 0, 0.85, 0, 0, 0], pageAvailable: true, topLocalLexicalTier: 0, hasQuickAnswer: false, opensAddress: false}), 'ask-aux');
  for (const blocked of [{hasQuickAnswer: true}, {opensAddress: true}, {isScoped: true}, {topLocalLexicalTier: 5}])
    assert.equal(decideAskRouting({surface: 'cmd-t', intentProbs: [0, 0, 1, 1, 0, 0], pageAvailable: true, topLocalLexicalTier: 0, hasQuickAnswer: false, opensAddress: false, ...blocked}), 'none');
});

test('tab override bias moves in two-point steps and clamps', () => {
  assert.equal(updateAskBias(0, 'to-ask'), -0.02);
  assert.equal(updateAskBias(0, 'to-search'), 0.02);
  assert.equal(updateAskBias(-0.12, 'to-ask'), -0.12);
  assert.equal(updateAskBias(0.12, 'to-search'), 0.12);
});

test('non-finite feature values are rejected before they can poison a ranking', () => {
  assert.throws(() => scoreCandidate(features({frecency: Number.NaN}), 'cmd-t'), RangeError);
  assert.throws(() => scoreCandidate(features({semanticCosine: Number.POSITIVE_INFINITY}), 'mini'), RangeError);
});
