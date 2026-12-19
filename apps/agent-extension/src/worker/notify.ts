import type {PageStorageRequest} from '../notification/page.ts';
import type {Notice} from './chrome.ts';
import type {Slot} from './state.ts';

export const OFFSCREEN = {url: 'notification.html', reasons: ['WORKERS', 'AUDIO_PLAYBACK', 'LOCAL_STORAGE'], justification: 'Show agent notifications and play their sounds, and keep the settings New Tab and Settings read from local storage.'};
export const READY_LIMIT_MS = 10_000;
export const RETRY_AFTER_MS = [50, 100];

type Sound = {sound?: string; customSound?: {mimeType: string; data: string}};
export type ShowParams = Sound & {title: string; message: string; contextMessage?: string; clickPath?: string; type?: string; requireInteraction?: boolean; silent?: boolean; buttons?: {title: string}[]; imageUrl?: string; progress?: number; items?: {title: string; message: string}[]};
/** What a click on a notification the worker showed itself should open. */
export type Clicks = Record<string, {clickPath?: string; windowId?: number}>;

export type OffscreenDeps = {
  /** Sends the offscreen page a message; resolves with its reply, or undefined when nothing answered. */
  send(message: object): Promise<unknown>;
  createDocument(): Promise<void>;
  closeDocument(): Promise<void>;
  timer(fire: () => void, ms: number): () => void;
};

/** The extension's one offscreen page (Chrome allows one), made on demand: a request that finds it gone makes it again. */
export function createOffscreenPage(deps: OffscreenDeps) {
  let ready: (() => void) | undefined;
  /** The page being made again: requests that find it gone at the same moment wait for the one making. */
  let making: Promise<void> | undefined;
  const wait = (ms: number) => new Promise<void>(resolve => deps.timer(resolve, ms));

  /** One request and its reply, asked again after 50 ms and 100 ms more when nothing answers. */
  async function ask(message: object): Promise<Record<string, unknown> | undefined> {
    for (const pause of [0, ...RETRY_AFTER_MS]) {
      if (pause) await wait(pause);
      const reply = await deps.send(message).catch(() => undefined);
      if (typeof reply === 'object' && reply !== null) return reply as Record<string, unknown>;
    }
    return undefined;
  }

  /** Closes the page and makes it again, resolving once it says it is ready. */
  async function remake(): Promise<void> {
    await deps.closeDocument().catch(() => {});
    const isReady = new Promise<boolean>(resolve => {
      ready = () => resolve(true);
      deps.timer(() => resolve(false), READY_LIMIT_MS);
    });
    await deps.createDocument();
    if (!(await isReady)) throw new Error('The notification page did not start.');
  }

  return {
    /** `extension-notification:offscreen-ready` from the page. */
    pageReady: () => ready?.(),
    /** The page's answer. A page that does not answer (never made, or left by a worker now gone) is closed and made again. */
    async request(message: object): Promise<Record<string, unknown>> {
      const first = await ask(message);
      if (first) return first;
      await (making ??= remake().finally(() => (making = undefined)));
      const second = await ask(message);
      if (!second) throw new Error('The notification page did not answer.');
      return second;
    },
  };
}
export type OffscreenPage = ReturnType<typeof createOffscreenPage>;

/** The extension's `localStorage` as the worker's settings command reads and writes it, through the offscreen page. */
export function pageStorageThrough(page: OffscreenPage) {
  const request = async (message: PageStorageRequest) => {
    const reply = await page.request(message);
    if (reply.error) throw new Error(String(reply.error));
    return reply;
  };
  return {
    get: async (key: string): Promise<Record<string, unknown>> => ({[key]: (await request({type: 'extension-page-storage:get', key})).value ?? null}),
    async set(items: Record<string, unknown>): Promise<void> {
      for (const [key, value] of Object.entries(items)) await request({type: 'extension-page-storage:set', key, value: value as string});
    },
  };
}

export type NotifyDeps = {
  page: OffscreenPage;
  createNotification(id: string, notice: Notice): Promise<unknown>;
  iconUrl: string;
  clicks: Slot<Clicks>;
  uuid(): string;
  askSystemOnce(): Promise<{answered: Promise<unknown>} | undefined>;
  warn(message: string, detail?: unknown): void;
};

