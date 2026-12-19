// Build deterministic examples locally. No requests to provider APIs.
import {writeFileSync} from 'node:fs';

const directory = new URL('../Packages/AuxKit/Tests/AuxAITests/Fixtures/', import.meta.url);
const write = (name, body) => writeFileSync(new URL(name, directory), body);
const json = (name, value) => write(name + '.json', JSON.stringify(value, null, 2) + '\n');

function models(provider, ids) {
  json(provider + '_models', {data: ids.map(id => ({id, object: 'model'}))});
}

models('anthropic', ['claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805', 'claude-3-5-haiku-20241022']);
models('openai', ['gpt-5-mini', 'gpt-5', 'gpt-4o', 'gpt-4.1', 'o4-mini', 'o3', 'chatgpt-4o-latest',
  'text-embedding-3-small', 'tts-1', 'whisper-1', 'gpt-image-1']);
models('gemini', ['models/gemini-2.5-pro', 'models/gemini-2.5-flash', 'models/gemini-2.0-flash', 'models/text-embedding-004']);
models('gateway', ['anthropic/claude-sonnet-4.5', 'anthropic/claude-sonnet-4', 'openai/gpt-5', 'google/gemini-2.5-flash', 'xai/grok-4']);
json('anthropic_401', {type: 'error', error: {type: 'authentication_error', message: 'invalid x-api-key'}});
json('openai_401', {error: {message: 'Incorrect API key provided in test request', code: 'invalid_api_key'}});
json('gemini_400', [{error: {code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT'}}]);

function stream(name, events) {
  const records = events.map(event => {
    if (typeof event === 'string') return event;
    const prefix = event.type ? 'event: ' + event.type + '\n' : '';
    return prefix + 'data: ' + JSON.stringify(event);
  });
  write(name + '.txt', records.join('\n\n') + '\n\n');
}

const message = {type: 'message_start', message: {id: 'test_message', role: 'assistant', content: []}};
const block = {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}};
const text = value => ({type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: value}});
const blockEnd = {type: 'content_block_stop', index: 0};
const search = {type: 'content_block_start', index: 1,
  content_block: {type: 'tool_use', id: 'toolu_01', name: 'search_web', input: {}}};
const args = part => ({type: 'content_block_delta', index: 1, delta: {type: 'input_json_delta', partial_json: part}});
const end = [
  {type: 'content_block_stop', index: 1},
  {type: 'message_delta', delta: {stop_reason: 'tool_use'}},
  {type: 'message_stop'},
];
stream('anthropic_stream', [
  message, block, {type: 'ping'}, text('**TL;DR:** The café'), text(' opens at 7 ☕️.'),
  text('\n\n- Oat milk is free\n- Closed Mondays [1]'), blockEnd, search, args('{"query":"hours"}'), ...end,
]);
stream('anthropic_stream_error', [
  message, block, text('Hi'), {type: 'error', error: {type: 'overloaded_error', message: 'Overloaded'}},
]);
stream('anthropic_tool_stream', [
  message, block, text('Let me look.'), blockEnd, search, args('{"query": "best '), args('ramen"}'), ...end,
]);

const chat = (delta, finish_reason = null) => ({choices: [{index: 0, delta, finish_reason}]});
const done = 'data: [DONE]';
stream('openai_stream', [
  chat({role: 'assistant', content: ''}), chat({content: "Rust's borrow checker"}),
  chat({content: ' enforces `&mut` rules'}), chat({content: ' — 日本語 too.'}), chat({}, 'stop'), done,
  chat({content: 'ignore this after the terminator'}),
]);
const tool = (index, id, name, part) => ({index, id, type: 'function', function: {name, arguments: part}});
stream('openai_tool_stream', [
  chat({role: 'assistant', tool_calls: [tool(0, 'call_a', 'read_page', '{"url":"')]}),
  chat({tool_calls: [tool(1, 'call_b', 'list_tabs', '{')]}),
  chat({tool_calls: [{index: 0, function: {arguments: 'https://a.com"}'}}]}),
  chat({tool_calls: [{index: 1, function: {arguments: '}'}}]}), chat({}, 'tool_calls'), done,
]);
const item = {type: 'function_call', id: 'function_1', call_id: 'call_r', name: 'read_page', arguments: ''};
const response = {id: 'response_1'};
stream('openai_responses_stream', [
  {type: 'response.created', response},
  ...['Thinking hard: ', '42.'].map(delta => ({type: 'response.output_text.delta', item_id: 'text_1', output_index: 0, content_index: 0, delta})),
  {type: 'response.output_item.added', output_index: 1, item},
  ...['{"url":"', 'https://a.com"}'].map(delta => ({type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 1, delta})),
  {type: 'response.output_item.done', output_index: 1, item: {...item, arguments: '{"url":"https://a.com"}'}},
  {type: 'response.completed', response},
]);
stream('openrouter_stream', [
  ': keep-alive', chat({role: 'assistant', content: 'Paris is '}), chat({content: 'the capital [1].'}), chat({}, 'stop'), done,
]);
stream('openrouter_stream_error', [
  chat({role: 'assistant', content: ''}), {error: {code: 502, message: 'Provider returned error'}, choices: []},
]);
