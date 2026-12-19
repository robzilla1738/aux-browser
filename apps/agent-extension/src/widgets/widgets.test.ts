import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseWidgetSpec,
  widgetField,
  widgetSpec,
  widgetUrl,
  WIDGET_APPEARANCE_CHOICES,
  WIDGET_APPEARANCE_COLORS,
  WIDGET_APPEARANCE_RANGES,
  type Widget,
  type WidgetDock,
} from '../../../shared/widgets.ts';
import {arrange, canvasBounds, dropSlot, freePosition, propose, type Rect} from './placement.ts';
import {importWidget, shareWidget, widgetLink} from './sharing.ts';
import {isLiveClock, visibleWidgets, reordered} from './surface.ts';

function make(id: string, dock: WidgetDock): Widget {
  return {
    id,
    revision: 2,
    updatedAt: 12345,
    title: 'Timeline',
    kind: 'trend',
    size: 'medium',
    position: {dock},
    pins: {home: true, mini: false},
    intervalMinutes: 5,
    source: {kind: 'json', url: 'https://example.org/private', auth: 'bearer', path: '/a.b/0'},
  };
}
const desktop = {
  width: 1200,
  height: 800,
  obstacles: [
    {left: 290, top: 260, width: 620, height: 210},
    {left: 0, top: 752, width: 1200, height: 48},
  ],
};
test('centers a dock as one group and respects pin order and different widths', () => {
  const cards = ['a', 'b', 'c'].map((id) => make(id, 'bottom'));
  cards[1]!.size = 'small';
  const [a, b, c] = [...arrange(cards, desktop).values()] as [Rect, Rect, Rect];
  assert.equal(a.top, b.top);
  assert.equal(b.top, c.top);
  assert.equal(a.left + a.width + 12, b.left);
  assert.equal(b.left + b.width + 12, c.left);
  assert.ok(Math.abs(a.left - (desktop.width - c.left - c.width)) <= 1);
  assert.ok(c.top + c.height <= 740);
});
test('bottom placement stays below expanded chat and above onboarding when Home scrolls', () => {
  const clock = make('clock', 'bottom');
  for (const chipTop of [270, 302]) {
    const chips = {left: 120, top: chipTop, width: 420, height: 32};
    const reminder = {left: 0, top: 494, width: 664, height: 100};
    const footer = {left: 0, top: 594, width: 664, height: 52};
    const canvas = canvasBounds(664, 580, [chips, reminder], footer);
    assert.deepEqual(arrange([clock], canvas).get('clock'), {left: 212, top: 346, width: 240, height: 136});
  }
});
test('never covers search, another card or the footer, even on a short phone window', () => {
  const widgets = (['left', 'right', 'bottom', 'free', 'top', 'below'] as const).map((d) => make(d, d));
  for (const canvas of [desktop, {width: 320, height: 340, obstacles: [{left: 5, top: 100, width: 310, height: 190}]}]) {
    const placed = arrange(widgets, canvas);
    assert.equal(placed.size, 5);
    const busy = [...canvas.obstacles];
    for (const r of placed.values()) {
      assert.ok(r.left >= 12 && r.left + r.width <= canvas.width - 12);
      for (const b of busy)
        assert.ok(r.left + r.width <= b.left || r.left >= b.left + b.width || r.top + r.height <= b.top || r.top >= b.top + b.height);
      busy.push(r);
    }
  }
});
test('keeps the saved size and relative position across resizes', () => {
  const rect = {left: 142, top: 68, width: 290, height: 173};
  const card = {...make('a', 'free'), position: freePosition(rect, desktop)};
  assert.deepEqual(arrange([card], desktop).get('a'), rect);
  const small = arrange([card], {...desktop, width: 800}).get('a')!;
  assert.ok(small.left < rect.left);
  assert.equal(small.width, rect.width);
  assert.deepEqual(arrange([card], desktop).get('a'), rect);
});
test('appearance is optional and validates colors, choices and finite dimensions at both boundaries', () => {
  const legacy = make('old', 'bottom');
  assert.ok(!('appearance' in widgetSpec(legacy)));
  const parse = (appearance: unknown) => parseWidgetSpec({...legacy, appearance}).appearance;
  for (const value of [null, 'auto', [], {hideTitle: 1}]) assert.throws(() => parse(value));
  assert.deepEqual(parse({hideTitle: false, secret: 'private'}), {hideTitle: false});
  for (const [key, choices] of Object.entries(WIDGET_APPEARANCE_CHOICES)) {
    for (const value of choices) assert.deepEqual(parse({[key]: value}), {[key]: value});
    assert.throws(() => parse({[key]: 'unknown'}));
  }
  for (const key of WIDGET_APPEARANCE_COLORS) {
    for (const value of ['#fff', '#gg0000', 'url(https://example.org)', 123456]) assert.throws(() => parse({[key]: value}));
  }
  for (const [key, [min, max]] of Object.entries(WIDGET_APPEARANCE_RANGES)) {
    for (const n of [min, min + 0.25, max]) assert.deepEqual(parse({[key]: n}), {[key]: n});
    for (const n of [min - 1, max + 1, String(min), null, NaN, Infinity, -Infinity]) assert.throws(() => parse({[key]: n}));
  }
});
test('shared JSON and links retain presentation but cannot reconnect or start work', () => {
  const spec: Widget = {
    ...make('private-widget', 'left'),
    kind: 'custom',
    font: 'serif',
    accent: '#00aaFF',
    density: 'compact',
    html: '<script>document.body.textContent = window.widgetData</script>',
    compactHtml: '<strong>Compact</strong>',
    appearance: {
      preset: 'glacier', fill: 'gradient', background: '#fffFFF', secondary: '#112233', foreground: '#445566',
      borderColor: '#778899', borderWidth: 1.5, radius: 0, angle: 135, opacity: 45, padding: 12, weight: 550,
      textScale: 120, align: 'end', shadow: 'lifted', hideTitle: true, clock: 'analog', chart: 'bars',
    },
    spaceId: 'private-space',
    order: {home: 12},
    summary: 'private summary',
    data: 'private sample',
    model: 'private model',
    instruction: 'private instruction',
    actions: [
      {kind: 'routine', target: 'private', label: 'start'},
      {kind: 'refresh', label: 'Update'},
    ],
  };
  const payload = shareWidget(spec);
  assert.ok(!payload.includes('private'));
  const local = importWidget(widgetLink(spec, 'chrome-extension://example/aux-settings.html'));
  assert.deepEqual(local, importWidget(payload));
  assert.equal(local.paused, true);
  assert.deepEqual(local.pins, {home: false, mini: false});
  for (const key of ['position', 'appearance', 'font', 'accent', 'density', 'html', 'compactHtml'] as const) {
    assert.deepEqual(local[key], spec[key]);
  }
  const invalid = {...spec, appearance: {background: 'var(--unsafe)'}};
  assert.throws(() => importWidget(JSON.stringify({format: 'aux.widget', version: 1, widget: invalid})), /hex color/);
  assert.deepEqual(local.actions, [spec.actions![1]]);
  assert.equal(importWidget(JSON.stringify({format: 'aux.widget', version: 1, widget: spec})).source.url, undefined);
  assert.throws(() => importWidget('{"format":"aux.widget","version":2}'));
});
test('rejects malformed layout and unsafe URLs, handles JSON Pointer and local services', () => {
  const w = make('id', 'free');
  assert.throws(() => parseWidgetSpec({...w, position: {dock: 'free', x: 1.5}}));
  assert.throws(() => parseWidgetSpec({...w, position: {dock: 'float'}}));
  assert.ok(!('id' in widgetSpec(w)));
  assert.equal(widgetField({'a.b': [0]}, w.source.path), 0);
  assert.equal(widgetField({}, 'toString'), undefined);
  assert.equal(widgetUrl('javascript:void(0)'), undefined);
  assert.equal(widgetUrl('https://name:pass@example.org'), undefined);
  assert.equal(widgetUrl('http://localhost:9090/api'), 'http://localhost:9090/api');
});
test('filters and orders pins per surface and Space without modifying the library', () => {
  const first = make('1', 'below'),
    second = make('2', 'below');
  const library = {enabled: true, widgets: [first, {...second, spaceId: 'a', order: {home: 1}}]};
  assert.deepEqual(visibleWidgets(library, 'mini'), []);
  assert.deepEqual(visibleWidgets(library, 'home', 'b'), [first]);
  const ordered = visibleWidgets(library, 'home', 'a');
  assert.equal(ordered[0]?.id, '2');
  assert.deepEqual(reordered(ordered, '2', '1'), ['1', '2']);
  assert.equal(library.widgets[0], first);
});

