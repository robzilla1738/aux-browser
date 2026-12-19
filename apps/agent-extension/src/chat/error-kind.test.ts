import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cleanMessage, errorView, resumeOf, whenOf, type ErrorInput} from './error-kind.ts';

const NOW = new Date(2026, 10, 13, 9, 0).getTime();
const names: Record<string, string> = {'claude-code': 'Claude Code', 'openai-codex': 'Codex', openai: 'OpenAI', 'xai-grok-oauth': 'Grok'};
const view = (errorMessage: string, more: Partial<ErrorInput> = {}) => errorView({stopReason: 'error', errorMessage, provider: undefined, diagnostics: undefined, failure: undefined, isOffline: false, now: NOW, ...more}, id => names[id] ?? id);
const kindOf = (errorMessage: string, more: Partial<ErrorInput> = {}) => view(errorMessage, more).kind;
const diagnostic = (details: Record<string, unknown>) => [{type: 'other'}, {type: 'provider_error', details}];

test('the order: aborted, disk, offline, network, auth (with a provider), rate limit, overloaded, tool call, server, credits, generic', () => {
  assert.deepEqual(
    [
      kindOf('Request was aborted', {stopReason: 'aborted'}),
      kindOf('SqliteError: database or disk is full'),
      kindOf('anything', {isOffline: true}),
      kindOf('fetch failed: ECONNRESET'),
      kindOf('401 Unauthorized', {provider: 'openai'}),
      kindOf('401 Unauthorized'),
      kindOf('{"error": {"type": "rate_limit_error", "message": "Too many requests"}}'),
      kindOf('Error: overloaded'),
      kindOf('MALFORMED_FUNCTION_CALL'),
      kindOf('HTTP 502 Bad Gateway', {provider: 'openai'}),
      kindOf('API error (402): Payment required'),
      kindOf('Something odd'),
    ],
    ['aborted', 'disk-full', 'offline', 'network', 'auth', 'generic', 'rate-limit', 'overloaded', 'generic', 'provider-server', 'credits-other', 'generic'],
  );
});

test('the words: a plain abort, the auth titles by provider, the server error with a bad gateway, generic by provider name', () => {
  assert.deepEqual([view('request was aborted.', {stopReason: 'aborted'}).description, view('Stopped by policy', {stopReason: 'aborted'}).description], ['The previous run was aborted before it finished.', 'Stopped by policy']);
  const codex = view('token expired', {provider: 'openai-codex'});
  assert.deepEqual([codex.title, codex.description, codex.link], ['Provider sign-in expired', 'Run codex login in Terminal to sign in to Codex again, then try the task again.', 'open-models']);
  assert.equal(view('invalid api key', {provider: 'openai'}).title, 'Provider authentication failed');
  assert.deepEqual([view('502 bad gateway', {provider: 'openai'}).title, view('502 bad gateway', {provider: 'openai'}).description], ['Unable to connect OpenAI server', 'The provider kept returning 502 Bad Gateway, so the task stopped.']);
  assert.deepEqual([view('odd', {provider: 'openai'}).title, view('odd').title], ['There was an error in OpenAI server', 'There was an error while running the task']);
  assert.equal(view(JSON.stringify({type: 'error', error: {type: 'overloaded_error', message: 'Model capacity is temporarily exhausted'}})).title, 'Claude is temporarily overloaded');
  assert.equal(cleanMessage('<has_function_call>Bad <system-message>x</system-message> call ', undefined), 'Bad  call');
});

test('subscription usage: only for the subscription providers with evidence; Claude Code needs the rejected header; the reset time in words; no Retry', () => {
  const codex = view('You have hit your usage limit', {provider: 'openai-codex', diagnostics: diagnostic({status: 429, payload: {error: {type: 'usage_limit_reached', plan_type: 'plus', resets_in_seconds: 3_600}}}), now: NOW});
  assert.deepEqual([codex.kind, codex.title, codex.retry, codex.details], ['subscription-exhausted', "You're out of Codex subscription usage", undefined, 'You have hit your usage limit']);
  assert.match(codex.description, /^Change models to keep going now, or wait for usage to reset today at 10/);
  assert.equal(kindOf('429 Too Many Requests', {provider: 'claude-code', diagnostics: diagnostic({status: 429, headers: {'anthropic-ratelimit-unified-status': 'allowed'}})}), 'rate-limit');
  assert.equal(kindOf('429 Too Many Requests', {provider: 'claude-code', diagnostics: diagnostic({status: 429, headers: {'Anthropic-Ratelimit-Unified-Status': 'rejected'}})}), 'subscription-exhausted');
  assert.equal(kindOf('429 Too Many Requests', {provider: 'openai'}), 'rate-limit');
  assert.equal(view('usage limit reached', {provider: 'openai-codex'}).description, 'Change models to keep going now.');
});

