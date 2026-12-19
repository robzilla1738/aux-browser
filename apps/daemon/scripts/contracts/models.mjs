import {getBuiltinProviders} from '@earendil-works/pi-ai/providers/all';

// Use the registry version locked by the daemon. Gateways enumerate their own
// catalogs, and sign-in aliases share the underlying provider's model data.
const gateways = ['cloudflare-ai-gateway', 'vercel-ai-gateway'];
const unsupported = ['moonshotai-cn', 'zai-coding-cn'];
const separate = new Set([...gateways, ...unsupported]);
const providers = getBuiltinProviders().filter(provider => !separate.has(provider));
const aliases = ['claude-code', 'meta-muse'];
const excluded = [...separate, 'github-copilot', 'openrouter'].sort();

// Stored choices keep their provider and model id. Apply redirects only when
// resolving an older Aux choice, never while enumerating provider models.
const migrations = [
  ['claude-fable-5-1', 'claude-fable-5'],
  ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-7', 'claude-opus-4-8'],
  ['claude-sonnet-5', 'claude-sonnet-4-6'],
  ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
  ['gemini-4-argon', 'gemini-3.1-pro-preview'],
  ['gemini-3.8-flash', 'gemini-3-flash-preview', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.7-flash'],
  ['gpt-6-luna', 'gpt-5.4', 'gpt-5.4-mini'],
  ['gpt-6.1-sol', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-sol'],
  ['gpt-6-luna', 'gpt-5.6-luna'],
  ['glm-5.3', 'glm-5.2'],
  ['kimi-k2.7-code', 'kimi-k2.6'],
  ['grok-4.7', 'grok-4.6'],
];
const redirects = Object.fromEntries(migrations.flatMap(([current, ...previous]) => previous.map(id => [id, current])));

// Fallback order is user-visible. Try each provider's choices in order before
// switching providers. The first candidate is also the category's default.
const choice = (provider, modelId, thinkingLevel = 'medium') => ({provider, modelId, thinkingLevel});
const openai = (level, ...models) => ['openai-codex', 'openai', 'vercel-ai-gateway'].flatMap(provider =>
  models.map(id => choice(provider, provider === 'vercel-ai-gateway' ? 'openai/' + id : id, level)));
const claude = id => ['claude-code', 'anthropic'].map(provider => choice(provider, id));
const sonnet = [...claude('claude-sonnet-5'), choice('github-copilot', 'claude-sonnet-4.6')];
const grok = level => ['xai-grok-oauth', 'xai'].map(provider => choice(provider, 'grok-4.5', level));
const candidates = {
  fast: [
    ...openai('medium', 'gpt-5.6-luna'), ...claude('claude-haiku-4-5'), ...openai('medium', 'gpt-5.4-mini'),
    choice('aux', 'gpt-6-luna'), choice('github-copilot', 'claude-haiku-4.5'),
    choice('google', 'gemini-3.5-flash-lite'), choice('aux', 'gemini-3.6-flash', 'off'),
  ],
  standard: [
    ...sonnet, ...openai('medium', 'gpt-5.6-terra', 'gpt-5.4'), choice('google', 'gemini-3.6-flash'),
    ...grok('medium'), choice('aux', 'gpt-6-sol'), choice('aux', 'grok-4.5'),
  ],
  deep: [
    ...openai('high', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5'),
    ...['gpt-6-astra', 'gpt-5.5'].map(id => choice('cloudflare-ai-gateway', 'openai/' + id, 'high')),
    ...['anthropic', 'claude-code'].flatMap(provider =>
      ['claude-fable-5', 'claude-opus-4-6'].map(id => choice(provider, id, 'xhigh'))),
    choice('github-copilot', 'claude-opus-4.6', 'xhigh'), choice('google', 'gemini-3.1-pro-preview', 'high'),
    ...grok('high'), choice('aux', 'gpt-6-astra', 'high'), choice('aux', 'claude-fable-5', 'xhigh'),
    choice('aux', 'gpt-6-sol', 'high'), choice('aux', 'gemini-4-argon', 'high'), choice('aux', 'grok-4.5', 'high'),
  ],
  visual: [
    ...sonnet, ...openai('medium', 'gpt-5.6-sol', 'gpt-5.5'),
    choice('cloudflare-ai-gateway', 'google-ai-studio/gemini-3.1-pro-preview'),
    choice('google', 'gemini-3.1-pro-preview'), ...grok('medium'), choice('aux', 'gpt-6-sol'),
    choice('aux', 'gemini-4-argon'), choice('aux', 'grok-4.5'),
  ],
};
const defaults = Object.fromEntries(Object.entries(candidates).map(([category, [first]]) =>
  [category, {...first, fastMode: false}]));

export default {
  LEGACY_AUX_MODEL_REDIRECTS: redirects,
  DEFAULT_MODEL_CATEGORIES: defaults,
  DEFAULT_MODEL_CATEGORY_CANDIDATES: candidates,
  UNSUPPORTED_PROVIDER_IDS: unsupported,
  STATIC_BUILT_IN_PROVIDER_IDS: providers,
  REMOTE_RUNTIME_PROVIDER_IDS: [...providers.filter(provider => !excluded.includes(provider)), ...aliases],
  MANAGED_PROVIDER_IDS: ['claude-code'],
  BUILT_IN_PROVIDER_IDS: [...providers, ...aliases, 'aux'],
  REMOTE_CATALOG_EXCLUDED_PROVIDER_IDS: excluded,
  ALWAYS_RECENT_MODELS: ['auto', 'free', 'owl-alpha'].map(id => 'openrouter:openrouter/' + id),
};
