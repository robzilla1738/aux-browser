#!/usr/bin/env node
// Exercises the generated WebExtensions in a fresh headless Chrome for Testing.
// The Firefox copy simulates the import adaptation. Aux still needs a native check.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {repoRoot} from '../lib/repo-root.mjs';

const {chromium} = await import(process.env.AUX_QA_PLAYWRIGHT ?? 'playwright');
const generator = path.join(import.meta.dirname, 'extension-import-fixtures.py');
const run = execFileSync('python3', [generator, 'build'], {encoding: 'utf8'}).trim();
const work = mkdtempSync(path.join(run, 'check-'));
const directories = [];
for (const family of ['Chrome', 'Firefox', 'Safari']) {
  const safari = family === 'Safari';
  const dir = safari ? path.join(run, 'Safari-QA.app/Contents/PlugIns/Safari-QA.appex/Contents/Resources') : path.join(work, family);
  if (!safari) {
    const suffix = family === 'Chrome' ? '.zip' : '.xpi';
    execFileSync('python3', ['-m', 'zipfile', '-e', path.join(run, family + '-QA' + suffix), dir]);
  }
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.deepEqual(manifest.content_scripts.map(script => script.matches), [[`http://127.0.0.1/aux-extension-qa/${path.basename(run)}/`]]);
  if (family === 'Firefox') {
    assert.deepEqual(manifest.background.scripts, ['background.js']);
    manifest.background = {service_worker: 'background.js'};
    delete manifest.browser_specific_settings;
    writeFileSync(file, JSON.stringify(manifest));
    for (const script of ['background.js', 'client.js']) {
      const target = path.join(dir, script);
      writeFileSync(target, 'globalThis.browser ??= globalThis.chrome;\n' + readFileSync(target, 'utf8'));
    }
  }
  directories.push(dir);
}

const server = spawn('python3', [generator, 'serve', run], {stdio: ['ignore', 'pipe', 'inherit']});
let context;
try {
  const [url] = await once(createInterface({input: server.stdout}), 'line', {signal: AbortSignal.timeout(5000)});
  const origin = new URL(url).origin;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const extensions = directories.join(',');
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-extensions-except=' + extensions, '--load-extension=' + extensions,
    ],
  });
  context.setDefaultTimeout(10000);
  const unexpected = [];
  await context.route(/^https?:/, route => {
    const request = new URL(route.request().url());
    if (request.origin === origin) return route.continue();
    unexpected.push(request.origin);
    return route.abort();
  });

  const other = await context.request.get(url + 'another-page');
  assert.equal(other.status(), 404);
  const page = context.pages()[0];
  await page.goto(url);
  const cards = page.locator('main section');
  for (const count of [1, 2]) {
    if (count === 2) await page.reload();
    try {
      await page.waitForFunction(count => document.querySelectorAll('main section[data-state="Passed"][data-visits="' + count + '"]').length === 3, count);
    } catch (error) {
      throw new Error((await cards.allInnerTexts()).join('\n'), {cause: error});
    }
  }
  await page.screenshot({path: path.join(work, 'content.png')});
  const workers = context.serviceWorkers();
  assert.equal(workers.length, 3);
  const popup = await context.newPage();
  await popup.setViewportSize({width: 300, height: 128});
  for (const worker of workers) {
    const popupURL = await worker.evaluate(() => chrome.runtime.getURL(chrome.runtime.getManifest().action.default_popup));
    await popup.goto(popupURL);
    await popup.waitForSelector('section[data-state="Passed"][data-visits="2"]');
    const family = await popup.locator('section').getAttribute('id');
    await popup.screenshot({path: path.join(work, family + '-popup.png')});
    console.log(family + ': message, storage after reload and popup document passed');
  }
  assert.deepEqual(unexpected, []);
  console.log('Results in ' + path.relative(repoRoot, work));
} finally {
  server.kill();
  await context?.close();
}
