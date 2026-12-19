import assert from 'node:assert/strict';
import {test} from 'node:test';
import {findSnapshots, RETIRED, retireSnapshots} from '../src/browse/retire.ts';
import {convertToLlm} from '../src/engine/convert.ts';

const shot = (tab, lines = ['- main:', '  - heading "Cart" [level=1]', '  - button "Pay" [ref=e1]'], {title = 'Shop', note, part = false} = {}) =>
  [...note ? [`# note: ${note}`] : [], `- title: "${title}" [tab=${tab}]${part ? ' part' : ''}`, ...lines].join('\n');
const result = text => ({role: 'toolResult', content: [{type: 'text', text}]});
const texts = messages => messages.map(message => message.content[0].text);

test('a printed snapshot is found with its notes and lines, and its kind', () => {
  const text = `Before\n${shot('ab12', undefined, {note: 'large page (90 lines); parts are collapsed to fit.'})}\nAfter`;
  const [found] = findSnapshots(text);
  assert.deepEqual([found.kind, found.lines, text.slice(found.start, found.end).split('\n')[0]], ['full', 5, '# note: large page (90 lines); parts are collapsed to fit.']);
  assert.equal(findSnapshots(shot('ab12', ['- button "Pay" [ref=e1]']))[0].kind, 'interactive');
  assert.equal(findSnapshots(shot('ab12', undefined, {part: true}))[0].kind, 'part');
});

test('an earlier snapshot leaves once a later full one of the same page covers it; the rest of the message stays', () => {
  const messages = [result(`Printed:\n${shot('ab12')}\nok`), result(shot('ab12'))];
  const [first, second] = texts(retireSnapshots(messages));
  assert.equal(first, `Printed:\n- title: "Shop" [tab=ab12]\n${RETIRED(4)}\nok`);
  assert.equal(second, shot('ab12'));
  assert.deepEqual(texts(retireSnapshots(retireSnapshots(messages))), [first, second], 'the same ones retire on every request');
});

test('what a later snapshot does not cover stays: another tab, another page, a search, an interactive view of a full one, and a cover too late', () => {
  const keep = later => texts(retireSnapshots([result(shot('ab12')), result(later)]))[0];
  assert.equal(keep(shot('cd34')), shot('ab12'), 'another tab');
  assert.equal(keep(shot('ab12', undefined, {title: 'Checkout'})), shot('ab12'), 'another page');
  assert.equal(keep(shot('ab12', undefined, {part: true})), shot('ab12'), 'a part covers nothing');
  assert.equal(keep(shot('ab12', ['- button "Pay" [ref=e1]'])), shot('ab12'), 'an interactive view leaves out text');
  const far = texts(retireSnapshots([result(shot('ab12')), result('x'.repeat(500)), result(shot('ab12'))]))[0];
  assert.equal(far, shot('ab12'), 'a cover further on than the old snapshot\'s own length');
  const interactive = shot('ab12', ['- button "Pay" [ref=e1]']);
  assert.match(texts(retireSnapshots([result(interactive), result(interactive)]))[0], /An earlier snapshot of this page was here/, 'interactive covers interactive');
});

test('printed snapshots retire as the chat goes on; a message it cannot read is left as it was', () => {
  const chat = [result(shot('ab12')), result(shot('ab12')), result(shot('ab12'))];
  assert.deepEqual(texts(retireSnapshots(chat)).map(text => text.includes('[Aux] An earlier snapshot')), [true, true, false]);
  const odd = [{role: 'user', content: 'plain words'}, {role: 'assistant', content: [{type: 'thinking', thinking: '…'}]}, result(shot('ab12'))];
  assert.deepEqual(retireSnapshots(odd), odd);
});

test('a covered snapshot is one line in the next model call (convertToLlm, entry-hooks.md A10); the stored rows are untouched', () => {
  const call = id => ({role: 'assistant', content: [{type: 'toolCall', id, name: 'repl', arguments: {}}], stopReason: 'toolUse', timestamp: 1});
  const rows = [{role: 'user', content: 'Check out', timestamp: 0}, call('c1'), {role: 'toolResult', toolCallId: 'c1', toolName: 'repl', content: [{type: 'text', text: shot('ab12')}], timestamp: 2},
    call('c2'), {role: 'toolResult', toolCallId: 'c2', toolName: 'repl', content: [{type: 'text', text: shot('ab12')}], timestamp: 3}];
  const model = {api: 'anthropic-messages', provider: 'anthropic', id: 'claude-sonnet-4-5'}, trusted = new Set([model.id]);
  const sent = convertToLlm(rows, {model, trustedWithRawToolOutput: trusted}).filter(row => row.role === 'toolResult').map(row => row.content.map(part => part.text).join('\n'));
  assert.equal(sent[0], `- title: "Shop" [tab=ab12]\n${RETIRED(4)}`);
  assert.equal(sent[1], shot('ab12'));
  assert.equal(rows[2].content[0].text, shot('ab12'));
  // Behind the untrusted-output markers a snapshot of a real size is still close enough.
  const long = shot('ab12', ['- main:', ...Array.from({length: 40}, (_, index) => `  - link "Product ${index}" [ref=e${index + 1}]`)]);
  const large = rows.map(row => row.role === 'toolResult' ? {...row, content: [{type: 'text', text: long}]} : row);
  const marked = convertToLlm(large, {model: {api: 'openai-responses', provider: 'openai', id: 'gpt-5'}}).filter(row => row.role === 'toolResult');
  assert.match(marked[0].content.map(part => part.text).join('\n'), /An earlier snapshot of this page was here/, 'inside the untrusted-output markers too');
});
