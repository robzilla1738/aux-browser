import {setTimeout as delay} from 'node:timers/promises';
import {fetchPlatformFile, fetchTelegramFile, ATTACHMENT_TEXT, type InboundAttachment} from './attachments.ts';
import type {ChannelTransport} from './outbox.ts';
import type {ChannelEvent} from './pipeline.ts';
import {CHANNEL_COMMANDS, type ChannelPlatform} from './helpers.ts';

type Adapter = {
  name: string; botUserId?: string; userName?: string;
  initialize(chat: unknown): Promise<void>;
  channelIdFromThreadId(threadId: string): string;
  isDM?(threadId: string): boolean;
  fetchChannelInfo?(channelId: string): Promise<{name?: string} | null>;
  getUser?(userId: string): Promise<unknown>;
  openDM?(userId: string): Promise<string>;
  postMessage(threadId: string, message: unknown): Promise<{id: string}>;
  editMessage(threadId: string, messageId: string, message: unknown): Promise<unknown>;
  deleteMessage(threadId: string, messageId: string): Promise<void>;
  addReaction(threadId: string, messageId: string, emoji: unknown): Promise<void>;
  removeReaction(threadId: string, messageId: string, emoji: unknown): Promise<void>;
  startTyping(threadId: string, status?: string): Promise<void>;
  endTyping?(threadId: string): Promise<void>;
  stopPolling?(): Promise<void>;
  disconnect?(): Promise<void>;
  startGatewayListener?(options: {waitUntil(task: Promise<unknown>): void}, durationMs?: number, abortSignal?: AbortSignal): Promise<Response>;
  // Discord's threads: a thread id's parts, a thread started on a message, and its title.
  decodeThreadId?(threadId: string): {guildId: string; channelId: string; threadId?: string};
  encodeThreadId?(parts: {guildId: string; channelId: string; threadId?: string}): string;
  createDiscordThread?(channelId: string, messageId: string): Promise<{id: string}>;
  setThreadTitle?(threadId: string, title: string): Promise<void>;
  // Telegram's Bot API, as the adapter calls it (its token, base address and error handling).
  telegramFetch?(method: string, payload?: Record<string, unknown>, request?: {signal?: AbortSignal}): Promise<unknown>;
};
type SdkMessage = {id: string; text: string; isMention?: boolean; author: {userId: string; userName: string; fullName: string; isBot: boolean | 'unknown'; isMe: boolean};
  metadata?: {dateSent?: Date}; attachments?: {type?: string; name?: string; mimeType?: string; size?: number; url?: string; fetchMetadata?: {fileId?: string; url?: string}}[]; replyTo?: {id: string; text?: string}};
type SdkAction = {actionId: string; value?: string; messageId: string; threadId: string; user: {userId: string; userName: string; fullName: string}};

export interface PlatformAction {transportThreadId: string; messageId: string; userId: string; userName?: string; value: string}
export interface PlatformRuntimeOptions {
  accountId: number; connectionId: string; platform: ChannelPlatform;
  botToken: string; appToken?: string | undefined; applicationId?: string | undefined; publicKey?: string | undefined;
  logger: {warn(message: string, fields?: object): void; info?(message: string, fields?: object): void};
  /** A message the adapter read, normalised (3.1). */
  onEvent(event: ChannelEvent): void;
  /** A button press: the pairing's or a chat question's. */
  onAction(action: PlatformAction): Promise<unknown> | unknown;
}
export interface PlatformRuntime extends ChannelTransport {
  /** Initialises the adapter (polling, socket or gateway running) and answers the bot's identity. */
  start(): Promise<{botUserId?: string | undefined; botName?: string | undefined}>;
}

/** A voice note, by what each platform's adapter gives for one: Telegram's has no file name (an audio file has one), Discord's is
 * `voice-message.ogg`, and Slack's clip is `audio_message…`. */
const isVoiceNote = (platform: ChannelPlatform, {type, name}: {type?: string; name?: string}) =>
  type === 'audio' && (platform === 'telegram' ? !name : platform === 'discord' ? name === 'voice-message.ogg' : /^audio_message/i.test(name ?? ''));
/** 3.1's attachment reference: what the pipeline needs to ask for the file later. An address is kept only where the platform
 * gives one that holds no secret (Telegram's is made from the bot token at download time, from the file's id). */
