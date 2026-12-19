import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS} from '../../../shared/browser-settings.ts';
import {workerSettings} from './settings.mjs';

test('the compiled worker gets exactly the access lists the agent settings catalog allows', async () => {
  assert.equal(workerSettings.load('other.ts'), null);
  const source = workerSettings.load(fileURLToPath(new URL('../../../shared/browser-settings.ts', import.meta.url)));
  const compiled = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  assert.deepEqual({...compiled}, {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS});
});
