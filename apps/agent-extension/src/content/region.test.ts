// A Lasso region's code record, its anchor after a scroll, and the measuring mirror for a selection in a field.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {buildMirror, caretBox, MIRRORED} from './field-mirror.ts';
import {regionAnchor} from './geometry.ts';
import {htmlSnippet, linkSize, readReact, regionCode, regionMarkup} from './region-code.ts';

/** A DOM node as React leaves it: a fiber under a key with a per-build suffix. */
const reactNode = (fiber: object) => ({__reactFiber$x7k2: fiber});

test('readReact walks out from the element: component names innermost first, and the file in a development build', () => {
  function Button() {}
  class Toolbar {}
  const fiber = {type: 'button', _debugSource: {fileName: 'src/Button.tsx', lineNumber: 12}, return: {type: Button, return: {type: {displayName: 'Memo(Row)'}, return: {type: 'div', return: {type: Toolbar, return: null}}}}};
  const root = {querySelector: (selector: string) => (selector === '#save' ? reactNode(fiber) : selector === 'p' ? {} : null)};
  assert.deepEqual(readReact(['#missing', '#save'], root), {isReact: true, components: ['Button', 'Memo(Row)', 'Toolbar'], source: {fileName: 'src/Button.tsx', lineNumber: 12}});
  assert.deepEqual(readReact(['p'], root), {isReact: false, components: []}, 'a page without React');
  assert.deepEqual(readReact(['a[b'], {querySelector: () => { throw new SyntaxError('bad selector'); }}), {isReact: false, components: []});
});

test("the code record on any page: react with components, else html; the agent's prompt only, with the markup cut to fit", () => {
  const snippet = {markup: '<button id="save">\n  <span>Save</span>\n</button>', isCut: false};
  const page = {url: 'http://localhost:5173/', selector: '#save', snippet};
  const react = regionCode({isReact: true, components: ['Button', 'Toolbar'], source: {fileName: 'src/Button.tsx', lineNumber: 12}}, page);
  assert.deepEqual(react, {kind: 'react', codexPrompt: 'Change this React component on the page at http://localhost:5173/.\nComponents, innermost first: Button < Toolbar\nSource: src/Button.tsx:12\nElement: #save\n\n```html\n<button id="save"><span>Save</span></button>\n```'});
  assert.equal(regionCode({isReact: true, components: []}, page).kind, 'html');
  const plain = regionCode(undefined, {...page, snippet: {...snippet, isCut: true}});
  assert.deepEqual([plain.kind, plain.codexPrompt.split('\n')[0], plain.codexPrompt.split('\n').at(-1)], ['html', 'Change this part of the page at http://localhost:5173/.', "(The markup goes on: it was cut at an element's edge to 24000 characters.)"]);
  assert.equal(htmlSnippet('<div><!-- x --><script>steal()</script>x</div>'), '<div>x</div>');
});

test("a region's code is its circled elements' markup in page order, one after another, with comments out", () => {
  const window = new Window();
  const document = window.document as unknown as Document;
  document.body.innerHTML = '<section><div id="card">\n  <!--$--><h2>Plan</h2><!-- -->\n  <p>Pro<!-- -->: $9</p>\n</div><my-widget id="w"><b>w</b></my-widget></section>';
  const [card, widget] = [document.getElementById('card')!, document.getElementById('w')!];
  assert.deepEqual(regionMarkup([card, widget], document), {markup: '<div id="card">\n  <h2>Plan</h2>\n  <p>Pro: $9</p>\n</div>\n<my-widget id="w"><b>w</b></my-widget>', isCut: false});
  assert.equal(card.innerHTML.includes('<!--$-->'), true, 'the page itself is untouched');
  window.close();
});

test("a region's code cut to fit: whole elements, the first that does not fit opened and filled, the cut marked", () => {
  const window = new Window();
  const document = window.document as unknown as Document;
  document.body.innerHTML = '<section id="s"><h2>Plan</h2><p>Pro: $9</p><p>Team: $19</p></section>';
  const section = document.getElementById('s')!;
  const fit = {room: 71, size: (markup: string) => markup.length, note: 'cut'};
  assert.deepEqual(regionMarkup([section], document, fit), {markup: '<section id="s"><h2>Plan</h2><p>Pro: $9</p><!-- cut --></section>', isCut: true});
  assert.deepEqual(regionMarkup([section], document, {...fit, room: 200}), {markup: section.outerHTML, isCut: false}, 'all of it, when it fits');
  assert.deepEqual(regionMarkup([section], document, {...fit, room: 20}), {markup: '<!-- cut -->', isCut: true}, 'not even the first tag');
  // In an address a quote is encoded too.
  assert.equal(linkSize("<a href='x'>"), encodeURIComponent("<a href='x'>").length + 4);
  window.close();
});

