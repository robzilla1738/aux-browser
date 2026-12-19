import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {pageSelection, screenAttachments, screenEvidence} from './screen-selection.ts';

const bounds = {x: -40, y: 80, width: 220, height: 64};
const page = {...bounds, x: 40, tabId: 7, url: 'https://example.com/', documentId: 'frozen', viewportWidth: 800, viewportHeight: 600};

test('preserve separate native crops, negative coordinates and local evidence in order', async () => {
  const files = await screenAttachments({id: 'selection', appName: 'Calendar', regions: [
    {...bounds, png: 'AAAA', text: 'Launch review 🎬'},
    {...bounds, accessibility: [{...bounds, role: 'AXCell', text: 'August'}]},
    {...bounds, png: 'BBBB', page},
  ]}, {scripting: {async executeScript(injection) {
    assert.deepEqual((injection as {target: unknown}).target, {tabId: 7, documentIds: ['frozen']});
    throw Error('The user navigated away');
  }}});
  assert.deepEqual(files.map(file => file.name), ['screen-1.png', 'screen-3.png', 'screen-selection.json']);
  assert.deepEqual(files.slice(0, 2).map(file => file.data), ['AAAA', 'BBBB']);
  const data = JSON.parse(Buffer.from(files.at(-1)!.data as string, 'base64').toString());
  assert.deepEqual(data.regions[0], {...bounds, image: 'screen-1.png', text: 'Launch review 🎬'});
  assert.equal(data.regions[1].accessibility[0].text, 'August');
  assert.equal(data.regions[1].image, undefined);
  assert.equal(data.regions[2].document, undefined);
});

test('pageSelection prunes outside-bounds nodes before checkVisibility/elementFromPoint and memoizes visibility per element', t => {
  const win = new Window({url: 'https://example.com/'});
  win.document.body.innerHTML = '<div id="out">Outside text</div><a id="in" href="https://example.com/ok" role="link">First<span></span>Second</a><p id="hid">Hidden inside</p>';
  const outEl = win.document.getElementById('out')!;
  const inEl = win.document.getElementById('in')!;
  const hidEl = win.document.getElementById('hid')!;
  let visibilityCalls = 0;
  let hitTestCalls = 0;
  const rect = (x: number, y: number, w: number, h: number) => ({
    x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h,
    toJSON: () => ({x, y, width: w, height: h}),
  });
  for (const el of [outEl, inEl, hidEl]) {
    Object.assign(el, {
      checkVisibility() {
        visibilityCalls++;
        return el !== hidEl;
      },
    });
  }
  const rectFor = (node: unknown) => {
    const parent = (node as {parentElement?: unknown}).parentElement;
    if (parent === outEl) return rect(500, 500, 80, 20);
    if (parent === hidEl) return rect(60, 100, 60, 16);
    return rect(50, 90, 60, 16);
  };
  win.document.createRange = (() => {
    let target: unknown;
    return {
      selectNodeContents(node: unknown) { target = node; },
      getClientRects() { return [rectFor(target)]; },
      getBoundingClientRect() { return rectFor(target); },
    };
  }) as never;
  win.document.elementFromPoint = (() => {
    hitTestCalls++;
    return inEl;
  }) as never;

  const saved: Record<string, PropertyDescriptor | undefined> = {};
  for (const key of ['location', 'innerWidth', 'innerHeight', 'document', 'NodeFilter', 'HTMLAnchorElement'] as const) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'innerWidth' ? 800 : key === 'innerHeight' ? 600 : (win as unknown as Record<string, unknown>)[key],
    });
  }
  t.after(() => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });

  const result = pageSelection(page);
  assert.ok(result);
  assert.deepEqual(result.items.map(i => ({text: i.text, tag: i.tag, role: i.role, href: i.href})), [
    {text: 'First', tag: 'a', role: 'link', href: 'https://example.com/ok'},
    {text: 'Second', tag: 'a', role: 'link', href: 'https://example.com/ok'},
  ]);
  // outEl skipped before checkVisibility; inEl's 2 text nodes share 1 memoized checkVisibility; hidEl checked once & skipped before elementFromPoint.
  assert.equal(visibilityCalls, 2);
  assert.equal(hitTestCalls, 2);
});

test('a single crop links its own evidence without hiding unrelated files', async () => {
  const [image, evidence] = await screenAttachments({id: 'rect', regions: [{...bounds, png: 'AAAA', text: 'One'}]});
  const other = {...evidence!, id: crypto.randomUUID()};
  assert.deepEqual(screenEvidence([image!, other, evidence!]), [evidence]);
  assert.deepEqual(screenEvidence([evidence!]), []);
});
