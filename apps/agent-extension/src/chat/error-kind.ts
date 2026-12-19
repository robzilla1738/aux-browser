import {isFullDiskError} from './disk-error.ts';
import {t} from '../strings/t.ts';

export type ErrorKind = 'aborted' | 'disk-full' | 'offline' | 'network' | 'auth' | 'subscription-exhausted' | 'rate-limit' | 'overloaded' | 'generic' | 'provider-server' | 'credits-other' | 'model-not-found';
export type ErrorView = {kind: ErrorKind; title: string; description: string; details?: string; tone: 'destructive' | 'default' | 'muted'; icon: 'aborted' | 'warning' | 'none'; link?: 'reconnect' | 'open-models'; retry?: 'retry' | 'try-again'};

/** What the error is read from: the run's last assistant message, and whether the browser is offline. `failure` is the
 * message's failure class, which the daemon sets for a local agent CLI's turn (`{class, retryable, resetAt?}`). */
export type ErrorInput = {stopReason: string; errorMessage: string; provider: string | undefined; diagnostics: unknown; failure: unknown; isOffline: boolean; now: number};

/** `chats.limit`: when a usage-limited chat's allowance resets, and whether it continues by itself then. */
export type UsageLimit = {resetAt: string | null; armed: boolean};
/** A local agent CLI's usage limit, from the message's failure class: when it resets, if it said. */
export const usageLimitOf = (failure: unknown): {resetAt?: string} | undefined => {
  const {class: kind, resetAt} = (failure ?? {}) as {class?: unknown; resetAt?: unknown};
  return kind === 'usage_limit' ? (typeof resetAt === 'string' ? {resetAt} : {}) : undefined;
};
/** The daemon's own reading of a local agent CLI's failure (provider-cli/turn.mjs `failureOf`): its class, and whether
 * waiting or retrying can mend it. */
const cliFailureOf = (failure: unknown): {kind?: unknown; retryable?: unknown} => {
  const {class: kind, retryable} = (failure ?? {}) as {class?: unknown; retryable?: unknown};
  return {kind, retryable};
};
/** The classes whose `retryable: false` is the daemon's reading of the failure. `provider` and `unknown` say only that the
 * CLI reported an error the daemon did not read further, so its own words and status decide. */
const READ_CLASSES = ['signed_out', 'not_installed'];
/** The words an ACP agent CLI's JSON-RPC -32603 answer starts with (the ACP SDK's `RequestError.internalError`:
 * "Internal error", then ": " and the agent's own message when it gave one). They are the protocol's, not the provider's:
 * an agent's refusal of the request comes wrapped in them as much as a provider's failure does. */
const ACP_INTERNAL = /^Internal error(?::\s+|$)/;

/** A provider's error body. Google and OpenRouter put the HTTP status in `code` as a number; Google's `status` is a word. */
type Shaped = {type?: string; message?: string; code?: string | number; status?: number | string; error?: Shaped};
type Diagnostic = {details?: {status?: unknown; headers?: Record<string, unknown>; payload?: Record<string, unknown>}; timestamp?: number};

const SUBSCRIPTION_PROVIDERS = ['claude-code', 'kimi-code', 'openai-codex', 'xai-grok-oauth'];
/** The record the daemon ends a turn with when Aux quit while it ran (apps/daemon/src/engine/session.ts `QUIT`). */
const AUX_QUIT = 'Aux quit while this task was running.';
const NETWORK = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'fetch failed', 'network error', 'socket hang up', 'ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK'];
/** The provider no longer serves the model asked for (a retired model): no wait or retry mends it. */
const GONE_CODES = ['not_found', 'not_found_error', 'model_not_found'];
const SERVER_CODES = ['api_error', 'overloaded_error', 'server_error', 'server_is_overloaded', 'slow_down', 'timeout_error', 'internal', 'unavailable'];
const AUTH_CODES = ['invalid_api_key', 'authentication_error', 'invalid_authentication', 'unauthenticated', 'unauthorized'];
/** The account has nothing left to pay with: no wait fixes it. OpenAI sends `insufficient_quota` as a 429. */
const CREDIT_CODES = ['insufficient_quota', 'insufficient_credits', 'insufficient_balance', 'insufficient_funds', 'billing_not_active', 'billing_hard_limit_reached', 'credit_balance_too_low', 'payment_required'];
const RATE_CODES = ['rate_limit_error', 'rate_limit_exceeded', 'resource_exhausted', 'too_many_requests'];
/** Each local agent CLI's own sign-in command (apps/daemon/src/provider-cli/catalog.mjs, `login`): what mends a CLI's
 * sign-in, which nothing in Aux's settings can. */
