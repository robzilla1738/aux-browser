#!/usr/bin/env node
// Builds the background worker and the content scripts, then checks them (check.mjs).
//
//   node build/worker/build.mjs [dist]
//
// Apart from the pages' build because their shape differs: the worker is one module file, and each content
// script is one classic script with no imports (a content script cannot import), so neither can share the
// pages' hashed chunks. Names are fixed, not hashed, because the manifest and chrome.scripting name them:
//   aux-worker/background.js   the service worker (manifest: background.service_worker, type module)
//   aux-content/core.js        every page, document idle (manifest: content_scripts)
//   aux-content/<feature>.js   injected by the worker on first use (chrome.scripting.executeScript)
//   aux-content/remix.js       Gmail and Slack while Remix is on (registered by the worker)
import {noticeInputs} from '../notices.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {checkWorkerDist, RECORD} from './check.mjs';
import {workerSettings} from './settings.mjs';
import {writeFileSync} from 'node:fs';
import {daemonOrigin} from '../../../../scripts/lib/aux-ports.mjs';

export const PLAYER_PAGE = 'aux-tab-preview-player.html';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dist = path.resolve(process.argv[2] ?? path.join(root, 'dist'));

export const ENTRIES = [
  {file: 'aux-worker/background.js', source: 'src/worker/background.ts', format: 'es'},
  {file: 'aux-content/core.js', source: 'src/content/core-entry.ts', format: 'iife'},
  {file: 'aux-content/context-target.js', source: 'src/studio/context-target.ts', format: 'iife'},
  {file: 'aux-content/zap.js', source: 'src/studio/zap.ts', format: 'iife'},
  {file: 'aux-content/picker.js', source: 'src/studio/picker-entry.ts', format: 'iife'},
  {file: 'aux-content/developer-pick.js', source: 'src/content/developer-pick.ts', format: 'iife'},
  {file: 'aux-content/studio-hide.js', source: 'src/studio/apply-hides.ts', format: 'iife'},
  {file: 'aux-content/studio.js', source: 'src/studio/apply.ts', format: 'iife'},
  {file: 'aux-content/zoom.js', source: 'src/content/zoom.ts', format: 'iife'},
  {file: 'aux-content/selection.js', source: 'src/content/selection.ts', format: 'iife'},
  {file: 'aux-content/translate.js', source: 'src/content/translate.ts', format: 'iife'},
  {file: 'aux-content/since-visit.js', source: 'src/content/since-visit.ts', format: 'iife'},
  {file: 'aux-content/neural-filter.js', source: 'src/content/neural-filter.ts', format: 'iife'},
  {file: 'aux-content/smart-paste.js', source: 'src/content/smart-paste.ts', format: 'iife'},
  {file: 'aux-content/audio-brain.js', source: 'src/content/audio-brain.ts', format: 'iife'},
  {file: 'aux-content/repro-recorder.js', source: 'src/content/repro-recorder.ts', format: 'iife'},
  {file: 'aux-content/teach.js', source: 'src/content/teach.ts', format: 'iife'},
  {file: 'aux-content/remix.js', source: 'src/content/remix.ts', format: 'iife'},
  {file: 'aux-worker/tab-preview-player.js', source: 'src/worker/player/main.ts', format: 'es'},
];

for (const {file, source, format} of ENTRIES) {
  await build({
    root,
    configFile: false,
    plugins: [noticeInputs(file), file === 'aux-worker/background.js' && workerSettings],
    logLevel: 'warn',
    define: {AUX_DAEMON_ORIGIN: JSON.stringify(daemonOrigin())},
    publicDir: false,
    build: {
      target: 'chrome158',
      outDir: dist,
      emptyOutDir: false,
      sourcemap: false,
      modulePreload: false,
      copyPublicDir: false,
      rollupOptions: {input: path.join(root, source), output: {format, entryFileNames: file, codeSplitting: false}},
    },
  });
}

// The tab preview player's page: a frame in the browser's tab-preview card, with nothing but the video.
// Named like the pages' own (aux-<name>.html) so it ships beside them; the native card opens it by address.
writeFileSync(
  path.join(dist, PLAYER_PAGE),
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <title>Browser tab preview</title>
    <style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}video,canvas{display:block;width:100%;height:100%;object-fit:cover}[data-fit=viewport] video,[data-fit=viewport] canvas{object-fit:contain}video[hidden]{position:absolute;inset:0;opacity:0}canvas[hidden]{display:none}</style>
    <script type="module" src="./aux-worker/tab-preview-player.js"></script>
  </head>
  <body></body>
</html>
`,
);

const record = checkWorkerDist(dist, root);
writeFileSync(path.join(dist, RECORD), `${JSON.stringify(record, null, 2)}\n`);
for (const [file, {bytes, budget}] of Object.entries(record.files)) console.log(`ok: ${file} ${bytes} bytes (budget ${budget})`);
console.log(`ok: every page is given ${record.everyPageBytes} bytes of script, against ${record.baseline.everyPageBytes} today`);
console.log(`ok: chrome APIs used: ${Object.keys(record.chromeApis).join(', ')}`);
