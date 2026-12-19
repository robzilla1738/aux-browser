// Anthropic's second conversation breakpoint (models/anthropic-cache.ts): a tool round too long for the provider's lookback
// gets a mark where the previous request's was, within the four a request may carry, on Anthropic Messages and on Chat
// Completions with Anthropic's marks (Claude through a gateway). Runs on the TypeScript source.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {anthropicCacheOptions, withPreviousBreakpoint} = await import(new URL('../src/models/anthropic-cache.ts', import.meta.url).href);

const control = {type: 'ephemeral', ttl: '1h'};
/** A request after a round of `calls` parallel tool calls, as pi-ai builds it: tools and system marked, the last block too. */
const request = calls => ({
  tools: [{name: 'a'}, {name: 'b', cache_control: control}],
  system: [{type: 'text', text: 'You are Aux.', cache_control: control}],
  messages: [
    {role: 'user', content: 'Check every page.'},
    {role: 'assistant', content: Array.from({length: calls}, (_, index) => ({type: 'tool_use', id: `t${index}`, name: 'a', input: {}}))},
    {role: 'user', content: Array.from({length: calls}, (_, index) => ({type: 'tool_result', tool_use_id: `t${index}`, content: 'ok', ...index === calls - 1 ? {cache_control: control} : {}}))},
  ],
});

test('a round past the lookback marks the previous request\'s end; a short one, or one with no breakpoint left, is sent as it was', () => {
  const long = withPreviousBreakpoint(request(10), 'anthropic-messages');
  assert.deepEqual(long.messages[0].content, [{type: 'text', text: 'Check every page.', cache_control: control}]);
  assert.deepEqual(withPreviousBreakpoint(request(3), 'anthropic-messages'), request(3));
  const full = request(10);
  full.system.push({type: 'text', text: 'Claude Code identity', cache_control: control});
  const sentFull = structuredClone(full);
  assert.deepEqual(withPreviousBreakpoint(full, 'anthropic-messages'), sentFull, 'four breakpoints already');
  const uncached = request(10);
  delete uncached.messages[2].content.at(-1).cache_control;
  const sentUncached = structuredClone(uncached);
  assert.deepEqual(withPreviousBreakpoint(uncached, 'anthropic-messages'), sentUncached, 'no caching, no mark');
});

/** The same round on Chat Completions with Anthropic's marks, as pi-ai builds it: tool results are `tool` messages, the last one's text marked. */
const completions = calls => ({
  tools: [{type: 'function', function: {name: 'a'}}, {type: 'function', function: {name: 'b'}, cache_control: control}],
  messages: [
    {role: 'system', content: [{type: 'text', text: 'You are Aux.', cache_control: control}]},
    {role: 'user', content: 'Check every page.'},
    {role: 'assistant', content: null, tool_calls: Array.from({length: calls}, (_, index) => ({id: `t${index}`, type: 'function', function: {name: 'a', arguments: '{}'}}))},
    ...Array.from({length: calls}, (_, index) => ({role: 'tool', tool_call_id: `t${index}`, content: index === calls - 1 ? [{type: 'text', text: 'ok', cache_control: control}] : 'ok'})),
  ],
});

test('Claude through a gateway on Chat Completions gets the same second breakpoint', () => {
  assert.deepEqual(withPreviousBreakpoint(completions(10), 'openai-completions').messages[1].content, [{type: 'text', text: 'Check every page.', cache_control: control}]);
  assert.deepEqual(withPreviousBreakpoint(completions(3), 'openai-completions'), completions(3));
});

test('only requests with Anthropic\'s marks get the hook, after the caller\'s own', async () => {
  const model = (api, compat) => ({api, id: 'claude-sonnet-5', provider: 'anthropic', ...compat ? {compat} : {}});
  const given = {onPayload: payload => ({...payload, seen: true})};
  assert.equal(anthropicCacheOptions(model('openai-responses'), given), given);
  assert.equal(anthropicCacheOptions(model('openai-completions'), given), given);
  const gateway = model('openai-completions', {cacheControlFormat: 'anthropic'});
  assert.equal((await anthropicCacheOptions(gateway, given).onPayload(completions(10), gateway)).messages[1].content[0].cache_control, control);
  const payload = await anthropicCacheOptions(model('anthropic-messages'), given).onPayload(request(10), model('anthropic-messages'));
  assert.equal(payload.seen, true);
  assert.equal(payload.messages[0].content[0].cache_control, control);
});
