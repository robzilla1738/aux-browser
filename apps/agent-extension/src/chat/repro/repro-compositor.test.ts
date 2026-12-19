import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {createServer} from 'vite';
import {
  appendReproStep,
  CLICK_RING_MS,
  formatReproStepsMarkdown,
  formatStepTime,
  KEY_HUD_MS,
  keysFromInputEvent,
  pickRecordingMimeType,
  renderCompositorOverlays,
  type CompletedReproClip,
} from './repro-compositor.ts';

test('keysFromInputEvent maps shortcuts to strictly one key per cap and redacts password input', () => {
  const mkKey = (key: string, mods: Partial<{metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; redacted: boolean}> = {}) => ({
    kind: 'key' as const,
    at: 1000,
    key,
    code: key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  });

  assert.deepEqual(keysFromInputEvent(mkKey('p', {metaKey: true, shiftKey: true})).map(k => k.glyph), ['⇧', '⌘', 'P']);
  assert.deepEqual(keysFromInputEvent(mkKey('Enter')).map(k => k.glyph), ['↩']);
  assert.deepEqual(keysFromInputEvent(mkKey(' ')).map(k => k.glyph), ['Space']);
  assert.deepEqual(keysFromInputEvent(mkKey('a')).map(k => k.glyph), ['a']);
  // Uppercase letter typed with Shift renders as single cap "A", not two caps
  assert.deepEqual(keysFromInputEvent(mkKey('A', {shiftKey: true})).map(k => k.glyph), ['A']);
  // Redacted password keystroke never reveals raw character
  assert.deepEqual(keysFromInputEvent(mkKey('•••', {redacted: true})).map(k => k.glyph), ['•••']);
});

