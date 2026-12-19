// Unit & regression tests for the Usage & Quota Command Center upgrades:
// 92-day local SQLite/JSONL CLI archive, agy usage reader, banked reset-credit redemption,
// custom HTTP quota sources, and custom price/alias overrides.
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {ARCHIVE_RETENTION_DAYS, createUsageArchive} from '../src/data/usage-archive.ts';
import {parseAgyUsageJson, readAgyUsage} from '../src/models/agy-usage.ts';
import {createUsageConfigStore, resolveModelAlias, withPriceOverrides} from '../src/models/usage-config.ts';
import {fetchCustomQuotaSource, readJsonPath} from '../src/models/custom-quota.ts';
import {redeemSubscriptionCredit, subscriptionUsage} from '../src/models/subscription-usage.ts';

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'aux-usage-center-'));
after(() => rmSync(tmpRoot, {recursive: true, force: true}));

test('92-day local SQLite + JSONL archive outlives Claude Code 30-day purge and prunes only >92d rows', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const accountRoot = path.join(tmpRoot, 'acct-0');
  const claudeRoot = path.join(tmpRoot, 'claude-projects');
  const codexRoot = path.join(tmpRoot, 'codex-sessions');
  mkdirSync(path.join(claudeRoot, 'repo-a'), {recursive: true});
  mkdirSync(path.join(codexRoot, '2026'), {recursive: true});

  const claudeFile = path.join(claudeRoot, 'repo-a', 'sess-1.jsonl');
  writeFileSync(claudeFile, [
    // 45 days old (would be purged by Claude Code's 30-day retention, MUST survive in Aux's 92-day archive!)
    JSON.stringify({
      uuid: 'ev-45d',
      timestamp: new Date(now - 45 * DAY).toISOString(),
      cwd: '/tmp/repo-a',
      message: {model: 'claude-sonnet-4-5', usage: {input_tokens: 1000, output_tokens: 400, cache_read_input_tokens: 200}},
    }),
    // 100 days old (strictly older than 92 days -> ignored/pruned)
    JSON.stringify({
      uuid: 'ev-100d',
      timestamp: new Date(now - 100 * DAY).toISOString(),
      message: {model: 'claude-sonnet-4-5', usage: {input_tokens: 5000, output_tokens: 500}},
    }),
  ].join('\n') + '\n');

  const codexFile = path.join(codexRoot, '2026', 'run-1.jsonl');
  writeFileSync(codexFile, JSON.stringify({
    id: 'cx-1',
    timestamp: new Date(now - 10 * DAY).toISOString(),
    payload: {model: 'gpt-5.3-codex', info: {last_token_usage: {input_tokens: 800, output_tokens: 250, cached_input_tokens: 100}}},
  }) + '\n');

  const archive = createUsageArchive({accountRoot, claudeRoots: [claudeRoot], codexRoots: [codexRoot], now: () => now});
  try {
    const first = archive.sync();
    assert.equal(first.retentionDays, ARCHIVE_RETENTION_DAYS);
    assert.equal(ARCHIVE_RETENTION_DAYS, 92);
    assert.equal(first.insertedEvents, 2);
    assert.equal(first.sourcesBreakdown.claudeCli, 1);
    assert.equal(first.sourcesBreakdown.codexCli, 1);
    assert.ok(existsSync(path.join(accountRoot, 'usage-archive.jsonl')));
    assert.equal(readFileSync(path.join(accountRoot, 'usage-archive.jsonl'), 'utf8').trim().split('\n').length, 2);

    // Idempotent re-sync inserts 0 duplicates.
    const second = archive.sync();
    assert.equal(second.insertedEvents, 0);

    // Even after Claude Code deletes its original JSONL after 30 days, Aux keeps the 45-day-old event for 92 days!
    unlinkSync(claudeFile);
    const agg92 = archive.aggregate(92, now);
    assert.equal(agg92.groups.length, 2);
    const claudeGroup = agg92.groups.find(g => g.provider === 'claude-code');
    assert.equal(claudeGroup?.input, 1000);
    assert.equal(claudeGroup?.output, 400);
    assert.equal(claudeGroup?.cacheRead, 200);
    assert.equal(claudeGroup?.totalTokens, 1600);

    // Advancing clock +50 days makes the 45d-old record 95d old -> pruned cleanly, while 10d+50d=60d Codex record stays!
    const laterArchive = createUsageArchive({accountRoot, claudeRoots: [claudeRoot], codexRoots: [codexRoot], now: () => now + 50 * DAY});
    try {
      const pruned = laterArchive.sync();
      assert.equal(pruned.prunedEvents, 1);
      assert.equal(pruned.totalArchivedEvents, 1);
    } finally {
      laterArchive.close();
    }
  } finally {
    archive.close();
  }
});

