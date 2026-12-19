import assert from 'node:assert/strict';
import {test} from 'node:test';
import {headingToFlyout, menuOrigin, menuPosition, wrappedMenuPosition} from './menu-position.ts';

test('diagonal travel into either side of a flyout keeps the current selection, turning away releases it', () => {
  const bounds = {left: 300, right: 500, top: 80, bottom: 280};
  const pointer = {clientX: 220, clientY: 180, movementX: 10, movementY: 7};
  assert.ok(headingToFlyout(pointer, bounds));
  assert.ok(headingToFlyout({...pointer, clientX: 580, movementX: -10}, bounds));
  assert.ok(!headingToFlyout({...pointer, movementX: -10}, bounds));
  assert.ok(!headingToFlyout({...pointer, movementX: 0}, bounds));
  assert.ok(!headingToFlyout({...pointer, movementY: 20}, bounds));
});

test('opening motion stays centered on the trigger after fitting and flipping', () => {
  const anchor = {left: 310, right: 338, top: 460, bottom: 488, width: 28, height: 28};
  for (const placement of ['below', 'side', 'above-start'] as const) {
    const {left, top} = menuPosition(anchor, {width: 250, height: 200}, {width: 350, height: 500}, placement);
    assert.equal(menuOrigin(anchor, left, top), `${324 - left}px ${474 - top}px`);
  }
});

test('recent chats and composer menus stay on screen at panel edges and zoomed sizes', () => {
  for (const viewport of [{width: 320, height: 480}, {width: 195, height: 300}, {width: 1200, height: 800}]) {
    for (const placement of ['above', 'above-start', 'below', 'below-end', 'side'] as const) {
      for (const anchor of [
        {left: 4, right: 64, top: 4, bottom: 28},
        {left: viewport.width - 80, right: viewport.width - 4, top: viewport.height - 32, bottom: viewport.height - 8},
      ]) {
        const position = menuPosition(anchor, {width: 280, height: 420}, viewport, placement);
        assert.ok(position.left >= 8 && position.top >= 8);
        assert.ok(position.left + position.width <= viewport.width - 8);
        assert.ok(position.top + Math.min(420, position.maxHeight) <= viewport.height - 8);
      }
    }
  }
});

test('provider menus flip left and composer menus flip below when that side fits', () => {
  assert.equal(menuPosition({left: 500, right: 690, top: 100, bottom: 130}, {width: 240, height: 300}, {width: 700, height: 600}, 'side').left, 252);
  assert.equal(menuPosition({left: 100, right: 260, top: 20, bottom: 44}, {width: 192, height: 200}, {width: 700, height: 600}, 'above').top, 48);
  assert.equal(menuPosition({left: 1180, right: 1212, top: 6, bottom: 38}, {width: 300, height: 200}, {width: 1260, height: 800}, 'below-end').left, 912);
});

test('a card over a control at the start of a row opens above it, left edges together, and below when only there it fits', () => {
  assert.deepEqual(menuPosition({left: 120, right: 144, top: 400, bottom: 424}, {width: 300, height: 160}, {width: 900, height: 700}, 'above-start'), {left: 120, top: 236, width: 300, maxHeight: 684});
  assert.equal(menuPosition({left: 120, right: 144, top: 40, bottom: 64}, {width: 300, height: 160}, {width: 900, height: 700}, 'above-start').top, 68);
  assert.equal(menuPosition({left: 120, right: 144, top: 400, bottom: 424}, {width: 300, height: 160}, {width: 360, height: 700}, 'above-start').left, 52);
});

