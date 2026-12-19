import assert from 'node:assert/strict';
import {test} from 'node:test';
import {indexOf} from '../search.ts';
import {GENERAL, ROWS} from './general.ts';
import {CHOICES, choiceOf, isPlain, MOST_PADDING, ROOM, STYLE_DEFAULTS, styleOf, swatchFill, withChoice, type ScreenshotStyle} from './screenshot-style.ts';

const choice = (key: string) => CHOICES.find(each => each.key === key)!;

test('a reply is read field by field, each held to its range, the rest the defaults', () => {
  assert.deepEqual(styleOf(undefined), STYLE_DEFAULTS);
  assert.deepEqual(styleOf({padding: 999, radius: -3, background: 'plaid', color: 'red', backdrop: 'storm', shadow: 'yes'}), {...STYLE_DEFAULTS, padding: MOST_PADDING});
  assert.deepEqual(styleOf({padding: 24.4, radius: 12, background: 'backdrop', color: '#12abef', backdrop: 'dusk', shadow: false}), {padding: 24, radius: 12, background: 'backdrop', color: '#12ABEF', backdrop: 'dusk', shadow: false});
});

test('the defaults are the picture as captured', () => {
  assert.ok(isPlain(STYLE_DEFAULTS));
  assert.equal(choiceOf(STYLE_DEFAULTS).key, 'plain');
});

test('a background chosen with no room gets the card’s room and corners', () => {
  for (const key of ['none', 'space', 'color', 'mist', 'sand']) {
    const style = withChoice(STYLE_DEFAULTS, choice(key));
    assert.equal(style.padding, ROOM.padding, key);
    assert.equal(style.radius, ROOM.radius, key);
    assert.equal(choiceOf(style).key, key);
  }
});

test('a background keeps the room, corners and shadow already chosen', () => {
  const roomy: ScreenshotStyle = {...STYLE_DEFAULTS, padding: 24, radius: 0, background: 'color', shadow: false};
  assert.deepEqual(withChoice(roomy, choice('dusk')), {...roomy, background: 'backdrop', backdrop: 'dusk'});
  // Rounded corners alone, see-through, is that style again, not a frame.
  const rounded: ScreenshotStyle = {...STYLE_DEFAULTS, radius: 12};
  assert.deepEqual(withChoice(rounded, choice('none')), rounded);
});

test('As captured takes the room and corners away and keeps the shadow choice', () => {
  const framed: ScreenshotStyle = {...STYLE_DEFAULTS, padding: 64, radius: 20, background: 'space', shadow: false};
  assert.deepEqual(withChoice(framed, choice('plain')), {...framed, padding: 0, radius: 0, background: 'none'});
});

test('each choice has a swatch: the backdrops their own light, Color the chosen color', () => {
  const style: ScreenshotStyle = {...STYLE_DEFAULTS, color: '#336699'};
  assert.equal(swatchFill(choice('color'), style), '#336699');
  assert.match(swatchFill(choice('sea'), style)!, /#0E3848/);
  assert.match(swatchFill(choice('space'), style)!, /var\(--aux-brand\)/);
  assert.equal(swatchFill(choice('plain'), style), undefined);
  assert.equal(swatchFill(choice('none'), style), undefined);
});

test('Screenshots is a General section the capture card can open by name, with its rows searchable', () => {
  const index = indexOf([GENERAL]);
  assert.ok(index.some(entry => entry.kind === 'section' && entry.title === 'Screenshots'));
  for (const row of [ROWS.screenshot, ROWS.screenshotStyle, ROWS.screenshotPadding, ROWS.screenshotRadius, ROWS.screenshotShadow])
    assert.ok(index.some(entry => entry.kind === 'field' && entry.section === 'Screenshots' && entry.title === row.title), row.title);
});
