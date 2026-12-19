import type {FileActions, OpenApp} from '../chat/view/changed-files.ts';
import type {Daemon, RawReader} from '../platform/daemon.ts';
import {plainMessage} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';

const APPS_FRESH_MS = 60_000;
const appLists = new Map<string, {at: number; apps: Promise<OpenApp[]>}>();

/** What the page has for a chat's files: the daemon, its account, the clipboard, a file's bytes, and where it says an outcome. */
/** `offer`: a warning with one button (Open Anyway), where the page can show one. */
export type FilesEnv = {daemon: Daemon; accountId(): Promise<number>; copy(text: string): Promise<void>; readFile(chatId: string, path: string, signal?: AbortSignal): Promise<Response>; toast: FileActions['toast'];
  offer?(title: string, action: {label: string; run(): void}): void};

/** One of a chat's files as the daemon serves it. */
export const readChatFile = (daemon: RawReader): FilesEnv['readFile'] => (chatId, path, signal) => daemon.getRaw(`/sessions/${encodeURIComponent(chatId)}/files/content`, {path}, signal);

/** The app's pages: the address's account, and the page's toasts. */
export const appFiles = (env: AppEnv): FilesEnv => ({daemon: env.daemon, accountId: async () => Number(env.accountId), copy: env.copy, readFile: env.readFile, toast: (kind, title) => env.toaster.show({kind, title}),
  offer: (title, action) => env.toaster.show({kind: 'warning', title, action})});
/** The daemon's code for a file that runs code when opened outside Full access (meta.ts `RUNS_CODE_APP`). */
const RUNS_CODE = 'RUNS_CODE';

/**
 * `chatId` is asked at each use, since a new chat gets its id after its frame is drawn. `open`: the page's own way to
 * show a file (the full page's side panel); without one the file opens on this Mac. `reread`: reads the chat's files
 * again after a change.
 */
export function chatFileActions(env: FilesEnv, chatId: () => string, {open, reread = () => {}}: {open?(path: string): void; reread?(): void} = {}): FileActions {
  const named = async (path: string) => {
    const id = chatId();
    return {accountId: await env.accountId(), ...(id ? {session: {id}} : {}), path};
  };
  const changing = async (procedure: string, path: string, more: object = {}) => {
    await env.daemon.mutate(procedure, {accountId: await env.accountId(), sessionId: chatId(), path, ...more});
    reread();
  };
  // A file that runs code (a script, an installer, an app) opens with its default app on the person's own yes: the
  // refusal becomes a warning with Open Anyway, which calls again with `confirmed`.
  const openOnMac = async (path: string, mode: 'open' | 'reveal', confirmed = false): Promise<void> => {
    try {
      await env.daemon.mutate('meta.open', {...(await named(path)), mode, ...(confirmed && {confirmed: true})});
    } catch (error) {
      if (mode !== 'open' || confirmed || !env.offer || (error as {appCode?: string}).appCode !== RUNS_CODE) throw error;
      env.offer(t('This file runs code when opened.'), {label: t('Open Anyway'),
        run: () => void openOnMac(path, 'open', true).catch(failure => env.toast('error', plainMessage(failure, t('There was an error opening the file.'))))});
    }
  };
  return {
    open: open ?? (path => void openOnMac(path, 'open').catch(error => env.toast('error', plainMessage(error, t('There was an error opening the file.'))))),
    apps: path => {
      const key = `${chatId()}\n${path}`;
      const known = appLists.get(key);
      if (known && Date.now() - known.at < APPS_FRESH_MS) return known.apps;
      const apps = named(path).then(input => env.daemon.query('meta.listOpenApps', input)).then(reply => (reply as {apps: OpenApp[]}).apps);
      appLists.set(key, {at: Date.now(), apps});
      apps.catch(() => appLists.delete(key));
      return apps;
    },
    openWith: async (path, appPath) => void (await env.daemon.mutate('meta.openWith', {...(await named(path)), appPath})),
    openOnMac: path => openOnMac(path, 'open'),
    reveal: path => openOnMac(path, 'reveal'),
    copyFile: async path => void (await env.daemon.mutate('meta.copyFile', await named(path))),
    copyPath: async path => env.copy(((await env.daemon.query('meta.resolvePath', await named(path))) as {absolutePath: string}).absolutePath),
    rename: (path, name) => changing('sessions.files.rename', path, {name}),
    remove: path => changing('sessions.files.delete', path),
    read: async (path, signal) => (await env.readFile(chatId(), path, signal)).blob(),
    toast: env.toast,
  };
}