test('a local agent CLI\'s usage limit is the subscription box for any provider, with the CLI\'s reset; its Resume at reset and Cancel follow the daemon', () => {
  const resetAt = new Date(2026, 10, 13, 15, 0).toISOString();
  const cli = view('Claude AI usage limit reached', {provider: 'claude-code', failure: {class: 'usage_limit', retryable: true, resetAt}});
  assert.deepEqual([cli.kind, cli.title, cli.retry], ['subscription-exhausted', "You're out of Claude Code subscription usage", undefined]);
  assert.match(cli.description, /reset today at 3\s?PM\.$/);
  assert.equal(kindOf('You hit your limit', {provider: 'cursor-cli', failure: {class: 'usage_limit', retryable: true}}), 'subscription-exhausted');
  assert.equal(kindOf('You hit your limit', {provider: 'cursor-cli', failure: {class: 'transport', retryable: true}}), 'generic');
  assert.deepEqual(resumeOf(cli, {resetAt, armed: false}, NOW), {action: 'resume', description: cli.description});
  const armed = resumeOf(cli, {resetAt, armed: true}, NOW);
  assert.equal(armed?.action, 'cancel');
  assert.match(armed!.description, /^This chat will continue today at 3\s?PM\.$/);
  assert.deepEqual([resumeOf(cli, null, NOW), resumeOf(cli, {resetAt: null, armed: false}, NOW), resumeOf(cli, {resetAt, armed: false}, Date.parse(resetAt) + 1)], [undefined, undefined, undefined], 'no daemon limit, no reset, or a reset that passed unarmed');
  assert.equal(resumeOf(view('Something odd'), {resetAt, armed: true}, NOW), undefined, 'only on the usage limit\'s box');
});

test('the reset phrase: today, tomorrow, or a date (with the year when it differs); minutes only when not zero', () => {
  const now = new Date(2026, 10, 13, 9, 0);
  assert.match(whenOf(new Date(2026, 10, 13, 15, 0), now), /^today at 3\s?PM$/);
  assert.match(whenOf(new Date(2026, 10, 14, 15, 30), now), /^tomorrow at 3:30\s?PM$/);
  assert.match(whenOf(new Date(2026, 10, 20, 15, 0), now), /^on Nov 20 at 3\s?PM$/);
  assert.match(whenOf(new Date(2027, 0, 2, 15, 0), now), /^on Jan 2, 2027 at 3\s?PM$/);
});

test('credits: Grok has its own title; the words point at the provider’s billing and Details keeps the provider’s own', () => {
  const grok = view('402 Payment Required', {provider: 'xai-grok-oauth'});
  const billing = 'Your model provider is out of credits. Add credits with them, or choose another model in Settings › Models.';
  assert.deepEqual([grok.title, grok.description, grok.details, grok.link, grok.icon, grok.tone], ['Grok requires credits or a subscription', billing, 'Grok: 402 Payment Required', 'open-models', 'none', 'default']);
  assert.deepEqual([view('API error (402)').description, view('API error (402)').details], [billing, 'provider: API error (402)']);
});

test("patterns as loose as today's: runs of separators, leading space before 401, 402 and 429, a boundary after 429, codes in any case (conformance Chat 3)", () => {
  assert.deepEqual(
    [kindOf('Rate -- limit hit'), kindOf('Usage__limit reached'), kindOf('Insufficient  quota'), kindOf('Service - unavailable'), kindOf(' 429 Too Many'), kindOf('HTTP 4290 seen'), kindOf('status: 429.')],
    ['rate-limit', 'rate-limit', 'credits-other', 'provider-server', 'rate-limit', 'generic', 'rate-limit'],
  );
  assert.deepEqual([kindOf(' 401 nope', {provider: 'openai'}), kindOf('Invalid  API__key', {provider: 'openai'}), kindOf('auth -- token  expired', {provider: 'openai'})], ['auth', 'auth', 'auth']);
  assert.equal(kindOf('  402 Payment Required', {provider: 'openai'}), 'credits-other');
  assert.equal(kindOf('{"error":{"type":"Server_Error","message":"boom"}}'), 'provider-server');
  const usage = (payload: Record<string, unknown>) => kindOf('stopped', {provider: 'openai-codex', diagnostics: diagnostic({payload})});
  assert.deepEqual([usage({error: {code: 'USAGE_LIMIT_REACHED'}}), usage({plan_type: 'plus'}), usage({plan_type: null})], ['subscription-exhausted', 'subscription-exhausted', 'generic']);
});

