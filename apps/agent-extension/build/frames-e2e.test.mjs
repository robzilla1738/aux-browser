import assert from 'node:assert/strict';
import {mkdtempSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {inflateSync} from 'node:zlib';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {findChrome, launchChrome} from './headless-chrome.mjs';

const APP = path.resolve(import.meta.dirname, '..');

/** The extension: Aux's frame page built as iframe.html, the host fixture as its content script. */
async function buildExtension(folder) {
  const {build} = await import('vite');
  // The app's own build, every page: a frame page shares stylesheets with the others (tokens.css), linked in the order
  // the real build links them, which a build of the frame page alone does not reproduce.
  await build({configFile: path.join(APP, 'vite.config.ts'), root: APP, logLevel: 'silent', build: {outDir: folder, emptyOutDir: true}});
  renameSync(path.join(folder, 'aux-frame.html'), path.join(folder, 'iframe.html'));
  await build({configFile: false, root: APP, logLevel: 'silent', build: {outDir: folder, emptyOutDir: false, lib: {entry: path.join(import.meta.dirname, 'frames-e2e/host.ts'), formats: ['iife'], name: 'frames', fileName: () => 'host.js'}}});
  const manifest = {
    manifest_version: 3,
    name: 'Aux frames test',
    version: '1',
    content_scripts: [{matches: ['<all_urls>'], js: ['host.js'], run_at: 'document_idle'}],
    web_accessible_resources: [{resources: ['iframe.html'], matches: ['<all_urls>'], use_dynamic_url: true}],
  };
  writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest));
}

/** The colour of a one-pixel PNG (as Page.captureScreenshot gives it): its one row, after the filter byte. */
function pixelOf(base64) {
  const png = Buffer.from(base64, 'base64');
  const chunks = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const [, red, green, blue] = inflateSync(Buffer.concat(chunks));
  return `rgb(${red}, ${green}, ${blue})`;
}

/** Chrome for Testing with the frames' extension, in light or dark mode. */
const launch = (chrome, extension, scheme) => launchChrome(chrome, [`--blink-settings=preferredColorScheme=${scheme === 'dark' ? 0 : 1}`, `--host-resolver-rules=MAP ${PAGE_HOST} 127.0.0.1`,
  `--disable-extensions-except=${extension}`, `--load-extension=${extension}`], 'aux-frames-e2e-browser-');

const chrome = findChrome();
// A plain http page on a name other than localhost is not a secure context, as most pages a person selects on are
// not: crypto.randomUUID and other secure-only APIs are missing in a content script there.
const PAGE_HOST = 'frames.test';

// One build for both modes, before either: each case's timeout is for its browser alone. The build is the whole app's
// (its terminal reads the Ghostty build, ghostty/build.mjs, shared by every worktree and made once per pin).
const work = mkdtempSync(path.join(tmpdir(), 'aux-frames-e2e-')), extension = path.join(work, 'extension');
before(() => chrome && buildExtension(extension), {timeout: 600_000});
after(() => rmSync(work, {recursive: true, force: true}));