test("after a scroll a region's anchor is the union of its elements' boxes, and in view while any of it is", () => {
  const viewport = {width: 1000, height: 800};
  assert.deepEqual(regionAnchor([{left: 10, top: 100, right: 200, bottom: 150}, {left: 50, top: 140, right: 300, bottom: 400}], viewport), {box: {left: 10, top: 100, right: 300, bottom: 400}, isInView: true});
  assert.equal(regionAnchor([{left: 10, top: -500, right: 200, bottom: -10}], viewport)!.isInView, false, 'scrolled above the top');
  assert.equal(regionAnchor([], viewport), undefined, 'its elements are gone');
});

test("the field's mirror copies the styles that place a character, holds the text up to the index and marks it", () => {
  const window = new Window();
  const document = window.document as unknown as Document;
  const area = document.createElement('textarea');
  area.value = 'first line\nsecond line';
  const style = {...Object.fromEntries(MIRRORED.map(property => [property, `value-of-${property}`]))} as unknown as CSSStyleDeclaration;
  const {mirror, marker} = buildMirror(area, 11, style, document);
  assert.equal(mirror.style.fontFamily, 'value-of-fontFamily');
  assert.equal(mirror.style.whiteSpace, 'pre-wrap', 'a text area wraps');
  assert.equal(mirror.firstChild?.textContent, 'first line\n');
  assert.equal(marker.textContent, 'second line');
  const input = document.createElement('input');
  input.value = 'abc';
  const end = buildMirror(input, 3, style, document);
  assert.equal(end.mirror.style.whiteSpace, 'pre', 'a one-line field does not');
  assert.equal(end.marker.textContent, '.', 'something to measure at the very end');
  window.close();
});

test("a selection in a field is anchored at its characters: the copy's marker, moved onto the field, less its scroll, kept inside it (conformance, content 2)", () => {
  const window = new Window();
  const document = window.document as unknown as Document;
  const area = document.createElement('textarea');
  area.value = 'first line\nsecond line';
  document.body.append(area as unknown as Node);
  // Layout, which happy-dom does not do: the field at (100, 200), 300 × 80; the copy off screen; the marker 42 in and 18 down.
  const rect = (left: number, top: number, width: number, height: number) => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {}}) as DOMRect;
  const prototype = (window as unknown as {HTMLElement: {prototype: {getBoundingClientRect(): DOMRect}}}).HTMLElement.prototype;
  const original = prototype.getBoundingClientRect;
  prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this === (area as unknown as HTMLElement)) return rect(100, 200, 300, 80);
    if (this.tagName === 'SPAN') return rect(-99_999 + 42, 18, 30, 16);
    return rect(-99_999, 0, 300, 80);
  };
  area.style.lineHeight = '16px';
  try {
    assert.deepEqual(caretBox(area as unknown as HTMLTextAreaElement, 11, window as unknown as typeof globalThis.window), {left: 142, top: 218, right: 143, bottom: 234});
    // Scrolled 10 down inside the field: the characters moved up with its content.
    Object.defineProperty(area, 'scrollTop', {value: 10, configurable: true});
    assert.equal(caretBox(area as unknown as HTMLTextAreaElement, 11, window as unknown as typeof globalThis.window)!.top, 208);
    // Scrolled far down: the characters are above the field, so the anchor is kept at its top edge.
    Object.defineProperty(area, 'scrollTop', {value: 500, configurable: true});
    assert.equal(caretBox(area as unknown as HTMLTextAreaElement, 11, window as unknown as typeof globalThis.window)!.top, 200);
    assert.equal(document.querySelectorAll('[aria-hidden="true"]').length, 0, 'the copy is removed after measuring');
  } finally {
    prototype.getBoundingClientRect = original;
    window.close();
  }
});
