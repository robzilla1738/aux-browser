import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {cleanText, createDocs, ERRORS, mapDrawn, matchesOf, modelPieces, unescapePiece} from './docs.ts';

const shared = new Window();
const globals = globalThis as Record<string, unknown>;
const names = ['ClipboardEvent', 'MouseEvent', 'KeyboardEvent', 'InputEvent'] as const;
const saved = Object.fromEntries(names.map(name => [name, globals[name]]));
for (const name of names) globals[name] = shared[name];
after(() => {
  Object.assign(globals, saved);
  shared.close();
});

type Box = {left: number; top: number; right: number; bottom: number};
const rectOf = ({left, top, right, bottom}: Box) => ({left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON() {}}) as DOMRect;

// The document "the cat sat / the cat ran", as Docs writes its model (escapes and all) and draws it: the first
// line in two rectangles with a gap, the second in one.
const MODEL = ['DOCS_modelChunk = {"chunk":[{"ty":"is","s":"the cat sat\\n"}]};', 'DOCS_modelChunk = {"chunk":[{"ty":"is","s":"the cat ran\\n"}]};'];
const DRAWN = [
  [{label: 'the cat', x: 0, width: 70, box: {left: 0, top: 0, right: 70, bottom: 20}, font: '"Georgia" 12pt'}, {label: 'sat', x: 80, width: 30, box: {left: 80, top: 0, right: 110, bottom: 20}}],
  [{label: 'the cat ran', x: 0, width: 110, box: {left: 0, top: 30, right: 110, bottom: 50}}],
];

