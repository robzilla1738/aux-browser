import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {findChrome, launchChrome} from './headless-chrome.mjs';

const APP = path.resolve(import.meta.dirname, '..');
const chrome = findChrome();
const skip = chrome ? false : 'no Chrome for Testing (set AUX_TEST_CHROME)';

/** A harness page (build/minipopup-window/<file>) served by Vite in a headless Chrome: run gets the CDP send and session. */
async function withHarness(file, run) {
  const page = `<!doctype html><title>start</title><body style="margin:0"><script type="module" src="/build/minipopup-window/${file}"></script>`;
  // A dependency cache of its own: the app's (node_modules/.vite) is rebuilt by any other Vite started on the app (another
  // test, screens.mjs, another session's run), and a page whose cache is swapped as it loads never runs its module. Its
  // entries are what the page loads, so the cache is whole before the first request and nothing is found later.
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'aux-menu-window-vite-'));
  let vite, browser, server;
  try {
    // No app config: the options page's styles need none of its plugins, and the diff highlighter's does not start in dev.
    const {createServer: createVite} = await import('vite');
    vite = await createVite({configFile: false, root: APP, appType: 'mpa', logLevel: 'error', cacheDir, optimizeDeps: {entries: [`build/minipopup-window/${file}`, 'aux-minipopup-options.html']}, server: {middlewareMode: true, hmr: false, ws: false}});
    server = createServer((request, response) => (request.url === '/harness' ? response.writeHead(200, {'content-type': 'text/html'}).end(page) : vite.middlewares(request, response)));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await launchChrome(chrome, [], 'aux-menu-window-');
    const {targetId} = await browser.send('Target.createTarget', {url: `http://127.0.0.1:${server.address().port}/harness`});
    const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
    await run((method, params) => browser.send(method, params, sessionId));
  } finally {
    browser?.close();
    server?.close();
    await vite?.close();
    rmSync(cacheDir, {recursive: true, force: true});
  }
}

/** Reads the page until `isDone` holds. No count of tries: the test's own timeout is the limit, and its signal ends this. */
async function until(signal, read, isDone) {
  for (;;) {
    signal.throwIfAborted();
    const value = await read();
    if (isDone(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test('the @ list opens in its menu window at its measured height, then with every row, the window as high as the list (c12)', {skip, timeout: 120_000}, t =>
  withHarness('harness.tsx', async send => {
    // The harness's title carries its measurements; done once all five rows are drawn and the window holds them.
    const title = async () => {
      const {result} = await send('Runtime.evaluate', {expression: 'document.title'});
      return result.value?.startsWith('{') ? JSON.parse(result.value) : {};
    };
    const seen = await until(t.signal, title, now => now.rows === 5 && now.height >= now.lastBottom);
    assert.ok(seen.openedHeight > 40 && seen.openedHeight < 120, `the window opens at the one-row list's measured height, not the most it may take, so the host puts it above the popup: ${JSON.stringify(seen)}`);
    assert.ok(seen.rowHeights.every(height => height <= 32), `each row is one line: ${JSON.stringify(seen)}`);
    assert.ok(seen.height < 240 && seen.height >= seen.lastBottom, `the window is as high as the list, every row inside it: ${JSON.stringify(seen)}`);
  }));

// Fourteen providers are more than the model menu's list holds: the last must be reachable by the wheel and by the
// keyboard, not only present in the tree.
test("with fourteen providers the model menu's list scrolls: the wheel and ↓ both bring the last into view (mini-popup.md 4.4)", {skip, timeout: 120_000}, t =>
  withHarness('model.tsx', async send => {
    const state = async () => JSON.parse((await send('Runtime.evaluate', {expression: "document.title === 'ready' ? JSON.stringify(menuState()) : 'null'"})).result.value);
    const seen = await until(t.signal, state, now => now?.rows.length === 14);
    assert.deepEqual([seen.rows.length, seen.rows.at(-1)], [14, 'p9'], JSON.stringify(seen));
    const isInView = now => now.last.top >= now.list.top - 1 && now.last.bottom <= now.list.bottom + 1;
    assert.equal(isInView(seen), false, `the last row starts below the window: ${JSON.stringify(seen)}`);
    // A real wheel over the list.
    const x = (seen.list.left + seen.list.right) / 2, y = (seen.list.top + seen.list.bottom) / 2;
    await send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
    await send('Input.dispatchMouseEvent', {type: 'mouseWheel', x, y, deltaX: 0, deltaY: 400});
    // The wheel scrolls the last row into view.
    await until(t.signal, state, isInView);
    // From the top again, ↓ thirteen times from the first row reaches the last row.
    await send('Runtime.evaluate', {expression: 'focusFirstRow()'});
    for (let presses = 0; presses < 13; presses++) await send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40});
    const stepped = await until(t.signal, state, now => now.focused === 'p9');
    assert.ok(isInView(stepped), `and scrolls it into view: ${JSON.stringify(stepped)}`);
  }));