test('agy usage reader: parses real command.data.groups[].buckets[] schema and handles epoch reset_time', async () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Plan quotas',
        groups: [
          {
            name: 'Claude & Gemini',
            buckets: [
              {id: 'claude-5h', name: 'Claude 4.5 (5h)', window: '5h', remaining_fraction: 0.72, reset_time: '2026-12-09T06:00:00Z'},
              {id: 'gemini-weekly', name: 'Gemini Pro (weekly)', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z'},
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAgyUsageJson(sample, '2026-12-09T04:00:00.000Z');
  assert.ok(parsed);
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0].buckets[0].usedPercent, 28);
  assert.equal(parsed.groups[0].buckets[0].remainingPercent, 72);
  assert.equal(parsed.groups[0].buckets[0].resetsAt, '2026-12-09T06:00:00.000Z');
  assert.equal(parsed.groups[0].buckets[1].usedPercent, 0);
  assert.equal(parsed.groups[0].buckets[1].resetsAt, null);

  const viaExec = await readAgyUsage({exec: async () => sample});
  assert.equal(viaExec?.groups[0].buckets.length, 2);

  const missing = await readAgyUsage({exec: async () => { throw new Error('ENOENT'); }});
  assert.equal(missing, null);
});

test('banked reset-credit parsing and one-click redemption flow', async () => {
  const cred = {type: 'oauth', access: 'tok-live', expires: Date.now() + 3600_000};
  const usage = await subscriptionUsage('claude-code', cred, async () => new Response(JSON.stringify({
    five_hour: {utilization: 92, resets_at: '2026-12-09T08:00:00Z'},
    reset_credits: {available: 2, unit: 'resets', label: 'Banked reset credits', redeemable: true},
  }), {status: 200}));

  assert.ok(usage?.bankedCredits);
  assert.equal(usage.bankedCredits.available, 2);
  assert.equal(usage.bankedCredits.redeemable, true);

  // Direct API redemption succeeds when endpoint returns 200.
  let posted = false;
  const okRedeem = await redeemSubscriptionCredit('claude-code', cred, {
    fetcher: async (url, init) => {
      if (init?.method === 'POST') {
        posted = true;
        return new Response(JSON.stringify({ok: true}), {status: 200});
      }
      return new Response(JSON.stringify({five_hour: {utilization: 0, resets_at: '2026-12-09T13:00:00Z'}}), {status: 200});
    },
  });
  assert.equal(posted, true);
  assert.equal(okRedeem.redeemed, true);
  assert.equal(okRedeem.usage?.windows[0].usedPercent, 0);

  // Fallback to browser URL when provider requires browser confirmation (404/405).
  const fallback = await redeemSubscriptionCredit('claude-code', cred, {
    fetcher: async () => new Response('Not Found', {status: 404}),
  });
  assert.equal(fallback.redeemed, false);
  assert.equal(fallback.action, 'open-url');
  assert.match(fallback.url ?? '', /claude\.ai/);
});

test('custom HTTP quota sources: safe JSON path extraction (zero eval), fraction conversion, and auth headers', async () => {
  const sample = {data: {buckets: [{name: 'Team GPU', remaining: 0.65, resets_at: '2026-12-10T00:00:00Z'}]}};
  assert.equal(readJsonPath(sample, 'data.buckets[0].remaining'), 0.65);
  assert.equal(readJsonPath(sample, '$.data.buckets[0].name'), 'Team GPU');
  assert.equal(readJsonPath(sample, '__proto__.toString'), undefined);

  let seenAuth = '';
  const res = await fetchCustomQuotaSource({
    id: 'src-1',
    name: 'Local Gateway',
    url: 'http://127.0.0.1:8787/quota',
    authHeaderName: 'Authorization',
    authToken: 'secret-123',
    remainingPercentPath: 'data.buckets[0].remaining',
    resetsAtPath: 'data.buckets[0].resets_at',
    labelPath: 'data.buckets[0].name',
    unit: 'fraction',
    enabled: true,
  }, {
    fetcher: async (_url, init) => {
      seenAuth = String(init?.headers?.Authorization ?? '');
      return new Response(JSON.stringify(sample), {status: 200});
    },
  });

  assert.equal(seenAuth, 'Bearer secret-123');
  assert.equal(res.ok, true);
  assert.equal(res.windows[0].usedPercent, 35);
  assert.equal(res.windows[0].label, 'Team GPU');
  assert.equal(res.windows[0].resetsAt, '2026-12-10T00:00:00.000Z');
});

test('custom price overrides and model aliases persist atomically and layer cleanly over defaults', () => {
  const store = createUsageConfigStore(id => path.join(tmpRoot, 'cfg', String(id)));
  const saved = store.set(0, {
    priceOverrides: [{provider: 'anthropic', modelId: 'claude-custom', input: 2.5, output: 12.5, cacheRead: 0.25}],
    modelAliases: [{alias: 'fast', provider: 'anthropic', modelId: 'claude-haiku-4-5', label: 'Fast'}],
  });
  assert.equal(saved.priceOverrides.length, 1);
  assert.equal(saved.modelAliases.length, 1);

  const reloaded = store.get(0);
  const pricing = withPriceOverrides({paidBy: () => 'api', price: () => ({input: 99, output: 99, cacheRead: 99, cacheWrite: 99})}, reloaded.priceOverrides);
  assert.deepEqual(pricing.price({provider: 'anthropic', modelId: 'claude-custom'}), {input: 2.5, output: 12.5, cacheRead: 0.25, cacheWrite: 2.5});
  assert.deepEqual(pricing.price({provider: 'openai', modelId: 'other'}), {input: 99, output: 99, cacheRead: 99, cacheWrite: 99});

  assert.deepEqual(resolveModelAlias('FAST', reloaded.modelAliases), {provider: 'anthropic', modelId: 'claude-haiku-4-5', label: 'Fast'});
  assert.equal(resolveModelAlias('missing', reloaded.modelAliases), undefined);
});

test('readAgyUsage: routes subprocess execution through daemon launcher when provided', async () => {
  const fakeBin = path.join(tmpRoot, 'fake-agy');
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const calls = [];
  const fakeLauncher = (file, args, opts) => {
    calls.push({file, args});
    opts.onStdout(Buffer.from(JSON.stringify({
      command: {
        data: {
          groups: [{
            name: 'Supervised Group',
            buckets: [{id: 'b1', name: 'Model', window: '5h', remaining_fraction: 0.8, reset_time: 0}],
          }],
        },
      },
    })));
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
  };
  const summary = await readAgyUsage({binaryPath: fakeBin, forceRefresh: true, launcher: fakeLauncher});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, fakeBin);
  assert.deepEqual(calls[0].args, ['usage', '--json']);
  assert.equal(summary?.groups[0]?.buckets[0]?.usedPercent, 20);
});
