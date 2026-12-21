// Compile the same access lists for Aux.browserSetting without loading the
// settings catalogue every time the worker wakes. The file ships privately
// inside the extension. A failed read rejects the command and can be retried.
import {fileURLToPath} from 'node:url';
import {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS} from '../../../shared/browser-settings.ts';

const access = fileURLToPath(new URL('../../src/worker/setting-access.ts', import.meta.url));
const fileName = 'aux-worker/setting-access.json';

export const workerSettings = {
  name: 'aux-worker-settings',
  enforce: 'pre',
  load(id) {
    if (id !== access) return null;
    const source = JSON.stringify([[...BROWSER_METHODS], [...BROWSER_STORAGE_KEYS], [...PAGE_STORAGE_KEYS]]);
    this.emitFile({type: 'asset', fileName, source});
    return `
      let pending;
      async function read() {
        const response = await fetch(chrome.runtime.getURL('${fileName}'));
        if (!response.ok) throw new Error('Could not read browser settings.');
        const [methods, storage, page] = await response.json();
        return {BROWSER_METHODS: new Map(methods), BROWSER_STORAGE_KEYS: new Set(storage), PAGE_STORAGE_KEYS: new Set(page)};
      }
      export function settingAccess() {
        return pending ??= read().catch(error => { pending = undefined; throw error; });
      }
    `;
  },
};
