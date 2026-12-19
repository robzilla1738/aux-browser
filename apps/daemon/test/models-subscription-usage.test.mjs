import assert from 'node:assert/strict';
import {test} from 'node:test';

const {subscriptionUsage, usageKey, claudeWindows, kimiWindows, grokWindows} = await import('../src/models/subscription-usage.ts');
const NOW = Date.UTC(2026, 10, 15, 12), soon = NOW + 60 * 60_000;
const stand = (status, body, seen = []) => async (url, init) => (seen.push({url, init}), new Response(typeof body === 'string' ? body : JSON.stringify(body), {status}));

test('aux and openai-codex have none; an unknown provider is refused; no key is no request', async () => {
  const seen = [];
  assert.equal(await subscriptionUsage('aux', {type: 'api_key', key: 'k'}, stand(200, {}, seen)), null);
  assert.equal(await subscriptionUsage('openai-codex', {type: 'api_key', key: 'k'}, stand(200, {}, seen)), null);
  await assert.rejects(subscriptionUsage('anthropic', {type: 'api_key', key: 'k'}, stand(200, {}, seen)), {message: 'Unsupported subscription usage provider: anthropic'});
  assert.equal(await subscriptionUsage('claude-code', undefined, stand(200, {}, seen)), null);
  assert.equal(seen.length, 0);
});

test('the key: a stored key, a current sign-in; never an expired, marked, nearly due or empty one', () => {
  assert.equal(usageKey('kimi-code', {type: 'api_key', key: 'sk'}, NOW), 'sk');
  assert.equal(usageKey('kimi-code', {type: 'api_key', key: ''}, NOW), undefined);
  assert.equal(usageKey('xai-grok-oauth', {type: 'oauth', access: 'tok', expires: soon}, NOW), 'tok');
  assert.equal(usageKey('xai-grok-oauth', {type: 'oauth', access: 'tok', expires: NOW + 4 * 60_000}, NOW), undefined, 'within 5 minutes of expiry: Aux cannot refresh it');
  assert.equal(usageKey('xai-grok-oauth', {type: 'oauth', access: 'tok', state: 'auth-expired', expires: soon}, NOW), undefined);
  assert.equal(usageKey('claude-code', {type: 'oauth', access: '__CLAUDE_CODE_SUBSCRIPTION__', expires: soon}, NOW), undefined);
});

test('the request: GET, the bearer key and aux user agent, Claude Code\'s two headers; a failure is reported with 500 characters', async () => {
  const seen = [];
  const usage = await subscriptionUsage('claude-code', {type: 'oauth', access: 'tok', expires: soon}, stand(200, {five_hour: {utilization: 12.5, resets_at: '2026-11-15T13:30:00.900Z'}, seven_day: {utilization: 140}}, seen), NOW);
  assert.deepEqual(usage, {windows: [{id: 'five_hour', usedPercent: 12.5, resetsAt: Math.floor(Date.parse('2026-11-15T13:30:00.900Z') / 1000)}, {id: 'seven_day', usedPercent: 100, resetsAt: null}]});
  assert.equal(seen[0].url, 'https://api.anthropic.com/api/oauth/usage');
  assert.deepEqual(seen[0].init.headers, {Accept: 'application/json', Authorization: 'Bearer tok', 'User-Agent': 'aux', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20'});
  assert.equal(seen[0].init.method, 'GET');
  await assert.rejects(subscriptionUsage('kimi-code', {type: 'api_key', key: 'k'}, stand(401, 'x'.repeat(900))), {message: `Kimi Code usage request failed: 401 ${'x'.repeat(500)}`});
});

test('Claude: five_hour then seven_day, only with a number', () => {
  assert.deepEqual(claudeWindows({seven_day: {utilization: -3, resets_at: 'not a date'}, five_hour: {resets_at: '2026-11-15T13:00:00Z'}}), [{id: 'seven_day', usedPercent: 0, resetsAt: null}]);
  assert.deepEqual(claudeWindows(null), []);
});

test('Kimi: windows by duration and unit, numeric strings, the first of each kind, the top-level usage for a missing weekly', () => {
  const body = {usage: {used: '30', limit: '120', resetTime: '2026-11-20T00:00:00Z'}, limits: [
    {window: {duration: 300, timeUnit: 'TIME_UNIT_MINUTE'}, detail: {used: 5, limit: 50, resetTime: '2026-11-15T17:00:00Z'}},
    {window: {duration: 5, timeUnit: 'TIME_UNIT_HOUR'}, detail: {used: 49, limit: 50}},
    {window: {duration: 30, timeUnit: 'TIME_UNIT_DAY'}, detail: {used: 2, limit: 0}},
    {window: {duration: 1, timeUnit: 'TIME_UNIT_YEAR'}, detail: {used: 1, limit: 2}},
    {window: {duration: 3, timeUnit: 'TIME_UNIT_DAY'}, detail: {used: 1, limit: 2}}]};
  assert.deepEqual(kimiWindows(body), [{id: 'five_hour', usedPercent: 10, resetsAt: Math.floor(Date.parse('2026-11-15T17:00:00Z') / 1000)},
    {id: 'weekly', usedPercent: 25, resetsAt: Math.floor(Date.parse('2026-11-20T00:00:00Z') / 1000)}]);
  assert.deepEqual(kimiWindows({limits: [{window: {duration: 1, timeUnit: 'TIME_UNIT_WEEK'}, detail: {used: 1, limit: 4}}, {window: {duration: 30, timeUnit: 'TIME_UNIT_DAY'}, detail: {used: 1, limit: 1}}]}).map(w => [w.id, w.usedPercent]), [['weekly', 25], ['monthly', 100]]);
});

test('Grok: one weekly window from creditUsagePercent, reset at the period end, else the billing end; none without a percent', () => {
  assert.deepEqual(grokWindows({config: {creditUsagePercent: 42, billingPeriodEnd: '2026-12-01T00:00:00Z'}}), [{id: 'weekly', usedPercent: 42, resetsAt: Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000)}]);
  assert.deepEqual(grokWindows({config: {creditUsagePercent: 7, currentPeriod: {end: '2026-11-22T00:00:00Z'}, billingPeriodEnd: '2026-12-01T00:00:00Z'}})[0].resetsAt, Math.floor(Date.parse('2026-11-22T00:00:00Z') / 1000));
  assert.deepEqual(grokWindows({config: {}}), []);
  assert.deepEqual(grokWindows({}), []);
});
