// Where a kit menu opens (src/kit/kit.css, "Menu"), with real anchor positioning in a headless Chrome for Testing at
// 1024 × 768. It fails when a menu runs past the window: on candidate 703 the ⋯ menu of the Chats page's top row ran under
// the window's bottom edge, with Archive and Delete out of reach, as neither side of its row held it whole.
// It needs Chrome for Testing: AUX_TEST_CHROME, or Playwright's newest.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {findChrome, launchChrome} from './headless-chrome.mjs';

const SOURCE = path.resolve(import.meta.dirname, '../src');
const WIDTH = 1024, HEIGHT = 768, ROW = 32;
const chrome = findChrome();

/** A trigger 28 high whose top is at `top`, `left` or `right` from the window's side, and its menu (`kind` its variant) of `rows` rows. */
const CASES = {
  roomBelow: {top: 80, left: 24, rows: 12},
  roomAboveOnly: {top: 660, left: 24, rows: 4},
  neitherMoreBelow: {top: 330, left: 24, rows: 14},
  neitherMoreAbove: {top: 450, left: 24, rows: 14},
  neitherAtTheEnd: {top: 330, right: 24, rows: 14, kind: 'end'},
  // At the window's right edge: no room to the right of the trigger as well.
  neitherAtTheRightEdge: {top: 330, right: 4, rows: 14},
  besideInTheCorner: {top: 600, right: 24, rows: 8, kind: 'side'},
};

const page = () => {
  const styles = ['kit/menu-surface.css', 'kit/kit.css', 'settings/settings.css'].map(file => readFileSync(path.join(SOURCE, file), 'utf8')).join('\n');
  const cases = Object.entries(CASES).map(([name, {top, left, right, rows, kind}]) => `
    <button style="position: absolute; top: ${top}px; ${left === undefined ? `right: ${right}px` : `left: ${left}px`}; height: 28px; anchor-name: --${name}" popovertarget="${name}">⋯</button>
    <div id="${name}" popover="auto" class="kit-menu${kind ? ` kit-menu--${kind}` : ''}" style="position-anchor: --${name}">
      ${Array.from({length: rows}, (_, row) => `<button class="kit-menu__item" style="height: ${ROW}px">Row ${row + 1}</button>`).join('')}
    </div>`).join('');
  return `<!doctype html><style>${styles}</style><style>* { transition: none !important; }</style><body style="margin: 0">${cases}</body>`;
};

/** Opens each menu by itself and reads where it and its trigger are, and how far it scrolls. */
function measure(names) {
  return names.map(name => {
    const menu = document.getElementById(name), trigger = document.querySelector(`[popovertarget="${name}"]`);
    menu.showPopover();
    const box = menu.getBoundingClientRect(), anchor = trigger.getBoundingClientRect();
    const seen = {name, top: box.top, bottom: box.bottom, left: box.left, right: box.right, anchorTop: anchor.top, anchorBottom: anchor.bottom,
      anchorLeft: anchor.left, anchorRight: anchor.right, scrolls: menu.scrollHeight > menu.clientHeight + 1};
    menu.scrollTop = menu.scrollHeight;
    const last = menu.lastElementChild.getBoundingClientRect();
    seen.lastInView = last.top >= box.top - 1 && last.bottom <= box.bottom + 1 && last.bottom <= innerHeight;
    menu.hidePopover();
    return seen;
  });
}

test('a menu opens under its trigger, above it when only there it fits, and else fills the roomier side and scrolls, always inside the window', {skip: chrome ? false : 'no Chrome for Testing (set AUX_TEST_CHROME)', timeout: 60_000}, async () => {
  const browser = await launchChrome(chrome, [`--window-size=${WIDTH},${HEIGHT}`], 'aux-menu-position-');
  try {
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
    const send = (method, params) => browser.send(method, params, sessionId);
    await send('Emulation.setDeviceMetricsOverride', {width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false});
    await send('Page.navigate', {url: `data:text/html;base64,${Buffer.from(page()).toString('base64')}`});
    let seen;
    for (let tries = 0; !seen; tries++) {
      const {result} = await send('Runtime.evaluate', {expression: `document.readyState === 'complete' ? (${measure})(${JSON.stringify(Object.keys(CASES))}) : null`, returnByValue: true});
      seen = result.value ?? undefined;
      if (!seen) await new Promise(resolve => setTimeout(resolve, 50));
    }
    const by = Object.fromEntries(seen.map(each => [each.name, each]));
    for (const each of seen) {
      assert.ok(each.top >= 0 && each.bottom <= HEIGHT && each.left >= 0 && each.right <= WIDTH, `${each.name} is inside the window: ${JSON.stringify(each)}`);
      assert.ok(each.lastInView, `${each.name}'s last row can be reached: ${JSON.stringify(each)}`);
    }
    const {roomBelow, roomAboveOnly, neitherMoreBelow, neitherMoreAbove, neitherAtTheEnd, neitherAtTheRightEdge, besideInTheCorner} = by;
    assert.deepEqual([roomBelow.top - roomBelow.anchorBottom, roomBelow.scrolls], [4, false], 'whole, 4 under its trigger');
    assert.deepEqual([roomAboveOnly.anchorTop - roomAboveOnly.bottom, roomAboveOnly.scrolls], [4, false], 'whole, 4 above its trigger');
    assert.deepEqual([neitherMoreBelow.top - neitherMoreBelow.anchorBottom, HEIGHT - neitherMoreBelow.bottom, neitherMoreBelow.left, neitherMoreBelow.scrolls], [4, 8, 8, true], 'under its trigger to 8 from the bottom, 8 from the side, scrolling');
    assert.deepEqual([neitherMoreAbove.top, neitherMoreAbove.anchorTop - neitherMoreAbove.bottom, neitherMoreAbove.scrolls], [8, 4, true], 'above its trigger from 8 under the top, scrolling');
    for (const each of [neitherAtTheEnd, neitherAtTheRightEdge])
      assert.deepEqual([WIDTH - each.right, each.top, each.scrolls], [8, neitherMoreBelow.top, true], `${each.name}: 8 from the window's right side, scrolling`);
    assert.deepEqual([besideInTheCorner.anchorLeft - besideInTheCorner.right, besideInTheCorner.scrolls], [8, false], 'beside the trigger on its left, whole');
  } finally {
    browser.close();
  }
});
