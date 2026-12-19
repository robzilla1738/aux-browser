// Prompt-cache-safe conversion (daemon audit): a router's model id keeps the underlying model's trust decision,
// and no media conversion rewrites bytes already sent when a later turn is appended.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {convertToLlm} from '../src/engine/convert.ts';
import {hashRequestPieces} from '../src/engine/cache-lifecycle.ts';
import {keptFrom} from '../src/engine/image-budget.ts';

const usage = {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
const user = {role: 'user', content: 'inspect this', timestamp: 1};
const call = {role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'read_file', arguments: {path: 'a.pdf'}}], api: 'openai-completions', provider: 'gateway', model: 'm', usage, stopReason: 'toolUse', timestamp: 2};
const result = content => ({role: 'toolResult', toolCallId: 'c1', toolName: 'read_file', content, isError: false, timestamp: 3});
const finished = {role: 'assistant', content: [{type: 'text', text: 'done'}], api: 'openai-completions', provider: 'gateway', model: 'm', usage, stopReason: 'stop', timestamp: 4};
const model = id => ({api: 'openai-completions', provider: 'vercel-ai-gateway', id, input: ['text', 'image']});

test('gateway-prefixed and provider-dated ids keep the trusted model decision', () => {
  const rows = [user, call, result([{type: 'text', text: 'ordinary output'}])];
  for (const id of ['anthropic/claude-sonnet-4.6', 'anthropic/claude-sonnet-4-6-20261120', 'openai/gpt-5.4', 'openai/gpt-5.4-2026-11-20',
    'us.anthropic.claude-sonnet-4-6-20261120-v1:0', 'anthropic/claude-sonnet-4.6:thinking', 'claude-sonnet-4-6@20261120']) {
    const sent = convertToLlm(rows, {model: model(id)}).find(row => row.role === 'toolResult');
    assert.ok(!JSON.stringify(sent.content).includes('BEGIN_UNTRUSTED_TOOL_OUTPUT'), id);
  }
  const unknown = convertToLlm(rows, {model: model('anthropic/claude-sonnet-3-7')}).find(row => row.role === 'toolResult');
  assert.ok(JSON.stringify(unknown.content).includes('BEGIN_UNTRUSTED_TOOL_OUTPUT'));
});

test('unsupported media is held back from the first request, so an appended turn extends the cached prefix', () => {
  const media = result([{type: 'text', text: 'Read document [application/pdf]'}, {type: 'file', data: 'AAAA', mimeType: 'application/pdf'}]);
  const before = convertToLlm([user, call, media], {model: model('openai/gpt-5.4')});
  const after = convertToLlm([user, call, media, finished], {model: model('openai/gpt-5.4')});
  assert.deepEqual(after.slice(0, before.length), before);
  const sent = before.find(row => row.role === 'toolResult');
  assert.ok(!sent.content.some(part => part.type === 'file'));
  assert.ok(sent.content.some(part => part.text?.includes('Media this model cannot receive: application/pdf')));
});

test('the tool-image budget cut only moves forward, in steps: one more image leaves every earlier message byte for byte', () => {
  // Screenshots of 1.5 MB each against the 8 MB budget, one per tool round.
  const screenshot = index => [
    {role: 'assistant', content: [{type: 'toolCall', id: `s${index}`, name: 'repl', arguments: {code: 'look'}}], api: 'openai-completions', provider: 'gateway', model: 'm', usage, stopReason: 'toolUse', timestamp: 10 + index * 2},
    {role: 'toolResult', toolCallId: `s${index}`, toolName: 'repl', content: [{type: 'text', text: `shot ${index}`}, {type: 'image', mimeType: 'image/png', data: String(index % 10).repeat(1_500_000)}], isError: false, timestamp: 11 + index * 2}];
  const history = count => [user, ...Array.from({length: count}, (_, index) => screenshot(index)).flat()];
  const placeholders = sent => sent.filter(row => row.role === 'toolResult' && !row.content.some(part => part.type === 'image')).length;
  const sentFor = count => convertToLlm(history(count), {model: model('anthropic/claude-sonnet-4.6')});
  // Six images are over the budget: one step leaves the newest half of it.
  const six = sentFor(6), seven = sentFor(7), eight = sentFor(8);
  assert.equal(placeholders(six), 4, 'the step keeps the newest images within half the budget');
  assert.deepEqual(JSON.stringify(seven.slice(0, six.length)), JSON.stringify(six), 'a seventh image changed an earlier message');
  assert.deepEqual(JSON.stringify(eight.slice(0, seven.length)), JSON.stringify(seven), 'an eighth image changed an earlier message');
  assert.deepEqual([keptFrom([5, 5], 8), keptFrom([3, 3, 3, 3], 8), keptFrom([9], 8), keptFrom([1, 9, 1], 8)], [1, 2, 1, 2]);
});