const CLI_LOGIN: Readonly<Record<string, string>> = {'claude-code': 'claude auth login', 'openai-codex': 'codex login', 'cursor-cli': 'agent login', 'grok-cli': 'grok login', 'opencode-cli': 'opencode auth login',
  'copilot-cli': 'copilot login', 'gemini-cli': 'gemini', 'muse-cli': 'muse login', 'droid-cli': 'droid', 'fx-cli': 'fx', 'kiro-cli': 'kiro-cli login', 'antigravity-cli': 'agy', 'pi-cli': 'pi'};
/** Words that may sit with any run of spaces, `_` or `-`, or nothing, between them. */
const joined = (...words: string[]) => words.join('[\\s_-]*');
// A 5xx counts where it stands as a status: first in the message or after a word that introduces one. Anywhere else it
// is part of a token count or a model id.
const SERVER_MESSAGE = new RegExp(
  ['overloaded', '^\\s*5\\d\\d\\b', '\\b(?:HTTP|status code|status|API error|error code|error)\\s*[:(]?\\s*5\\d\\d\\b', joined('service', 'unavailable'), joined('bad', 'gateway'), joined('server', 'error'), joined('internal', 'error'),
    'error (?:occurred|while) (?:while )?processing your request',
    'retry your request', 'experiencing high demand', 'model is at capacity', 'response\\.failed event'].join('|'),
  'i',
);

const isShaped = (value: unknown): value is Shaped => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const {type, message, code, status, error} = value as Record<string, unknown>;
  const wordOrNumber = (value: unknown) => value === undefined || typeof value === 'string' || typeof value === 'number';
  return (type === undefined || typeof type === 'string') && (message === undefined || typeof message === 'string') && wordOrNumber(code) && wordOrNumber(status) && (error === undefined || isShaped(error));
};

