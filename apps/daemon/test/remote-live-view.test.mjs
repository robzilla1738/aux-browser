// A chat's live view for a phone (src/remote/live-view.ts): the agent's page as a small JPEG, taken only while asked and
// at most every interval, a repeated picture not sent again, and the Mac window or the page by what the chat is doing.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {capturePage, createBrowserViews, readLiveView, targetPage} = await import(new URL('../src/remote/live-view.ts', import.meta.url).href);

const page = (targetId = 't1', {ratio = 2, width = 1440, height = 900} = {}) => {
  const sent = [];
  return {targetId, closed: false, sent, url: () => 'https://example.com/a',
    read: async () => ratio,
    send: async (method, params) => {
      sent.push([method, params]);
      if (method === 'Page.getLayoutMetrics') return {cssVisualViewport: {pageX: 0, pageY: 300, clientWidth: width, clientHeight: height}};
      if (method === 'Page.captureScreenshot') return {data: Buffer.from('jpeg').toString('base64')};
      if (method === 'Target.getTargetInfo') return {targetInfo: {title: 'Example', url: 'https://example.com/a'}};
      throw new Error(method);
    }};
};

test('a capture is the visible area as a JPEG at most 1440 device pixels wide, at quality 80', async () => {
  const tab = page();
  const shot = await capturePage(tab);
  const [, params] = tab.sent.find(([method]) => method === 'Page.captureScreenshot');
  assert.deepEqual([params.format, params.quality], ['jpeg', 80]);
  assert.deepEqual(params.clip, {x: 0, y: 300, width: 1440, height: 900, scale: 0.5});
  assert.deepEqual({width: shot.width, height: shot.height, title: shot.title}, {width: 1440, height: 900, title: 'Example'});
});

test("an agent tab is pictured on its own session with Page commands alone, then let go", async () => {
  const sent = [];
  const cdp = {send: async (method, params, sessionId) => {
    sent.push([method, sessionId ?? null]);
    if (method === 'Target.attachToTarget') return {sessionId: 'S1'};
    if (method === 'Page.getLayoutMetrics') return {cssVisualViewport: {pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800},
      layoutViewport: {pageX: 0, pageY: 0, clientWidth: 2560, clientHeight: 1600}, cssLayoutViewport: {pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800}};
    if (method === 'Page.captureScreenshot') return {data: Buffer.from('jpeg').toString('base64')};
    if (method === 'Target.getTargetInfo') return {targetInfo: {title: 'Facebook', url: 'https://www.facebook.com/'}};
    return {};
  }};
  const shot = await capturePage(targetPage(cdp, 'T9', 'https://www.facebook.com/'));
  assert.deepEqual({width: shot.width, height: shot.height, title: shot.title}, {width: 1440, height: 900, title: 'Facebook'});
  assert.deepEqual(sent.map(([method]) => method), ['Target.attachToTarget', 'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Target.getTargetInfo', 'Target.detachFromTarget']);
  assert.ok(sent.slice(1, 4).every(([, session]) => session === 'S1'), 'page commands go on the tab\'s session');
  assert.ok(!sent.some(([method]) => method.startsWith('Runtime.')), 'nothing runs in the page');
});

test('pictures are taken only while asked, at most every interval, and one the phone has is not sent again', async () => {
  let clock = 1000, taken = 0, data = 'a';
  const views = createBrowserViews({intervalMs: 500, now: () => clock, capture: async () => (taken++, {data, width: 720, height: 450, title: 'T', url: 'u'})});
  const tab = page();
  const first = await views.read('1:s', tab, {since: 0, live: true});
  assert.equal(first.kind, 'browser');
  assert.ok(first.image.startsWith('data:image/jpeg;base64,'));
  assert.equal((await views.read('1:s', tab, {since: first.at, live: true})).image, undefined, 'too soon: the same picture, not resent');
  assert.equal(taken, 1);
  clock += 600;
  const same = await views.read('1:s', tab, {since: first.at, live: true});
  assert.equal(taken, 2);
  assert.equal(same.at, first.at, 'an unchanged page keeps its number');
  assert.equal(same.image, undefined);
  clock += 600;
  data = 'b';
  const moved = await views.read('1:s', tab, {since: first.at, live: true});
  assert.ok(moved.at > first.at && moved.image);
  clock += 600;
  const idle = await views.read('1:s', tab, {since: 0, live: false});
  assert.equal(taken, 3, 'a chat not running takes no picture');
  assert.equal(idle.live, false);
  assert.ok(idle.image, 'its last picture is still there');
  assert.equal(await views.read('2:other', null, {since: 0, live: true}), null, 'a chat with no page and no picture has no view');
});

test('a failed capture waits an interval before the next and never throws to the phone', async () => {
  let clock = 0, tries = 0;
  const views = createBrowserViews({intervalMs: 500, now: () => clock, capture: async () => { tries++; throw new Error('hidden tab'); }});
  const view = await views.read('1:s', page(), {since: 0, live: true});
  assert.equal(view.image, undefined);
  await views.read('1:s', page(), {since: 0, live: true});
  assert.equal(tries, 1);
});

test('opening a finished chat captures a still once for its current browser page', async () => {
  let clock = 0;
  const views = createBrowserViews({now: () => clock});
  const first = page('first'), second = page('second');
  const idle = await views.read('1:s', first, {live: false});
  assert.equal(idle.live, false);
  assert.ok(idle.image, 'a finished chat still has a picture when first opened');
  clock += 3000;
  assert.equal((await views.read('1:s', first, {since: idle.at, live: false})).image, undefined);
  assert.equal(first.sent.filter(([method]) => method === 'Page.captureScreenshot').length, 1);
  const changed = await views.read('1:s', second, {since: idle.at, live: false});
  assert.ok(changed.at > idle.at && changed.image);
});

test('the view is the Mac window while the phone drives it, else follows the tool the chat is using, else the Mac window Computer Use holds, else the page', async () => {
  const browser = {kind: 'browser', live: true, at: 2, title: 'T', url: 'u'};
  const window = live => ({app: 'Notes', title: 'n', bundleId: 'b', windowId: 4, live, needs: null, at: 1, image: 'data:image/png;base64,AA', width: 9, height: 9, corner: 3});
  const read = (prefer, mac, page, held = false) => readLiveView({prefer, mac: async () => mac, browser: async () => page, held: () => held});
  assert.equal((await read(undefined, window(true), browser)).kind, 'mac');
  assert.equal((await read(undefined, window(false), browser)).kind, 'browser');
  assert.equal((await read('browser', window(true), browser)).kind, 'browser');
  assert.equal((await read('mac', null, browser)).kind, 'browser');
  assert.deepEqual(await read(undefined, window(false), null), {kind: 'mac', app: 'Notes', title: 'n', live: false, needs: null, at: 1, controllable: false, controlled: false,
    image: 'data:image/png;base64,AA', width: 9, height: 9, corner: 3});
  const driven = {...window(true), controllable: true, controlled: true};
  assert.deepEqual([(await read('browser', driven, browser, true)).kind, (await read('browser', driven, browser, true)).controlled], ['mac', true]);
  let pictured = 0;
  await readLiveView({prefer: 'browser', mac: async () => (pictured++, window(true)), browser: async () => browser});
  assert.equal(pictured, 0, 'a browser view takes no picture of the Mac window while the phone isn\'t driving it');
  assert.equal(await read(undefined, null, null), null);
});
