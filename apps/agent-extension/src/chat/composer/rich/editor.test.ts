import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'DOMParser', 'Text', 'getSelection', 'KeyboardEvent', 'Event', 'ClipboardEvent'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name], configurable: true, writable: true});
const {createRichEditor, plainTextOf, previewSpans} = await import('./editor.ts');
const {writtenForm} = await import('./query.ts');

/** A key as the browser delivers it to the editor. */
const press = (rich: ReturnType<typeof made>['rich'], key: string, shiftKey = false) => rich.editor.view.someProp('handleKeyDown', handle => handle(rich.editor.view, new browser.KeyboardEvent('keydown', {key, shiftKey}) as unknown as KeyboardEvent));

function made(text = '', more: Partial<Parameters<typeof createRichEditor>[0]> = {}) {
  const changes: [string, number][] = [];
  const keys: string[] = [];
  const rich = createRichEditor({element: browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement, text, placeholder: 'Ask', longTextFrom: 5_000, onKey: event => (keys.push(event.key), false), onChange: (next, caret) => void changes.push([next, caret]), onCaret() {}, onFiles() {}, onLongText() {}, ...more});
  return {rich, changes, keys};
}

/** A field that draws pills, recording each one drawn and still shown, with its remove. */
function withPills(text = '', tokens: Parameters<typeof createRichEditor>[0]['tokens'] = []) {
  const shown = new Map<HTMLElement, {name: string; remove(): void}>();
  const field = made(text, {tokens, drawPill: (element, token, remove) => (element.textContent = token.name, shown.set(element, {name: token.name, remove}), () => void shown.delete(element))});
  return {...field, pills: () => [...shown.values()]};
}

test('plain text in and out, a new line as a hard break', () => {
  const {rich} = made('one\ntwo');
  assert.equal(plainTextOf(rich.editor), 'one\ntwo');
  rich.setText('three');
  assert.equal(plainTextOf(rich.editor), 'three');
  rich.destroy();
});

test('taking over a focused composer gives the rich field the keyboard before the next frame', () => {
  const {rich} = made('first');
  rich.focus();
  rich.setCaretAt(5);
  assert.equal(rich.editor.view.hasFocus(), true);
  rich.editor.commands.insertContent(' more');
  assert.equal(plainTextOf(rich.editor), 'first more');
  rich.destroy();
});

test('a token replaces its trigger and query and is written in its plain form', () => {
  const {rich, changes} = made();
  rich.editor.commands.insertContent('Look at @Doc');
  rich.insertToken({id: 'T1', type: 'tab', name: 'Docs'}, 4);
  assert.equal(plainTextOf(rich.editor), 'Look at @Docs ');
  assert.deepEqual(changes.at(-1), ['Look at @Docs ', 14]);
  assert.deepEqual([writtenForm({type: 'skill', name: 'pdf', id: ''}), writtenForm({type: 'command', name: 'clear', id: ''}), writtenForm({type: 'placeholder', name: 'Selected text', id: 'text'})], ['$pdf', '/clear', '{text}']);
  rich.destroy();
});

test('Shift-Return on a list line goes on with the next sign; a plain line just breaks', () => {
  const {rich} = made('- milk');
  rich.setCaretToEnd();
  press(rich, 'Enter', true);
  rich.editor.commands.insertContent('eggs');
  assert.equal(plainTextOf(rich.editor), '- milk\n- eggs');
  rich.setText('2. two');
  rich.setCaretToEnd();
  press(rich, 'Enter', true);
  assert.equal(plainTextOf(rich.editor), '2. two\n3. ');
  rich.setText('plain');
  rich.setCaretToEnd();
  press(rich, 'Enter', true);
  assert.equal(plainTextOf(rich.editor), 'plain\n');
  rich.destroy();
});

test('Return goes to the composer first, and what it leaves alone adds no line', () => {
  const {rich, keys} = made('Send this');
  rich.setCaretToEnd();
  press(rich, 'Enter');
  assert.deepEqual([keys, plainTextOf(rich.editor)], [['Enter'], 'Send this']);
  rich.destroy();
});

