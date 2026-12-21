// The packaged worker reads these same lists from a local asset on first use.
import {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS} from '../../../shared/browser-settings.ts';

export async function settingAccess() {
  return {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS};
}
