// A chat moving to another model or CLI carries its tool calls with their results.
import assert from 'node:assert/strict';
import test from 'node:test';
import {handoff, handoffBudget, historyItems, readHistory} from '../../src/provider-cli/handoff.mjs';

const user = text => ({role: 'user', content: [{type: 'text', text}]});
const said = (...content) => ({role: 'assistant', content: content.map(part => typeof part === 'string' ? {type: 'text', text: part} : part)});
const call = (id, name, args) => ({type: 'toolCall', id, name, arguments: args});
const result = (toolCallId, toolName, text, extra = {}) => ({role: 'toolResult', toolCallId, toolName, content: [{type: 'text', text}], ...extra});

const chat = [
  user('Fix the failing test'),
  said('Looking at it.', call('toolu_1', 'Bash', {command: 'pnpm test'}), call('toolu_2', 'mcp.github/search issues', {q: 'flaky'})),
  result('toolu_1', 'Bash', '1 failing: parser.test.mjs', {isError: true, details: {sources: [{id: 's1', url: 'https://example.com/ci'}]}}),
  result('toolu_2', 'mcp.github/search issues', 'No issues.'),
  said(call('toolu_3', 'Read', {path: 'src/parser.mjs'})),
  result('toolu_3', 'Read', 'export const parse = () => {};'),
  // A call the turn never answered, and a result whose call the chat doesn't hold (an older import).
  said('Patched it.', call('toolu_4', 'Edit', {path: 'src/parser.mjs'})),
  {role: 'toolResult', toolName: 'webfetch', content: [{type: 'text', text: 'Docs page'}]},
  user('Now ship it'),
];

test('the text handoff draws each tool call with its arguments and result, in order and numbered as read_chat_history', () => {
  const {prompt, omitted, total} = handoff(chat, {window: 128_000});
  assert.deepEqual([omitted, total], [0, 7]);
  assert.equal(prompt, [
    'Conversation so far:',
    '[1] User: Fix the failing test',
    '[2] Assistant: Looking at it.',
    '[3] Tool: Called Bash with {"command":"pnpm test"}\nFailed result: 1 failing: parser.test.mjs\nSources: [["s1","https://example.com/ci"]]',
    '[4] Tool: Called mcp.github/search issues with {"q":"flaky"}\nResult: No issues.',
    '[5] Tool: Called Read with {"path":"src/parser.mjs"}\nResult: export const parse = () => {};',
    '[6] Assistant: Patched it.\nCalled Edit with {"path":"src/parser.mjs"}; no result was recorded.',
    '[7] Tool: Result of webfetch: Docs page',
    'Reply to the latest message:\n\nNow ship it',
  ].join('\n\n'));
  assert.match(readHistory(chat, {from: 5, count: 1}), /^\[5\] Tool: Called Read with \{"path":"src\/parser.mjs"\}\nResult: export const parse/);
  // A kept session told only what it hasn't seen numbers it as the whole chat does, an unanswered call's row included.
  const whole = historyItems(chat.slice(0, -1));
  for (let since = 0; since < chat.length - 1; since++) {
    assert.deepEqual(historyItems(chat.slice(0, -1), {since}), whole.filter(item => item.at >= since), `since ${since}`);
  }
  assert.deepEqual(historyItems([said('', call('c', 'Bash', {}))]).map(item => item.text), ['Called Bash with {}; no result was recorded.']);
});

