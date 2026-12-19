// The agent needs the settings catalog and its descriptions. The worker needs only the
// access lists derived from it. Materialize them once here, including the catalog's
// page-storage consistency check, so the worker needn't rebuild them on every wake.
import {fileURLToPath} from 'node:url';
import {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS} from '../../../shared/browser-settings.ts';

const catalog = fileURLToPath(new URL('../../../shared/browser-settings.ts', import.meta.url));

export const workerSettings = {
  name: 'aux-worker-settings',
  enforce: 'pre',
  load(id) {
    if (id !== catalog) return null;
    // Store each namespace once. The worker still checks exact API/method pairs.
    const names = new Map();
    for (const [name, api] of BROWSER_METHODS) {
      if (!name.startsWith(api + '.')) throw Error(`Unexpected browser setting: ${name}`);
      if (!names.has(api)) names.set(api, []);
      names.get(api).push(name.slice(api.length + 1));
    }
    return `export const BROWSER_METHODS = new Map(${JSON.stringify([...names])}.flatMap(([api, names]) => names.map(name => [api + '.' + name, api])));
export const BROWSER_STORAGE_KEYS = new Set(${JSON.stringify([...BROWSER_STORAGE_KEYS])});
export const PAGE_STORAGE_KEYS = new Set(${JSON.stringify([...PAGE_STORAGE_KEYS])});`;
  },
};
