import {pairwiseUpdate, updateAskBias} from './ranker.ts';
import {FEATURE_NAMES, type CandidateFeatures, type LauncherSurface} from './types.ts';

export const RANKING_PREFIX = 'aux.launcher.ranking.v1:';
export const HALF_LIFE_MS = 14 * 86_400_000;
export const LAMBDA = Math.LN2 / HALF_LIFE_MS;
const ITEM_LIMIT = 1000;
const PREFIX_LIMIT = 500;
const PREFIX_TARGET_LIMIT = 8;
const PREFIX_LENGTH = 12;

export type RankingStorage = {get(key: string | string[] | null): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string | string[]): Promise<void>};
export type LedgerItem = {score: number; updatedAt: number; count: number};
export type RankingLedger = {items: Record<string, LedgerItem>; prefixes: Record<string, Record<string, number>>; deltaWeights: number[]; askBias: {'cmd-t': number; mini: number}};
export type LedgerOptions = {spaceId?: string; now?: number; incognito?: boolean};

export const neutralLedger = (): RankingLedger => ({items: dictionary(), prefixes: dictionary(), deltaWeights: FEATURE_NAMES.map(() => 0), askBias: {'cmd-t': 0, mini: 0}});
export const ledgerKey = (spaceId = 'default') => `${RANKING_PREFIX}${spaceId}`;
export const decayedScore = (score: number, updatedAt: number, now: number) => score * Math.exp(-LAMBDA * Math.max(0, now - updatedAt));
export const normalizeSignal = (score: number) => 1 - Math.exp(-Math.max(0, score) / 2.5);


let queued: Promise<unknown> = Promise.resolve();

function queuedWrite<T>(operation: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request(RANKING_PREFIX, operation);
  const pending = queued.catch(() => undefined).then(operation);
  queued = pending;
  return pending;
}

function dictionary<T>(): Record<string, T> {
  return Object.create(null);
}

// Repair individual entries at the storage boundary. A broken row must not
// poison a ranked list, or cost a Space its other learned choices.
const bounded = (value: number | undefined, limit: number) =>
  typeof value === 'number' && Math.abs(value) <= limit ? value : 0;

const asLedger = (value: unknown): RankingLedger => {
  const saved = value as Partial<RankingLedger> | undefined;
  const ledger = neutralLedger();
  for (const [key, item] of Object.entries(saved?.items ?? {})) {
    if (Number.isFinite(item?.score) && item.score > 0 && Number.isFinite(item.updatedAt) && Number.isSafeInteger(item.count) && item.count > 0)
      ledger.items[key] = item;
  }
  for (const [prefix, targets] of Object.entries(saved?.prefixes ?? {})) {
    if (!prefix || prefix.length > PREFIX_LENGTH) continue;
    for (const [key, weight] of Object.entries(targets ?? {})) {
      if (ledger.items[key] && Number.isFinite(weight) && weight > 0)
        (ledger.prefixes[prefix] ??= dictionary())[key] = weight;
    }
  }
  const weights = saved?.deltaWeights;
  if (Array.isArray(weights) && weights.length === FEATURE_NAMES.length)
    ledger.deltaWeights = FEATURE_NAMES.map((_, index) => bounded(weights[index], 1.5));
  ledger.askBias['cmd-t'] = bounded(saved?.askBias?.['cmd-t'], 0.12);
  ledger.askBias.mini = bounded(saved?.askBias?.mini, 0.12);
  return ledger;
};

export async function readRankingLedger(storage: RankingStorage, options: LedgerOptions = {}): Promise<RankingLedger> {
  if (options.incognito) return neutralLedger();
  const key = ledgerKey(options.spaceId);
  return asLedger((await storage.get(key))[key]);
}