/** Whether the offscreen page can show it: basic, with no buttons, image, list or progress. */
export const isSimple = (params: ShowParams) => (params.type ?? 'basic') === 'basic' && !params.buttons?.length && !params.imageUrl && !params.items?.length && params.progress === undefined;

export function createNotifier(deps: NotifyDeps) {
  const {request} = deps.page;

  return {
    /** `Aux.showNotification`. */
    async show(params: ShowParams, windowId: number | undefined): Promise<{notificationId: string}> {
      const notificationId = deps.uuid();
      const {title, message, contextMessage, clickPath, requireInteraction, silent, sound, customSound} = params;
      const display = async () => {
        if (isSimple(params)) {
          const body = contextMessage ? `${message}\n${contextMessage}` : message;
          const shown = await request({type: 'extension-notification:show', notificationId, title, body, clickPath, windowId, requireInteraction, silent, sound, customSound}).catch(failure => ({error: String(failure)}));
          if (!shown.error) return;
        }
        // Anything richer, and a simple one the page could not show: the worker's own, with the extension's icon.
        await deps.clicks.update(all => ({...all, [notificationId]: {...(clickPath ? {clickPath} : {}), ...(windowId === undefined ? {} : {windowId})}}));
        const {type = 'basic', buttons, imageUrl, progress, items} = params;
        await deps.createNotification(notificationId, {type, title, message, iconUrl: deps.iconUrl, ...(contextMessage ? {contextMessage} : {}), ...(requireInteraction === undefined ? {} : {requireInteraction}), ...(silent === undefined ? {} : {silent}), ...(buttons ? {buttons} : {}), ...(imageUrl ? {imageUrl} : {}), ...(progress === undefined ? {} : {progress}), ...(items ? {items} : {})});
      };
      // macOS's prompt can stay unanswered for as long as the person likes, and the daemon's call must not stay open
      // with it (an open browser action holds up a quit): the caller is answered now, and the notification is shown
      // once the prompt is answered. macOS drops it if the answer was no.
      const question = await deps.askSystemOnce().catch(() => undefined);
      if (question) void question.answered.catch(() => {}).then(display).catch(failure => deps.warn('A notification could not be shown', failure instanceof Error ? failure.message : String(failure)));
      else await display();
      return {notificationId};
    },
    /** `Aux.playNotificationSound`. */
    async play({sound, customSound}: Sound): Promise<{ok: true}> {
      const played = await request({type: 'extension-notification:play-sound', requestId: deps.uuid(), sound, customSound});
      if (played.error) throw new Error(String(played.error));
      return {ok: true};
    },
    /** chrome.notifications.onClicked and onClosed: what the click opens, and the record forgotten. */
    async taken(notificationId: string): Promise<{clickPath?: string; windowId?: number} | undefined> {
      const click = (await deps.clicks.read())[notificationId];
      await deps.clicks.update(all => (notificationId in all ? Object.fromEntries(Object.entries(all).filter(([id]) => id !== notificationId)) : all));
      return click;
    },
  };
}

/** `extension-notification:play-alert-sound` from the page: the browser plays the file through the system's sound server
 * (chrome.auxBrowserPreferences.playAlertSound), so Aux opens no audio device and macOS asks for nothing. */
export async function playAlertSound(native: ((sound: {mimeType: string; data: string}) => Promise<unknown>) | undefined, sound: unknown): Promise<{ok: true} | {ok: false; error: string}> {
  const {mimeType, data} = (typeof sound === 'object' && sound !== null ? sound : {}) as {mimeType?: unknown; data?: unknown};
  if (typeof mimeType !== 'string' || typeof data !== 'string') return {ok: false, error: 'A sound needs its type and its data.'};
  if (!native) return {ok: false, error: 'This browser does not play sounds for Aux.'};
  try {
    await native({mimeType, data});
    return {ok: true};
  } catch (failure) {
    return {ok: false, error: failure instanceof Error ? failure.message : String(failure)};
  }
}
