import assert from 'node:assert/strict';
import {test} from 'node:test';
import {clearAllRankingLedgers, decayedScore, HALF_LIFE_MS, ledgerKey, neutralLedger, normalizeSignal, prefixAffinity, RANKING_PREFIX, readRankingLedger, recordCommit, recordTabOverride, type RankingStorage} from './ledger.ts';
import type {CandidateFeatures} from './types.ts';

const memoryStorage = () => {
  const values: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];
  const storage: RankingStorage & {values: Record<string, unknown>; writes: Record<string, unknown>[]} = {
    values, writes,
    async get(key) {
      if (key === null) return {...values};
      const keys = Array.isArray(key) ? key : [key];
      return Object.fromEntries(keys.filter(each => each in values).map(each => [each, values[each]]));
    },
    async set(items) { writes.push(items); Object.assign(values, items); },
    async remove(key) { for (const each of Array.isArray(key) ? key : [key]) delete values[each]; },
  };
  return storage;
};

test('decay and signal normalization follow the plan formulas', () => {
  assert.equal(decayedScore(2, 100, 100 + HALF_LIFE_MS), 1);
  assert.equal(decayedScore(2, 100, 50), 2);
  assert.equal(normalizeSignal(0), 0);
  assert.ok(Math.abs(normalizeSignal(2.5) - (1 - Math.exp(-1))) < 1e-12);
});

test('commits update item frecency, exact and prefix affinities per space', async () => {
  const storage = memoryStorage();
  const ledger = await recordCommit(storage, 'item', 'github', {now: 1000, spaceId: 'work'});
  assert.deepEqual(ledger.items.item, {score: 1, updatedAt: 1000, count: 1});
  assert.equal(ledger.prefixes.github!.item, 1);
  assert.equal(ledger.prefixes.gi!.item, 0.5);
  assert.equal(ledger.prefixes.g, undefined);
  const later = await recordCommit(storage, 'item', 'git', {now: 1000 + HALF_LIFE_MS, spaceId: 'work'});
  assert.equal(later.items.item!.score, 1.5);
  assert.equal(later.items.item!.count, 2);
  assert.equal((await readRankingLedger(storage, {spaceId: 'other'})).items.item, undefined);
});

test('a typed prefix matching a prototype member is ordinary search data', async () => {
  const storage = memoryStorage();
  await recordCommit(storage, 'launcher-row', '__proto__');
  const ledger = await readRankingLedger(storage);
  assert.equal(ledger.prefixes['__proto__']?.['launcher-row'], 1);
  assert.equal(Object.getOwnPropertyDescriptor(Object.prototype, 'launcher-row'), undefined);
});

test('familiar prefixes age independently and specific choices beat unrelated short prefixes', async () => {
  const storage = memoryStorage();
  const ledger = await recordCommit(storage, 'app', 'github', {now: 0});
  assert.equal(prefixAffinity(ledger, 'app', 'github', 0), normalizeSignal(1));
  assert.ok(prefixAffinity(ledger, 'app', 'github', 0) > prefixAffinity(ledger, 'app', 'gitlab', 0));
  const later = await recordCommit(storage, 'app', 'code', {now: HALF_LIFE_MS});
  assert.equal(prefixAffinity(later, 'app', 'github', HALF_LIFE_MS), normalizeSignal(0.5));
  assert.equal(prefixAffinity(later, 'app', 'github', 2 * HALF_LIFE_MS), normalizeSignal(0.25));
});

test('a damaged row heals on the next choice without discarding other learned state', async () => {
  const storage = memoryStorage();
  const saved = await recordCommit(storage, 'good', 'search');
  Object.assign(saved.items, {bad: null, corrupt: {score: 'x'}});
  Object.assign(saved.prefixes, {bad: null, stale: {missing: 1}});
  saved.deltaWeights[0] = 0.1;
  saved.deltaWeights[1] = NaN;
  saved.askBias.mini = Infinity;
  const next = await recordCommit(storage, 'bad', 'again');
  assert.deepEqual(Object.keys(next.items), ['good', 'bad']);
  assert.equal(next.prefixes.stale, undefined);
  assert.deepEqual(next.deltaWeights.slice(0, 2), [0.1, 0]);
  assert.equal(next.askBias.mini, 0);
});

