import {prepareQuery, prepareTarget, scorePrepared, type LexicalMatch, type PreparedLexicalTarget} from './lexical.ts';
import {decayedScore, normalizeSignal, prefixAffinity, type RankingLedger} from './ledger.ts';
import type {CandidateFeatures, CandidateKind, IntentProbs, InvokingApp, LauncherSurface} from './types.ts';
import {appCategoryOf} from './types.ts';

export type RankableItem = {id: string; kind: string; title: string; subtitle?: string; url?: string; timeLabel?: string; worth?: number};

export function candidateKindOf(kind: string): CandidateKind {
  switch (kind) {
    case 'open-tab': case 'aux-logical-tab': case 'aux-space': case 'bookmark': case 'history': case 'chat': case 'aux-command': case 'aux-settings': case 'aux-navigate': case 'aux-answer': case 'aux-ask-query': case 'aux-context-action': case 'routine': case 'app': case 'file': case 'memory': case 'extension': case 'recently-closed':
      return kind as CandidateKind;
    default:
      return 'other';
  }
}

export function intentIndexForKind(kind: CandidateKind, opensAddress = false): number {
  if (kind === 'aux-ask-query') return 2;
  if (kind === 'aux-context-action') return 3;
  if (kind === 'aux-command' || kind === 'aux-settings' || kind === 'routine') return 4;
  if (kind === 'memory') return 5;
  if (kind === 'aux-navigate' && !opensAddress) return 1;
  return 0;
}

export function invokingAppAffinity(kind: CandidateKind, invokingApp: InvokingApp | undefined): number {
  if (!invokingApp) return 0;
  const category = appCategoryOf(invokingApp.bundleId);
  if ((kind === 'app' || kind === 'file') && category === 'files') return 1;
  if ((kind === 'app' || kind === 'file') && category === 'code') return 0.75;
  if ((kind === 'chat' || kind === 'aux-ask-query') && category === 'chat') return 0.5;
  return 0;
}

export function lexicalMatchFor(preparedQuery: ReturnType<typeof prepareQuery>, target: PreparedLexicalTarget): LexicalMatch {
  return scorePrepared(preparedQuery, target);
}

export function candidateFeatures(params: {
  item: RankableItem;
  preparedQuery: ReturnType<typeof prepareQuery>;
  surface: LauncherSurface;
  ledger?: RankingLedger;
  semanticScores?: ReadonlyMap<string, number>;
  intentProbs?: IntentProbs;
  invokingApp?: InvokingApp;
  now: number;
  lexical?: LexicalMatch;
}): CandidateFeatures {
  const {item, ledger, semanticScores, intentProbs, invokingApp, now} = params;
  const lexical = params.lexical ?? lexicalMatchFor(params.preparedQuery, prepareTarget({title: item.title, subtitle: item.subtitle, url: item.url}));
  const kind = candidateKindOf(item.kind);
  const saved = ledger?.items[item.id];
  const opensAddress = item.kind === 'aux-navigate' && !/\s/.test(item.title) && (/[.:/]/.test(item.title) || item.title === 'localhost');
  const intentIndex = intentIndexForKind(kind, opensAddress);
  return {
    lexicalTier: lexical.tier / 6,
    exactMatch: lexical.exact,
    prefixMatch: lexical.prefix,
    wordPrefixMatch: lexical.wordPrefix,
    tokenCoverage: lexical.tokenCoverage,
    abbreviationMatch: lexical.abbreviation,
    urlHostMatch: lexical.urlHostMatch,
    aliasMatch: lexical.aliasMatch,
    semanticCosine: Math.max(0, semanticScores?.get(item.id) ?? 0),
    frecency: saved ? normalizeSignal(decayedScore(saved.score, saved.updatedAt, now)) : 0,
    prefixAffinity: ledger ? prefixAffinity(ledger, item.id, params.preparedQuery.raw, now) : 0,
    // How much the person uses the page itself: visits, typed visits and how lately (tab-search/sites.ts).
    recency: Math.min(1, Math.max(0, item.worth ?? 0)),
    isOpenTab: kind === 'open-tab' || kind === 'aux-logical-tab',
    isActiveSpace: kind === 'open-tab' || kind === 'aux-logical-tab',
    isInstalledApp: kind === 'app' || (kind === 'extension' && item.kind === 'extension'),
    isProjectFile: false,
    intentMatch: intentProbs ? intentProbs[intentIndex] ?? 0 : 0,
    invokingAppAffinity: invokingAppAffinity(kind, invokingApp),
  };
}

export function prepareRankable(item: RankableItem): PreparedLexicalTarget {
  return prepareTarget({title: item.title, subtitle: item.subtitle, url: item.url});
}