test('manual content can be included deliberately and never uses a cached service response', () => {
  const spec: Widget = {...make('private', 'top'), source: {kind: 'manual', data: {message: 'Welcome'}}, data: 'cached'};
  assert.equal(importWidget(shareWidget(spec)).source.data, undefined);
  assert.deepEqual(importWidget(shareWidget(spec, true)).source.data, spec.source.data);
  const link = widgetLink(spec, 'chrome-extension://example/aux-settings.html', true);
  assert.deepEqual(importWidget(link).source.data, spec.source.data);
  assert.equal(link.includes('cached'), false);
});

test('only local clock details replace the daemon timestamp and refresh button with Live', () => {
  const clock: Widget = {...make('clock', 'below'), kind: 'clock', source: {kind: 'clock'}, intervalMinutes: 0};
  assert.equal(isLiveClock(clock), true);
  assert.equal(isLiveClock({...clock, model: 'model'}), false);
  assert.equal(isLiveClock({...clock, schedule: 'FREQ=DAILY'}), false);
  assert.equal(isLiveClock({...clock, intervalMinutes: 60}), false);
  assert.equal(isLiveClock({...clock, source: {kind: 'json'}}), false);
});

test('a centered welcome notice lifts the bottom row together until dismissed', () => {
  const cards = [make('clock', 'bottom'), make('weather', 'bottom')];
  const notice = {left: 380, top: 644, width: 440, height: 104};
  for (const visible of [false, true, false]) {
    const obstacles = visible ? [...desktop.obstacles, notice] : desktop.obstacles;
    const row = arrange(cards, {...desktop, obstacles});
    const a = row.get('clock')!, b = row.get('weather')!;
    assert.equal(b.left - a.left - a.width, 12);
    assert.equal(a.left, desktop.width - b.left - b.width);
    assert.equal(a.top, b.top);
    assert.equal(a.top + a.height, (visible ? notice.top : 752) - 12);
  }
});

