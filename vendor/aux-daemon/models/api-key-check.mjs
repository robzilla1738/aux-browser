/** Checks an API key with its provider before Aux saves it: one free request that needs the key
 * (a model list, or the key's own details), sent straight to the provider. Only a refusal of the
 * key itself stops the save: 401, and for Google the 400 it answers an unknown key with. A 403 can
 * mean a working key that may not list models, so it passes, as do a network failure, a timeout and
 * any other answer: a key can still be saved offline or while a provider is down. The key goes only
 * into the request header and is never logged or put in a message. */

const bearer = key => ({authorization: `Bearer ${key}`});
/** For an Anthropic-style endpoint whose documentation takes the key either way: both, to that provider alone. */
const either = key => ({authorization: `Bearer ${key}`, 'x-api-key': key, 'anthropic-version': '2023-06-01'});

/** Provider id → its name and the request that proves a key. */
export const KEY_CHECKS = Object.freeze({
  openai: {name: 'OpenAI', url: 'https://api.openai.com/v1/models', headers: bearer},
  anthropic: {name: 'Anthropic', url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: key => ({'x-api-key': key, 'anthropic-version': '2023-06-01'})},
  google: {name: 'Google', url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', headers: key => ({'x-goog-api-key': key}),
    refused: [400, 401]},
  xai: {name: 'xAI', url: 'https://api.x.ai/v1/models', headers: bearer, refused: [400, 401]},
  'cursor-sdk': {name: 'Cursor', url: 'https://api2.cursor.sh/auth/exchange_user_api_key', headers: bearer, json: {}},
  openrouter: {name: 'OpenRouter', url: 'https://openrouter.ai/api/v1/key', headers: bearer},
  groq: {name: 'Groq', url: 'https://api.groq.com/openai/v1/models', headers: bearer},
  mistral: {name: 'Mistral', url: 'https://api.mistral.ai/v1/models', headers: bearer},
  deepseek: {name: 'DeepSeek', url: 'https://api.deepseek.com/models', headers: bearer},
  'vercel-ai-gateway': {name: 'Vercel AI Gateway', url: 'https://ai-gateway.vercel.sh/v1/credits', headers: bearer},
  // Cloudflare's own "test whether a token works" (its API reference, tokens/verify). An account-owned token is known
  // at its account's address and a user's at the user's, so the token is refused only when neither knows it. Whether
  // it may run this gateway shows on first use: Cloudflare documents no check of that, and no model list for a gateway.
  'cloudflare-ai-gateway': {name: 'Cloudflare', url: 'https://api.cloudflare.com/client/v4/user/tokens/verify',
    orAt: credential => `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(credential.accountId ?? '')}/tokens/verify`, headers: bearer, refused: [400, 401, 403],
    message: 'Cloudflare didn’t accept this API token for that account. Check the token and the account ID, and try again.'},
  meta: {name: 'Meta', url: 'https://api.meta.ai/v1/models', headers: bearer},
  moonshotai: {name: 'Moonshot AI', url: 'https://api.moonshot.ai/v1/models', headers: bearer},
  zai: {name: 'Z.ai', url: 'https://api.z.ai/api/coding/paas/v4/models', headers: bearer},
  opencode: {name: 'OpenCode Zen', url: 'https://opencode.ai/zen/v1/models', headers: bearer},
  'opencode-go': {name: 'OpenCode Go', url: 'https://opencode.ai/zen/go/v1/models', headers: bearer},
  minimax: {name: 'MiniMax', url: 'https://api.minimax.io/anthropic/v1/models', headers: either},
  'kimi-coding': {name: 'Kimi For Coding', url: 'https://api.kimi.com/coding/v1/models', headers: either},
});

/** The result of a non-billable credential check. A service outage still permits offline setup. */
export async function checkApiKey(provider, credential, {fetch = globalThis.fetch, timeoutMs = 8000} = {}) {
  const check = KEY_CHECKS[provider];
  if (!check || credential?.type !== 'api_key' || typeof credential.key !== 'string' || !credential.key.trim()) return {state: 'unchecked'};
  try {
    // Asked at each of the check's addresses: the key is good where any accepts it, and refused only where all refuse it.
    const statuses = await Promise.all([check.url, ...(check.orAt ? [check.orAt(credential)] : [])].map(async url => {
      const response = await fetch(url, {...check.json ? {method: 'POST', body: JSON.stringify(check.json)} : {},
        headers: {...check.headers(credential.key), ...check.json ? {'content-type': 'application/json'} : {}}, redirect: 'error', signal: AbortSignal.timeout(timeoutMs)});
      await response.body?.cancel();
      return response.status;
    }));
    if (statuses.some(status => status >= 200 && status < 300)) return {state: 'verified'};
    if (statuses.every(status => (check.refused ?? [401]).includes(status))) return {state: 'rejected', message: check.message ?? `${check.name} didn’t accept this API key. Check it and try again.`};
    return {state: 'unconfirmed'};
  } catch {
    return {state: 'unconfirmed'};
  }
}

export async function apiKeyProblem(provider, credential, options) {
  return (await checkApiKey(provider, credential, options)).message ?? null;
}