test('the status and code a provider sent decide before its words: no 5xx from a token count, numeric codes, out of credit, a CLI’s own sign-in', () => {
  // A number that happens to hold 5xx is not a status.
  assert.deepEqual(
    [kindOf('This model’s maximum context length is 128000 tokens, however you requested 150233 tokens', {provider: 'openai'}), kindOf('The model gpt-4o-2024-05-13 does not exist', {provider: 'openai'}),
      kindOf('Requested 250000 tokens, limit 200000'), kindOf('status code 503'), kindOf('503 Service Unavailable'), kindOf('upstream said: Bad Gateway'), kindOf('API error (500): boom')],
    ['generic', 'generic', 'generic', 'provider-server', 'provider-server', 'provider-server', 'provider-server'],
  );
  // Google and OpenRouter put the HTTP status in a numeric `code`: the card shows the message, never the JSON.
  const google = view(JSON.stringify({error: {code: 401, message: 'API keys are not supported by this API.', status: 'UNAUTHENTICATED'}}), {provider: 'google'});
  assert.deepEqual([google.kind, google.title], ['auth', 'Provider authentication failed']);
  const busy = view(JSON.stringify({error: {code: 503, message: 'The model is busy.', status: 'UNAVAILABLE'}}), {provider: 'google'});
  assert.deepEqual([busy.kind, busy.details], ['provider-server', 'The model is busy.']);
  const openrouter = view(JSON.stringify({error: {code: 402, message: 'This request requires more credits.', metadata: {}}}), {provider: 'openrouter'});
  assert.deepEqual([openrouter.kind, openrouter.details], ['credits-other', 'openrouter: This request requires more credits.']);
  assert.equal(kindOf(JSON.stringify({error: {code: 429, message: 'Rate limit exceeded: free-models-per-day', status: 'RESOURCE_EXHAUSTED'}})), 'rate-limit');
  assert.equal(view(JSON.stringify({error: {code: 400, message: 'Bad schema', status: 'INVALID_ARGUMENT'}})).description, 'Bad schema');
  // OpenAI's out-of-credit answer is a 429: waiting fixes nothing, so it is not the rate-limit card.
  const quota = {error: {message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', param: null, code: 'insufficient_quota'}};
  const spent = view(JSON.stringify(quota), {provider: 'openai'});
  assert.deepEqual([spent.kind, spent.title, spent.link], ['credits-other', "You're out of credits for this task.", 'open-models']);
  assert.match(spent.description, /out of credits\. Add credits with them/);
  assert.equal(kindOf('429 You exceeded your current quota, please check your plan and billing details.', {provider: 'openai', diagnostics: diagnostic({status: 429, payload: quota})}), 'credits-other');
  assert.equal(kindOf('429 You exceeded your current quota, please check your plan and billing details.', {provider: 'openai'}), 'credits-other');
  // Google says the same sentence for a per-minute limit, with a code that says so: that one waits.
  assert.equal(kindOf(JSON.stringify({error: {code: 429, message: 'You exceeded your current quota, please check your plan and billing details.', status: 'RESOURCE_EXHAUSTED'}}), {provider: 'google'}), 'rate-limit');
  // A CLI signs in on its own: the card names it and its command, and points at Models, where the same command is offered.
  const claude = view('Authentication error: Claude Code is not signed in. Run claude auth login in Terminal, then check again in Settings › Models.', {provider: 'claude-code'});
  assert.deepEqual([claude.kind, claude.title, claude.description, claude.link, claude.retry],
    ['auth', 'Provider sign-in expired', 'Run claude auth login in Terminal to sign in to Claude Code again, then try the task again.', 'open-models', 'try-again']);
  assert.equal(view('401 Unauthorized', {provider: 'muse-cli'}).description, 'Run muse login in Terminal to sign in to muse-cli again, then try the task again.');
  assert.equal(view('401 Unauthorized', {provider: 'openai'}).description, 'Update the provider in AI settings before retrying this task.');
});

/* See THIRD_PARTY.md for applicable source credits. */
test('a CLI failure is read without ACP\'s "Internal error" wrapper, and by the daemon\'s class where it read one', () => {
  const refusal = "Internal error: 'deep-research-max-preview-04-2026' refers to an agent, but was provided in the 'model' field";
  const cliError = {provider: 'opencode-cli', failure: {class: 'provider', retryable: false}};
  const refused = view(refusal, cliError);
  assert.deepEqual([refused.kind, refused.title, refused.description, refused.retry], ['generic', 'There was an error in opencode-cli server', refusal, 'try-again']);
  // A provider's internal error is a server's: in its own words, inside ACP's wrapper or not, or by its status and code.
  assert.deepEqual([kindOf('Internal error encountered.', {provider: 'gemini-cli', failure: {class: 'provider', retryable: false}}),
    kindOf('Internal error: Internal error encountered.', cliError), kindOf('Internal error encountered.', {provider: 'google'}),
    kindOf(JSON.stringify({error: {code: 500, message: 'Internal error encountered.', status: 'INTERNAL'}}), {provider: 'google'})], ['provider-server', 'provider-server', 'provider-server', 'provider-server']);
  // ACP's wrapper with nothing after it says nothing about a server.
  assert.equal(kindOf('Internal error', cliError), 'generic');
  // An error the daemon did not read further keeps every card its words earn.
  assert.deepEqual([kindOf('fetch failed', cliError), kindOf('rate limit for this model', cliError), kindOf('503 Service Unavailable', cliError)], ['network', 'rate-limit', 'provider-server']);
  // A failure the daemon read as one no retry mends is never a connection, limit or server card; a signed-out CLI is the sign-in card.
  const missing = {provider: 'opencode-cli', failure: {class: 'not_installed', retryable: false}};
  assert.deepEqual([kindOf('fetch failed', missing), kindOf('rate limit for this model', missing), kindOf('model overloaded', missing), kindOf('503 Service Unavailable', missing)], ['generic', 'generic', 'generic', 'generic']);
  assert.equal(view('Session ended', {provider: 'opencode-cli', failure: {class: 'signed_out', retryable: false}}).title, 'Provider sign-in expired');
});

test('a turn Aux\'s quit stopped says so, with Retry; any other abort keeps its words', () => {
  const quit = view('Aux quit while this task was running.', {stopReason: 'aborted'});
  assert.deepEqual([quit.kind, quit.title, quit.description, quit.retry], ['aborted', 'Stopped when Aux quit', 'Aux quit while this task was running. Retry to run it again.', 'retry']);
  assert.equal(view('Request was aborted', {stopReason: 'aborted'}).title, 'Task was aborted');
});

test('a retired model: the provider’s 404 or not-found code about the model reads as model-not-found, with Models and no Try again', () => {
  const google = JSON.stringify({error: {code: 404, message: 'This model models/gemini-4-argon is no longer available to new users. Please update your code to use models/gemini-4-carbon.', status: 'NOT_FOUND'}});
  const gone = view(google, {provider: 'google'});
  assert.deepEqual([gone.kind, gone.title, gone.description, gone.link, gone.retry], ['model-not-found', 'This model is no longer available', 'google no longer serves this model. Choose another model in Settings › Models.', 'open-models', undefined]);
  assert.match(gone.details ?? '', /no longer available to new users/);
  assert.equal(kindOf(JSON.stringify({type: 'error', error: {type: 'not_found_error', message: 'model: claude-2.1'}}), {provider: 'anthropic'}), 'model-not-found');
  // A 404 about something other than the model stays as it was.
  assert.equal(kindOf('404 page not found', {provider: 'openai'}), 'generic');
});

test('filesystem and SQLite capacity errors explain how to recover', () => {
  for (const message of ['Error: ENOSPC: no space left on device, write', 'SQLITE_FULL', 'No space left on device']) {
    assert.equal(kindOf(message), 'disk-full');
  }
});