function trimLedger(ledger: RankingLedger, now: number) {
  const items = Object.entries(ledger.items);
  if (items.length > ITEM_LIMIT)
    for (const [key] of items.sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(ITEM_LIMIT)) delete ledger.items[key];
  const prefixes = Object.keys(ledger.prefixes);
  for (const extra of prefixes.slice(0, Math.max(0, prefixes.length - PREFIX_LIMIT))) delete ledger.prefixes[extra];
  for (const [prefix, targets] of Object.entries(ledger.prefixes)) {
    const keys = Object.keys(targets);
    for (const key of keys) if (!ledger.items[key]) delete targets[key];
    if (keys.length > PREFIX_TARGET_LIMIT) {
      const score = (key: string) => decayedScore(targets[key]!, ledger.items[key]!.updatedAt, now);
      const ranked = Object.keys(targets).sort((a, b) => score(b) - score(a));
      for (const key of ranked.slice(PREFIX_TARGET_LIMIT)) delete targets[key];
    }
    if (!Object.keys(targets).length) delete ledger.prefixes[prefix];
  }
}

async function writeLedger(storage: RankingStorage, options: LedgerOptions, mutate: (ledger: RankingLedger, now: number) => void): Promise<RankingLedger> {
  if (options.incognito) return neutralLedger();
  const now = options.now ?? Date.now();
  const ledger = await readRankingLedger(storage, options);
  mutate(ledger, now);
  trimLedger(ledger, now);
  await storage.set({[ledgerKey(options.spaceId)]: ledger});
  return ledger;
}

export function prefixAffinity(ledger: RankingLedger, key: string, query: string, now: number): number {
  const item = ledger.items[key];
  if (!item) return 0;
  const prefix = query.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, PREFIX_LENGTH);
  for (let length = prefix.length; length > 0; length--) {
    const weight = ledger.prefixes[prefix.slice(0, length)]?.[key];
    if (weight) return normalizeSignal(decayedScore(weight, item.updatedAt, now)) * (length / prefix.length) ** 2;
  }
  return 0;
}

export function recordCommit(storage: RankingStorage, itemKey: string, query: string, options: LedgerOptions = {}, comparison?: {winner: CandidateFeatures; displaced: CandidateFeatures; surface: LauncherSurface}): Promise<RankingLedger> {
  return queuedWrite(() => writeLedger(storage, options, (ledger, now) => {
    if (comparison) ledger.deltaWeights = pairwiseUpdate(ledger.deltaWeights, comparison.winner, comparison.displaced, comparison.surface);
    const previous = ledger.items[itemKey];
    // All of a target's prefix counts share its last-used timestamp. Age them
    // before advancing that clock, including prefixes this query didn't use.
    if (previous) for (const targets of Object.values(ledger.prefixes)) {
      const weight = targets[itemKey];
      if (weight) targets[itemKey] = decayedScore(weight, previous.updatedAt, now);
    }
    ledger.items[itemKey] = {score: (previous ? decayedScore(previous.score, previous.updatedAt, now) : 0) + 1, updatedAt: now, count: (previous?.count ?? 0) + 1};
    const normalized = query.trim().toLowerCase().replace(/\s+/g, ' ');
    for (let length = 1, end = Math.min(PREFIX_LENGTH, normalized.length); length <= end; length++) {
      if (length === 1 && normalized.length > 1) continue;
      const weight = length === normalized.length ? 1 : length >= 2 ? 0.5 : 0;
      if (!weight) continue;
      const prefix = normalized.slice(0, length);
      ledger.prefixes[prefix] ??= dictionary();
      ledger.prefixes[prefix]![itemKey] = (ledger.prefixes[prefix]![itemKey] ?? 0) + weight;
    }
  }));
}

export function recordTabOverride(storage: RankingStorage, override: 'to-ask' | 'to-search', surface: LauncherSurface, options: LedgerOptions = {}): Promise<RankingLedger> {
  return queuedWrite(() => writeLedger(storage, options, ledger => {
    ledger.askBias[surface] = updateAskBias(ledger.askBias[surface], override);
  }));
}

export function clearAllRankingLedgers(storage: RankingStorage): Promise<void> {
  return queuedWrite(async () => {
    const keys = Object.keys(await storage.get(null)).filter(key => key.startsWith(RANKING_PREFIX));
    if (keys.length) await storage.remove(keys);
  });
}
