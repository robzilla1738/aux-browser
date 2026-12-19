import assert from 'node:assert/strict';
import test from 'node:test';
import {apiKeyProblem, checkApiKey} from './models/api-key-check.mjs';

const answering = status => async (url, {headers}) => ({status, url, headers, body: null});

test('a key the provider refuses is not saved; anything short of a refusal is', async () => {
  const key = {type: 'api_key', key: 'gsk_test'};
  assert.match(await apiKeyProblem('groq', key, {fetch: answering(401)}), /Groq didn’t accept this API key/);
  assert.equal(await apiKeyProblem('groq', key, {fetch: answering(200)}), null);
  assert.deepEqual(await Promise.all([200, 403, 503].map(status => checkApiKey('groq', key, {fetch: answering(status)}))).then(results => results.map(row => row.state)), ['verified', 'unconfirmed', 'unconfirmed']);
  assert.equal((await checkApiKey('qwen-token-plan', key)).state, 'unchecked');
  assert.equal(await apiKeyProblem('openai', key, {fetch: answering(403)}), null, 'a key that may not list models still works');
  assert.match(await apiKeyProblem('google', key, {fetch: answering(400)}), /Google/, 'Google answers an unknown key with 400');
  assert.equal(await apiKeyProblem('groq', key, {fetch: async () => { throw Error('offline'); }}), null, 'offline saves');
  assert.equal(await apiKeyProblem('qwen-token-plan', key, {fetch: answering(401)}), null, 'providers without a check save');
  assert.match(await apiKeyProblem('xai', key, {fetch: answering(400)}), /xAI didn’t accept/, 'xAI answers an unknown key with 400');
  assert.equal(await apiKeyProblem('openai', key, {fetch: answering(400)}), null, 'a 400 refuses only where the provider uses it for a bad key');
  for (const provider of ['meta', 'moonshotai', 'zai', 'opencode', 'opencode-go', 'minimax', 'kimi-coding'])
    assert.ok(await apiKeyProblem(provider, key, {fetch: answering(401)}), `${provider} checks its key`);
  let sent;
  await apiKeyProblem('anthropic', key, {fetch: async (url, options) => { sent = {url, ...options.headers}; return {status: 200}; }});
  assert.deepEqual(sent, {url: 'https://api.anthropic.com/v1/models?limit=1', 'x-api-key': 'gsk_test', 'anthropic-version': '2023-06-01'});
  assert.ok(!(await apiKeyProblem('groq', key, {fetch: answering(401)})).includes('gsk_test'), 'the message never carries the key');
});

test('a Cloudflare token is checked with Cloudflare, as a user’s token or the account’s own', async () => {
  const token = {type: 'api_key', key: 'cf-token', accountId: 'acct/1', gatewayId: 'default'}, asked = [];
  const cloudflare = statuses => async (url, {headers}) => { asked.push([url, headers.authorization]); return {status: statuses[url.includes('/accounts/') ? 'account' : 'user'], body: null}; };
  assert.equal((await checkApiKey('cloudflare-ai-gateway', token, {fetch: cloudflare({user: 401, account: 200})})).state, 'verified', 'an account-owned token');
  assert.deepEqual(asked.sort(), [['https://api.cloudflare.com/client/v4/accounts/acct%2F1/tokens/verify', 'Bearer cf-token'], ['https://api.cloudflare.com/client/v4/user/tokens/verify', 'Bearer cf-token']]);
  assert.equal((await checkApiKey('cloudflare-ai-gateway', token, {fetch: cloudflare({user: 200, account: 403})})).state, 'verified', 'a user’s token');
  assert.match(await apiKeyProblem('cloudflare-ai-gateway', token, {fetch: cloudflare({user: 401, account: 401})}), /Cloudflare didn’t accept this API token for that account/);
  assert.equal(await apiKeyProblem('cloudflare-ai-gateway', token, {fetch: cloudflare({user: 401, account: 503})}), null, 'anything short of both refusing saves');
});

test('every key check goes to the provider’s own https address', async () => {
  const {KEY_CHECKS} = await import('./models/api-key-check.mjs');
  const hosts = {openai: 'api.openai.com', anthropic: 'api.anthropic.com', google: 'generativelanguage.googleapis.com', xai: 'api.x.ai', openrouter: 'openrouter.ai',
    groq: 'api.groq.com', mistral: 'api.mistral.ai', deepseek: 'api.deepseek.com', 'vercel-ai-gateway': 'ai-gateway.vercel.sh', meta: 'api.meta.ai',
    moonshotai: 'api.moonshot.ai', zai: 'api.z.ai', opencode: 'opencode.ai', 'opencode-go': 'opencode.ai', minimax: 'api.minimax.io', 'kimi-coding': 'api.kimi.com',
    'cloudflare-ai-gateway': 'api.cloudflare.com', 'cursor-sdk': 'api2.cursor.sh'};
  assert.deepEqual(Object.keys(KEY_CHECKS).sort(), Object.keys(hosts).sort());
  for (const [provider, check] of Object.entries(KEY_CHECKS)) {
    for (const address of [check.url, ...(check.orAt ? [check.orAt({key: 'k-1', accountId: 'a'})] : [])]) {
      const url = new URL(address);
      assert.equal(url.protocol, 'https:', provider);
      assert.equal(url.host, hosts[provider], provider);
      assert.ok(!address.includes('k-1'), `${provider}: the key is never in the address`);
    }
    assert.ok( Object.values(check.headers('k-1')).some(value => value.includes('k-1')), `${provider}: the key is in a header, never the address`);
  }
});