test('in RTL, menus mirror inline alignment and side-flip direction while staying inside the viewport', () => {
  // below & above-start align their right edge with anchor.right (inline-start in RTL).
  assert.equal(menuPosition({left: 500, right: 560, top: 40, bottom: 64}, {width: 200, height: 160}, {width: 900, height: 700}, 'below', 'rtl').left, 360);
  assert.equal(menuPosition({left: 500, right: 560, top: 400, bottom: 424}, {width: 200, height: 160}, {width: 900, height: 700}, 'above-start', 'rtl').left, 360);
  // below-end & above align their left edge with anchor.left (inline-end in RTL).
  assert.equal(menuPosition({left: 100, right: 160, top: 40, bottom: 64}, {width: 200, height: 160}, {width: 900, height: 700}, 'below-end', 'rtl').left, 100);
  assert.equal(menuPosition({left: 100, right: 160, top: 400, bottom: 424}, {width: 200, height: 160}, {width: 900, height: 700}, 'above', 'rtl').left, 100);
  // side opens to the left of the anchor in RTL, flipping right when there is no room on the left.
  assert.equal(menuPosition({left: 500, right: 690, top: 100, bottom: 130}, {width: 240, height: 300}, {width: 900, height: 600}, 'side', 'rtl').left, 252);
  assert.equal(menuPosition({left: 40, right: 200, top: 100, bottom: 130}, {width: 240, height: 300}, {width: 900, height: 600}, 'side', 'rtl').left, 208);
  // Every RTL placement stays clamped on screen at panel edges.
  for (const viewport of [{width: 320, height: 480}, {width: 195, height: 300}, {width: 1200, height: 800}]) {
    for (const placement of ['above', 'above-start', 'below', 'below-end', 'side'] as const) {
      for (const anchor of [
        {left: 4, right: 64, top: 4, bottom: 28},
        {left: viewport.width - 80, right: viewport.width - 4, top: viewport.height - 32, bottom: viewport.height - 8},
      ]) {
        const position = menuPosition(anchor, {width: 280, height: 420}, viewport, placement, 'rtl');
        assert.ok(position.left >= 8 && position.top >= 8);
        assert.ok(position.left + position.width <= viewport.width - 8);
        assert.ok(position.top + Math.min(420, position.maxHeight) <= viewport.height - 8);
      }
    }
  }
});

test('an oversized menu scrolls on the roomier side with the trigger still available', () => {
  const viewport = {width: 195, height: 172};
  const size = {width: 224, height: 320};
  for (const placement of ['below', 'below-end', 'above', 'above-start'] as const) {
    const fromHeader = menuPosition({left: 92, right: 124, top: 6, bottom: 38}, size, viewport, placement);
    assert.deepEqual(fromHeader, {left: 8, top: 42, width: 179, maxHeight: 122});
    const fromFooter = menuPosition({left: 92, right: 124, top: 120, bottom: 152}, size, viewport, placement);
    assert.deepEqual(fromFooter, {left: 8, top: 8, width: 179, maxHeight: 108});
  }
});

test('wrapped menus keep the trigger in the same row as they grow, flip or scroll', () => {
  for (const width of [176, 352, 820]) {
    for (const x of [20, width/2, width - 20]) for (const y of [30, 266, 482]) {
      for (const height of [96, 640]) {
        const rect = wrappedMenuPosition({left: x - 12, top: y - 12, width: 24, height: 24},
          {width: 276, height}, {width, height: 520});
        assert.equal(rect.iconX + rect.left, x);
        assert.equal(rect.top + (rect.above ? Math.min(rect.maxHeight, height) - 20 : 20), y);
        assert.ok(rect.left >= 8 && rect.left + rect.width <= width - 8);
        assert.ok(rect.top >= 8 && rect.top + Math.min(height, rect.maxHeight) <= 512);
      }
    }
  }
});

test('a text trigger fits entirely on the dismiss row at either end of the composer', () => {
  for (const left of [16, 446]) {
    const trigger = {left, top: 40, width: 190, height: 28};
    const panel = wrappedMenuPosition(trigger, {width: 260, height: 400}, {width: 652, height: 500});
    assert.equal(panel.iconX + panel.left, trigger.left + trigger.width / 2);
    assert.ok(panel.left + 4 <= left && panel.left + panel.width - 4 >= left + trigger.width);
  }
});