test("the preview's spans: bold, code, and an unclosed span running to the end of the line", () => {
  assert.deepEqual(previewSpans('a **b** `c` **d'), [
    {kind: 'bold', open: 2, from: 4, to: 5, close: 7},
    {kind: 'code', open: 8, from: 9, to: 10, close: 11},
    {kind: 'bold', open: 12, from: 14, to: 15, close: 15},
  ]);
  assert.deepEqual(previewSpans('snake__case'), []);
});

test("a Lasso field's placeholders come back as chips from their written form, and a `{` opens the list", async () => {
  const {docOf} = await import('./editor.ts');
  const {braceQuery} = await import('./query.ts');
  assert.deepEqual(docOf('Sum {text} now', [{id: 'text', type: 'placeholder', name: 'Selected text', label: 'Selected text'}]).content[0]!.content, [
    {type: 'text', text: 'Sum '},
    {type: 'mention', attrs: {id: 'text', type: 'placeholder', name: 'Selected text', label: 'Selected text'}},
    {type: 'text', text: ' now'},
  ]);
  assert.deepEqual([braceQuery('Sum {te', 7), braceQuery('Sum {text} x', 12), braceQuery('{', 1)], ['te', undefined, '']);
});

test('a chosen skill is a pill before the text: Backspace right after it takes it out whole, and its × does too', () => {
  const {rich, pills} = withPills();
  rich.editor.commands.insertContent('/pd');
  rich.insertToken({id: 'skill:pdf', type: 'skill', name: 'pdf'}, 3);
  rich.editor.commands.insertContent('merge these');
  assert.deepEqual([plainTextOf(rich.editor), pills().map(pill => pill.name)], ['$pdf merge these', ['pdf']]);
  assert.equal(rich.editor.view.dom.querySelector('.rich-pill')?.getAttribute('contenteditable'), 'false');
  // The caret just after the pill and its space: the two go together.
  rich.editor.commands.setTextSelection(3);
  press(rich, 'Backspace');
  assert.deepEqual([plainTextOf(rich.editor), pills()], ['merge these', []]);
  rich.setText('');
  rich.insertToken({id: 'tab:1', type: 'tab', name: 'Docs'}, 0);
  rich.editor.commands.setTextSelection(2);
  press(rich, 'Backspace');
  assert.deepEqual([plainTextOf(rich.editor), pills()], [' ', []]);
  rich.insertToken({id: 'skill:pdf', type: 'skill', name: 'pdf'}, 0);
  pills()[0]!.remove();
  assert.deepEqual([plainTextOf(rich.editor), pills()], [' ', []]);
  rich.destroy();
});

test('copying across a pill gives its written form', () => {
  const {rich} = withPills();
  rich.insertToken({id: 'skill:pdf', type: 'skill', name: 'pdf'}, 0);
  rich.editor.commands.insertContent('now');
  rich.editor.commands.selectAll();
  const copied = rich.editor.view.someProp('clipboardTextSerializer', serialize => serialize(rich.editor.state.selection.content(), rich.editor.view));
  assert.equal(copied, '$pdf now');
  rich.destroy();
});

test('text that names a skill before the skills are known takes its pill once they are, and pills already there stay', () => {
  const {rich, pills} = withPills('$pdf this @Docs');
  rich.setCaretToEnd();
  rich.insertToken({id: 'tab:1', type: 'tab', name: 'Notes'}, 0);
  assert.deepEqual(pills().map(pill => pill.name), ['Notes']);
  rich.setTokens([{id: 'skill:pdf', type: 'skill', name: 'pdf'}]);
  assert.deepEqual([pills().map(pill => pill.name).sort(), plainTextOf(rich.editor)], [['Notes', 'pdf'], '$pdf this @Docs@Notes ']);
  rich.destroy();
});
