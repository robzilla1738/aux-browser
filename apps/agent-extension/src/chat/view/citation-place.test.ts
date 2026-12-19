import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cardPlace} from './citation-place.ts';

const view = {width: 400, height: 600};
const card = {width: 320, height: 120};

test('the citation card sits above its chip, left edges together', () => {
  assert.deepEqual(cardPlace({left: 20, top: 300, bottom: 320}, card, view), {left: 20, top: 174, side: 'above'});
});

test('a chip near the right edge keeps the whole card in the window', () => {
  assert.deepEqual(cardPlace({left: 300, top: 300, bottom: 320}, card, view), {left: 72, top: 174, side: 'above'});
});

test('with no room above, the card opens under the chip', () => {
  assert.deepEqual(cardPlace({left: 20, top: 40, bottom: 60}, card, view), {left: 20, top: 66, side: 'below'});
});

test('an open card keeps its side when its height changes', () => {
  assert.deepEqual(cardPlace({left: 20, top: 150, bottom: 170}, {width: 320, height: 60}, view, 'below'), {left: 20, top: 176, side: 'below'});
});

test('in RTL, the citation card aligns its right edge to the chip and clamps at the left edge', () => {
  assert.deepEqual(cardPlace({left: 340, right: 380, top: 300, bottom: 320}, card, view, undefined, 'rtl'), {left: 60, top: 174, side: 'above'});
  assert.deepEqual(cardPlace({left: 20, right: 60, top: 300, bottom: 320}, card, view, undefined, 'rtl'), {left: 8, top: 174, side: 'above'});
});