export const attachmentReference = (platform: ChannelPlatform, {type, name, mimeType, size, url, fetchMetadata}: NonNullable<SdkMessage['attachments']>[number]): InboundAttachment => {
  const voice = isVoiceNote(platform, {...type ? {type} : {}, ...name ? {name} : {}}), address = platform === 'telegram' ? undefined : fetchMetadata?.url ?? url;
  return {...type ? {type} : {}, ...name ? {name} : voice ? {name: 'voice-note.ogg'} : {}, ...mimeType ? {mimeType} : {}, ...size !== undefined ? {size} : {}, ...address ? {url: address} : {},
    ...platform === 'telegram' && fetchMetadata?.fileId ? {fileId: fetchMetadata.fileId} : {}, ...voice ? {voice} : {}};
};

const CACHE_MS = 300_000, DEDUPE_MS = 300_000, GATEWAY_MS = 600_000, COMMANDS_MS = 10_000;
const DISCORD_GATEWAY_FAILED = 'Discord gateway failed to connect';
const TELEGRAM_CAPTION_LIMIT = 1000;

/**
 * Uploads outbound files through a `@chat-adapter/{slack,telegram,discord}` adapter's native `postMessage({files})` API.
 * Falls back to single-file posts if a multi-file media group fails (e.g. mixed file types on Telegram).
 */
export async function uploadFilesViaAdapter(
  platform: ChannelPlatform,
  adapter: Pick<Adapter, 'postMessage'>,
  threadId: string,
  files: readonly unknown[],
  markdown = '',
): Promise<void> {
  const uploads = (files as {data?: unknown; filename?: string; name?: string; mimeType?: string}[])
    .filter(file => file && (Buffer.isBuffer(file.data) || file.data instanceof Uint8Array))
    .map((file, index) => ({
      data: Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data as Uint8Array),
      filename: file.filename ?? file.name ?? `attachment-${index + 1}.bin`,
      ...file.mimeType ? {mimeType: file.mimeType} : {},
    }));
  if (!uploads.length) return;
  const caption = markdown.trim();
  const safeCaption = platform === 'telegram' && caption.length > TELEGRAM_CAPTION_LIMIT ? `${caption.slice(0, TELEGRAM_CAPTION_LIMIT - 1)}…` : caption;
  const sendBatch = async (batch: typeof uploads, text: string) => {
    await adapter.postMessage(threadId, {...text ? {markdown: text} : {}, files: batch});
  };
  try {
    await sendBatch(uploads, safeCaption);
  } catch (error) {
    if (uploads.length <= 1) throw error;
    for (let index = 0; index < uploads.length; index++) {
      await sendBatch([uploads[index]!], index === 0 ? safeCaption : '');
    }
  }
}

/** The SDK's key-value store, kept in memory for the runtime's life (what the adapters keep: identities, dedupe marks, lists). */
function memoryState() {
  const values = new Map<string, {value: unknown; until: number}>(), now = () => Date.now();
  const live = (key: string) => {
    const entry = values.get(key);
    if (entry && entry.until <= now()) values.delete(key);
    return values.get(key);
  };
  const locks = new Map<string, {token: string; until: number}>(), queues = new Map<string, unknown[]>(), subscribed = new Set<string>();
  return {
    connect: async () => {}, disconnect: async () => {},
    get: async (key: string) => (live(key)?.value ?? null),
    set: async (key: string, value: unknown, ttlMs?: number) => void values.set(key, {value, until: ttlMs ? now() + ttlMs : Infinity}),
    setIfNotExists: async (key: string, value: unknown, ttlMs?: number) => {
      if (live(key)) return false;
      values.set(key, {value, until: ttlMs ? now() + ttlMs : Infinity});
      return true;
    },
    delete: async (key: string) => void values.delete(key),
    getList: async (key: string) => [...(live(key)?.value as unknown[] | undefined) ?? []],
    appendToList: async (key: string, value: unknown, {maxLength, ttlMs}: {maxLength?: number; ttlMs?: number} = {}) => {
      const list = [...(live(key)?.value as unknown[] | undefined) ?? [], value];
      values.set(key, {value: maxLength ? list.slice(-maxLength) : list, until: ttlMs ? now() + ttlMs : Infinity});
    },
    acquireLock: async (threadId: string, ttlMs: number) => {
      const held = locks.get(threadId);
      if (held && held.until > now()) return null;
      const lock = {threadId, token: crypto.randomUUID(), expiresAt: now() + ttlMs};
      locks.set(threadId, {token: lock.token, until: lock.expiresAt});
      return lock;
    },
    extendLock: async (lock: {threadId: string; token: string}, ttlMs: number) => {
      const held = locks.get(lock.threadId);
      if (!held || held.token !== lock.token || held.until <= now()) return false;
      held.until = now() + ttlMs;
      return true;
    },
    releaseLock: async (lock: {threadId: string; token: string}) => {
      if (locks.get(lock.threadId)?.token === lock.token) locks.delete(lock.threadId);
    },
    forceReleaseLock: async (threadId: string) => void locks.delete(threadId),
    enqueue: async (threadId: string, entry: unknown, maxSize: number) => {
      const queue = [...queues.get(threadId) ?? [], entry].slice(-maxSize);
      queues.set(threadId, queue);
      return queue.length;
    },
    dequeue: async (threadId: string) => queues.get(threadId)?.shift() ?? null,
    queueDepth: async (threadId: string) => queues.get(threadId)?.length ?? 0,
    subscribe: async (threadId: string) => void subscribed.add(threadId),
    unsubscribe: async (threadId: string) => void subscribed.delete(threadId),
    isSubscribed: async (threadId: string) => subscribed.has(threadId),
  };
}

