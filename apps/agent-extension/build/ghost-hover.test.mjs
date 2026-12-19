// The composer in Chrome for Testing. Use real pointer events and compare a pixel
// inside the pill's padding: the text can have a different paint timeline.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {findChrome, launchChrome} from './headless-chrome.mjs';

const chrome = findChrome();
test('ghost buttons reverse smoothly and the access menu opens and closes around the same control', {skip: !chrome, timeout: 120_000}, async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'aux-ghost-hover-'));
  let vite, server, browser;
  t.after(async () => {
    browser?.close();
    server?.close();
    await vite?.close();
    rmSync(cacheDir, {recursive: true, force: true});
  });
  const [{createServer: createVite}, {default: tailwindcss}] = await Promise.all([import('vite'), import('@tailwindcss/vite')]);
  vite = await createVite({configFile: false, root: path.resolve(import.meta.dirname, '..'), logLevel: 'error', cacheDir,
    plugins: [tailwindcss()], server: {middlewareMode: true, hmr: false, ws: false}});
  server = createServer(vite.middlewares);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await launchChrome(chrome, ['--window-size=1200,820'], 'aux-ghost-hover-');
  const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
  const send = (method, params) => browser.send(method, params, sessionId);
  const read = async expression => {
    const {result, exceptionDetails} = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    assert.ok(!exceptionDetails, result.description);
    return result.value;
  };
  const until = async expression => {
    while (!await read(expression)) await wait(50, undefined, {signal: t.signal});
  };
  const move = point => send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
  const click = async point => {
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {type, ...point, button: 'left', clickCount: 1});
  };
  const pointOf = selector => read(`(() => {
    const box = document.querySelector('${selector}').getBoundingClientRect();
    return {x: Math.floor(box.left + box.width / 2), y: Math.floor(box.bottom - 3)};
  })()`);
  const pixel = async point => (await send('Page.captureScreenshot', {format: 'png', clip: {...point, width: 1, height: 1, scale: 1}})).data;
  const away = {x: 1, y: 1};
  const access = '.composer-trigger--access';
  const menu = '.kit-menu:popover-open [role=radio]';
  await send('Page.navigate', {url: `http://127.0.0.1:${server.address().port}/aux-chat-preview.html?frame=page&chat=2`});
  await until(`!!document.querySelector('${access}')`);
  await read(`document.querySelector('${access}').click()`);
  await until(`!!document.querySelector('${menu}')`);
  await read(`[...document.querySelectorAll('${menu}')].find(b => b.textContent.includes('Full access')).click()`);
  await read(`document.querySelector('.kit-menu:popover-open')?.hidePopover()`);
  await until(`document.querySelector('${access}[aria-expanded=false]')?.textContent.includes('Full access')`);
  await until(`!document.querySelector('${access}').nextElementSibling.childElementCount`);
  // Programmatic setup can restore keyboard focus to the access trigger.
  await click(away);
  await read('document.fonts.ready.then(() => true)');

  for (const [scheme, motion] of [['dark', 'no-preference'], ['light', 'reduce']]) {
    await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: motion}]});
    await read(`document.documentElement.dataset.auxScheme = '${scheme}'`);
    for (const selector of [access, '.composer-trigger--model', '.composer-row__lead']) {
      const button = `document.querySelector('${selector}')`;
      // CDP can acknowledge a move before Chrome has dispatched the new hover
      // style. Wait for that rendering opportunity, then for the final paint.
      // This still samples the first settled frame, without retrying a bad pixel.
      const settle = async (hovered = false) => {
        const state = await read(`(async () => {
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          await frame();
          const button = ${button};
          await Promise.all(button.getAnimations().map(a => a.finished));
          await frame();
          await frame();
          return {hovered: button.matches(':hover'), active: button.getAnimations().length};
        })()`);
        assert.deepEqual(state, {hovered, active: 0}, selector);
      };
      await settle();
      const point = await pointOf(selector);
      const rest = await pixel(point);
      const restingFill = await read(`getComputedStyle(${button}).backgroundColor`);
      await read(`window.transitions = []; ${button}.ontransitionrun = e => window.transitions.push(e.propertyName); true`);
      await move(point);
      // Interrupt in both directions. Compositing background-color separately
      // can flash an old fill on reversal even if the endpoints are correct.
      await move(away);
      await move(point);
      await settle(true);
      const lit = await pixel(point);
      const transitions = await read('window.transitions');
      if (motion === 'reduce') assert.deepEqual(transitions, []);
      else {
        assert.ok(!transitions.includes('background-color'), selector);
        assert.ok(transitions.includes('--aux-ghost-fill'), selector);
      }
      assert.notEqual(lit, rest, selector);
      assert.equal(await pixel(point), lit, selector);
      if (selector === access) {
        await click(point);
        await until(`!!document.querySelector('${menu}')`);
        // The original point is now covered by a live dismiss row. Wait for its
        // entrance, then check alignment and stable glass after leaving the row.
        const panel = `document.querySelector('.kit-menu:popover-open')`;
        await read(`Promise.all(${panel}.getAnimations().map(a => a.finished)).then(() => true)`);
        assert.ok(await read(`document.elementFromPoint(${point.x}, ${point.y}).closest('.kit-menu__toggle') !== null`));
        assert.equal(await read(`getComputedStyle(${panel}.querySelector('.kit-menu__toggle')).backgroundColor`), 'rgba(0, 0, 0, 0)');
        await move(await pointOf(menu));
        await settle();
        assert.equal(await read(`getComputedStyle(${button}).backgroundColor`), restingFill,
          'moving to an action must not relight the button underneath the glass');
        const glass = await pixel(point);
        assert.notEqual(glass, rest);
        assert.equal(await pixel(point), glass);
        await move(point);
        await click(point);
        await until(`${button}.getAttribute('aria-expanded') === 'false' && !${button}.nextElementSibling.childElementCount`);
        await read("window.dispatchEvent(new Event('blur'))");
        await settle(true);
        assert.equal(await pixel(point), rest, 'a stationary pointer must not re-light the control');
        await move(away);
        await settle();
        await move(point);
        await settle(true);
        assert.equal(await pixel(point), lit, 'hover returns on re-entry');

        // Light-dismiss runs beforetoggle before Chrome queues the closing
        // transitions. Keep every row until the last visible frame.
        await click(point);
        await until(`!!document.querySelector('${menu}')`);
        const height = await read(`(async () => {
          const panel = ${panel};
          await Promise.all(panel.getAnimations().map(a => a.finished));
          window.heights = [];
          const sample = () => {
            if (!panel.offsetHeight) return;
            heights.push(panel.offsetHeight);
            requestAnimationFrame(sample);
          };
          sample();
          return panel.offsetHeight;
        })()`);
        await move(away);
        await click(away);
        await until(`!${button}.nextElementSibling.childElementCount`);
        assert.deepEqual(await read('[...new Set(heights)]'), [height]);
      }
      await move(away);
      await settle();
      assert.equal(await pixel(point), rest, selector);
    }
  }
});