test('a wrapped bottom dock preserves order, custom sizes and centered rows', () => {
  const first = {...make('clock', 'bottom'), position: {dock: 'bottom' as const, height: 176, width: 262}};
  const cards = [first, make('weather', 'bottom')];
  const layout = arrange(cards, {width: 390, height: 710, obstacles: []});
  assert.deepEqual(layout.get('clock'), {left: 64, top: 374, width: 262, height: 176});
  assert.deepEqual(layout.get('weather'), {left: 75, top: 562, width: 240, height: 136});
});

test('dragging over search on a short Home shares the available bottom row before scrolling', () => {
  const crowded = canvasBounds(710, 640, [
    {left: 0, top: 0, width: 710, height: 52},
    {left: 64, top: 162, width: 582, height: 52},
    {left: 95, top: 238, width: 520, height: 32},
    {left: 35, top: 520, width: 640, height: 68},
  ], {left: 0, top: 588, width: 710, height: 52});
  for (const x of [0.35, 0.65]) {
    const cards = [{...make('clock', 'free'), position: {dock: 'free' as const, x, y: 0.25}}, make('weather', 'bottom')];
    const result = arrange(cards, crowded);
    const clock = result.get('clock')!, weather = result.get('weather')!;
    assert.equal(clock.top, weather.top);
    assert.equal(weather.left - clock.left, x < 0.5 ? 252 : -252);
    assert.equal(clock.top + clock.height, 508);
    assert.equal(arrange(cards, desktop).get('weather')!.left, 480);
  }
});

