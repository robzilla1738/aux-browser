import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {findChrome, launchChrome} from './headless-chrome.mjs';
import {coveredControls} from './hit-targets/probe.js';

const APP = path.resolve(import.meta.dirname, '..');

const to = (page, query) => `${page}?${new URLSearchParams(query)}`;
const app = (hash, state = 'as usual') => to('aux-app-preview.html', {hash, state});
const settings = (page, state = 'as usual') => to('aux-settings-preview.html', {page, state});
const setup = (pathname, state) => to('aux-setup-preview.html', {path: pathname, ...(state ? {state} : {})});
/** Each page in the states that put the most over it. */
const PAGES = [
  to('aux-newtab-preview.html', {mode: 'search'}), to('aux-newtab-preview.html', {mode: 'search', provider: 'other'}), to('aux-newtab-preview.html', {mode: 'search', banner: ''}), to('aux-newtab-preview.html', {mode: 'ask'}),
  app('#/u/4/tasks/'), app('#/u/4/tasks/c1'), app('#/u/4/tasks/c4'), app('#/u/4/tasks/new'), app('#/u/4/projects'), app('#/u/4/projects/atlas'), app('#/u/4/compare/cmp1'), app('#/u/4/tasks/?continue=1'),
  ...['general', 'appearance', 'shortcuts', 'privacy', 'plugins/skills', 'plugins/mcps', 'projects', 'account', 'agents', 'model', 'memories/files', 'routines', 'developers', 'archived-chats'].map(page => settings(page)),
  setup('/onboarding/glance'), to('aux-setup-preview.html', {path: '/onboarding/restore', state: 'restore: waiting', signedIn: ''}), setup('/onboarding/import-browser'), setup('/onboarding/make-it-yours'), setup('/onboarding/permissions'), setup('/onboarding/ai'), setup('/onboarding/bring-work'), setup('/onboarding/done'), setup('/auth/sign-in'),
  to('aux-chat-preview.html', {composer: '0', frame: 'panel'}), to('aux-chat-preview.html', {composer: '0', frame: 'page'}), to('aux-chat-preview.html', {composer: '0', frame: 'popup'}),
  'aux-tab-search-preview.html', to('aux-tab-search-preview.html', {mode: 'commands', scope: 'sessions'}),
];

const chrome = findChrome();

test('no layer lies over a control: every control in view takes a press at its centre', {skip: chrome ? false : 'no Chrome for Testing (set AUX_TEST_CHROME)', timeout: 280_000}, async t => {
  // A dependency cache of its own, as minipopup-window.test.mjs keeps.
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'aux-hit-targets-vite-'));
  let vite, browser, server;
  try {
    const [{createServer: createVite}, {default: tailwindcss}] = await Promise.all([import('vite'), import('@tailwindcss/vite')]);
    vite = await createVite({configFile: false, root: APP, appType: 'mpa', logLevel: 'error', cacheDir, plugins: [tailwindcss()], server: {middlewareMode: true, hmr: false, ws: false}});
    server = createServer(vite.middlewares);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await launchChrome(chrome, ['--window-size=1512,982'], 'aux-hit-targets-');
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
    const send = (method, params) => browser.send(method, params, sessionId);
    const read = async expression => (await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true})).result.value;
    const found = [];
    for (const page of PAGES) {
      t.signal.throwIfAborted();
      await send('Page.navigate', {url: `${origin}/${page}`});
      // Drawn: the page has controls and its layout has stopped changing.
      let last;
      for (let quiet = 0; quiet < 3; ) {
        t.signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 150));
        const now = await read(`document.readyState === 'complete' && document.querySelectorAll('button').length ? document.body.scrollHeight + ':' + document.querySelectorAll('*').length : ''`);
        quiet = now && now === last ? quiet + 1 : 0;
        last = now;
      }
      found.push(...(await read(`(${coveredControls})()`)).map(line => `${page}: ${line}`));
    }
    assert.deepEqual(found, []);
  } finally {
    browser?.close();
    server?.close();
    await vite?.close();
    rmSync(cacheDir, {recursive: true, force: true});
  }
});
