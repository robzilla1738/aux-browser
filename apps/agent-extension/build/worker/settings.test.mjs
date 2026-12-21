import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS} from '../../../shared/browser-settings.ts';
import {workerSettings} from './settings.mjs';

test('the compiled worker gets exactly the access lists the agent settings catalog allows', async () => {
  assert.equal(workerSettings.load('other.ts'), null);
  let asset;
  const source = workerSettings.load.call({emitFile: file => { asset = file; }},
    fileURLToPath(new URL('../../src/worker/setting-access.ts', import.meta.url)));
  const url = 'data:application/json,' + encodeURIComponent(asset.source);
  const runtime = 'const chrome = {runtime: {getURL: () => ' + JSON.stringify(url) + '}};';
  const compiled = await import(`data:text/javascript,${encodeURIComponent(runtime + source)}`);
  assert.deepEqual(await compiled.settingAccess(), {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS});
});