for (const scheme of ['light', 'dark'])
test(`in ${scheme} mode, the selection handle and translate pill each send READY, are shown, and are clear around their shapes`, {skip: chrome ? false : 'no Chrome for Testing (set AUX_TEST_CHROME)', timeout: 120_000}, async t => {
  const server = createServer((_request, response) => response.writeHead(200, {'content-type': 'text/html'}).end(`<!doctype html><title>start</title>${scheme === 'dark' ? '<meta name="color-scheme" content="dark">' : ''}<body style="margin:0;background:#f00"><p>A page.</p>`));
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await launch(chrome, extension, scheme);
    const {targetId} = await browser.send('Target.createTarget', {url: `http://${PAGE_HOST}:${server.address().port}/`});
    const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
    // Until every frame has reported, with no count of tries: the test's own timeout is the limit, and its signal ends this.
    let seen = {};
    while (!(seen['selection-handle'] && seen['translate-status'])) {
      t.signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 250));
      const {result} = await browser.send('Runtime.evaluate', {expression: 'document.title'}, sessionId);
      if (result.value?.startsWith('{')) seen = JSON.parse(result.value);
    }
    const isSecure = (await browser.send('Runtime.evaluate', {expression: 'isSecureContext'}, sessionId)).result.value;
    assert.deepEqual(
      {handle: seen['selection-handle'], pill: seen['translate-status'], synced: seen.SELECTION_HANDLE_SYNCED},
      {handle: 'visible', pill: 'visible', synced: true},
      `what the host saw: ${JSON.stringify(seen)}`,
    );
    assert.equal(isSecure, false, 'the page must be an insecure context');
    // Each frame's top-left corner, just inside it: the page's red shows through a clear frame.
    const corners = {};
    for (const [name, y] of [['handle', 1], ['pill', 301]]) {
      const {data} = await browser.send('Page.captureScreenshot', {format: 'png', clip: {x: 1, y, width: 1, height: 1, scale: 1}}, sessionId);
      corners[name] = pixelOf(data);
    }
    assert.deepEqual(corners, {handle: 'rgb(255, 0, 0)', pill: 'rgb(255, 0, 0)'}, 'every frame is clear around its shape');
    const {result: reached} = await browser.send('Runtime.evaluate', {expression: "JSON.stringify([...document.documentElement.children].filter(each => each.localName.startsWith('aux-')).map(each => each.shadowRoot))"}, sessionId);
    assert.deepEqual(JSON.parse(reached.value), [null, null]);
    await browser.send('DOM.enable', {}, sessionId);
    await browser.send('CSS.enable', {}, sessionId);
    const {root} = await browser.send('DOM.getDocument', {depth: -1, pierce: true}, sessionId);
    const iframes = [];
    (function find(node) {
      if (node.nodeName === 'IFRAME') iframes.push(node.nodeId);
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) find(child);
    })(root);
    const schemes = [];
    for (const nodeId of iframes) schemes.push((await browser.send('CSS.getComputedStyleForNode', {nodeId}, sessionId)).computedStyle.find(each => each.name === 'color-scheme').value);
    assert.deepEqual(schemes, ['light dark', 'light dark']);
    // The page posts into every frame what a host would say, and to itself what a frame would. Then the host syncs the
    // handle. Only the host's sync is answered: the frames act on their channel, never on a window message.
    await browser.send('Runtime.evaluate', {expression: "for (let at = 0; at < frames.length; at++) frames[at].postMessage({type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'bottom-right', requestKey: 'page'}, '*'); postMessage({type: 'FORGED', frameId: 'x'}, '*')"}, sessionId);
    await new Promise(resolve => setTimeout(resolve, 500));
    await browser.send('Runtime.evaluate', {expression: "document.documentElement.dataset.sync = '1'"}, sessionId);
    while (!seen.syncedFor?.includes('host')) {
      t.signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 250));
      seen = JSON.parse((await browser.send('Runtime.evaluate', {expression: 'document.title'}, sessionId)).result.value);
    }
    assert.deepEqual([seen.syncedFor.includes('page'), seen.FORGED], [false, undefined], JSON.stringify(seen));
    const {targetInfos} = await browser.send('Target.getTargets');
    const frames = targetInfos.filter(each => each.type === 'iframe' && each.url.startsWith('chrome-extension://'));
    assert.equal(frames.length, 2);
    for (const frame of frames) {
      const {sessionId: inside} = await browser.send('Target.attachToTarget', {targetId: frame.targetId, flatten: true});
      // A system preference can settle after the hidden frame loads. Change it while the frame is
      // visible and verify that its content follows both ways, leaving the transparent root alone.
      for (const override of [null, scheme === 'dark' ? 'light' : 'dark', scheme]) {
        const expected = override ?? scheme;
        if (override) {
          await browser.send('Runtime.evaluate', {
            expression: `window.schemeChanged = new Promise(resolve =>
              matchMedia('(prefers-color-scheme: dark)').addEventListener('change', resolve, {once: true}))`,
          }, inside);
          await browser.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: override}]}, inside);
        }
        const {result} = await browser.send('Runtime.evaluate', {
          expression: `Promise.resolve(window.schemeChanged).then(() => [
            matchMedia('(prefers-color-scheme: dark)').matches,
            getComputedStyle(document.documentElement).colorScheme,
            getComputedStyle(document.body).colorScheme,
          ])`,
          awaitPromise: true, returnByValue: true,
        }, inside);
        const route = frame.url.split('#')[1];
        assert.deepEqual(result.value, [expected === 'dark', 'light dark', expected], route);
        // The same frame can receive a native Space tint while the OS uses the opposite scheme.
        const {result: tint} = await browser.send('Runtime.evaluate', {
          expression: `(() => {
            const root = document.documentElement;
            const read = () => getComputedStyle(document.body).colorScheme;
            const values = [];
            for (const scheme of ['dark', 'light']) {
              root.classList.add(scheme);
              values.push(read());
              root.classList.remove(scheme);
            }
            return [...values, read(), getComputedStyle(root).colorScheme];
          })()`, returnByValue: true,
        }, inside);
        assert.deepEqual(tint.value, ['dark', 'light', expected, 'light dark'], route);
      }
    }
  } finally {
    browser?.close();
    server.close();
  }
});