test('appendReproStep builds numbered steps, coalesces rapid typing, redacts secrets, and formats Markdown', () => {
  let seq = 0;
  const id = () => `s${++seq}`;
  let steps = appendReproStep([], {kind: 'click', at: 1500, x: 0.25, y: 0.5, button: 0, target: 'button "Save"'}, 0, id);
  steps = appendReproStep(steps, {kind: 'key', at: 2000, key: 'h', code: 'KeyH', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false}, 0, id);
  steps = appendReproStep(steps, {kind: 'key', at: 2200, key: 'i', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false}, 0, id);
  steps = appendReproStep(steps, {kind: 'key', at: 3200, key: 's', code: 'KeyS', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false}, 0, id);
  steps = appendReproStep(steps, {kind: 'key', at: 4000, key: '•••', code: 'Redacted', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, redacted: true}, 0, id);
  steps = appendReproStep(steps, {kind: 'navigate', at: 5000, url: '/done', title: 'Done'}, 0, id);
  steps = appendReproStep(steps, {kind: 'navigate', at: 5100, url: '/done', title: 'Done'}, 0, id);

  assert.deepEqual(steps.map(s => [formatStepTime(s.offsetMs), s.kind, s.label]), [
    ['0:01', 'click', 'Click button "Save"'],
    ['0:02', 'type', 'Type "hi"'],
    ['0:03', 'key', 'Press ⌘ S'],
    ['0:04', 'type', 'Type in secure field'],
    ['0:05', 'navigate', 'Navigate to /done'],
  ]);

  const md = formatReproStepsMarkdown({pageTitle: 'Settings', pageUrl: 'https://aux.test/settings', durationMs: 8400, width: 1280, height: 720, filename: 'repro.webm'}, steps);
  assert.match(md, /## Bug Repro Clip/);
  assert.match(md, /1\. `0:01` Click button "Save"/);
  assert.match(md, /3\. `0:03` Press ⌘ S/);
  assert.match(md, /4\. `0:04` Type in secure field/);
  assert.ok(!md.includes('secret'), 'never leaks redacted input');
});

test('pickRecordingMimeType prefers MP4 when available and falls back to WebM cleanly', () => {
  assert.deepEqual(pickRecordingMimeType(m => m === 'video/mp4'), {mimeType: 'video/mp4', extension: 'mp4'});
  assert.deepEqual(pickRecordingMimeType(m => m === 'video/webm;codecs=vp9'), {mimeType: 'video/webm;codecs=vp9', extension: 'webm'});
  assert.deepEqual(pickRecordingMimeType(() => false), {mimeType: 'video/webm', extension: 'webm'});
});

test('renderCompositorOverlays draws click rings and individual monochrome keycaps while honoring expiration and reduced motion', () => {
  const ops: {op: string; args: unknown[]}[] = [];
  const fakeCtx = {
    save() { ops.push({op: 'save', args: []}); },
    restore() { ops.push({op: 'restore', args: []}); },
    beginPath() {},
    closePath() {},
    moveTo() {},
    arcTo() {},
    arc(x: number, y: number, r: number) { ops.push({op: 'arc', args: [x, y, r]}); },
    fill() { ops.push({op: 'fill', args: []}); },
    stroke() { ops.push({op: 'stroke', args: []}); },
    measureText(text: string) { return {width: text.length * 8}; },
    fillText(text: string, x: number, y: number) { ops.push({op: 'fillText', args: [text, x, y]}); },
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'center',
    textBaseline: 'middle',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
  } as unknown as CanvasRenderingContext2D;

  renderCompositorOverlays(fakeCtx, {
    width: 1280,
    height: 720,
    now: 1100,
    clicks: [
      {x: 0.5, y: 0.5, at: 1000, button: 0},
      {x: 0.1, y: 0.1, at: 1100 - CLICK_RING_MS - 50, button: 0},
    ],
    keyHud: [
      {keys: [{glyph: '⌘', name: 'Command'}, {glyph: 'K', name: 'K'}], at: 1050},
      {keys: [{glyph: 'X', name: 'X'}], at: 1100 - KEY_HUD_MS - 100},
    ],
    accentColor: '#0071e8',
    scheme: 'dark',
  });

  const texts = ops.filter(item => item.op === 'fillText').map(item => item.args[0]);
  assert.deepEqual(texts, ['⌘', 'K'], 'each key drawn in its own cap; expired keys omitted');
  const arcs = ops.filter(item => item.op === 'arc');
  assert.ok(arcs.length >= 3, 'active click ring draws wash, halo, stroke, and center dot');
  assert.ok(arcs.every(item => item.args[0] === 640 && item.args[1] === 360), 'expired click rings are skipped');
});

test('ReproRecordingBar, ReproSummaryCard, and PlusMenu Record clip render cleanly with zero permanent clutter', async () => {
  const browser = new Window({url: 'http://localhost/'});
  for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'getComputedStyle'] as const) {
    Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
  }
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

  const vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {ReproRecordingBar, ReproSummaryCard} = await vite.ssrLoadModule('/src/chat/repro/ReproRecorder.tsx');
  const {PlusMenu, preloadMenuBodies} = await vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx');
  await preloadMenuBodies();
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  after(async () => { await react.act(() => root.unmount()); await vite.close(); });

  // 1. PlusMenu exposes `Record clip` inside the existing + menu (no permanent button).
  let started = 0;
  await react.act(async () => {
    root.render(react.createElement(PlusMenu, {
      choices: {recordClip: () => { started++; }},
      isStreaming: false,
      onFiles() {},
      onFolder() {},
    }));
  });
  await react.act(async () => {
    browser.document.querySelector('.kit-menu')!.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as never);
  });
  const recordBtn = [...browser.document.querySelectorAll('.kit-menu__item')].find(el => el.textContent?.includes('Record clip')) as HTMLElement | undefined;
  assert.ok(recordBtn, 'Record clip option lives inside the existing + menu');
  await react.act(async () => recordBtn!.click());
  assert.equal(started, 1);

  // 2. ReproRecordingBar renders live timer, step count, single-key keycaps, and Stop/Cancel.
  let stopped = 0;
  await react.act(async () => {
    root.render(react.createElement(ReproRecordingBar, {
      pageTitle: 'Checkout — Example',
      startedAt: Date.now() - 4000,
      stepCount: 3,
      lastKeys: [{glyph: '⌘', name: 'Command'}, {glyph: 'K', name: 'K'}],
      onStop: () => { stopped++; },
      onCancel() {},
    }));
  });
  assert.match(browser.document.body.textContent ?? '', /Checkout — Example/);
  assert.deepEqual([...browser.document.querySelectorAll('.kit-keycap')].map(el => el.textContent), ['⌘', 'K']);
  await react.act(async () => {
    root.render(react.createElement(ReproRecordingBar, {
      pageTitle: 'Checkout — Example',
      startedAt: Date.now() - 4000,
      stepCount: 1,
      onStop: () => { stopped++; },
      onCancel() {},
    }));
  });
  const statsText = browser.document.querySelector('.repro-bar__stats')?.textContent ?? '';
  assert.match(statsText, /\b1 step\b/);
  assert.doesNotMatch(statsText, /\b1 steps\b/);
  const stopBtn = [...browser.document.querySelectorAll('button')].find(el => el.textContent?.includes('Stop'));
  assert.ok(stopBtn);
  await react.act(async () => stopBtn!.click());
  assert.equal(stopped, 1);

  // 3. ReproSummaryCard renders thumbnail, steps with single-key keycaps, and Save/Copy/Dismiss.
  let dismissed = 0;
  const clip: CompletedReproClip = {
    file: new File([new Uint8Array([1, 2, 3])], 'repro.webm', {type: 'video/webm'}),
    summaryFile: new File(['# steps'], 'repro-steps.md', {type: 'text/markdown'}),
    filename: 'repro.webm',
    mimeType: 'video/webm',
    durationMs: 7000,
    width: 1280,
    height: 720,
    thumbnailDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    steps: [
      {id: '1', offsetMs: 1000, kind: 'click', label: 'Click button "Checkout"'},
      {id: '2', offsetMs: 3000, kind: 'key', label: 'Press ⌘ Enter', keys: [{glyph: '⌘', name: 'Command'}, {glyph: '↩', name: 'Return'}]},
    ],
    summaryMarkdown: '## Bug Repro Clip\n1. `0:01` Click button "Checkout"\n',
    pageTitle: 'Checkout — Example',
    pageUrl: 'https://example.com/checkout',
  };
  await react.act(async () => {
    root.render(react.createElement(ReproSummaryCard, {clip, onDismiss: () => { dismissed++; }}));
  });
  assert.equal(browser.document.querySelectorAll('.repro-card__step').length, 2);
  assert.deepEqual([...browser.document.querySelectorAll('.repro-card .kit-keycap')].map(el => el.textContent), ['⌘', '↩']);
  assert.ok([...browser.document.querySelectorAll('button')].some(el => el.textContent?.includes('Save')));
  assert.ok([...browser.document.querySelectorAll('button')].some(el => el.textContent?.includes('Copy steps')));
  const dismissBtn = browser.document.querySelector('[aria-label="Dismiss summary"]') as unknown as {click(): void} | null;
  assert.ok(dismissBtn);
  await react.act(async () => dismissBtn!.click());
  assert.equal(dismissed, 1);
});