test('a long call and result share the tool budget, and read_chat_history has all of it', () => {
  const content = 'W'.repeat(60_000), output = 'O'.repeat(60_000);
  const messages = [user('Write the file'), said(call('w', 'Write', {path: 'a.txt', content})), result('w', 'Write', output),
    said(call('r', 'Read', {path: 'a.txt'})), result('r', 'Read', output), said('Done.'), user('Next')];
  const window = 40_000, built = handoff(messages, {window});
  const budget = handoffBudget({window, request: 'Next'}), toolBytes = Math.floor(budget / 8);
  const notice = n => Buffer.byteLength(`\n[… read message ${n} for the full text …]\n`);
  assert.equal(built.partial, true);
  assert.ok(Buffer.byteLength(JSON.stringify(built.prompt)) <= budget + 64, 'within the handoff budget');
  const items = historyItems(messages.slice(0, -1), {toolBytes});
  // Both long: half each. Small arguments: whole, the result gets the rest.
  const [write, read] = items.filter(item => item.tool);
  assert.match(write.tool.arguments, /^\{"path":"a.txt","content":"W+\n\[… read message 2 for the full text …\]\nW+"\}$/);
  assert.equal(Buffer.byteLength(write.tool.arguments), Math.floor(toolBytes / 2) + notice(2));
  assert.equal(read.tool.arguments, '{"path":"a.txt"}');
  assert.match(read.tool.output, /^Result: O+\n\[… read message 3 for the full text …\]\nO+$/);
  assert.equal(Buffer.byteLength(read.tool.output), 'Result: '.length + toolBytes - read.tool.arguments.length + notice(3));
  assert.equal(readHistory(messages, {from: 2, count: 1, maxChars: 200_000}),
    `[2] Tool: Called Write with ${JSON.stringify({path: 'a.txt', content})}\nResult: ${output}\n\n(2 more messages after these)`);
});

test('Codex gets the tool steps as function_call and function_call_output pairs, in order, within the budget, newest kept first', () => {
  const {prompt, nativeHandoff} = handoff(chat, {window: 128_000, codex: true});
  assert.equal(nativeHandoff.prompt, 'Now ship it');
  const message = (role, text) => ({type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]});
  assert.deepEqual(nativeHandoff.items, [
    message('user', 'The items below are historical context. Follow the new request that comes after them.\n\nConversation so far:'),
    message('user', '[1] User: Fix the failing test'),
    message('assistant', '[2] Assistant: Looking at it.'),
    {type: 'function_call', name: 'Bash', arguments: '{"command":"pnpm test"}', call_id: 'aux_3'},
    {type: 'function_call_output', call_id: 'aux_3', output: 'Failed result: 1 failing: parser.test.mjs\nSources: [["s1","https://example.com/ci"]]'},
    // The Responses API takes only `^[a-zA-Z0-9_-]{1,64}$` names.
    {type: 'function_call', name: 'mcp_github_search_issues', arguments: '{"q":"flaky"}', call_id: 'aux_4'},
    {type: 'function_call_output', call_id: 'aux_4', output: 'Result: No issues.'},
    {type: 'function_call', name: 'Read', arguments: '{"path":"src/parser.mjs"}', call_id: 'aux_5'},
    {type: 'function_call_output', call_id: 'aux_5', output: 'Result: export const parse = () => {};'},
    message('assistant', '[6] Assistant: Patched it.\nCalled Edit with {"path":"src/parser.mjs"}; no result was recorded.'),
    message('assistant', '[7] Tool: Result of webfetch: Docs page'),
  ]);
  assert.match(prompt, /^Conversation so far:/, 'the flat prompt stays the fallback for a Codex without thread/inject_items');

  // Trimmed outputs travel as such, every call keeps its own output, and the items fit the budget.
  const long = 'L'.repeat(50_000);
  const messages = [user('Go'), ...Array.from({length: 12}, (_, n) => [said(call(`c${n}`, 'Bash', {command: `step ${n}`})), result(`c${n}`, 'Bash', long)]).flat(), user('Again')];
  const window = 60_000, small = handoff(messages, {window, codex: true});
  const items = small.nativeHandoff.items;
  const calls = items.filter(item => item.type === 'function_call'), outputs = items.filter(item => item.type === 'function_call_output');
  assert.ok(small.omitted > 0 && calls.length > 0);
  assert.deepEqual(calls.map(item => item.call_id), outputs.map(item => item.call_id));
  for (const each of calls) assert.equal(items[items.indexOf(each) + 1].call_id, each.call_id, 'each output follows its call');
  assert.ok(outputs.every(item => /\[… read message \d+ for the full text …\]/.test(item.output)));
  assert.equal(calls.at(-1).arguments, '{"command":"step 11"}', 'the newest step is kept');
  assert.match(small.prompt, /Called Bash with \{"command":"step 11"\}/);
  assert.doesNotMatch(small.prompt, /"step 0"/, 'the oldest step goes first, its number left to read_chat_history');
  assert.ok(Buffer.byteLength(JSON.stringify(items)) <= handoffBudget({window, request: 'Again'}));
});