/** A stand-in Docs page: its scripts, its drawn text, the hidden text frame that answers a copy with `selected`. */
function docsPage(options: {selected: string; overlays?: Box[]; drawn?: typeof DRAWN; frame?: boolean; findBar?: boolean; cancelPaste?: boolean}) {
  const document = new Window().document;
  for (const text of MODEL) document.body.append(Object.assign(document.createElement('script'), {textContent: text}));
  const tiles = document.createElement('div');
  tiles.className = 'kix-canvas-tile-content';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  tiles.append(svg);
  document.body.append(tiles);
  for (const paragraph of options.drawn ?? DRAWN) {
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('role', 'paragraph');
    for (const drawn of paragraph) {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      Object.entries({'aria-label': drawn.label, x: String(drawn.x), width: String(drawn.width), ...('font' in drawn ? {'data-font-css': drawn.font} : {})}).forEach(([name, value]) => rect.setAttribute(name, value!));
      Object.assign(rect, {getBoundingClientRect: () => rectOf(drawn.box)});
      group.append(rect);
    }
    svg.append(group);
  }
  for (const overlay of options.overlays ?? [{left: 30, top: 30, right: 60, bottom: 50}]) {
    const element = document.createElement('div');
    element.className = 'kix-selection-overlay';
    Object.assign(element, {getBoundingClientRect: () => rectOf(overlay)});
    document.body.append(element);
  }
  const events: string[] = [];
  const editable = shared.document.createElement('div');
  editable.setAttribute('contenteditable', 'true');
  editable.addEventListener('copy', () => void (editable.textContent = options.selected));
  editable.addEventListener('paste', event => {
    events.push(`paste ${(event as unknown as ClipboardEvent).clipboardData?.getData('text/plain')}`);
    if (options.cancelPaste) event.preventDefault();
  });
  const frame = {contentDocument: {querySelector: (selector: string) => (selector === '[contenteditable="true"]' ? editable : null)}};
  for (const type of ['mousedown', 'mouseup', 'click'])
    document.addEventListener(type, event => {
      const mouse = event as unknown as MouseEvent;
      events.push(`${type} ${mouse.clientX},${mouse.clientY}${mouse.shiftKey ? ' shift' : ''}`);
    });
  document.addEventListener('keydown', event => {
    const key = event as unknown as KeyboardEvent;
    events.push(`key ${key.metaKey ? '⌘' : ''}${key.key}${key.key === 'Enter' ? ` ${(key.target as HTMLInputElement).value}` : ''}`);
    // Docs opens its find bar on ⌘F.
    if (key.key === 'f' && options.findBar !== false) document.body.append(Object.assign(document.createElement('input'), {name: 'findInput'}));
  });
  const fonts: string[] = [];
  const page = new Proxy(document, {
    get(target, property) {
      if (property === 'querySelector') return (selector: string) => (selector === '.docs-texteventtarget-iframe' ? (options.frame === false ? null : frame) : target.querySelector(selector));
      if (property === 'elementFromPoint') return () => null;
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as Document;
  const timers: {at: number; fire(): void}[] = [];
  let now = 0;
  const docs = createDocs({
    document: page,
    timer(fire, ms) {
      const entry = {at: now + ms, fire};
      timers.push(entry);
      return () => void timers.splice(timers.indexOf(entry), 1);
    },
    url: () => 'https://docs.google.com/document/d/abc/edit',
    // Ten pixels a character, whatever the font.
    measure: (text, font) => (fonts.push(font), text.length * 10),
    isMac: true,
  });
  /** Runs `work` while moving time on, letting each wait's continuation run. */
  async function run<T>(work: Promise<T>): Promise<T> {
    let isDone = false;
    void work.finally(() => (isDone = true));
    while (!isDone) {
      await new Promise(resolve => setImmediate(resolve));
      const due = timers.sort((a, b) => a.at - b.at).shift();
      if (due) {
        now = due.at;
        due.fire();
      }
    }
    return work;
  }
  return {docs, events, fonts, run};
}

test("Docs' model: the \"s\" values of every model script, unescaped as Docs writes them", () => {
  assert.equal(unescapePiece('a\\tb\\nc\\fd\\u00e9\\"e\\\\f\\/g'), 'a    b\ncdé"e\\f/g');
  assert.equal(modelPieces('x={"s":"one \\"two\\"","ty":"is"},{"s":"three"}'), 'one "two"three');
  assert.equal(cleanText('Hello\r\nwor​ld﻿'), 'Hello\nworld');
  assert.equal(cleanText(' ​ \n'), undefined);
  assert.deepEqual(matchesOf('aaaa', 'aa'), [0, 1, 2], 'overlapping matches count');
});

test('the drawn text is placed from a running cursor, skipping a space between rectangles that do not touch and a line end after a paragraph', () => {
  const rect = (label: string, x: number, width: number) => ({getAttribute: (name: string) => ({'aria-label': label, x: String(x), width: String(width)})[name] ?? null}) as unknown as Element;
  const map = mapDrawn('the cat sat\nthe cat ran\n', [[rect('the cat', 0, 70), rect('sat', 80, 30)], [rect('missing', 0, 1), rect('the cat ran', 0, 110)]]);
  assert.deepEqual(map.map(({label, start, end}) => [label, start, end]), [['the cat', 0, 7], ['sat', 8, 11], ['the cat ran', 12, 23]]);
});

test('a selection found once in the text has its positions and can be applied; one found twice can only be placed by the drawn text', () => {
  assert.deepEqual(docsPage({selected: 'sat'}).docs.read(), {text: 'sat', rects: [{left: 30, top: 30, right: 60, bottom: 50}], positions: {startIndex: 8, endIndex: 11}, canApply: true});
  assert.deepEqual(docsPage({selected: 'cat'}).docs.read()?.canApply, true);
  assert.equal(docsPage({selected: 'cat'}).docs.read()?.positions, undefined);
  // No drawn text and the text twice: the find bar would replace Docs' first match, so Apply is not offered.
  assert.equal(docsPage({selected: 'cat', drawn: []}).docs.read()?.canApply, false);
  assert.equal(docsPage({selected: 'sat', drawn: []}).docs.read()?.canApply, true);
  assert.equal(docsPage({selected: '  ', overlays: [{left: 0, top: 0, right: 10, bottom: 10}]}).docs.read(), undefined, 'blank is no selection');
  assert.equal(docsPage({selected: 'sat', overlays: []}).docs.read(), undefined, 'no box is no selection');
});

test('Apply by the drawn text: a click at the start character, a Shift click at the end, then the paste', async () => {
  const page = docsPage({selected: 'sat'});
  const read = page.docs.read()!;
  assert.deepEqual(await page.run(page.docs.replace(read, 'stood')), {success: true});
  // "sat" is the second rectangle, 80 from the left: its start at 80, its end 3 characters on, both at the middle.
  assert.deepEqual(page.events, ['mousedown 80,10', 'mouseup 80,10', 'click 80,10', 'mousedown 110,10 shift', 'mouseup 110,10 shift', 'click 110,10 shift', 'paste stood']);
  assert.deepEqual(page.fonts, ['11pt Arial', '11pt Arial'], 'no data-font-css: 11pt Arial');
});

test("Apply with the text twice: the match under the selection's boxes, measured in the rectangle's font", async () => {
  const page = docsPage({selected: 'the', overlays: [{left: 0, top: 0, right: 30, bottom: 20}]});
  const read = page.docs.read()!;
  assert.deepEqual(await page.run(page.docs.replace(read, 'a')), {success: true});
  assert.deepEqual(page.events.filter(event => event.startsWith('click')), ['click 0,10', 'click 30,10 shift'], 'the first line, not the second');
  assert.deepEqual(page.fonts, ['Georgia 12pt', 'Georgia 12pt'], 'quotes removed');
  const second = docsPage({selected: 'cat'});
  await second.run(second.docs.replace(second.docs.read()!, 'dog'));
  assert.deepEqual(second.events.filter(event => event.startsWith('click')), ['click 40,40', 'click 70,40 shift'], 'the second line');
});

test("Apply with no drawn text: Docs' find bar selects the text, found once", async () => {
  const page = docsPage({selected: 'sat', drawn: []});
  assert.deepEqual(await page.run(page.docs.replace(page.docs.read()!, 'stood')), {success: true});
  assert.deepEqual(page.events, ['key ⌘f', 'key Enter sat', 'key Escape', 'paste stood']);
});

test("Apply's three errors: Docs not ready, a selection it cannot find again, a paste Docs refused", async () => {
  const selection = {text: 'sat', rects: [{left: 30, top: 30, right: 60, bottom: 50}], canApply: true};
  const noFrame = docsPage({selected: 'sat', frame: false});
  assert.deepEqual(await noFrame.run(noFrame.docs.replace(selection, 'x')), {success: false, error: ERRORS.notReady});
  const lost = docsPage({selected: 'gone'});
  assert.deepEqual(await lost.run(lost.docs.replace({...selection, text: 'gone'}, 'x')), {success: false, error: ERRORS.relocate});
  const nothingUnder = docsPage({selected: 'cat'});
  assert.deepEqual(await nothingUnder.run(nothingUnder.docs.replace({...selection, text: 'cat', rects: [{left: 500, top: 500, right: 510, bottom: 510}]}, 'x')), {success: false, error: ERRORS.relocate});
  const refused = docsPage({selected: 'sat', cancelPaste: true});
  assert.deepEqual(await refused.run(refused.docs.replace(refused.docs.read()!, 'x')), {success: false, error: ERRORS.replace});
});
