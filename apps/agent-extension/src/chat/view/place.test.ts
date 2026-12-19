import assert from 'node:assert/strict';
import {test} from 'node:test';
import {placeOf, shiftFor} from './place.ts';

/** A list 400 high at 100 from the window's top, its rows laid out one after another in its content. */
function list(heights: number[]) {
  const view = {
    scrollTop: 0,
    heights,
    getBoundingClientRect: () => ({top: 100}),
    rows: heights.map((_, index) => ({
      isConnected: true,
      getBoundingClientRect() {
        const top = 100 + view.heights.slice(0, index).reduce((sum, height) => sum + height, 0) - view.scrollTop;
        return {top, bottom: top + view.heights[index]!};
      },
    })),
    querySelectorAll: () => view.rows,
  };
  return view;
}

test('a row above the reader that grows moves the list by as much; one below it moves nothing', () => {
  const view = list([200, 200, 200, 200]);
  view.scrollTop = 450;
  const place = placeOf(view);
  assert.equal(place?.row, view.rows[2], 'the first row in view');
  view.heights[0] = 260;
  assert.equal(shiftFor(view, place), 60);
  view.heights[0] = 200;
  view.heights[3] = 500;
  assert.equal(shiftFor(view, place), 0);
});

test("the list's own scroll, to a turn, a match or a linked message, is never taken back", () => {
  const view = list([200, 200, 200, 200]);
  view.scrollTop = 450;
  const place = placeOf(view);
  // Scrolled by the list before the scroll event noted a new place: the row moved in view, not in the content.
  view.scrollTop = 0;
  assert.equal(shiftFor(view, place), 0);
  view.rows[2]!.isConnected = false;
  assert.equal(shiftFor(view, place), 0, 'a row no longer drawn asks for nothing');
});