async function makeAdapter(options: PlatformRuntimeOptions, logger: unknown): Promise<Adapter> {
  if (options.platform === 'telegram') return (await import('@chat-adapter/telegram')).createTelegramAdapter({botToken: options.botToken, mode: 'polling', logger: logger as never}) as unknown as Adapter;
  if (options.platform === 'slack') return (await import('@chat-adapter/slack')).createSlackAdapter({botToken: options.botToken, ...options.appToken ? {appToken: options.appToken} : {}, mode: 'socket', logger: logger as never}) as unknown as Adapter;
  return (await import('@chat-adapter/discord')).createDiscordAdapter({botToken: options.botToken, ...options.applicationId ? {applicationId: options.applicationId} : {},
    ...options.publicKey ? {publicKey: options.publicKey} : {}, logger: logger as never}) as unknown as Adapter;
}

export function createPlatformRuntime(options: PlatformRuntimeOptions): PlatformRuntime {
  const {accountId, connectionId, platform} = options, aborted = new AbortController();
  const where = {accountId, connectionId, platform};
  // The SDK's logger: its warnings and errors in the daemon's log, the rest dropped.
  const logger = {debug() {}, info() {}, warn: (message: string, fields?: object) => options.logger.warn(`[Channels] ${platform}: ${message}`, {...where, ...fields}),
    error: (message: string, fields?: object) => options.logger.warn(`[Channels] ${platform}: ${message}`, {...where, ...fields}), child: () => logger};
  let adapter: Adapter | undefined;
  let initializing: Promise<void> | undefined, disconnecting: Promise<void> | undefined, gatewayTask: Promise<void> | undefined;
  const ready = () => {
    if (!adapter || aborted.signal.aborted) throw new Error(`The ${platform} connection is not running.`);
    return adapter;
  };
  const state = memoryState(), seen = new Map<string, number>(), titles = new Map<string, {name: Promise<string | undefined>; until: number}>(), profiles = new Map<string, {value: unknown; until: number}>();

  /** A group's name from the platform, kept 5 minutes (3.1); the messages that arrive while it is asked for share the one ask. */
  function titleOf(channelId: string) {
    const cached = titles.get(channelId);
    if (cached && cached.until > Date.now()) return cached.name;
    const name = Promise.resolve(ready().fetchChannelInfo?.(channelId)).then(info => info?.name, () => undefined);
    titles.set(channelId, {name, until: Date.now() + CACHE_MS});
    return name;
  }
  /** Each thread's messages reach the pipeline in the order the adapter read them (3.2), however long one takes to read: the
   * adapter does not wait for one before the next. */
  const inOrder = new Map<string, Promise<void>>();
  function deliverInOrder(threadId: string, read: () => SdkMessage | Promise<SdkMessage>) {
    const reading = Promise.resolve().then(read);
    const next = (inOrder.get(threadId) ?? Promise.resolve()).then(async () => deliver(threadId, await reading)).catch(failed('Reading a message'));
    inOrder.set(threadId, next);
    void next.finally(() => { if (inOrder.get(threadId) === next) inOrder.delete(threadId); });
    return next;
  }
  /** 3.1: one event per message, none for the bot's own or another bot's; a platform's retry of the same message is read once. */
  async function deliver(threadId: string, message: SdkMessage) {
    if (message.author.isMe || message.author.isBot === true) return;
    const key = `${threadId}\n${message.id}`, now = Date.now();
    for (const [mark, at] of seen) if (at <= now) seen.delete(mark);
    if (seen.has(key)) return;
    seen.set(key, now + DEDUPE_MS);
    const channelId = ready().channelIdFromThreadId(threadId), direct = ready().isDM?.(threadId) ?? false, mentioned = !!message.isMention;
    options.onEvent({
      accountId, connectionId, platform, receivedAt: now, ...message.metadata?.dateSent ? {occurredAt: message.metadata.dateSent.getTime()} : {},
      conversation: {transportThreadId: threadId, transportChannelId: channelId, kind: direct ? 'direct' : 'group', isThread: threadId !== channelId, title: direct ? undefined : await titleOf(channelId)},
      sender: {id: message.author.userId, displayName: message.author.fullName || message.author.userName || message.author.userId, isBot: false},
      message: {id: message.id, text: message.text ?? '', mention: {addressed: direct || mentioned, ...mentioned ? {reason: 'native'} : {}},
        ...message.replyTo ? {replyToMessageId: message.replyTo.id, ...message.replyTo.text ? {replyToText: message.replyTo.text.slice(0, 4000)} : {}} : {}, mentions: []},
      attachments: (message.attachments ?? []).map(attachment => attachmentReference(platform, attachment)),
    });
  }
  const failed = (what: string) => (error: unknown) => options.logger.warn(`[Channels] ${what} failed`, {...where, error});
  // Aux's chat instance: what the adapters call on it (processMessage, handleIncomingMessage, processAction, getState,
  // getLogger, getUserName); every other notice (reactions, edits, slash commands, app events) is not used by Aux's pipeline.
  const handlers: Record<string, unknown> = {
    getState: () => state, getLogger: () => logger, getUserName: () => undefined,
    processMessage: (_adapter: unknown, threadId: string, message: SdkMessage | (() => Promise<SdkMessage>)) =>
      deliverInOrder(threadId, typeof message === 'function' ? message : () => message),
    handleIncomingMessage: (_adapter: unknown, threadId: string, message: SdkMessage) => deliverInOrder(threadId, () => message),
    processAction: async (event: SdkAction) => {
      if (event.value === undefined) return;
      await Promise.resolve(options.onAction({transportThreadId: event.threadId, messageId: event.messageId, userId: event.user.userId,
        userName: event.user.fullName || event.user.userName, value: event.value})).catch(failed('A button press'));
    },
  };
  const chat = new Proxy(handlers, {get: (target, name: string) => target[name] ?? (async () => {})});

  const sdk = () => import('chat');
  /** A card: its text, then each row of buttons (a picker's, 3.4) and the buttons (a question's or a pairing's, 5 and 6). */
  const card = async ({text, rows = [], buttons = []}: {text: string; rows?: {label: string; value: string}[][]; buttons?: {label: string; value: string; style?: string}[]}) => {
    const {Actions, Button, Card, CardText} = await sdk();
    let index = 0;
    const actions = (row: {label: string; value: string; style?: string}[]) => Actions(row.map(button => Button({id: `aux-${index++}`, label: button.label, value: button.value, style: button.style as never})));
    return Card({children: [CardText(text), ...[...rows, ...buttons.length ? [buttons] : []].map(actions)]});
  };
  const emojiOf = async (name: string) => ((await sdk()).emoji as unknown as Record<string, unknown>)[name] ?? name;
  const threadOf = (to: unknown) => (to as {transportThreadId: string}).transportThreadId;

  /** Discord's gateway (7.3 step 5.4): a loop of listeners; the start waits for the first one's report. */
  async function gateway(first: (error?: Error) => void) {
    while (!aborted.signal.aborted) {
      const listening = Promise.withResolvers<void>();
      try {
        const response = await ready().startGatewayListener!({waitUntil: task => {
          void Promise.resolve(task).then(() => listening.resolve(), error => {
            if (!aborted.signal.aborted) failed('The Discord gateway')(error);
            listening.resolve();
          });
        }}, GATEWAY_MS, aborted.signal);
        if (!response.ok) throw new Error((await response.text().catch(() => '')) || DISCORD_GATEWAY_FAILED);
        first();
        await listening.promise;
      } catch (error) {
        first(error instanceof Error ? error : new Error(String(error)));
        if (aborted.signal.aborted) return;
        failed('The Discord gateway')(error);
        await delay(5000, undefined, {signal: aborted.signal, ref: false}).catch(() => {});
      }
    }
  }

  return {
    platform,
    async start() {
      initializing = makeAdapter(options, logger).then(async made => {
        aborted.signal.throwIfAborted();
        adapter = made;
        await made.initialize(chat);
      });
      await initializing;
      const running = ready();
      // Telegram lists a bot's commands in its menu as Aux gives them (channels-telegram.md): the help's, in its order. It
      // is sent once the connection is registered and never holds it up: a refusal or no answer in 10 s leaves the
      // connection running, without the menu.
      if (platform === 'telegram') setImmediate(() => void running.telegramFetch?.('setMyCommands', {commands: CHANNEL_COMMANDS.map(({key, meaning}) => ({command: key, description: meaning}))},
        {signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(COMMANDS_MS)])})?.catch(failed('Registering the bot commands')));
      if (platform === 'discord' && running.startGatewayListener) {
        await new Promise<void>((resolve, reject) => {
          let reported = false;
          gatewayTask = gateway(error => {
            if (reported) return;
            reported = true;
            if (error) reject(error);
            else resolve();
          });
        });
      }
      return {botUserId: running.botUserId, botName: running.userName};
    },
    async post(to, {markdown}) {
      return {messageId: (await ready().postMessage(threadOf(to), {markdown})).id};
    },
    async edit(to, messageId, {markdown}) {
      try {
        await ready().editMessage(threadOf(to), messageId, {markdown});
      } catch (error) {
        if (platform === 'telegram' && /message is not modified/i.test(error instanceof Error ? error.message : String(error))) return;
        throw error;
      }
    },
    async postFiles(to, files, markdown) {
      await uploadFilesViaAdapter(platform, ready(), threadOf(to), files, markdown);
    },
    deleteMessage: (to, messageId) => ready().deleteMessage(threadOf(to), messageId),
    addReaction: async (to, messageId, name) => ready().addReaction(threadOf(to), messageId, await emojiOf(name)),
    removeReaction: async (to, messageId, name) => ready().removeReaction(threadOf(to), messageId, await emojiOf(name)),
    setTyping: (to, status) => ready().startTyping(threadOf(to), status),
    clearTyping: async to => { await ready().endTyping?.(threadOf(to)); },
    async postPrompt(to, prompt) {
      return {messageId: (await ready().postMessage(threadOf(to), await card(prompt))).id};
    },
    async postPairingPrompt(userId, prompt) {
      const thread = await ready().openDM?.(userId);
      if (!thread) throw new Error(`A ${platform} bot cannot open a direct message.`);
      return {messageId: (await ready().postMessage(thread, await card(prompt))).id, transportThreadId: thread};
    },
    async postCard(to, value) {
      return {messageId: (await ready().postMessage(threadOf(to), await card(value))).id};
    },
    async editCard(to, messageId, value) {
      await ready().editMessage(threadOf(to), messageId, await card(value));
    },
    /** One attachment's bytes from the platform's own file host (3.3 step 7): Telegram's by its file id, Slack's with the bot token. */
    async download(attachment, {limit, signal}) {
      if (platform === 'telegram' && attachment.fileId) return fetchTelegramFile(options.botToken, attachment.fileId, {limit, signal});
      if (!attachment.url) throw new Error(ATTACHMENT_TEXT.refused);
      return fetchPlatformFile(platform, attachment.url, {limit, signal, ...platform === 'slack' ? {token: options.botToken} : {}});
    },
    // Discord's reply thread (3.3 step 4): started on the message, and named after the chat once it has a title.
    ...platform === 'discord' ? {
      async createThread(to: unknown, messageId: string) {
        const discord = ready(), at = discord.decodeThreadId?.(threadOf(to));
        if (!at || !discord.createDiscordThread || !discord.encodeThreadId) return undefined;
        return {transportThreadId: discord.encodeThreadId({guildId: at.guildId, channelId: at.channelId, threadId: (await discord.createDiscordThread(at.channelId, messageId)).id})};
      },
      async nameThread(to: unknown, title: string) { await ready().setThreadTitle?.(threadOf(to), title); },
    } : {},
    /** A sender's profile from the platform, kept 5 minutes (3.1). */
    async resolveUserProfile(userId) {
      const cached = profiles.get(userId);
      if (cached && cached.until > Date.now()) return cached.value;
      const value = await ready().getUser?.(userId).catch(() => null) ?? null;
      profiles.set(userId, {value, until: Date.now() + CACHE_MS});
      return value;
    },
    shutdown() {
      aborted.abort();
      return disconnecting ??= (async () => {
        await initializing?.catch(() => {});
        await adapter?.stopPolling?.();
        await adapter?.disconnect?.();
        await gatewayTask;
        adapter = undefined;
      })().finally(() => { disconnecting = undefined; });
    },
  };
}
