import type {SoundData} from '../platform/alert-sound.ts';

export type SoundName = 'notification' | 'success';
type CustomSound = SoundData;
type ShowRequest = {
  type: 'extension-notification:show';
  notificationId: string;
  title: string;
  body: string;
  clickPath?: string;
  windowId?: number;
  requireInteraction?: boolean;
  silent?: boolean;
  sound?: SoundName;
  customSound?: CustomSound;
};
type PlayRequest = {type: 'extension-notification:play-sound'; requestId: string; sound: SoundName; customSound?: CustomSound};
/** One of the settings the shared list keeps in `localStorage` (PAGE_STORAGE_KEYS), read or written (4.6). */
export type PageStorageRequest = {type: 'extension-page-storage:get'; key: string} | {type: 'extension-page-storage:set'; key: string; value: string};
export type Reply = {notificationId: string} | {ok: true} | {value: string | null} | {error: string};

// Written so that the browser's own Notification fits, whose handlers take an event this page ignores.
type Handler = ((...event: never[]) => unknown) | null;
type SystemNotification = {onclick: Handler; onclose: Handler; close(): void};

export type Platform = {
  Notification: new (title: string, options: {body: string; icon: string; tag: string; requireInteraction: boolean; silent: boolean}) => SystemNotification;
  /** One of Aux's own sounds, as a file the system plays. */
  packagedSound(name: SoundName): Promise<SoundData>;
  /** A custom sound as the system can play it: itself, or decoded to WAV when it is of a kind the system does not read. */
  systemSound(sound: SoundData): Promise<SoundData>;
  sendMessage(message: object): Promise<unknown>;
  warn(message: string, failure: unknown): void;
  /** The extension origin's `localStorage`, which this page shares with New Tab and Settings. */
  localStorage: Pick<Storage, 'getItem' | 'setItem'>;
};

const IDS_REMEMBERED = 100;
// One transparent pixel: the system then shows Aux's app icon alone, with no second icon beside it (3).
const NO_ICON = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const SOUNDS: readonly unknown[] = ['notification', 'success'];

const isText = (value: unknown): value is string => typeof value === 'string';
const hasValidSounds = ({sound, customSound}: {sound?: unknown; customSound?: unknown}) =>
  (sound === undefined || SOUNDS.includes(sound)) && (customSound === undefined || (typeof customSound === 'object' && customSound !== null && isText((customSound as CustomSound).mimeType) && isText((customSound as CustomSound).data)));

/** The request in a message, or nothing for anything that is not exactly one (5.2). */
function requestIn(message: unknown): ShowRequest | PlayRequest | PageStorageRequest | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const request = message as Record<string, unknown>;
  if (request.type === 'extension-page-storage:get' && isText(request.key)) return request as PageStorageRequest;
  if (request.type === 'extension-page-storage:set' && isText(request.key) && isText(request.value)) return request as PageStorageRequest;
  if (!hasValidSounds(request)) return undefined;
  if (request.type === 'extension-notification:show' && isText(request.notificationId) && isText(request.title) && isText(request.body)) return request as ShowRequest;
  if (request.type === 'extension-notification:play-sound' && isText(request.requestId) && request.sound !== undefined) return request as PlayRequest;
  return undefined;
}

const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