test('edge snaps on crowded Home share the remaining row and recover their dock on resize', () => {
  const narrow = canvasBounds(700, 650, [
    {left: 0, top: 0, width: 700, height: 300},
    {left: 24, top: 505, width: 652, height: 60},
  ], {left: 0, top: 590, width: 700, height: 60});
  for (const dock of ['left', 'right', 'top'] as const) {
    const cards = [make('moved', dock), make('existing', 'bottom')];
    const row = arrange(cards, narrow);
    const moved = row.get('moved')!, existing = row.get('existing')!;
    assert.equal(moved.top, existing.top);
    assert.equal(moved.top + moved.height, 493);
    assert.equal(Math.abs(moved.left - existing.left), 252);
    if (dock !== 'top') assert.equal(moved.left < existing.left, dock === 'left');
    const restored = arrange(cards, desktop).get('moved')!;
    assert.equal(dock === 'top' ? restored.top : restored.left, dock === 'right' ? desktop.width - 252 : 12);
  }
});

test('grip and face drags reorder within the starting layout, including across a row break', () => {
  const start = {left: 8, top: 22, width: 160, height: 136};
  const slots = new Map([['first', start], ['next', {...start, left: 180}], ['last', {...start, left: 94, top: 170}]]);
  assert.equal(dropSlot({...start, left: 23}, slots), 'first');
  assert.equal(dropSlot({...start, left: 94}, slots), 'next');
  assert.equal(dropSlot({...start, left: 94, top: 164}, slots), 'last');
  assert.equal(dropSlot({...start, top: 330}, slots), undefined);
});

test('dragging to a Home edge chooses a persistent dock, leaving corners and Option free', () => {
  const canvas = canvasBounds(1200, 800, [], {left: 0, top: 748, width: 1200, height: 52});
  const card = make('clock', 'below');
  const size = {width: 312, height: 166};
  const move = (left: number, top: number, snap = true) =>
    propose(card, {left, top, ...size}, canvas, [], false, snap).position;
  assert.deepEqual(move(446, 20), {dock: 'top', ...size});
  assert.deepEqual(move(446, 565), {dock: 'bottom', ...size});
  assert.deepEqual(move(17, 330), {dock: 'left', ...size});
  assert.deepEqual(move(874, 330), {dock: 'right', ...size});
  assert.equal(move(17, 15).dock, 'free');
  assert.equal(move(17, 330, false).dock, 'free');
});

test('free drag aligns with search edges, centre and neighbouring widgets, with precise Option movement', () => {
  const search = desktop.obstacles[0]!;
  const canvas = {...desktop, search};
  const card = make('free', 'free');
  const peer = {left: 320, top: 555, width: 244, height: 140};
  const move = (left: number, top: number, snap = true) => {
    const {position} = propose(card, {left, top, width: 240, height: 136}, canvas, [peer], false, snap);
    return arrange([{...card, position}], canvas).get(card.id)!;
  };
  assert.equal(move(296, 64).left, search.left);
  assert.equal(move(669, 64).left, search.left + search.width - 240);
  assert.equal(move(473, 64).left, 480);
  assert.equal(move(473, 64, false).left, 473);
  assert.deepEqual(move(580, 553), {left: 576, top: 555, width: 240, height: 136});
  assert.equal(move(201, 479).top, 482);
});

test('moving on a narrow Home preserves custom size and docked resizing stays docked', () => {
  const card = {...make('wide', 'bottom'), position: {dock: 'bottom' as const, width: 540, height: 192}};
  const narrow = {...desktop, width: 390};
  const rect = {left: 12, top: 20, width: 366, height: 192};
  const {position} = propose(card, rect, narrow, [], false, true);
  assert.deepEqual(position, {dock: 'top', width: 540, height: 192});
  assert.equal(arrange([{...card, position}], desktop).get(card.id)!.width, 540);
  const resized = propose(card, {...rect, width: 278}, narrow, [], true, true);
  assert.deepEqual(resized.position, {dock: 'bottom', width: 278, height: 192});
});
