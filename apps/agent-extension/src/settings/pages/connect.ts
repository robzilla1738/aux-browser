import {t} from '../../strings/t.ts';

export type KeyProvider = {id: string; name: string; link?: {text: string; address: string}; placeholder?: string; ending?: string; note?: string; title?: string};
const key = (id: string, name: string, text: string, address: string, placeholder?: string, more: Partial<KeyProvider> = {}): KeyProvider => ({id, name, link: {text, address}, ...(placeholder ? {placeholder} : {}), ...more});
const MIMO = {title: t('MiMo Token Plan'), ending: t('to get your Token Plan API key.')};
/** Every provider connected with an API key (section 6). */
export const KEY_PROVIDERS: readonly KeyProvider[] = [
  key('openai', 'OpenAI', t('OpenAI Platform'), 'https://platform.openai.com/api-keys', 'e.g. sk-...'),
  key('anthropic', t('Anthropic'), t('Claude Console'), 'https://platform.claude.com/settings/keys', 'e.g. sk-ant-...'),
  key('google', t('Google'), t('Google AI Studio'), 'https://aistudio.google.com/api-keys', 'e.g. AI...'),
  key('xai', 'xAI', 'xAI Cloud Console', 'https://console.x.ai/', 'e.g. xai-...'),
  key('cursor-sdk', t('Cursor SDK'), t('Cursor Dashboard'), 'https://cursor.com/dashboard', 'e.g. crsr_...'),
  key('openrouter', 'OpenRouter', 'OpenRouter', 'https://openrouter.ai/settings/keys', 'e.g. sk-or-v1-...'),
  key('meta', 'Meta', t('Meta Model API'), 'https://dev.meta.ai/', t('Meta Model API key')),
  key('opencode', t('OpenCode Zen'), t('OpenCode Zen'), 'https://opencode.ai/docs/zen/', 'e.g. opencode_...'),
  key('opencode-go', t('OpenCode Go'), t('OpenCode Go'), 'https://opencode.ai/docs/go/', 'e.g. opencode_...'),
  key('qwen-token-plan', t('Qwen'), t('Alibaba Cloud Model Studio'), 'https://www.alibabacloud.com/help/en/model-studio/token-plan-team-quickstart', 'e.g. sk-sp-...', {ending: t('to get your Token Plan API key.')}),
  key('deepseek', 'DeepSeek', t('DeepSeek Platform'), 'https://platform.deepseek.com/api_keys', 'e.g. sk-...'),
  key('groq', t('Groq'), 'GroqCloud', 'https://console.groq.com/keys', 'e.g. gsk_...'),
  key('mistral', t('Mistral'), t('Mistral AI Studio'), 'https://console.mistral.ai/api-keys'),
  key('commandcode', t('Command Code'), t('Command Code Studio'), 'https://commandcode.ai/settings/keys', t('API key'), {note: t('Provider API access requires a paid plan.')}),
  // The international console: Aux's MiniMax provider is api.minimax.io (minimaxi.com is the China one).
  key('minimax', 'MiniMax', t('MiniMax Platform'), 'https://platform.minimax.io/user-center/basic-information/interface-key', 'e.g. sk-...'),
  key('moonshotai', t('Moonshot'), t('Moonshot AI'), 'https://platform.kimi.ai/console/api-keys', 'e.g. sk-...'),
  key('kimi-coding', t('Kimi'), t('Moonshot AI'), 'https://platform.kimi.ai/console/api-keys', 'e.g. sk-...', {ending: t('to get your Kimi API key.')}),
  key('zai', 'Z.ai', 'Z.ai', 'https://z.ai/manage-apikey/apikey-list', 'e.g. zai-...'),
  key('xiaomi', t('Xiaomi'), t('Xiaomi MiMo'), 'https://mimo.mi.com/', 'e.g. sk-...'),
  key('xiaomi-token-plan-sgp', t('MiMo Token Plan'), t('Xiaomi MiMo'), 'https://mimo.mi.com/', 'e.g. tp-... or ttp-...', MIMO),
  key('vercel-ai-gateway', t('Vercel AI Gateway'), t('Vercel AI Gateway'), 'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys', 'e.g. vck...', {ending: t('to create an API key.')}),
  {id: 'cloudflare-ai-gateway', name: 'Cloudflare AI Gateway'},
];
export const MIMO_REGIONS = [
  {value: 'xiaomi-token-plan-sgp', label: t('Singapore (SGP)')},
  {value: 'xiaomi-token-plan-cn', label: t('China (CN)')},
  {value: 'xiaomi-token-plan-ams', label: t('Europe (AMS)')},
] as const;
export const isMimo = (providerId: string): boolean => providerId.startsWith('xiaomi-token-plan-');
export const CLOUDFLARE = 'cloudflare-ai-gateway';
export const LOCAL_SERVERS = [
  {preset: 'ollama', name: 'Ollama', baseUrl: 'http://localhost:11434/v1'},
  {preset: 'lm-studio', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1'},
] as const;
export type LocalServer = (typeof LOCAL_SERVERS)[number];
export const CUSTOM = 'custom';

/** A provider's dialog by its id: a saved MiMo region opens the MiMo dialog. */
export const keyProviderOf = (providerId: string): KeyProvider | undefined => KEY_PROVIDERS.find(provider => provider.id === providerId || (isMimo(providerId) && isMimo(provider.id)));
export const dialogTitle = (provider: Pick<KeyProvider, 'name' | 'title'>, isEdit: boolean): string => (isEdit ? t('Update {1}', provider.title ?? provider.name) : t('Connect with {1}', provider.title ?? provider.name));
export const dialogEnding = (provider: KeyProvider): string => provider.ending ?? t('to get your API key.');

export type KeyForm = {key: string; accountId?: string; gatewayId?: string};
export const isReference = (key: string): boolean => key.trim().startsWith('op://');
/** A key field's hint: what the key looks like, or that a 1Password reference works in its place. */
export const keyPlaceholder = (example?: string): string => t('{1} or op:// reference', example ?? t('API key'));
/** The first thing wrong with what was typed, if anything. */
export function keyError(providerId: string, form: KeyForm): string | undefined {
  if (providerId !== CLOUDFLARE) return form.key.trim() ? undefined : t('Please enter your API key');
  if (!form.key.trim()) return t('Please enter your Cloudflare API token');
  if (!form.accountId?.trim()) return t('Please enter your Cloudflare account ID');
  return form.gatewayId?.trim() ? undefined : t('Please enter your Cloudflare gateway ID');
}
export const credentialOf = (providerId: string, form: KeyForm) => ({type: 'api_key' as const, key: form.key.trim(), ...(providerId === CLOUDFLARE ? {accountId: form.accountId!.trim(), gatewayId: form.gatewayId!.trim()} : {})});
/** The toast for a refused key: the daemon's own words for Command Code, for a bad request (a key or a Cloudflare token
 * its provider did not accept), and for a key the Keychain did not save (`AUX_SECRET_NOT_SAVED`: it works until Aux quits). */
export const keyFailure = (providerId: string, error: {code?: string; appCode?: string; message?: string}): string =>
  (providerId === 'commandcode' || error.code === 'BAD_REQUEST' || error.appCode === 'AUX_SECRET_NOT_SAVED') && error.message ? error.message
    : providerId === CLOUDFLARE ? t('Failed to connect Cloudflare AI Gateway') : t('Failed to connect with API key');

/** The Connect menu's two groups, filtered by what was typed. */
export function connectGroups(search: string, localAgents: readonly {id: string; name: string}[]): {title: string; items: {id: string; name: string}[]}[] {
  const matches = (name: string) => name.toLowerCase().includes(search.trim().toLowerCase());
  return [
    {title: t('On this Mac'), items: [...localAgents, ...LOCAL_SERVERS.map(server => ({id: server.preset, name: server.name}))].filter(item => matches(item.name))},
    {title: t('API keys'), items: [...KEY_PROVIDERS.map(({id, name}) => ({id, name})), {id: CUSTOM, name: t('Custom provider')}].filter(item => matches(item.name))},
  ].filter(group => group.items.length);
}

// ---- A custom provider as JSON (4)

const CUSTOM_PROVIDER_HOST = 'https://example.com';
const CUSTOM_PROVIDER_BASE = CUSTOM_PROVIDER_HOST + '/v1';
const DEFAULT_CUSTOM_PROVIDER_ID = 'my-provider';

// `ollama` and `lm-studio` are no built-in provider: a provider saved under either id is that local server.
const RESERVED = [
  ...KEY_PROVIDERS.map(provider => provider.id),
  ...MIMO_REGIONS.map(region => region.value),
  'aux', 'chatgpt', 'claude-code', 'openai-codex', 'github-copilot', 'meta-muse', 'xai-grok-oauth', 'kimi-code', 'custom-json',
];

/** The next unused custom provider ID: prefers a slug of `preferred` (adding `-custom` if reserved), else `my-provider`,
 * numbering `-2`, `-3`, ... when already taken so creating another custom provider never overwrites an existing one. */
export function nextCustomProviderId(existingIds: readonly string[], preferred?: string): string {
  const taken = new Set([...RESERVED, ...existingIds]);
  const slug = preferred?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') ?? '';
  const base = !slug ? DEFAULT_CUSTOM_PROVIDER_ID : RESERVED.includes(slug) ? `${slug}-custom` : slug;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export const customProviderTemplate = (existingIds: readonly string[] = []): string => JSON.stringify({
  [nextCustomProviderId(existingIds)]: {api: 'openai-completions', baseUrl: CUSTOM_PROVIDER_BASE, apiKey: '', models: [{id: 'model-name'}]},
}, null, 2);

export const CUSTOM_PROVIDER_TEMPLATE = customProviderTemplate();

export const customProviderFormats = () => [
  {value: 'openai-completions', label: t('OpenAI Chat Completions'), endpoint: '/chat/completions', exampleBase: CUSTOM_PROVIDER_BASE},
  {value: 'openai-responses', label: t('OpenAI Responses'), endpoint: '/responses', exampleBase: CUSTOM_PROVIDER_BASE},
  {value: 'anthropic-messages', label: t('Anthropic Messages'), endpoint: '/v1/messages', exampleBase: CUSTOM_PROVIDER_HOST},
  {value: 'azure-openai-responses', label: 'azure-openai-responses'},
  {value: 'openai-codex-responses', label: 'openai-codex-responses'},
  {value: 'mistral-conversations', label: 'mistral-conversations'},
  {value: 'bedrock-converse-stream', label: 'bedrock-converse-stream'},
  {value: 'google-generative-ai', label: 'google-generative-ai'},
  {value: 'google-vertex', label: 'google-vertex'},
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The format and name pickers edit a single provider in place. Pasted batches keep their independent settings in JSON. */
export function customProviderFormat(text: string) {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(document)) return undefined;
  const map = isObject(document.providers) ? document.providers : document;
  const entries = Object.entries(map);
  if (entries.length !== 1) return undefined;
  const [id, provider] = entries[0]!;
  if (!isObject(provider)) return undefined;
  return {
    id,
    name: typeof provider.name === 'string' ? provider.name : undefined,
    api: typeof provider.api === 'string' ? provider.api : undefined,
    withFormat(api: string, exampleBase?: string) {
      if (exampleBase && (provider.baseUrl === CUSTOM_PROVIDER_BASE || provider.baseUrl === CUSTOM_PROVIDER_HOST)) {
        provider.baseUrl = exampleBase;
      }
      provider.api = api;
      return JSON.stringify(document, null, 2);
    },
    withName(rawName: string, nextId?: string) {
      const name = rawName.trim();
      const updated = name ? {name, ...withoutName(provider)} : withoutName(provider);
      const targetId = nextId || id;
      const rebuilt = {[targetId]: updated};
      if (isObject(document.providers)) {
        document.providers = rebuilt;
        return JSON.stringify(document, null, 2);
      }
      return JSON.stringify(rebuilt, null, 2);
    },
  };
}

/** A value that is a command (`!…`) or names an environment value (`$NAME`, `${NAME}`); `$$` and `$!` are escapes. */
const isIndirect = (value: unknown): boolean => typeof value === 'string' && (value.startsWith('!') || /(?:^|[^$])\$(?:\{[A-Za-z_]|[A-Za-z_])/.test(value));
const headerValues = (headers: unknown): unknown[] => typeof headers === 'object' && headers !== null ? Object.values(headers) : [];
/** Whether a provider's key or a header (its own or a model's) is a command or an environment value: the only fields a
 * request resolves that way (the daemon refuses the same). Every other field is taken as written, `$` and `!` included. */
function hasIndirect(providers: Record<string, unknown>): boolean {
  return Object.values(providers).some(provider => {
    const {apiKey, headers, models} = (typeof provider === 'object' && provider !== null ? provider : {}) as {apiKey?: unknown; headers?: unknown; models?: unknown};
    return isIndirect(apiKey) || headerValues(headers).some(isIndirect)
      || (Array.isArray(models) ? models : []).some(model => headerValues((model as {headers?: unknown} | null)?.headers).some(isIndirect));
  });
}
/** The providers a pasted JSON names, or why it is refused. */
export function customProviders(text: string, existingIds: readonly string[] = [], replaceProviderId?: string): {providers: Record<string, unknown>} | {error: string} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {error: t('This is not valid JSON.')};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {error: t('Paste one object: the provider’s id, then its settings.')};
  const wrapped = (parsed as {providers?: unknown}).providers;
  const providers = (typeof wrapped === 'object' && wrapped !== null ? wrapped : parsed) as Record<string, unknown>;
  const ids = Object.keys(providers);
  if (!ids.length) return {error: t('The JSON names no provider.')};
  const reserved = ids.find(id => RESERVED.includes(id));
  if (reserved) return {error: t('“{1}” is a built-in provider. Use another id.', reserved)};
  const existing = new Set(existingIds);
  const clash = ids.find(id => existing.has(id) && id !== replaceProviderId);
  if (clash) return {error: t('A provider with ID “{1}” already exists. Use another ID or edit the existing one.', clash)};
  if (replaceProviderId && !(replaceProviderId in providers) && ids.length > 1) {
    return {error: t('Rename one provider at a time, or keep “{1}” in the JSON.', replaceProviderId)};
  }
  if (hasIndirect(providers)) return {error: t('Commands (!…) and environment values ($NAME) are not accepted here. Put those in the models.json file itself.')};
  // An empty key is no key, and a blank display name falls back to the id.
  return {providers: Object.fromEntries(Object.entries(providers).map(([id, provider]) => [id, normalizeCustomProvider(provider)]))};
}
const withoutKey = ({apiKey: _empty, ...provider}: Record<string, unknown>) => provider;
const withoutName = ({name: _empty, ...provider}: Record<string, unknown>) => provider;
function normalizeCustomProvider(provider: unknown): unknown {
  if (!isObject(provider)) return provider;
  let next = provider.apiKey === '' ? withoutKey(provider) : provider;
  if (typeof next.name === 'string') {
    const trimmed = next.name.trim();
    next = trimmed ? {...next, name: trimmed} : withoutName(next);
  }
  return next;
}
/** Why the daemon refused a provider's JSON, in its own words: each thing wrong with where it is (`my-server › baseUrl:
 * Invalid URL`), or its sentence. Nothing readable gives none. */
export function saveFailure(error: {message?: string}): string | undefined {
  const message = error.message?.trim() ?? '';
  let issues: unknown;
  try {
    issues = JSON.parse(message);
  } catch {
    return message && message.length <= 300 && !/\n|^\w*Error\b/.test(message) ? message : undefined;
  }
  if (!Array.isArray(issues)) return undefined;
  const lines = issues.flatMap(issue => {
    const {path, message: words} = (issue ?? {}) as {path?: unknown; message?: unknown};
    if (typeof words !== 'string' || !words) return [];
    const where = (Array.isArray(path) ? path : []).filter(part => part !== 'providers').join(' › ');
    return [where && !words.includes('“') ? `${where}: ${words}` : words];
  });
  return lines.length ? lines.slice(0, 3).join(' · ') : undefined;
}
/** Tab and Shift+Tab move the selected lines in or out by two spaces. */
export function indented(text: string, start: number, end: number, isOut: boolean): {text: string; start: number; end: number} {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const to = text.indexOf('\n', Math.max(end - 1, start)) < 0 ? text.length : text.indexOf('\n', Math.max(end - 1, start));
  const lines = text.slice(from, to).split('\n');
  const next = lines.map(line => (isOut ? line.replace(/^ {1,2}/, '') : `  ${line}`));
  const firstChange = next[0]!.length - lines[0]!.length;
  const change = next.join('\n').length - (to - from);
  return {text: text.slice(0, from) + next.join('\n') + text.slice(to), start: Math.max(from, start + firstChange), end: Math.max(from, end + change)};
}
/** A local server as the custom provider it is saved as: an OpenAI-compatible API with the chosen models. */
export const localServerConfig = (server: LocalServer, instanceId: string, form: {name: string; baseUrl: string; apiKey: string; models: readonly string[]}) =>
  ({[instanceId]: {name: form.name.trim(), driver: server.preset, api: 'openai-completions', baseUrl: form.baseUrl.trim(), ...(form.apiKey.trim() ? {apiKey: form.apiKey.trim()} : {}), models: form.models.map(id => ({id}))}});
/** The model id typed in a local server's model search, when it names one not already offered or chosen. */
export const typedModelId = (search: string, offered: readonly string[]): string | undefined => {
  const id = search.trim();
  return id && !/\s/.test(id) && !offered.includes(id) ? id : undefined;
};