test('a commit and its pairwise correction persist atomically, separately from Tab overrides', async () => {
  const storage = memoryStorage();
  const blank = Object.fromEntries(['lexicalTier', 'exactMatch', 'prefixMatch', 'wordPrefixMatch', 'tokenCoverage', 'abbreviationMatch', 'urlHostMatch', 'aliasMatch', 'semanticCosine', 'frecency', 'prefixAffinity', 'recency', 'isOpenTab', 'isActiveSpace', 'isInstalledApp', 'isProjectFile', 'intentMatch', 'invokingAppAffinity'].map(name => [name, 0])) as CandidateFeatures;
  const winner = {...blank, lexicalTier: 1 / 6};
  const displaced = {...blank, lexicalTier: 4 / 6, exactMatch: 1};
  const pairwise = await recordCommit(storage, 'winner', 'tab', {now: 1}, {winner, displaced, surface: 'cmd-t'});
  assert.equal(storage.writes.length, 1);
  assert.equal(pairwise.items.winner?.count, 1);
  assert.notDeepEqual(pairwise.deltaWeights, Array(18).fill(0));
  const bias = await recordTabOverride(storage, 'to-ask', 'mini', {now: 2});
  assert.equal(bias.askBias.mini, -0.02);
  assert.equal(bias.askBias['cmd-t'], 0);
});


test('concurrent writes are serialized so commit and override updates are not lost', async () => {
  const storage = memoryStorage();
  const set = storage.set.bind(storage);
  storage.set = async items => { await new Promise(resolve => setTimeout(resolve, 2)); await set(items); };
  await Promise.all([
    recordCommit(storage, 'first', 'first', {now: 10}),
    recordCommit(storage, 'second', 'second', {now: 10}),
    recordTabOverride(storage, 'to-search', 'cmd-t', {now: 10}),
  ]);
  const ledger = await readRankingLedger(storage);
  assert.equal(ledger.items.first?.count, 1);
  assert.equal(ledger.items.second?.count, 1);
  assert.equal(ledger.askBias['cmd-t'], 0.02);
  const failures = memoryStorage();
  const failureSet = failures.set.bind(failures);
  failures.set = async () => { throw new Error('full'); };
  await assert.rejects(recordCommit(failures, 'first', 'first'));
  failures.set = failureSet;
  await recordTabOverride(failures, 'to-ask', 'mini');
  assert.equal((await readRankingLedger(failures)).askBias.mini, -0.02);
});

test('incognito reads neutral state and never writes', async () => {
  const storage = memoryStorage();
  await recordCommit(storage, 'item', 'github', {now: 1});
  assert.deepEqual(await readRankingLedger(storage, {incognito: true}), neutralLedger());
  const writesBefore = storage.writes.length;
  await recordCommit(storage, 'secret', 'secret', {incognito: true});
  await recordTabOverride(storage, 'to-ask', 'mini', {incognito: true});
  assert.equal(storage.writes.length, writesBefore);
  assert.equal((await readRankingLedger(storage)).items.secret, undefined);
});

test('clearing removes every ranking ledger and nothing else', async () => {
  const storage = memoryStorage();
  storage.values[`${RANKING_PREFIX}one`] = neutralLedger();
  storage.values[`${RANKING_PREFIX}two`] = neutralLedger();
  storage.values.unrelated = true;
  await clearAllRankingLedgers(storage);
  assert.deepEqual(Object.keys(storage.values), ['unrelated']);
  assert.equal(ledgerKey(), `${RANKING_PREFIX}default`);
});