/** The page's answer to one message from the worker: a reply to send, or nothing when the message is not for it. */
export function createNotificationPage(platform: Platform): (message: unknown) => Promise<Reply> | undefined {
  const open = new Map<string, SystemNotification>();
  // The worker repeats a request it got no reply to; each id is acted on once and answered the same every time (4.4).
  const shown = new Map<string, Promise<Reply>>();
  const played = new Map<string, Promise<Reply>>();

  function once(replies: Map<string, Promise<Reply>>, id: string, act: () => Promise<Reply>): Promise<Reply> {
    const earlier = replies.get(id);
    if (earlier) return earlier;
    const reply = act().catch(failure => ({error: messageOf(failure)}));
    replies.set(id, reply);
    if (replies.size > IDS_REMEMBERED) replies.delete(replies.keys().next().value!);
    return reply;
  }

  /** The worker has the browser play the file. One sound at a time: there, a new one stops the last (4.3). */
  async function play(name: SoundName, custom: CustomSound | undefined): Promise<void> {
    const sound = custom ? await platform.systemSound(custom) : await platform.packagedSound(name);
    const reply = (await platform.sendMessage({type: 'extension-notification:play-alert-sound', sound})) as {ok?: boolean; error?: unknown} | undefined;
    if (reply?.ok !== true) throw new Error(typeof reply?.error === 'string' ? reply.error : 'The browser did not play the sound.');
  }

  async function show(request: ShowRequest): Promise<Reply> {
    let hasPlayed = false;
    if (request.sound || request.customSound) {
      // A sound that cannot play does not cost the user the notification; it then keeps the system's own sound.
      await play(request.sound ?? 'notification', request.customSound).then(
        () => (hasPlayed = true),
        async failure => {
          const warning = await import('../strings/t.ts').then(({t}) => t('Aux could not play the notification sound'), () => 'Aux could not play the notification sound');
          platform.warn(warning, failure);
        },
      );
    }
    const id = request.notificationId;
    const notification = new platform.Notification(request.title, {
      body: request.body,
      icon: NO_ICON,
      tag: id,
      requireInteraction: request.requireInteraction === true,
      silent: hasPlayed || request.silent === true,
    });
    open.set(id, notification);
    notification.onclose = () => void (open.get(id) === notification && open.delete(id));
    notification.onclick = () => {
      notification.close();
      // The worker opens the chat; the page does not wait for it, and a worker that is gone is not this page's fault.
      if (request.clickPath) void platform.sendMessage({type: 'extension-notification:clicked', clickPath: request.clickPath, windowId: request.windowId}).catch(() => {});
    };
    return {notificationId: id};
  }

  // Wait on one promise so concurrent reads and writes resume in arrival order, even on a cold load.
  const loadKeys = () => import('../../../shared/page-storage-keys.ts');
  let keys: ReturnType<typeof loadKeys> | undefined;

  /** Only the keys the shared list names; a write fires the `storage` event every other page of the extension hears. */
  async function pageStorage(request: PageStorageRequest): Promise<Reply> {
    const {CHAT_WIDTH_KEY, LEGACY_CHAT_WIDTH_KEY, PAGE_STORAGE_KEYS, chatWidth} = await (keys ??= loadKeys());
    if (!PAGE_STORAGE_KEYS.has(request.key)) return {error: `${request.key} is not a setting Aux keeps.`};
    if (request.type === 'extension-page-storage:get') {
      const value = platform.localStorage.getItem(request.key);
      return {value: request.key === CHAT_WIDTH_KEY ? chatWidth(value, platform.localStorage.getItem(LEGACY_CHAT_WIDTH_KEY)) : value};
    }
    platform.localStorage.setItem(request.key, request.value);
    return {ok: true};
  }

  return message => {
    const request = requestIn(message);
    if (!request) return undefined;
    if (request.type === 'extension-page-storage:get' || request.type === 'extension-page-storage:set') return pageStorage(request).catch(failure => ({error: messageOf(failure)}));
    if (request.type === 'extension-notification:show') return once(shown, request.notificationId, () => show(request));
    return once(played, request.requestId, async () => (await play(request.sound, request.customSound), {ok: true}));
  };
}

export type Runtime = {
  sendMessage(message: object): Promise<unknown>;
  onMessage: {addListener(listener: (message: unknown, sender: unknown, reply: (answer: Reply) => void) => boolean): void};
};

/** Answers the worker's requests, then tells it the page is ready (5.1). */
export function attach(runtime: Runtime, platform: Platform): void {
  const answer = createNotificationPage(platform);
  runtime.onMessage.addListener((message, _sender, reply) => {
    const pending = answer(message);
    // Not for this page: leave the message unanswered so another listener may answer it.
    if (!pending) return false;
    void pending.then(reply);
    return true;
  });
  // The worker waits for this before it sends anything; with no worker listening there is nobody to tell.
  void runtime.sendMessage({type: 'extension-notification:offscreen-ready'}).catch(() => {});
}
