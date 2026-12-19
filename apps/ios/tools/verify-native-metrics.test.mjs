import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { verifyNativeMetrics } from './verify-native-metrics.mjs';

const env = { GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const toolSha256 = digest(await readFile(new URL('ios-metrics.mjs', import.meta.url)));
const budgetFile = await readFile(new URL('ios-metrics-budgets.json', import.meta.url));
const limits = {
  'launch.cold': 1600, 'launch.warm': 1000, 'chat.open': 600, 'chat.reopen': 250,
  'notify.background': 850, 'notify.cold': 1600, 'send.firstToken': 1000,
};

function scenario(name, time) {
  const send = name === 'send.firstToken';
  const medianMs = send ? time : time + 1200;
  return {
    failures: 0, medianMs, appMedianMs: send ? null : time,
    samples: [12, -1, -4, 2, 0].map(delta => ({
      ms: medianMs + delta, appMs: send ? null : time + delta, ...name === 'launch.warm' && { fromPhone: true },
    })),
  };
}

function report() {
  return {
    version: 1, iosSha: env.GITHUB_SHA, macSha: env.GITHUB_SHA, runId: '123', attempt: '2',
    toolSha256, budgetsSha256: digest(budgetFile), simulator: 'iPhone 17 Pro', runtime: 'iOS 27.0',
    startedAt: '2026-12-12T05:00:00Z', finishedAt: '2026-12-12T05:03:30.543210+00:00',
    rttMs: 300, runs: 5, exitCode: 0,
    scenarios: Object.fromEntries(Object.entries(limits).map(([name, limit]) => [name, scenario(name, limit)])),
  };
}

const check = value => verifyNativeMetrics(Buffer.from(JSON.stringify(value)), env);

test('all 35 samples pass at their exact budgets with a slower on-screen median for marked timings', () => {
  const input = report();
  const { passed, summary } = check(input);
  assert.equal(passed, true);
  assert.equal(summary.match(/\| Pass \|/g).length, 7);
  assert.match(summary, /chat.reopen \| 250 \| 1450 \| 250 \| Pass/);
  assert.match(summary, /send.firstToken \| — \| 1000 \| 1000 \| Pass/);
  assert.ok(summary.includes(digest(JSON.stringify(input))));
});

test('every individual budget fails one tenth of a millisecond over the limit', () => {
  for (const [name, limit] of Object.entries(limits)) {
    const input = report();
    input.scenarios[name] = scenario(name, limit + 0.1);
    const { passed, summary } = check(input);
    assert.equal(passed, false, name);
    assert.equal(summary.match(/Over budget/g).length, 1);
  }
});

test('rejects mismatched sources, reruns, stale tools and different timing conditions', () => {
  const wrong = {
    iosSha: 'b'.repeat(40), macSha: 'c'.repeat(40), runId: '124', attempt: '1', version: 2,
    toolSha256: '0'.repeat(64), budgetsSha256: '0'.repeat(64), simulator: 'iPhone 17', runtime: 'iOS 26.0',
    rttMs: 0, runs: 3, startedAt: '2026-12-13T04:00:00Z', finishedAt: 'invalid', exitCode: '0',
  };
  for (const [key, value] of Object.entries(wrong)) {
    assert.throws(() => check({ ...report(), [key]: value }), Error, key);
  }
  assert.throws(() => verifyNativeMetrics(JSON.stringify(report()), {}), /source/);
});

test('incomplete data and attempts to replace the timing mode are rejected', () => {
  const input = report();
  const open = input.scenarios['chat.open'];
  open.samples[0].appMs = null;
  assert.throws(() => check(input), /timing mode/);
  open.samples.pop();
  assert.throws(() => check(input), /five samples/);
  delete input.scenarios['chat.open'];
  assert.throws(() => check(input), /scenarios/);
  const send = report();
  send.scenarios['send.firstToken'].samples[0].appMs = 1;
  assert.throws(() => check(send), /timing mode/);
});

test('inconsistent medians, failure counts and invalid timings cannot pass', () => {
  for (const key of ['medianMs', 'appMedianMs', 'failures']) {
    const input = report();
    input.scenarios['notify.cold'][key]++;
    assert.throws(() => check(input), /medians|failure count/);
  }
  for (const ms of [-1, '10', false]) {
    const input = report();
    input.scenarios['chat.reopen'].samples[3].ms = ms;
    assert.throws(() => check(input), /screen timing/);
  }
});

test('even one failed sample fails the job, as does a nonzero native exit code', () => {
  const input = report();
  const open = input.scenarios['chat.open'];
  open.samples[0] = { ms: null, appMs: null };
  assert.throws(() => check(input), /failure count/);
  open.failures = 1;
  open.medianMs = 1799.5;
  open.appMedianMs = 599.5;
  assert.equal(check(input).passed, false);
  assert.match(check(input).summary, /1 failed/);
  assert.equal(check({ ...report(), exitCode: 1 }).passed, false);
});

test('unexpected fields and invalid JSON fail without logging the raw input', () => {
  const input = report();
  input.scenarios['launch.warm'].samples[1].privateText = 'unexpected text';
  assert.throws(() => check(input), /^Error: Unexpected fields in launch.warm sample$/);
  assert.throws(() => check({ ...report(), app: '/private/path' }), /Unexpected fields in report/);
  assert.throws(() => verifyNativeMetrics('unexpected text', env), /^Error: Invalid native metrics JSON$/);
});

test('warm samples must render cached rows before the Mac replies', () => {
  const input = report();
  input.scenarios['launch.warm'].samples[4].fromPhone = false;
  assert.throws(() => check(input), /cached rows/);
});