/** The JSON from the first `{`, when it has the expected shape. */
function parsed(raw: string): Shaped | undefined {
  const at = raw.indexOf('{');
  if (at < 0) return undefined;
  try {
    const value = JSON.parse(raw.slice(at)) as unknown;
    return isShaped(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The message as shown: the JSON's own message, without marks the model's tools leave behind. */
export const cleanMessage = (raw: string, json: Shaped | undefined): string =>
  (json?.error?.message ?? json?.message ?? raw).replace(/<has_function_call>/g, '').replace(/<system[-_]message>[\s\S]*?<\/system[-_]message>/g, '').trim();

const lastProviderError = (diagnostics: unknown): Diagnostic | undefined =>
  Array.isArray(diagnostics) ? ([...diagnostics].reverse().find(entry => (entry as {type?: string})?.type === 'provider_error') as Diagnostic | undefined) : undefined;

const numberOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined);

function isRateLimited(json: Shaped | undefined, clean: string, words: string[]): boolean {
  const status = json?.error?.status ?? json?.status;
  const code = json?.error?.code ?? json?.code;
  if (numberOf(status) === 429 || numberOf(code) === 429) return true;
  if (/^\s*429\b/.test(clean) || /\b(?:HTTP|status code|status|API error|error code|error)\s*[:(]?\s*429\b/i.test(clean)) return true;
  const pattern = new RegExp(`${joined('rate', 'limit')}|${joined('usage', 'limit')}|too many requests|limit has been reached|${joined('insufficient', 'quota')}|quota exceeded`, 'i');
  return words.some(word => pattern.test(word));
}

const AUTH = new RegExp(
  [
    'unauthorized',
    `invalid[\\s_-]*(?:${joined('api', 'key')}|token|credentials?|grant)`,
    joined('authentication', 'error'),
    `auth(?:entication)?[\\s_-]*(?:token[\\s_-]*)?(?:expired|invalid|invalidated|reused|failed|error)`,
    `token[\\s_-]*(?:expired|invalid|invalidated|reused)`,
    `credentials?[\\s_-]*(?:expired|invalid)`,
    `credentials? may have expired`,
    joined('signing', 'in', 'again'),
    're-?authenticate',
  ].join('|'),
  'i',
);

/** "today at 3 PM", "tomorrow at 3:30 PM", "on Nov 14 at 3 PM" (the year when it differs), in the reader's locale. */
export function whenOf(at: Date, now: Date): string {
  const time = at.toLocaleTimeString([], at.getMinutes() ? {hour: 'numeric', minute: '2-digit'} : {hour: 'numeric'});
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  if (days === 0) return t('today at {1}', time);
  if (days === 1) return t('tomorrow at {1}', time);
  const date = at.toLocaleDateString([], {month: 'short', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : {year: 'numeric'})});
  return t('on {1} at {2}', date, time);
}

const CREDITS = new RegExp(`insufficient[\\s_-]*(?:quota|credits?|balance|funds)|credit balance is too low|${joined('payment', 'required')}|billing[\\s_-]*(?:hard[\\s_-]*)?limit|check your plan and billing|out of credits?`, 'i');
const TOOL_ERRORS = ['malformed_function_call', 'unexpected_tool_call', 'function_call_filter'];

export function errorView(input: ErrorInput, providerName: (id: string) => string): ErrorView {
  const raw = input.errorMessage;
  const json = parsed(raw);
  const clean = cleanMessage(raw, json);
  // What the provider said in a structured way: its words for the error (type, code, Google's status word) and its HTTP status.
  const typeOrCode = [json?.error?.type ?? json?.type, json?.error?.code ?? json?.code, json?.error?.status ?? json?.status].filter((value): value is string => typeof value === 'string' && !/^\d+$/.test(value));
  const words = [...typeOrCode, clean];
  const diagnostic = lastProviderError(input.diagnostics);
  const payload = diagnostic?.details?.payload ?? {};
  const answered = isShaped(payload) ? payload : undefined;
  const codes = [...typeOrCode, answered?.error?.type ?? answered?.type, answered?.error?.code ?? answered?.code].filter((value): value is string => typeof value === 'string').map(word => word.toLowerCase());
  const statuses = [diagnostic?.details?.status, payload.status, payload.status_code, json?.error?.status, json?.status, json?.error?.code, json?.code].map(numberOf).filter((value): value is number => value !== undefined && value >= 400 && value <= 599);
  const name = input.provider ? providerName(input.provider) : undefined;
  const lower = raw.toLowerCase();
  // A CLI failure the daemon read as one no wait or retry mends (a sign-in, a missing CLI) is never shown as a dropped
  // connection, a limit to wait out, or a server still failing after retries, whatever its words.
  const cli = cliFailureOf(input.failure), settled = cli.retryable === false && READ_CLASSES.includes(cli.kind as string);
  // A CLI's error is read without the ACP wrapper's words: what the agent or its provider said is what follows them.
  const said = cli.kind === undefined ? clean : clean.replace(ACP_INTERNAL, '');

  // 1. aborted; a turn Aux's quit stopped says so in the person's words
  if (input.stopReason === 'aborted' && raw.trim() === AUX_QUIT)
    return {kind: 'aborted', title: t('Stopped when Aux quit'), description: t('Aux quit while this task was running. Retry to run it again.'), tone: 'default', icon: 'aborted', retry: 'retry'};
  if (input.stopReason === 'aborted') {
    const isPlain = ['request was aborted', 'request was aborted.', 'the operation was aborted.'].includes(raw.trim().toLowerCase());
    return {kind: 'aborted', title: t('Task was aborted'), description: isPlain ? t('The previous run was aborted before it finished.') : clean, tone: 'default', icon: 'aborted', retry: 'retry'};
  }
  // 2. disk-full
  if (isFullDiskError(lower)) return {kind: 'disk-full', title: t('Your disk is full'), description: t('Free up disk space, then try again.'), details: clean, tone: 'destructive', icon: 'warning'};
  // 3. offline
  if (input.isOffline) return {kind: 'offline', title: t('You’re offline'), description: t('Check your connection, then try again.'), tone: 'muted', icon: 'warning', retry: 'try-again'};
  // 4. network
  if (!settled && NETWORK.some(word => lower.includes(word.toLowerCase()))) return {kind: 'network', title: t('Couldn’t reach the model'), description: t('The connection dropped. Check your network, then try again.'), tone: 'muted', icon: 'warning', retry: 'try-again'};
  // 5. auth, only with a provider
  if (input.provider && (cli.kind === 'signed_out' || statuses.includes(401) || codes.some(code => AUTH_CODES.includes(code)) || /^\s*401/.test(raw) || words.some(word => AUTH.test(word)))) {
    // A local agent CLI signs in on its own: its own command mends it, and Settings › Models shows the same command.
    const login = CLI_LOGIN[input.provider];
    if (login) return {kind: 'auth', title: t('Provider sign-in expired'), description: t('Run {1} in Terminal to sign in to {2} again, then try the task again.', login, name), tone: 'muted', icon: 'warning', link: 'open-models', retry: 'try-again'};
    return {kind: 'auth', title: t('Provider authentication failed'), description: t('Update the provider in AI settings before retrying this task.'), tone: 'muted', icon: 'warning', link: 'reconnect', retry: 'try-again'};
  }
  // 6. subscription-exhausted: a local agent CLI's own usage limit for any provider, else the subscription providers' evidence
  const limit = usageLimitOf(input.failure);
  const exhausted = limit || (input.provider && SUBSCRIPTION_PROVIDERS.includes(input.provider)) ? subscription(input, limit, diagnostic, payload, json, clean, words, name) : undefined;
  if (exhausted) return exhausted;
  // 7. credits: the account is out of credit, by the provider's code or a 402; by its words only where no code says it is a rate limit
  if (codes.some(code => CREDIT_CODES.includes(code)) || statuses.includes(402) || /^\s*402/.test(raw) || raw.includes('API error (402)') || (!codes.some(code => RATE_CODES.includes(code)) && CREDITS.test(clean)))
    return {kind: 'credits-other', title: input.provider === 'xai-grok-oauth' ? t('Grok requires credits or a subscription') : t("You're out of credits for this task."),
      description: t('Your model provider is out of credits. Add credits with them, or choose another model in Settings › Models.'), details: `${name ?? input.provider ?? t('provider')}: ${clean}`, tone: 'default', icon: 'none', link: 'open-models', retry: 'try-again'};
  // 8. rate-limit
  if (!settled && (statuses.includes(429) || codes.some(code => RATE_CODES.includes(code)) || isRateLimited(json, clean, words))) return {kind: 'rate-limit', title: t('Request rate limited'), description: t('The provider is limiting requests right now. Wait a moment and retry.'), details: clean, tone: 'muted', icon: 'warning', retry: 'try-again'};
  // 9. overloaded
  if (!settled && lower.includes('overloaded')) {
    const isClaude = /"type"\s*:\s*"overloaded_error"/.test(raw);
    return {kind: 'overloaded', title: isClaude ? t('Claude is temporarily overloaded') : t('{1} is temporarily overloaded', name ?? t('Model provider')), description: t('The provider was still busy after Aux retried. Try again in a few minutes.'), details: clean, tone: 'muted', icon: 'warning', retry: 'try-again'};
  }
  // 9b. model-not-found: the provider answered 404 (or its not-found code) about the model itself
  if ((statuses.includes(404) || codes.some(code => GONE_CODES.includes(code))) && /\bmodel\b/i.test(said))
    return {kind: 'model-not-found', title: t('This model is no longer available'), description: t('{1} no longer serves this model. Choose another model in Settings › Models.', name ?? t('The provider')),
      details: said, tone: 'default', icon: 'warning', link: 'open-models'};
  // 10. generic: a tool call the model got wrong
  const normalized = clean.toLowerCase();
  if (TOOL_ERRORS.some(code => normalized.includes(code))) return {kind: 'generic', title: t('Model tool call failed'), description: clean, tone: 'destructive', icon: 'warning', retry: 'try-again'};
  // 11. provider-server
  if (!settled && (statuses.some(status => status >= 500) || codes.some(code => SERVER_CODES.includes(code)) || SERVER_MESSAGE.test(said) || normalized === 'slow down')) {
    const description = /bad gateway/i.test(clean) ? t('The provider kept returning 502 Bad Gateway, so the task stopped.') : t('The provider still returned a server error after retries, so the task stopped.');
    return {kind: 'provider-server', title: name ? t('Unable to connect {1} server', name) : t('The AI provider is temporarily unavailable.'), description, details: clean, tone: 'muted', icon: 'warning', retry: 'try-again'};
  }
  // 12. generic
  return {kind: 'generic', title: name ? t('There was an error in {1} server', name) : t('There was an error while running the task'), description: clean, tone: 'destructive', icon: 'warning', retry: 'try-again'};
}

/** Rule 6: a subscription's usage ran out, with when it resets. `limit`: the CLI's own usage limit, which is evidence enough. */
function subscription(input: ErrorInput, limit: {resetAt?: string} | undefined, diagnostic: Diagnostic | undefined, payload: Record<string, unknown>, json: Shaped | undefined, clean: string, words: string[], name: string | undefined): ErrorView | undefined {
  const usage = [payload, payload.error, (payload.response as Record<string, unknown> | undefined)?.error].find(
    (candidate): candidate is Record<string, unknown> =>
      !!candidate && typeof candidate === 'object' && ((candidate as Record<string, unknown>).plan_type != null || 'resets_at' in candidate || 'resets_in_seconds' in candidate || /usage_limit|rate_limit|insufficient_quota/i.test(String((candidate as Record<string, unknown>).code ?? (candidate as Record<string, unknown>).type ?? ''))),
  );
  const hasEvidence = limit !== undefined || numberOf(diagnostic?.details?.status) === 429 || numberOf(payload.status_code) === 429 || usage !== undefined || isRateLimited(json, clean, words);
  if (!hasEvidence) return undefined;
  const headers = Object.fromEntries(Object.entries({...diagnostic?.details?.headers, ...(payload.headers as Record<string, unknown> | undefined)}).map(([key, value]) => [key.toLowerCase(), value]));
  if (!limit && input.provider === 'claude-code' && headers['anthropic-ratelimit-unified-status'] !== 'rejected') return undefined;
  const resetAt = numberOf(usage?.resets_at) ?? numberOf(headers['x-codex-primary-reset-at']) ?? numberOf(headers['anthropic-ratelimit-unified-reset']);
  const resetIn = numberOf(usage?.resets_in_seconds) ?? numberOf(headers['x-codex-primary-reset-after-seconds']);
  const said = limit?.resetAt ? Date.parse(limit.resetAt) : NaN;
  const resets = Number.isFinite(said) ? said : resetAt !== undefined ? resetAt * 1_000 : resetIn !== undefined ? (diagnostic?.timestamp ?? input.now) + resetIn * 1_000 : undefined;
  const title = name ? t("You're out of {1} subscription usage", name) : t("You're out of your subscription usage");
  const description = resets !== undefined && resets > input.now ? t('Change models to keep going now, or wait for usage to reset {1}.', whenOf(new Date(resets), new Date(input.now))) : t('Change models to keep going now.');
  return {kind: 'subscription-exhausted', title, description, details: clean, tone: 'muted', icon: 'warning'};
}

export function resumeOf(view: ErrorView, limit: UsageLimit | null | undefined, now: number): {action: 'resume' | 'cancel'; description: string} | undefined {
  if (view.kind !== 'subscription-exhausted' || !limit?.resetAt) return undefined;
  const at = Date.parse(limit.resetAt);
  if (!Number.isFinite(at)) return undefined;
  if (limit.armed) return {action: 'cancel', description: t('This chat will continue {1}.', whenOf(new Date(at), new Date(now)))};
  return at > now ? {action: 'resume', description: view.description} : undefined;
}
