import {t} from '../../strings/t.ts';

export type AccessMode = 'read-only' | 'guard' | 'full-access';
export type Access = {mode: AccessMode; finalConfirm: boolean};

/** Choosing a mode: guard turns Final confirm on, read-only turns it off, anything else leaves it. */
export const withMode = (access: Access, mode: AccessMode): Access => ({mode, finalConfirm: mode === 'guard' ? true : mode === 'read-only' ? false : access.finalConfirm});

/** Read only cannot take actions, so its Final confirm is off and cannot be turned on. */
export const isFinalConfirmLocked = (access: Access): boolean => access.mode === 'read-only';

export const withFinalConfirm = (access: Access, finalConfirm: boolean): Access => (isFinalConfirmLocked(access) ? access : {...access, finalConfirm});

export const finalConfirmHint = (access: Access): string => (isFinalConfirmLocked(access) ? t('Read only cannot take actions, so Final confirm is off.') : t('Ask before actions like send, pay, delete, or submit.'));

// ---- A new chat's access

/** Settings → Agent's "Actions" and "Remember last choice", kept per browser profile. The default for actions lives in
 * the extension's `chrome.storage.local`, where the worker reads it too; a page keeps a copy in its own local storage
 * (`pageStorage`), which it can read while it draws. "Remember last choice" is asked only by pages, and stays there. */
export const FINAL_CONFIRM_KEY = 'aux.last-final-confirm.v2';
export const REMEMBER_MODE_KEY = 'aux.remember-permission-mode.v1';
/** Anything but "false" means ask. */
export const asksBeforeActing = (stored: string | null): 'true' | 'false' => (stored === 'false' ? 'false' : 'true');

export type AccessStorage = Pick<Storage, 'getItem' | 'setItem'> | undefined;
/** As much of `chrome.storage.local` as the saved default needs. */
export type AccessArea = {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<unknown>; onChanged?: {addListener(listener: (changes: Record<string, unknown>) => void): void}};
type PageStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Storage that throws (a private window, blocked site data) reads as empty and keeps nothing. */
function attempt<Value>(read: () => Value, otherwise: Value): Value {
  try {
    return read();
  } catch {
    return otherwise;
  }
}
const stored = (storage: AccessStorage, key: string) => attempt(() => storage?.getItem(key) ?? null, null);
const asText = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** A page's storage whose default for actions is the extension's: what the page saves goes to `area`, and the page's
 * copy follows `area` from then on. A default saved before it lived there (in the page's storage alone) is moved once. */
export function sharedStorage(page: PageStorage, area: AccessArea): PageStorage {
  const copy = (value: unknown) => void (asText(value) === null ? undefined : attempt(() => page.setItem(FINAL_CONFIRM_KEY, value as string), undefined));
  void area.get(FINAL_CONFIRM_KEY).then(kept => {
    if (asText(kept[FINAL_CONFIRM_KEY]) !== null) return copy(kept[FINAL_CONFIRM_KEY]);
    const older = stored(page, FINAL_CONFIRM_KEY);
    return older === null ? undefined : area.set({[FINAL_CONFIRM_KEY]: older});
  }).catch(() => {});
  area.onChanged?.addListener(changes => (FINAL_CONFIRM_KEY in changes ? copy((changes[FINAL_CONFIRM_KEY] as {newValue?: unknown} | undefined)?.newValue) : undefined));
  return {
    getItem: key => page.getItem(key),
    removeItem: key => page.removeItem(key),
    setItem(key, value) {
      page.setItem(key, value);
      if (key === FINAL_CONFIRM_KEY) void Promise.resolve(area.set({[key]: value})).catch(() => {});
    },
  };
}

let ownPage: PageStorage | undefined;
/** The page's own local storage, sharing the default for actions with the rest of the extension; none outside a page. */
export function pageStorage(): PageStorage | undefined {
  if (typeof document === 'undefined') return undefined;
  const page = attempt(() => globalThis.localStorage as PageStorage | undefined, undefined);
  const area = (globalThis as {chrome?: {storage?: {local?: AccessArea}}}).chrome?.storage?.local;
  return (ownPage ??= page && area ? sharedStorage(page, area) : page);
}

/** What a new chat's composer has chosen; null is not chosen. */
export type ChosenAccess = {mode: AccessMode | null; finalConfirm: boolean | null};
export const NOT_CHOSEN: ChosenAccess = {mode: null, finalConfirm: null};

/** A new chat's access: what its composer chose, else the account's default access with the saved default for actions.
 * Read only never asks, because it cannot act. */
export function newChatAccess(chosen: ChosenAccess, defaultMode: AccessMode | undefined, storage: AccessStorage): Access {
  const mode = chosen.mode ?? defaultMode ?? 'guard';
  return {mode, finalConfirm: mode !== 'read-only' && (chosen.finalConfirm ?? asksBeforeActing(stored(storage, FINAL_CONFIRM_KEY)) === 'true')};
}

/** That access as `sessions.createAndPrompt` takes it. The mode is left to the daemon, which applies the account's
 * default, while neither a choice nor that default is known here; whether it asks before acting always goes. */
export function newChatAccessFields<More extends object = object>(chosen: ChosenAccess, defaultMode: AccessMode | undefined, storage: AccessStorage, runtimeConfig?: More): {permissionMode?: AccessMode; runtimeConfig: {finalConfirm: boolean} & More} {
  const access = newChatAccess(chosen, defaultMode, storage);
  return {...((chosen.mode ?? defaultMode) ? {permissionMode: access.mode} : {}), runtimeConfig: {...(runtimeConfig as More), finalConfirm: access.finalConfirm}};
}

/** A chat started with no composer (the command bar, Remix, a set-up chat): the saved default for actions, read from
 * the extension's storage, and the account's default access, which the daemon applies. */
export async function savedAccessFields(area: AccessArea): Promise<{runtimeConfig: {finalConfirm: boolean}}> {
  const kept = asText((await area.get(FINAL_CONFIRM_KEY))[FINAL_CONFIRM_KEY]);
  return newChatAccessFields(NOT_CHOSEN, undefined, {getItem: () => kept, setItem() {}});
}

/** Whether Settings → Agent has "Remember last choice" on. */
export const remembersAccess = (storage: AccessStorage): boolean => stored(storage, REMEMBER_MODE_KEY) === 'true';

/** An access picked in a chat, remembered while Settings says to: new chats then start with it. Its actions are saved
 * here, except Read only's, which are locked off and not a choice; `saveMode` writes the account's `defaultPermissionMode`. */
export async function rememberAccess(access: Access, storage: AccessStorage, saveMode: (mode: AccessMode) => Promise<unknown>): Promise<boolean> {
  if (!remembersAccess(storage)) return false;
  if (!isFinalConfirmLocked(access)) attempt(() => storage?.setItem(FINAL_CONFIRM_KEY, String(access.finalConfirm)), undefined);
  await saveMode(access.mode);
  return true;
}