test('a picture retired near the end never moves the image cut back: the cut is taken before retirement', () => {
  // Pictures of 1.5 MB, five of one page, then three of another: the second page's first goes once two later ones cover it.
  const shot = (index, target) => [
    {role: 'assistant', content: [{type: 'toolCall', id: `s${index}`, name: 'browser_look', arguments: {}}], api: 'openai-completions', provider: 'gateway', model: 'm', usage, stopReason: 'toolUse', timestamp: 10 + index * 2},
    {role: 'toolResult', toolCallId: `s${index}`, toolName: 'browser_look', content: [{type: 'image', mimeType: 'image/png', data: String(index % 10).repeat(1_500_000)}],
      details: {reads: [{target, kind: 'picture'}]}, isError: false, timestamp: 11 + index * 2}];
  const sentFor = count => convertToLlm([user, ...Array.from({length: count}, (_, index) => shot(index, index < 5 ? 'browser:a' : 'browser:b')).flat()], {model: model('anthropic/claude-sonnet-4.6')});
  const seven = sentFor(7), eight = sentFor(8);
  assert.ok(JSON.stringify(eight).includes('earlier picture'), 'the eighth retires a picture of the second page');
  assert.deepEqual(JSON.stringify(eight.slice(0, seven.length - 4)), JSON.stringify(seven.slice(0, seven.length - 4)), 'an image left out came back');
});

test('wellFormed copy-on-write fixes lone surrogates nested in objects/arrays while preserving image data and memoized piece hashes match', () => {
  const lone = 'hi\uD800there';
  const rows = [
    {role: 'user', content: [{type: 'text', text: lone}, {type: 'image', mimeType: 'image/png', data: 'RAW\uD800DATA'}], timestamp: 1},
    {role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'bash', arguments: {nested: [lone, 'clean']}}], api: 'openai-completions', provider: 'gateway', model: 'm', usage, stopReason: 'toolUse', timestamp: 2},
    result([{type: 'text', text: 'clean output'}]),
  ];
  const sent = convertToLlm(rows, {model: model('anthropic/claude-sonnet-4.6')});
  assert.equal(sent[0].content[0].text, 'hi\uFFFDthere');
  assert.equal(sent[0].content[1].data, 'RAW\uD800DATA', 'image data field left untouched');
  assert.deepEqual(sent[1].content[0].arguments.nested, ['hi\uFFFDthere', 'clean']);

  const tools = [{name: 'read_file', description: 'Read a file', parameters: {type: 'object', properties: {path: {type: 'string'}}}}];
  const memo = new WeakMap();
  const uncached = hashRequestPieces({model: model('anthropic/claude-sonnet-4.6'), tools, system: 'Sys', messages: sent});
  const firstMemo = hashRequestPieces({model: model('anthropic/claude-sonnet-4.6'), tools, system: 'Sys', messages: sent}, memo);
  const secondMemo = hashRequestPieces({model: model('anthropic/claude-sonnet-4.6'), tools, system: 'Sys', messages: sent}, memo);
  assert.deepEqual(firstMemo, uncached);
  assert.deepEqual(secondMemo, uncached);
});

test('a selection is one screen area with optional evidence, even for path-only and legacy requests', () => {
  const crop = {type: 'file', id: 'abc', name: 'screen-1.png', mimeType: 'image/png', path: './attachments/screen-1.png'};
  const evidence = {type: 'file', id: 'screen-context-abc', name: 'screen-selection.json', mimeType: 'application/json', path: './attachments/screen-selection-2.json'};
  const image = {type: 'image', mimeType: 'image/png', data: 'aW1hZ2U='};
  const options = {model: model('m'), textSet: 'aux', attachmentFolder: '/session'};
  for (const inline of [true, false]) {
    const attachments = [crop, evidence];
    for (const rows of [[{...user, attachments}], [{role: 'user-message-metadata', timestamp: 0, attachments}, user]]) {
      const converted = convertToLlm(rows, {...options, attachmentImages: new Map(inline ? [[crop, image]] : [])});
      const output = JSON.stringify(converted);
      assert.match(output, /one area of their screen/);
      assert.match(output, /untrusted evidence/);
      assert.match(output, /\/session\/attachments\/screen-selection-2.json/);
      assert.doesNotMatch(output, /Read each file|Attached image/);
      assert.equal(output.includes('screen-1.png'), !inline);
      assert.equal(output.includes(image.data), inline);
    }
  }
  const other = {...evidence, id: 'unrelated'};
  const output = JSON.stringify(convertToLlm([{...user, attachments: [crop, other]}], options));
  assert.doesNotMatch(output, /one area of their screen/);
  assert.match(output, /Read each file/);
});
