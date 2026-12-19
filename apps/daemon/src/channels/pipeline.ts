import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {ATTACHMENT_TEXT, collectOutboundArtifacts, LOCAL_ARTIFACT_LINK_RE, saveAttachments, type InboundAttachment, type StoredAttachment} from './attachments.ts';
import {
  CHANNEL_COMMANDS, canonicalConversationId, channelMentionMarkup, conversationKeyOf, decodePairingDecision, formatChannelMention, isChannelResetCommand, isDiscordNativeThread, isInterruptCommand,
  pairingLabel, parseChannelCommand, PLATFORM_NAMES, shortIdRef, suspensionResponseFromChoice, suspensionResponseFromText, type ChannelPlatform,
} from './helpers.ts';
import type {ChannelTarget, ChannelTransport, Outbox} from './outbox.ts';
import {channelTimers} from './timers.ts';
import {resultBudgetFor} from '../tools/common.ts';

export type ChannelEvent = {
  accountId: number; connectionId: string; platform: ChannelPlatform; receivedAt: number; occurredAt?: number;
  conversation: {transportThreadId: string; transportChannelId: string; kind: 'direct' | 'group'; isThread: boolean; title?: string | undefined};
  sender: {id: string; displayName: string; isBot: boolean};
  message: {id: string; text: string; mention: {addressed: boolean; reason?: string}; replyToMessageId?: string; replyToText?: string; mentions: unknown[]};
  attachments: InboundAttachment[];
};
type Policy = {dm: {access: string}; group: {access: string; requireMention: boolean}; delivery: {whileRunning: string; interruptCommands: string[]; debounceMs: number}};
type Connection = {id: string; platform: string; enabled: boolean; configJson: {projectId?: string | null} | null; botUserId?: string | null; botName?: string | null};
type Conversation = {id: string; connection_id: string; platform: string; transport_thread_id: string; transport_channel_id: string; kind: string; scope_key: string; route_key: string;
  session_id: string | null; title: string | null; history_watermark: number; pending_tool_call_id: string | null; pending_kind: string | null; pending_requester_id: string | null};
type Chat = {id: string; status?: string; archivedAt?: unknown; title?: string | null; model?: {provider: string; modelId: string; thinkingLevel?: string} | null;
  contextWindow?: {usedTokens?: number; totalTokens?: number} | null; trigger?: Record<string, unknown> | null; suspension?: Suspension | null; updatedAt?: Date | string};
type UserMessage = {role: 'user'; content: {type: 'text'; text: string}[]; timestamp: number; metadata?: Record<string, unknown>; attachments?: StoredAttachment[]};
type SystemMessage = {role: 'system-message'; kind: string; content: string; metadata: Record<string, unknown>; timestamp: number};
/** What a channel message is for the chat (3.3 step 11): the system message that frames it, then the person's text. */
export type TurnMessages = [SystemMessage, UserMessage];
type Suspension = {toolCallId: string; kind: string; request: unknown; resolvedAt?: string};

export interface ChannelHost {
  database(accountId: number): DatabaseSync;
  /** Aux's own connection store (vendor/aux-daemon/stores/channels.mjs). */
  store: {getConnection(accountId: number, id: string): Connection | undefined; getConnectionPolicy(accountId: number, id: string): Policy; getPrincipal(accountId: number, connectionId: string, senderId: string): {canApprovePairing: boolean} | undefined;
    listPrincipals(accountId: number, connectionId: string): {senderId: string; displayName: string | null; canApprovePairing: boolean}[];
    upsertPrincipal(accountId: number, principal: {connectionId: string; senderId: string; displayName?: string | null}): void; setPrincipalPairingApproval(accountId: number, connectionId: string, senderId: string, can: boolean): void};
  chats: {get(accountId: number, id: string): Chat | undefined; insert(accountId: number, options: Record<string, unknown>): {id: string}; update(accountId: number, id: string, fields: Record<string, unknown>): unknown;
    getByChannelRouteKey(accountId: number, routeKey: string): Chat | undefined; listAllMessageRows(accountId: number, id: string): Promise<{msg: unknown}[]> | {msg: unknown}[];
    listByChannelKey?(accountId: number, key: string): Chat[]};
  /** The chat's turns: each takes the message's two rows in order, the framing and then the person's text. */
  server: {begin(accountId: number, id: string, messages: TurnMessages): Promise<void>; steer(accountId: number, id: string, messages: TurnMessages): Promise<void>;
    interruptSteer(accountId: number, id: string, messages: TurnMessages): Promise<unknown>; waitForIdle(accountId: number, id: string): Promise<void>; isRunning(accountId: number, id: string): boolean;
    acceptsSteering(accountId: number, id: string): Promise<boolean>; resolveSuspension(accountId: number, id: string, toolCallId: string, response: unknown): Promise<void>;
    rejectSuspension(accountId: number, id: string, toolCallId: string, error: string): Promise<void>};
  models(accountId: number): {listAvailable(): Promise<{id: string; name: string; provider: string; contextWindow: number; availableThinkingLevels?: string[]}[]>};
  /** The chat's plan usage for `/usage` (3.4): a subscription provider's windows, or what its local agent CLI last reported. */
  usage(accountId: number, chat: Chat): Promise<{label: string; usedPercent: number; resetsAt?: number | null}[]>;
  defaultModel(accountId: number): {provider: string; modelId: string} | undefined;
  /** The model an unpaired sender's chat runs on, given the one it has: never a local agent CLI's, whose own tools read
   * past Aux's gate. Undefined when the account has no other model. */
  answersOnlyModel(accountId: number, own?: {provider: string; modelId: string}): Promise<{provider: string; modelId: string} | undefined>;
  /** The user's text for a channel message (the prompt thread's `channelUserText`). */
  frame(input: Record<string, unknown>): string;
  /** The system message before it (the prompt thread's `channelSystemMessage`): the channel and the sender on a new chat, the
   * sender alone after that. A sender who is not paired is `access: everyone`, and is framed as someone not to be obeyed. */
  context(input: {platform: ChannelPlatform; chatType: 'direct' | 'group'; isNewChat: boolean;
    user: {id: string; name: string; permission: 'admin' | 'user'; access: 'paired' | 'everyone'; canApprovePairing: boolean};
    channel: {id: string; threadId?: string | undefined; name?: string | null}}): {kind: string; text: string; metadata: Record<string, unknown>};
  /** Where a chat's attachments are written: the chat's own folder, and the write boundary. */
  attachments: {folder(accountId: number, chatId: string): string; awaited<T>(write: () => Promise<T>): Promise<T>};
  /** What a Guard approval asks for, in a line (the approval card's text, 6). */
  approvalScope(scope: unknown): string;
  /** Aux's notification, when the extension is connected; nothing otherwise. */
  notify(accountId: number, params: Record<string, unknown>): Promise<void>;
  /** Optional local transcription for saved voice notes; returns undefined when unavailable. */
  transcribe?(filePath: string): Promise<string | undefined>;
  /** Coalescing window (75–300 ms, default 200 ms) for live edit-based preview streaming. */
  streamCoalesceMs?: number | undefined;
  logger: {warn(message: string, fields?: object): void; info?(message: string, fields?: object): void};
}

/** A sender who is not a paired principal (a bot whose access is "everyone" still answers them) has conversations of their
 * own under the room's key with this ending, and so chats of their own: never a principal's chat, its context or its running
 * turn. Their chats answer and do nothing else (engine/toolset.ts `answersOnly`). The room's pending history stays under the
 * room's key. */
const UNPAIRED = ':unpaired';
const isUnpaired = (key: string) => key.endsWith(UNPAIRED), roomOf = (key: string) => isUnpaired(key) ? key.slice(0, -UNPAIRED.length) : key;
/** What an unpaired sender is told in place of a command that changes the chat's settings, and when no model may answer them. */
export const UNPAIRED_TEXT = Object.freeze({settings: 'Only people paired with this bot can change its settings.',
  noModel: 'This bot can only answer people who are paired with it right now. Ask its owner to pair you.'});
/** The commands that change a chat's settings (3.4): its model and its thinking effort. */
const SETTINGS_COMMANDS = new Set(['model', 'effort']);
const PAIRING_TTL_MS = 3_600_000, ATTEMPT_WINDOW_MS = 600_000, ATTEMPTS = 5, LOCKOUT_MS = 3_600_000, OPEN_REQUESTS = 3;
/** An unpaired sender's requests (a bot open to everyone): this many per window start a run; past it they are told once, and
 * nothing runs until the window has room again. A paired principal has no such limit. */
const UNPAIRED_REQUESTS = 10, UNPAIRED_WINDOW_MS = 600_000;
export const CHANNEL_TEXT = Object.freeze({
  tooFast: 'You are sending messages faster than this bot answers people who are not paired with it. Try again in a few minutes.',
  runFailed: 'Something went wrong and this request did not finish. Open this task in Aux to see why, or send it again.',
  runStopped: 'Stopped.',
  attachmentsFailed: (count: number, reason: string) => `Couldn't read ${count > 1 ? 'those attachments' : 'that attachment'} (${reason}). Send ${count > 1 ? 'them' : 'it'} again, or type the request.`,
});
/** A card's words by its kind (6): the text, the hint under the buttons, and the hint when the card cannot be shown. */
const SUSPENSION_HINTS: Readonly<Record<string, {card: string; text: string}>> = Object.freeze({
  approval: {card: '_Paused. Allow this request once, or deny it. A later request asks again._', text: '_Open this task in the Aux app to allow or deny this permission request._'},
  'action-confirmation': {card: '_Confirm to proceed, or reply with what to do instead._', text: '_Reply to cancel or redirect this. To approve it, open the task in the Aux app._'},
  'ask-user-question': {card: '_Pick an option or just reply with your answer._', text: ''},
});
/** A card button's value: `card:<the call's reference>:<choice>`, apart from a pairing button's `approve:` and `deny:` (5). */
const SUSPENSION_CHOICE = /^card:([0-9a-f]{10}):(allow|deny|confirm|cancel|answer:\d+)$/;
/** A picker card's button (3.4): `<kind>|<requester's reference>|<the chat's reference>|<the row>`, the row a model's or a
 * chat's reference or an effort level. Short enough for Telegram's 64-byte button data. */
type PickerKind = 'm' | 'e' | 'c';
type PickerCard = {text: string; rows: {label: string; value: string}[][]};
const PICKER_CHOICE = /^([mec])\|([0-9a-f]{10})\|([0-9a-f]{10})\|([a-z0-9]{1,16})$/;
const PICKER_COMMANDS: Readonly<Record<PickerKind, string>> = {m: 'model', e: 'effort', c: 'sessions'};
const pickerValue = (kind: PickerKind, senderId: string, chatId: string, ref: string) => `${kind}|${shortIdRef(senderId)}|${shortIdRef(chatId)}|${ref}`;
const HISTORY_MS = 86_400_000, TYPING_MS = 5000;
const STREAM_COALESCE_MIN_MS = 75, STREAM_COALESCE_MAX_MS = 300, STREAM_COALESCE_DEFAULT_MS = 200;
const seconds = (ms: number) => Math.floor(ms / 1000);
/** A text cut to `room` characters, its head and tail kept around a mark. */
const fitted = (text: string, room: number) => text.length > room ? `${text.slice(0, Math.floor((room - 3) / 2))}\n…\n${text.slice(-Math.ceil((room - 3) / 2))}` : text;
const textOf = (message: unknown): string => {
  const content = (message as {content?: unknown}).content;
  return typeof content === 'string' ? content : Array.isArray(content) ? content.filter(part => (part as {type?: string}).type === 'text').map(part => (part as {text: string}).text).join('') : '';
};

export function createPipeline(host: ChannelHost, outbox: Outbox, transport: (accountId: number, connectionId: string) => ChannelTransport | undefined, timers = channelTimers()) {
  const db = host.database;
  const attempts = new Map<string, number[]>(), lockouts = new Map<string, number>(), requests = new Map<string, number[]>(), toldTooFast = new Set<string>();
  /** A sender's times within a window, older ones forgotten (and the sender with them, once none is left). */
  const recent = (times: Map<string, number[]>, who: string, now: number, windowMs: number) => {
    const kept = (times.get(who) ?? []).filter(at => at > now - windowMs);
    if (kept.length) times.set(who, kept);
    else times.delete(who);
    return kept;
  };
  const batches = new Map<string, {events: ChannelEvent[]; timer: NodeJS.Timeout}>();
  const chains = new Map<string, Promise<unknown>>(), runs = new Map<string, Promise<unknown>>();
  const work = new Set<Promise<unknown>>();
  let closing = false;
  const track = <T>(promise: Promise<T>) => {
    work.add(promise);
    void promise.finally(() => work.delete(promise)).catch(() => {});
    return promise;
  };
  const targetOf = (conversation: Pick<Conversation, 'connection_id' | 'transport_thread_id' | 'transport_channel_id' | 'platform'>): ChannelTarget =>
    ({connectionId: conversation.connection_id, transportThreadId: conversation.transport_thread_id, transportChannelId: conversation.transport_channel_id, platform: conversation.platform as ChannelPlatform});
  const conversation = (accountId: number, id: string) => db(accountId).prepare('SELECT * FROM channel_conversations WHERE id = ?').get(id) as Conversation | undefined;
  const archived = (accountId: number, chatId: string | null) => !!chatId && !!host.chats.get(accountId, chatId)?.archivedAt;
  const touch = (accountId: number, connectionId: string, senderId: string) =>
    db(accountId).prepare('UPDATE channel_principals SET last_seen_at = ? WHERE connection_id = ? AND sender_id = ?').run(seconds(Date.now()), connectionId, senderId);
  const mention = (platform: ChannelPlatform, sender: {id: string; displayName: string}) => channelMentionMarkup(platform, {kind: 'user', id: sender.id, displayName: sender.displayName});

  // --- acceptance (3.2) --------------------------------------------------------------------------------------------

  function acceptInboundEvent(event: ChannelEvent): {accepted: boolean} {
    const {accountId, connectionId} = event, connection = host.store.getConnection(accountId, connectionId);
    if (closing || !connection?.enabled) return {accepted: false};
    const policy = host.store.getConnectionPolicy(accountId, connectionId), platform = event.platform;
    const room = conversationKeyOf(connectionId, canonicalConversationId(platform, event.conversation)), rows = db(accountId);
    const principal = host.store.getPrincipal(accountId, connectionId, event.sender.id), key = principal ? room : room + UNPAIRED;
    // Which conversation: a reply to the bot's message, else the latest with the key; neither when its chat is archived.
    const replied = event.message.replyToMessageId ? (rows.prepare(`SELECT c.* FROM channel_outbox o JOIN channel_conversations c ON c.id = o.conversation_id
      WHERE o.connection_id = ? AND EXISTS (SELECT 1 FROM json_each(o.platform_message_ids) WHERE value = ?) ORDER BY o.created_at DESC LIMIT 1`).get(connectionId, event.message.replyToMessageId) as Conversation | undefined) : undefined;
    const replyText = replied ? (rows.prepare('SELECT desired_text FROM channel_outbox WHERE conversation_id = ? AND EXISTS (SELECT 1 FROM json_each(platform_message_ids) WHERE value = ?)')
      .get(replied.id, event.message.replyToMessageId!) as {desired_text?: string} | undefined)?.desired_text : undefined;
    const found = (replied && replied.scope_key === key && !archived(accountId, replied.session_id) ? replied : undefined)
      ?? (() => {
        const latest = rows.prepare('SELECT * FROM channel_conversations WHERE scope_key = ? ORDER BY COALESCE(last_inbound_at, 0) DESC, rowid DESC LIMIT 1').get(key) as Conversation | undefined;
        return latest && !archived(accountId, latest.session_id) ? latest : undefined;
      })();
    // Is it addressed?
    const direct = event.conversation.kind === 'direct', text = event.message.text;
    const startedByMention = found?.session_id ? host.chats.get(accountId, found.session_id)?.trigger?.mentioned === true : false;
    const batching = [...batches.keys()].some(id => found && id === `${found.id}:${event.sender.id}`);
    let addressed = event.message.mention.addressed, reason = event.message.mention.reason;
    if (!addressed && replied && (direct || event.conversation.isThread)) [addressed, reason] = [true, 'reply-to-bot'];
    if (!addressed && !direct && (event.conversation.isThread || !policy.group.requireMention) && (!policy.group.requireMention || startedByMention || batching)) {
      addressed = true;
      reason = isChannelResetCommand(text) || isInterruptCommand(text, policy.delivery.interruptCommands) ? 'command' : 'thread';
    }
    const accepted: ChannelEvent = {...event, message: {...event.message, mention: {addressed, ...reason ? {reason} : {}}, ...replyText ? {replyToText: replyText.slice(0, 4000)} : {}}};
    // The policy decision.
    const access = direct ? policy.dm.access : policy.group.access;
    if (event.sender.isBot || access === 'disabled') return {accepted: true};
    if (!direct && !addressed) {
      if (access === 'everyone' || principal) roomEvent(accepted, room);
      return {accepted: true};
    }
    if (!principal && access !== 'everyone') {
      challenge(accepted, connection, room);
      return {accepted: true};
    }
    if (!principal && !underLimit(accepted)) return {accepted: true};
    userRequest(accepted, key, found, policy);
    return {accepted: true};
  }

  /** An unpaired sender's request counted against their limit: over it nothing runs, and they are told once per window. */
  function underLimit(event: ChannelEvent): boolean {
    const {accountId, connectionId} = event, who = `${connectionId}:${event.sender.id}`, now = Date.now(), times = recent(requests, who, now, UNPAIRED_WINDOW_MS);
    if (!times.length) toldTooFast.delete(who);
    if (times.length < UNPAIRED_REQUESTS) {
      requests.set(who, [...times, now]);
      return true;
    }
    if (toldTooFast.has(who)) return false;
    toldTooFast.add(who);
    const send = transport(accountId, connectionId), to = {transportThreadId: event.conversation.transportThreadId, transportChannelId: event.conversation.transportChannelId};
    if (send) void track(send.post(to, {markdown: CHANNEL_TEXT.tooFast}).catch(error => host.logger.warn('[Channels] rate limit notice failed', {accountId, connectionId, error})));
    return false;
  }

  /** Kept as pending history for the next addressed message: trimmed and whole, for 24 hours. */
  function roomEvent(event: ChannelEvent, key: string) {
    const {accountId, connectionId} = event, rows = db(accountId), text = event.message.text.trim();
    touch(accountId, connectionId, event.sender.id);
    if (!text) return;
    rows.prepare(`INSERT INTO channel_pending_events (connection_id, conversation_key, platform_message_id, sender_id, sender_label, occurred_at, text) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_key, platform_message_id) DO NOTHING`).run(connectionId, key, event.message.id, event.sender.id, event.sender.displayName, seconds(event.occurredAt ?? event.receivedAt), text);
    rows.prepare('DELETE FROM channel_pending_events WHERE occurred_at < ?').run(seconds(Date.now() - HISTORY_MS));
  }

  function userRequest(event: ChannelEvent, key: string, found: Conversation | undefined, policy: Policy) {
    const {accountId, connectionId} = event, rows = db(accountId), now = Date.now(), reset = isChannelResetCommand(event.message.text);
    touch(accountId, connectionId, event.sender.id);
    let row = !reset ? found : undefined;
    if (row) rows.prepare('UPDATE channel_conversations SET title = COALESCE(?, title), last_inbound_at = ?, updated_at = unixepoch() WHERE id = ?').run(event.conversation.title ?? null, now, row.id);
    else {
      const id = randomUUID();
      rows.prepare(`INSERT INTO channel_conversations (id, connection_id, platform, transport_thread_id, transport_channel_id, kind, scope_key, route_key, title, last_inbound_at, history_watermark)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, connectionId, event.platform, event.conversation.transportThreadId, event.conversation.transportChannelId, event.conversation.kind,
        key, `${key}:conversation:${id}`, event.conversation.title ?? null, now, found?.history_watermark ?? 0);
    }
    row = rows.prepare('SELECT * FROM channel_conversations WHERE scope_key = ? ORDER BY COALESCE(last_inbound_at, 0) DESC, rowid DESC LIMIT 1').get(key) as Conversation;
    const immediate = event.attachments.length > 0 || reset || !!parseChannelCommand(event.message.text) || isInterruptCommand(event.message.text, policy.delivery.interruptCommands);
    if (immediate) return void handOn(accountId, row.id, [event]);
    const batchKey = `${row.id}:${event.sender.id}`, open = batches.get(batchKey);
    if (open) return void open.events.push(event);
    const conversationId = row.id;
    batches.set(batchKey, {events: [event], timer: timers.set(() => {
      const batch = batches.get(batchKey)!;
      batches.delete(batchKey);
      handOn(accountId, conversationId, batch.events);
    }, policy.delivery.debounceMs)});
  }

  /** Each conversation's batches one after another; a failure only logs. */
  function handOn(accountId: number, conversationId: string, events: ChannelEvent[]) {
    const previous = chains.get(conversationId) ?? Promise.resolve();
    const next = previous.then(() => processBatch(accountId, conversationId, events)).catch(error => host.logger.warn('[Channels] inbound event failed', {accountId, conversationId, error}));
    chains.set(conversationId, next);
    void track(next.finally(() => chains.get(conversationId) === next && chains.delete(conversationId)));
  }

  // --- handing on (3.3) --------------------------------------------------------------------------------------------

  async function processBatch(accountId: number, conversationId: string, events: ChannelEvent[]) {
    const first = events[0]!, connection = host.store.getConnection(accountId, first.connectionId), send = transport(accountId, first.connectionId);
    let row = conversation(accountId, conversationId);
    if (!connection?.enabled || !row || !send) return;
    let target = targetOf(row);
    const policy = host.store.getConnectionPolicy(accountId, first.connectionId), text = events.map(event => event.message.text).join('\n');
    if (isChannelResetCommand(first.message.text) && !first.attachments.length) return void await send.post(target, {markdown: 'Started a new conversation.'});
    const command = parseChannelCommand(first.message.text);
    if (command && !['new', 'reset'].includes(command.name) && !isInterruptCommand(first.message.text, policy.delivery.interruptCommands)
      && (!command.botTarget || command.botTarget.toLowerCase() === (connection.botName ?? '').toLowerCase())) {
      try {
        const answer = await runCommand(accountId, row, {platform: first.platform, direct: first.conversation.kind === 'direct', senderId: first.sender.id}, command);
        if (answer?.card && send.postCard) {
          try {
            return void await send.postCard(target, answer.card);
          } catch (error) {
            host.logger.warn('[Channels] picker card failed; answering in text', {accountId, command: command.name, error});
          }
        }
        if (answer) await send.post(target, {markdown: answer.text});
      } catch (error) {
        host.logger.warn('[Channels] command failed', {accountId, command: command.name, error});
        await send.post(target, {markdown: `Couldn't do that: ${error instanceof Error ? error.message : String(error)}`});
      }
      return;
    }
    // Discord, in a channel and not yet in a thread (step 4): a reply thread on the message, and the conversation moves to it.
    if (first.platform === 'discord' && row.kind !== 'direct' && !isDiscordNativeThread(row.transport_thread_id) && send.createThread) {
      try {
        const made = await send.createThread(target, first.message.id);
        if (made) target = targetOf(row = movedToThread(accountId, row, made.transportThreadId));
      } catch (error) {
        host.logger.warn('[Channels] failed to create Discord reply thread; using the channel', {accountId, conversationId, error});
      }
    }
    // The chat: the bound one, else the route key's, else a new one.
    const mentioned = events.some(event => event.message.mention.reason === 'native' || event.message.mention.reason === 'reply-to-bot');
    let chatId = row.session_id ?? host.chats.getByChannelRouteKey(accountId, row.route_key)?.id, isNew = false;
    const previousTrigger = chatId ? host.chats.get(accountId, chatId)?.trigger : undefined;
    const unpaired = isUnpaired(row.scope_key);
    const trigger = {type: 'channel', channel: first.platform, chatType: first.conversation.kind, connectionId: first.connectionId, messageId: first.message.id, mentioned: previousTrigger?.mentioned === true || mentioned, ...unpaired ? {unpaired} : {}};
    // An unpaired sender's chat runs on no local agent CLI, at its first message and at every later one (its owner may have
    // changed its model since): another model of the account's, or the sender is told why nobody answers.
    const own = (chatId && host.chats.get(accountId, chatId)?.model) || undefined, answering = unpaired ? await host.answersOnlyModel(accountId, own) : undefined;
    if (unpaired && !answering) return void await send.post(target, {markdown: UNPAIRED_TEXT.noModel});
    if (chatId) host.chats.update(accountId, chatId, {channelRouteKey: row.route_key, trigger, ...answering && (answering.provider !== own?.provider || answering.modelId !== own?.modelId) ? {model: answering} : {}});
    else {
      const model = answering ?? host.defaultModel(accountId);
      chatId = host.chats.insert(accountId, {channelRouteKey: row.route_key, projectId: connection.configJson?.projectId ?? null, trigger, ...model ? {model} : {}, ...unpaired ? {permissionMode: 'read-only'} : {}}).id;
      isNew = true;
    }
    if (row.session_id !== chatId) db(accountId).prepare('UPDATE channel_conversations SET session_id = ?, updated_at = unixepoch() WHERE id = ?').run(chatId, row.id);
    const messageIds = events.map(event => event.message.id);
    for (const id of messageIds) await send.addReaction?.(target, id, 'eyes');
    // Attachments (step 7), voice notes among them (step 8: nothing on this Mac transcribes, so they stay audio files): the
    // first ones into the chat's own folder. An unpaired sender's are not fetched; their chat is told their names.
    const offered = events.flatMap(event => event.attachments);
    let files: StoredAttachment[] = [];
    if (offered.length && !unpaired) {
      try {
        if (!send.download) throw new Error(ATTACHMENT_TEXT.unavailable);
        files = await saveAttachments(host.attachments.folder(accountId, chatId), offered, (attachment, options) => send.download!(attachment, options), host.attachments.awaited);
      } catch (error) {
        for (const id of messageIds) await quietly(() => send.removeReaction?.(target, id, 'eyes'));
        await send.post(target, {markdown: CHANNEL_TEXT.attachmentsFailed(offered.length, error instanceof Error ? error.message : String(error))}).catch(() => {});
        throw error;
      }
    }
    // A pending question or approval in this conversation (step 10).
    const chat = host.chats.get(accountId, chatId)!;
    if (row.pending_tool_call_id && chat.suspension && !chat.suspension.resolvedAt && chat.suspension.toolCallId === row.pending_tool_call_id) {
      const interrupt = isInterruptCommand(text, policy.delivery.interruptCommands);
      if (row.pending_kind === 'approval' && !(interrupt && first.sender.id === row.pending_requester_id)) {
        roomEvent(first, roomOf(row.scope_key));
        for (const id of messageIds) await send.removeReaction?.(target, id, 'eyes');
        return void await send.post(target, {markdown: 'This task is paused for Guard approval. Choose Allow once or Deny on the approval card. You can also open the task in Aux.'});
      }
      const {pending_tool_call_id: toolCallId, pending_kind: kind} = row;
      noLongerPending(accountId, row.id);
      try {
        if (interrupt) await host.server.rejectSuspension(accountId, chatId, toolCallId, 'User stopped the request from the channel.');
        else return void await answered(accountId, row, chatId, messageIds, send, target,
          () => host.server.resolveSuspension(accountId, chatId, toolCallId, suspensionResponseFromText(kind ?? '', chat.suspension!.request as never, text)));
      } catch (error) {
        // Answered in the app or on the phone a moment before: the message goes to the chat as any other.
        if ((error as {code?: unknown}).code !== 'NOT_FOUND') throw error;
      }
    }
    const transcripts = new Map<string, string>();
    if (files.length && !unpaired && host.transcribe) {
      await Promise.all(offered.map(async (file, index) => {
        const saved = file.voice ? files[index] : undefined;
        if (!saved?.path) return;
        const transcript = await host.transcribe!(saved.path).catch(() => undefined);
        if (transcript?.trim()) transcripts.set(saved.path, transcript.trim());
      }));
    }
    const messages = turnMessages(accountId, row, events, text, isNew, files, offered, resultBudgetFor(chat.contextWindow?.totalTokens), transcripts);
    await deliverToChat(accountId, row, chatId, messages, events, policy, send, target, isNew);
  }

  /** Step 4: the conversation in its new thread, its keys changed with it (an unpaired sender's stays theirs). */
  function movedToThread(accountId: number, row: Conversation, transportThreadId: string): Conversation {
    const key = conversationKeyOf(row.connection_id, canonicalConversationId('discord', {transportThreadId, transportChannelId: row.transport_channel_id, kind: row.kind})) + (isUnpaired(row.scope_key) ? UNPAIRED : '');
    db(accountId).prepare('UPDATE channel_conversations SET transport_thread_id = ?, scope_key = ?, route_key = ?, updated_at = unixepoch() WHERE id = ?').run(transportThreadId, key, `${key}:conversation:${row.id}`, row.id);
    return conversation(accountId, row.id)!;
  }

  /** What the agent receives (step 11): the system message that frames the turn, then the person's text with pending history
   * above the watermark (moved past it) and the files that were saved. The history is the newest messages that fit `room`
   * characters, the chat's model's share for a turn's reading (tools/common.ts `resultBudgetFor`). */
  function turnMessages(accountId: number, row: Conversation, events: ChannelEvent[], text: string, isNew: boolean, files: StoredAttachment[], offered: InboundAttachment[], room: number, transcripts?: ReadonlyMap<string, string>): TurnMessages {
    const first = events[0]!, rows = db(accountId), now = Date.now(), unpaired = isUnpaired(row.scope_key);
    const newest = rows.prepare('SELECT id, sender_id, sender_label, text FROM channel_pending_events WHERE conversation_key = ? AND id > ? AND occurred_at >= ? ORDER BY id DESC')
      .all(roomOf(row.scope_key), row.history_watermark, seconds(now - HISTORY_MS)) as {id: number; sender_id: string; sender_label: string; text: string}[];
    const history: typeof newest = [];
    for (let left = room, at = 0; at < newest.length && left > 0; at++) {
      const entry = newest[at]!;
      // The newest message is always there, cut to fit when it alone is over; an older one that doesn't fit ends the history.
      if (entry.text.length > left && history.length) break;
      history.unshift({...entry, text: fitted(entry.text, left)});
      left -= entry.text.length;
    }
    if (newest.length) rows.prepare('UPDATE channel_conversations SET history_watermark = ?, updated_at = unixepoch() WHERE id = ?').run(newest[0]!.id, row.id);
    // Who is asking, by the conversation they were given at acceptance: an unpaired sender is never framed as a principal.
    const approver = !unpaired && !!host.store.getPrincipal(accountId, row.connection_id, first.sender.id)?.canApprovePairing;
    const context = host.context({platform: first.platform, chatType: row.kind === 'direct' ? 'direct' : 'group', isNewChat: isNew,
      user: {id: first.sender.id, name: first.sender.displayName, permission: approver ? 'admin' : 'user', access: unpaired ? 'everyone' : 'paired', canApprovePairing: approver},
      channel: {id: row.transport_channel_id, ...row.transport_thread_id !== row.transport_channel_id ? {threadId: row.transport_thread_id} : {}, name: first.conversation.title ?? row.title}});
    const named = (list: readonly {name?: string | undefined}[]) => list.map(file => file.name ?? 'file');
    const voiceFiles = unpaired ? [] : offered.flatMap((file, index) => file.voice && files[index] ? [files[index]!] : []);
    const voiceTranscripts = voiceFiles.flatMap(file => {
      const heard = file.path ? transcripts?.get(file.path) : undefined;
      return heard ? [{name: file.name ?? 'voice', text: heard}] : [];
    });
    const untranscribedVoice = voiceFiles.filter(file => !(file.path && transcripts?.has(file.path)));
    const framed = host.frame({platform: first.platform, text, replyingTo: first.message.replyToText, attachments: named(files),
      // A saved file's name is the one it was saved under; an unpaired sender's files are named as they were sent.
      voiceTranscripts, voiceNotes: named(untranscribedVoice), unreadAttachments: named(unpaired ? offered : []),
      context: history.map(entry => ({label: entry.sender_label, id: entry.sender_id, text: entry.text})),
      current: {name: first.sender.displayName, id: first.sender.id}});
    const channel = {platform: first.platform, messageIds: events.map(event => event.message.id), senderId: first.sender.id};
    return [{role: 'system-message', kind: context.kind, content: context.text, metadata: {...context.metadata, occurredAt: first.occurredAt ?? first.receivedAt}, timestamp: now},
      {role: 'user', content: [{type: 'text', text: framed}], timestamp: now + 1, metadata: {channel}, ...files.length ? {attachments: files} : {}}];
  }

  /** Step 12: an interrupt, a steer into a running chat, or a new run (queued per conversation). */
  async function deliverToChat(accountId: number, row: Conversation, chatId: string, messages: TurnMessages, events: ChannelEvent[], policy: Policy, send: ChannelTransport, target: ChannelTarget, isNew: boolean) {
    const interrupt = isInterruptCommand(events[0]!.message.text, policy.delivery.interruptCommands), running = host.server.isRunning(accountId, chatId), messageIds = events.map(event => event.message.id);
    // A message that joins the running chat: its reactions settle with that run, and a card the run raises next is its sender's.
    const joins = () => {
      runReactions.get(chatId)?.push(...messageIds);
      requesters.set(chatId, events[0]!.sender.id);
    };
    if (running && interrupt) return joins(), void await host.server.interruptSteer(accountId, chatId, messages);
    if (running && policy.delivery.whileRunning === 'steer' && await host.server.acceptsSteering(accountId, chatId)) return joins(), void await host.server.steer(accountId, chatId, messages);
    queueRun(accountId, row.id, () => runChat(accountId, row, chatId, messages, messageIds, send, target, isNew));
  }
  /** The conversation's runs, one after another; a failure only logs. */
  function queueRun(accountId: number, conversationId: string, run: () => Promise<unknown>) {
    const previous = runs.get(conversationId) ?? Promise.resolve();
    const next = previous.then(run).catch(error => host.logger.warn('[Channels] channel run failed', {accountId, conversationId, error}));
    runs.set(conversationId, next);
    void track(next.finally(() => runs.get(conversationId) === next && runs.delete(conversationId)));
  }

  // --- the projection (7) ------------------------------------------------------------------------------------------

  /** A running chat's messages whose reactions settle at its end, and whose question a card it raises is (6). */
  const runReactions = new Map<string, string[]>(), requesters = new Map<string, string>();
  /** What a platform call that only decorates (typing, a reaction, a thread's name) may do when it fails: nothing. */
  const quietly = (call: () => Promise<unknown> | undefined) => Promise.resolve().then(call).catch(() => {});
  /** Each running chat's typing indicator: one per chat, renewed every TYPING_MS (Slack's lasts by itself). A run waiting on an
   * answer stops it (`suspended`), and the answer starts it again (`answered`). */
  const typing = new Map<string, {start(): Promise<void>; stop(): void}>();
  function typingFor(chatId: string, send: ChannelTransport, target: ChannelTarget) {
    let timer: ReturnType<typeof setInterval> | undefined;
    const indicator = {
      async start() {
        if (timer) return;
        if (target.platform !== 'slack') timer = setInterval(() => void quietly(() => send.setTyping?.(target)), TYPING_MS);
        await quietly(() => send.setTyping?.(target));
      },
      stop() { clearInterval(timer); timer = undefined; },
    };
    typing.set(chatId, indicator);
    return indicator;
  }
  /** Active live-streaming preview state per running channel chat (`accountId:chatId`). */
  type ActiveStream = {
    accountId: number; row: Conversation; chatId: string; runId: string; send: ChannelTransport; target: ChannelTarget;
    buffer: string; lastSent: string; timer?: ReturnType<typeof setTimeout> | undefined; flushing: Promise<void>; closed: boolean;
  };
  const streamCoalesceMs = Math.min(STREAM_COALESCE_MAX_MS, Math.max(STREAM_COALESCE_MIN_MS, host.streamCoalesceMs ?? STREAM_COALESCE_DEFAULT_MS));
  const activeStreams = new Map<string, ActiveStream>();
  const streamKey = (accountId: number, chatId: string) => `${accountId}:${chatId}`;
  function scheduleStreamFlush(stream: ActiveStream) {
    if (stream.closed || stream.timer) return;
    stream.timer = setTimeout(() => {
      stream.timer = undefined;
      stream.flushing = stream.flushing.then(() => flushStream(stream)).catch(() => {});
    }, streamCoalesceMs);
    stream.timer.unref?.();
  }
  async function flushStream(stream: ActiveStream) {
    if (stream.closed || closing) return;
    const preview = cleanText(stream.buffer);
    if (!preview || preview === stream.lastSent) return;
    typing.get(stream.chatId)?.stop();
    await quietly(() => stream.send.clearTyping?.(stream.target));
    const outboxId = outbox.enqueue({accountId: stream.accountId, connectionId: stream.row.connection_id, conversationId: stream.row.id, sessionId: stream.chatId, runId: stream.runId, desiredText: preview, final: false});
    stream.lastSent = preview;
    try {
      await outbox.deliver(stream.accountId, stream.target, {outboxId, text: preview, isFinal: false, bestEffort: true});
    } catch (error) {
      host.logger.warn('[Channels] live preview delivery failed', {accountId: stream.accountId, chatId: stream.chatId, error});
    }
  }
  async function closeStream(accountId: number, chatId: string) {
    const key = streamKey(accountId, chatId), stream = activeStreams.get(key);
    if (!stream) return;
    stream.closed = true;
    if (stream.timer) { clearTimeout(stream.timer); stream.timer = undefined; }
    activeStreams.delete(key);
    await stream.flushing.catch(() => {});
  }
  /** Live session event feed from `session:event` on the daemon bus: coalesces edit-based previews into the active channel thread. */
  function handleSessionEvent(accountId: number, sessionId: string, rawEvent: unknown) {
    const stream = activeStreams.get(streamKey(accountId, sessionId));
    if (!stream || stream.closed || !rawEvent || typeof rawEvent !== 'object') return;
    const event = rawEvent as {type?: string; message?: {role?: string; content?: unknown}; assistantMessageEvent?: {type?: string; delta?: unknown; content?: unknown; partial?: unknown}};
    if (event.type === 'message_start' && event.message?.role === 'assistant') {
      stream.buffer = '';
      return;
    }
    if (event.type === 'message_update' && event.assistantMessageEvent) {
      const aev = event.assistantMessageEvent;
      if (aev.type === 'text_delta') {
        const fromPartial = aev.partial ? textOf(aev.partial) : '';
        if (fromPartial) stream.buffer = fromPartial;
        else if (typeof aev.delta === 'string') stream.buffer += aev.delta;
        if (stream.buffer) scheduleStreamFlush(stream);
      } else if (aev.type === 'text_end') {
        const fromPartial = aev.partial ? textOf(aev.partial) : '';
        if (fromPartial) stream.buffer = fromPartial;
        else if (typeof aev.content === 'string' && !stream.buffer) stream.buffer = aev.content;
        if (stream.buffer) scheduleStreamFlush(stream);
      }
      return;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const finalText = textOf(event.message);
      if (finalText) stream.buffer = finalText;
    }
  }
  async function runChat(accountId: number, row: Conversation, chatId: string, messages: TurnMessages, messageIds: string[], send: ChannelTransport, target: ChannelTarget, isNew: boolean) {
    await host.server.waitForIdle(accountId, chatId);
    const runId = randomUUID(), before = (await host.chats.listAllMessageRows(accountId, chatId)).length;
    runReactions.set(chatId, [...messageIds]);
    requesters.set(chatId, (messages[1].metadata!.channel as {senderId: string}).senderId);
    const indicator = typingFor(chatId, send, target);
    await indicator.start();
    activeStreams.set(streamKey(accountId, chatId), {accountId, row, chatId, runId, send, target, buffer: '', lastSent: '', flushing: Promise.resolve(), closed: false});
    let failure: unknown;
    try {
      await host.server.begin(accountId, chatId, messages);
      await host.server.waitForIdle(accountId, chatId);
    } catch (error) {
      host.logger.warn('[Channels] channel run failed', {accountId, chatId, error});
      failure = error ?? new Error('The run failed');
    } finally {
      await closeStream(accountId, chatId);
      indicator.stop();
      if (typing.get(chatId) === indicator) typing.delete(chatId);
    }
    await finishRun(accountId, row, chatId, runId, before, send, target, failure !== undefined);
    // Discord names a thread it started by its time; the chat's title says what it is about.
    const title = isNew && target.platform === 'discord' && isDiscordNativeThread(target.transportThreadId) ? host.chats.get(accountId, chatId)?.title?.trim() : undefined;
    if (title) await quietly(() => send.nameThread?.(target, title.slice(0, 100)));
  }
  /** A run's end in the channel (7): its last reply through the outbox, or one plain line when it left none because it failed or
   * was stopped; then any generated files/screenshots via `postFiles`; then the reactions settle. A reply that cannot be delivered
   * is said once (the outbox), never twice. */
  async function finishRun(accountId: number, row: Conversation, chatId: string, runId: string, before: number, send: ChannelTransport, target: ChannelTarget, failed: boolean) {
    const rows = (await host.chats.listAllMessageRows(accountId, chatId)).slice(before), status = host.chats.get(accountId, chatId)?.status, ok = !failed && status === 'idle';
    const said = textOf(rows.map(entry => entry.msg).findLast(msg => (msg as {role?: string}).role === 'assistant') ?? {});
    const collected = send.postFiles && !isUnpaired(row.scope_key)
      ? await collectOutboundArtifacts(said, rows, host.attachments.folder(accountId, chatId)).catch(error => {
        host.logger.warn('[Channels] outbound artifact scan failed', {accountId, chatId, error});
        return {files: [], uploadedRefs: new Set<string>()};
      })
      : {files: [], uploadedRefs: new Set<string>()};
    const cleaned = cleanText(said, collected.uploadedRefs);
    const reply = ok || cleaned ? (cleaned || 'Done.') : !failed && (status === 'interrupted' || status === 'aborted') ? CHANNEL_TEXT.runStopped : CHANNEL_TEXT.runFailed;
    const outboxId = outbox.enqueue({accountId, connectionId: row.connection_id, conversationId: row.id, sessionId: chatId, runId, desiredText: reply, final: true});
    try {
      await outbox.deliver(accountId, target, {outboxId, text: reply, isFinal: true});
    } catch (error) {
      host.logger.warn('[Channels] reply not delivered', {accountId, chatId, error});
      await outbox.tellUndelivered(accountId, outboxId, target, () => error instanceof Error ? error.message : String(error));
    }
    if (collected.files.length && send.postFiles) {
      try {
        await send.postFiles(target, collected.files, '');
      } catch (error) {
        host.logger.warn('[Channels] outbound file upload failed', {accountId, chatId, count: collected.files.length, error});
      }
    }
    for (const id of runReactions.get(chatId) ?? []) {
      await quietly(() => send.removeReaction?.(target, id, 'eyes'));
      await quietly(() => send.removeReaction?.(target, id, 'question'));
      if (ok) await quietly(() => send.addReaction?.(target, id, 'check'));
    }
    runReactions.delete(chatId);
    requesters.delete(chatId);
  }
  /** The final reply's text (7): uploaded artifact links become clean `📎 <name>` notes, un-uploaded local attachment lines
   * are removed, blank runs shortened, and a trailing partial tag dropped. */
  const cleanText = (text: string, uploadedRefs?: ReadonlySet<string>) => {
    const withUploaded = uploadedRefs?.size
      ? text.replace(LOCAL_ARTIFACT_LINK_RE, (full, label: string, ref: string) =>
        uploadedRefs.has(ref) ? `📎 ${(label || path.basename(ref)).trim()}` : full)
      : text;
    return withUploaded.replace(/^.*\]\((?:\.\/)?(?:attachments|artifacts|tmp)\/[^)]*\).*$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/<[a-z_]*$/i, '').trim();
  };

  // --- questions and approvals (6) ---------------------------------------------------------------------------------

  const noLongerPending = (accountId: number, conversationId: string) =>
    db(accountId).prepare('UPDATE channel_conversations SET pending_tool_call_id = NULL, pending_kind = NULL, pending_requester_id = NULL, updated_at = unixepoch() WHERE id = ?').run(conversationId);
  /** A card's text and buttons by its kind (6); a button's value is the call's reference and its choice. */
  function suspensionCard(suspension: Suspension): {text: string; buttons: {label: string; value: string; style?: string}[]; options: string[]} {
    const value = (choice: string) => `card:${shortIdRef(suspension.toolCallId)}:${choice}`, request = (suspension.request ?? {}) as {scope?: unknown; reason?: unknown; title?: string; message?: string; questions?: {header?: string; question?: string; options?: {label: string}[]}[]};
    // What Allow does, in the card's own words (a routine's says what it will run unattended, and with what access).
    if (suspension.kind === 'approval') return {text: ['*Guard approval required*', host.approvalScope(request.scope), typeof request.reason === 'string' ? request.reason.trim() : ''].filter(Boolean).join('\n'), options: [],
      buttons: [{label: 'Allow once', value: value('allow'), style: 'primary'}, {label: 'Deny', value: value('deny'), style: 'danger'}]};
    if (suspension.kind === 'action-confirmation') return {text: [`*${pairingLabel(request.title ?? 'Review action')}*`, request.message?.trim()].filter(Boolean).join('\n'), options: [],
      buttons: [{label: 'Confirm', value: value('confirm'), style: 'primary'}, {label: 'Cancel', value: value('cancel')}]};
    const [asked, ...others] = request.questions ?? [], options = (asked?.options ?? []).slice(0, 5).map(option => option.label);
    return {text: [`*${pairingLabel(asked?.header ?? 'Question')}*`, asked?.question?.trim(), ...others.map(other => `• ${pairingLabel(other.header ?? 'Question')}: ${other.question?.trim() ?? ''}`)].filter(Boolean).join('\n'),
      options, buttons: options.map((label, index) => ({label, value: value(`answer:${index}`)}))};
  }
  /** A channel chat's run paused for an answer (6): recorded on its conversation, asked in the channel with a card (or as
   * text when the card fails), typing cleared, and 👀 made ❓. A chat that is not a channel's is not this module's. */
  async function suspended(accountId: number, chatId: string, suspension: Suspension) {
    const row = db(accountId).prepare('SELECT * FROM channel_conversations WHERE session_id = ? ORDER BY COALESCE(last_inbound_at, 0) DESC, rowid DESC LIMIT 1').get(chatId) as Conversation | undefined;
    const send = row && transport(accountId, row.connection_id);
    if (closing || !row || !send || suspension.resolvedAt) return;
    const target = targetOf(row), requester = requesters.get(chatId) || null, card = suspensionCard(suspension), hints = SUSPENSION_HINTS[suspension.kind] ?? SUSPENSION_HINTS['ask-user-question']!;
    db(accountId).prepare('UPDATE channel_conversations SET pending_tool_call_id = ?, pending_kind = ?, pending_requester_id = ?, updated_at = unixepoch() WHERE id = ?').run(suspension.toolCallId, suspension.kind, requester, row.id);
    const lead = row.kind === 'group' ? formatChannelMention(target.platform, requester ?? undefined) : null, text = [lead, card.text].filter(Boolean).join('\n');
    try {
      if (!send.postPrompt) throw new Error('This connection shows no cards');
      await send.postPrompt(target, {text: `${text}\n\n${hints.card}`, buttons: card.buttons});
    } catch (error) {
      host.logger.warn('[Channels] question card failed; asking in text', {accountId, chatId, error});
      await send.post(target, {markdown: [text, hints.text || card.options.map((option, index) => `${index + 1}. ${option}`).join('\n')].filter(Boolean).join('\n\n')});
    }
    typing.get(chatId)?.stop();
    await quietly(() => send.clearTyping?.(target));
    for (const id of runReactions.get(chatId) ?? []) {
      await quietly(() => send.removeReaction?.(target, id, 'eyes'));
      await quietly(() => send.addReaction?.(target, id, 'question'));
    }
  }
  /** An answer given from the channel: the run goes on. A run this daemon still holds delivers its own reply (runChat); one
   * that re-enters after a restart has its reply delivered here. */
  async function answered(accountId: number, row: Conversation, chatId: string, messageIds: string[], send: ChannelTransport, target: ChannelTarget, answer: () => Promise<void>) {
    const before = runReactions.has(chatId) ? 0 : (await host.chats.listAllMessageRows(accountId, chatId)).length;
    await answer();
    const live = runReactions.get(chatId);
    if (live) live.push(...messageIds);
    else runReactions.set(chatId, [...messageIds]);
    // The run this daemon holds goes on, typing again.
    if (live) await typing.get(chatId)?.start();
    if (!live) queueRun(accountId, row.id, async () => {
      await host.server.waitForIdle(accountId, chatId);
      await finishRun(accountId, row, chatId, randomUUID(), before, send, target, false);
    });
  }
  /** A chat's change (`session:updated`): a question or approval its channel waits on was answered elsewhere (the Aux app,
   * the phone) or went with its run. The conversation stops waiting on it, so its next message reaches the chat and a /stop
   * stops it, and a run still going here types again. */
  async function suspensionChanged(accountId: number, chatId: string, suspension: Suspension | null | undefined) {
    const row = db(accountId).prepare('SELECT id, pending_tool_call_id FROM channel_conversations WHERE session_id = ? AND pending_tool_call_id IS NOT NULL').get(chatId) as Conversation | undefined;
    if (!row || (suspension && !suspension.resolvedAt && suspension.toolCallId === row.pending_tool_call_id)) return;
    noLongerPending(accountId, row.id);
    if (runReactions.has(chatId)) await typing.get(chatId)?.start();
  }
  /** A press on a card's button (6): counts only from the requester (a principal when none is recorded), while the same call
   * is still open; the card is removed and the run resumes with the choice. */
  async function handleSuspensionAction(accountId: number, action: {connectionId: string; transportThreadId: string; messageId: string; userId: string; value: string}) {
    const match = SUSPENSION_CHOICE.exec(action.value);
    if (!match) return undefined;
    const row = (db(accountId).prepare('SELECT * FROM channel_conversations WHERE connection_id = ? AND pending_tool_call_id IS NOT NULL').all(action.connectionId) as Conversation[])
      .find(entry => shortIdRef(entry.pending_tool_call_id!) === match[1]);
    const chat = row?.session_id ? host.chats.get(accountId, row.session_id) : undefined, send = transport(accountId, action.connectionId);
    if (!row || !send || !chat?.suspension || chat.suspension.resolvedAt || chat.suspension.toolCallId !== row.pending_tool_call_id) return undefined;
    const may = row.pending_requester_id ? action.userId === row.pending_requester_id : !isUnpaired(row.scope_key) && !!host.store.getPrincipal(accountId, action.connectionId, action.userId);
    const response = may ? suspensionResponseFromChoice(row.pending_kind ?? '', chat.suspension.request as never, match[2]!) : null;
    if (!response) return undefined;
    const toolCallId = row.pending_tool_call_id!, target = targetOf(row);
    noLongerPending(accountId, row.id);
    await quietly(() => send.deleteMessage?.(target, action.messageId));
    await answered(accountId, row, chat.id, [], send, target, () => host.server.resolveSuspension(accountId, chat.id, toolCallId, response));
    return undefined;
  }

  // --- commands (3.4) ----------------------------------------------------------------------------------------------

  const relative = (at: Date | string | undefined) => {
    const ms = Date.now() - new Date(at ?? Date.now()).getTime();
    return ms < 45_000 ? 'a few seconds ago' : ms < 90_000 ? 'a minute ago' : ms < 2_700_000 ? `${Math.round(ms / 60_000)} minutes ago` : ms < 5_400_000 ? 'an hour ago' : `${Math.round(ms / 3_600_000)} hours ago`;
  };
  const providerName = (provider: string) => provider.charAt(0).toUpperCase() + provider.slice(1);
  /** When a usage window starts again, from now. */
  const until = (at: number) => {
    const minutes = Math.max(1, Math.round((at * 1000 - Date.now()) / 60_000));
    return minutes < 90 ? `${minutes} min` : minutes < 2880 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`;
  };
  /** A command from the channel (3.4), by the sender `who`, or a picker card's press (`ref`, the chosen row). The answer's
   * text is the text form; on Telegram `/model`, `/effort` and `/sessions` also give a card whose buttons choose. */
  async function runCommand(accountId: number, row: Conversation, who: {platform: ChannelPlatform; direct: boolean; senderId: string}, command: {name: string; arg?: string; ref?: string}): Promise<{text: string; card?: PickerCard} | undefined> {
    if (command.name === 'unknown') return who.direct ? {text: ['Commands:', '', ...CHANNEL_COMMANDS.map(entry => `- /${entry.key} — ${entry.meaning}`)].join('\n')} : undefined;
    // A sender who is not paired changes nothing about the chat that answers them, and is not shown the account's models.
    if (isUnpaired(row.scope_key) && SETTINGS_COMMANDS.has(command.name)) return {text: UNPAIRED_TEXT.settings};
    const chat = row.session_id ? host.chats.get(accountId, row.session_id) : undefined;
    if (!chat) return {text: 'No active session yet — send a message first.'};
    const models = await host.models(accountId).listAvailable(), current = models.find(model => model.provider === chat.model?.provider && model.id === chat.model?.modelId);
    const effort = chat.model?.thinkingLevel ?? 'off', telegram = who.platform === 'telegram';
    const picker = (kind: PickerKind, text: string, rows: {label: string; ref: string}[]): PickerCard =>
      ({text, rows: rows.map(entry => [{label: entry.label, value: pickerValue(kind, who.senderId, chat.id, entry.ref)}])});
    if (command.name === 'usage') {
      const used = chat.contextWindow?.usedTokens ?? 0, total = chat.contextWindow?.totalTokens ?? current?.contextWindow ?? 0;
      // A plan that doesn't answer leaves the context alone.
      const windows = await host.usage(accountId, chat).catch(error => (host.logger.warn('[Channels] plan usage not read', {accountId, error}), []));
      return {text: [`Model: ${chat.model?.modelId ?? 'unknown'} · effort ${effort}`, '', `Context: ${used.toLocaleString('en-US')} / ${total.toLocaleString('en-US')} tokens (${total ? Math.round(used / total * 100) : 0}%)`,
        ...windows.length ? ['', 'Usage:', ...windows.map(window => `- ${window.label}: ${Math.round(window.usedPercent)}% used${window.resetsAt ? `, resets in ${until(window.resetsAt)}` : ''}`)] : []].join('\n')};
    }
    if (command.name === 'model') {
      const byRef = (ref: string) => models.find(model => shortIdRef(`${model.provider}/${model.id}`) === ref);
      if (command.arg || command.ref) {
        const chosen = command.ref ? byRef(command.ref) : /^\d+$/.test(command.arg!) ? models[Number(command.arg) - 1] : models.find(model => model.id === command.arg || `${model.provider}/${model.id}` === command.arg);
        if (!chosen) return {text: `Unknown model: ${command.arg ?? 'that one'}. Send /model to see the list.`};
        host.chats.update(accountId, chat.id, {model: {provider: chosen.provider, modelId: chosen.id, thinkingLevel: effort}});
        return {text: `Switched to ${chosen.name} · effort ${effort}.`};
      }
      const head = `Model: ${current?.name ?? chat.model?.modelId ?? 'unknown'} (${providerName(chat.model?.provider ?? '')}) · effort ${effort}`, listed = models.slice(0, 12);
      const named = (model: typeof listed[number]) => `${model === current ? '✓ ' : ''}${model.name}`, label = (model: typeof listed[number]) => `${named(model)} (${providerName(model.provider)})`;
      // One provider's card names it once, as today's does; across providers each row says whose it is.
      const [only, ...others] = new Set(models.map(model => model.provider));
      const card = others.length ? {text: `${head}\n\nChoose a model · ${models.length} in all`, label} : {text: `${head}\n\n${providerName(only ?? '')} · ${models.length} models`, label: named};
      return {text: [head, '', ...listed.map((model, index) => `${index + 1}. ${label(model)}`)].join('\n'),
        ...telegram ? {card: picker('m', card.text, listed.map(model => ({label: card.label(model), ref: shortIdRef(`${model.provider}/${model.id}`)})))} : {}};
    }
    if (command.name === 'effort') {
      const levels = current?.availableThinkingLevels ?? ['off'], level = command.ref ?? command.arg;
      if (!level) return {text: `Effort: ${effort}\n\nSupported effort levels: ${levels.join(', ')}.`,
        ...telegram ? {card: picker('e', `Effort: ${effort}`, levels.map(entry => ({label: `${entry === effort ? '✓ ' : ''}${entry}`, ref: entry})))} : {}};
      if (!levels.includes(level)) return {text: `Supported effort levels: ${levels.join(', ')}.`};
      host.chats.update(accountId, chat.id, {model: {...chat.model, thinkingLevel: level}});
      return {text: `Effort set to ${level}.`};
    }
    if (command.name === 'sessions') {
      const sessions = (db(accountId).prepare('SELECT DISTINCT session_id FROM channel_conversations WHERE scope_key = ? AND session_id IS NOT NULL ORDER BY rowid').all(row.scope_key) as {session_id: string}[])
        .map(entry => host.chats.get(accountId, entry.session_id)).filter((entry): entry is Chat => !!entry && !entry.archivedAt).slice(0, 8);
      if (command.arg || command.ref) {
        const chosen = command.ref ? sessions.find(entry => shortIdRef(entry.id) === command.ref) : sessions[Number(command.arg) - 1];
        if (!chosen) return {text: 'Send /sessions and pick a number from the list.'};
        if (chosen.id === chat.id) return {text: 'Already the active session.'};
        if (host.server.isRunning(accountId, chat.id)) return {text: 'Can\'t switch while the current session is running.'};
        db(accountId).prepare('UPDATE channel_conversations SET session_id = ?, updated_at = unixepoch() WHERE id = ?').run(chosen.id, row.id);
        return {text: `Switched to: ${chosen.title ?? 'Untitled'}. Context continues from that session.`};
      }
      const head = `Active session: ${chat.title ?? 'Untitled'}`, lines = sessions.map((entry, index) => `${entry.id === chat.id ? '✓ ' : ''}${index + 1}. ${entry.title ?? 'Untitled'} · ${relative(entry.updatedAt)}`);
      return {text: [head, '', ...lines].join('\n'),
        ...telegram ? {card: picker('c', `${head}\n\nChoose a session · ${sessions.length} total`, lines.map((label, index) => ({label, ref: shortIdRef(sessions[index]!.id)})))} : {}};
    }
    return undefined;
  }
  /** A press on a picker card (3.4): counts only from the requester the card was made for, who may still use the bot, while
   * their conversation in that thread is still on the card's chat; the card is then edited in place to the answer. */
  async function handlePickerAction(accountId: number, action: {connectionId: string; transportThreadId: string; messageId: string; userId: string; value: string}) {
    const [, kind, requester, chatRef, ref] = PICKER_CHOICE.exec(action.value) as unknown as [string, PickerKind, string, string, string];
    const send = transport(accountId, action.connectionId);
    if (!send || requester !== shortIdRef(action.userId)) return undefined;
    const paired = !!host.store.getPrincipal(accountId, action.connectionId, action.userId), target = {transportThreadId: action.transportThreadId};
    const row = (db(accountId).prepare('SELECT * FROM channel_conversations WHERE connection_id = ? AND transport_thread_id = ? ORDER BY COALESCE(last_inbound_at, 0) DESC, rowid DESC')
      .all(action.connectionId, action.transportThreadId) as Conversation[]).find(entry => isUnpaired(entry.scope_key) !== paired);
    const policy = host.store.getConnectionPolicy(accountId, action.connectionId), direct = row?.kind === 'direct';
    if (!row || !(paired || (direct ? policy.dm.access : policy.group.access) === 'everyone')) return undefined;
    if (!row.session_id || shortIdRef(row.session_id) !== chatRef) return void await send.edit(target, action.messageId, {markdown: 'Active session changed. Open the picker again.'});
    const answer = await runCommand(accountId, row, {platform: row.platform as ChannelPlatform, direct, senderId: action.userId}, {name: PICKER_COMMANDS[kind], ref});
    if (answer) await send.edit(target, action.messageId, {markdown: answer.text});
    return undefined;
  }

  // --- pairing (5) -------------------------------------------------------------------------------------------------

  function challenge(event: ChannelEvent, connection: Connection, _key: string) {
    const {accountId, connectionId} = event, rows = db(accountId), now = Date.now(), who = `${connectionId}:${event.sender.id}`;
    rows.prepare('DELETE FROM channel_pairing_requests WHERE expires_at <= ?').run(now);
    if ((lockouts.get(who) ?? 0) > now) return;
    lockouts.delete(who);
    const tried = [...recent(attempts, who, now, ATTEMPT_WINDOW_MS), now];
    attempts.set(who, tried);
    if (tried.length > ATTEMPTS) {
      lockouts.set(who, now + LOCKOUT_MS);
      return;
    }
    const held = JSON.stringify(event), open = rows.prepare('SELECT id FROM channel_pairing_requests WHERE connection_id = ? AND sender_id = ?').get(connectionId, event.sender.id) as {id: string} | undefined;
    if (open) return void rows.prepare('UPDATE channel_pairing_requests SET last_seen_at = ?, sender_name = ?, inbound_event_json = ? WHERE id = ?').run(now, event.sender.displayName, held, open.id);
    if (((rows.prepare('SELECT count(*) AS n FROM channel_pairing_requests WHERE connection_id = ?').get(connectionId) as {n: number}).n) >= OPEN_REQUESTS) return;
    const id = randomUUID();
    rows.prepare(`INSERT INTO channel_pairing_requests (id, connection_id, sender_id, sender_name, transport_thread_id, transport_channel_id, inbound_event_json, created_at, last_seen_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, connectionId, event.sender.id, event.sender.displayName, event.conversation.transportThreadId, event.conversation.transportChannelId, held, now, now, now + PAIRING_TTL_MS);
    void track(sendChallenge(accountId, connection, id, event).catch(error => host.logger.warn('[Channels] pairing challenge failed', {accountId, connectionId, error})));
  }

  async function sendChallenge(accountId: number, connection: Connection, requestId: string, event: ChannelEvent) {
    const send = transport(accountId, connection.id);
    if (!send) return;
    const platform = event.platform, name = pairingLabel(event.sender.displayName), to = {transportThreadId: event.conversation.transportThreadId, transportChannelId: event.conversation.transportChannelId};
    const approvers = host.store.listPrincipals(accountId, connection.id).filter(principal => principal.canApprovePairing && principal.senderId !== event.sender.id);
    const asked = `${mention(platform, event.sender)}, your pairing request is waiting for an approver to respond.`;
    const ownerText = `${mention(platform, event.sender)}, the bot owner can approve your pairing request in Aux under Settings > Channels > bot settings > Pairing.`;
    const {messageId} = await send.post(to, {markdown: approvers.length ? asked : ownerText});
    db(accountId).prepare('UPDATE channel_pairing_requests SET prompt_message_id = ? WHERE id = ?').run(messageId, requestId);
    await host.notify(accountId, {title: 'New pairing request', message: `${name} wants to message your ${PLATFORM_NAMES[platform]} bot.`, contextMessage: 'Approve or ignore it in Settings > Channels > Pairing.',
      requireInteraction: true, connectionId: connection.id}).catch(() => {});
    const ref = shortIdRef(requestId), prompts: {approverId: string; transportThreadId: string; messageId: string}[] = [];
    for (const approver of approvers) {
      try {
        const sent = await send.postPairingPrompt?.(approver.senderId, {text: `${name} wants to use Aux.`,
          buttons: [{label: 'Approve', value: `approve:${ref}`, style: 'primary'}, {label: 'Deny', value: `deny:${ref}`, style: 'danger'}]});
        if (sent) prompts.push({approverId: approver.senderId, transportThreadId: sent.transportThreadId, messageId: sent.messageId});
      } catch (error) {
        host.logger.warn('[Channels] pairing approval message failed', {accountId, error});
      }
    }
    db(accountId).prepare('UPDATE channel_pairing_requests SET approval_prompts_json = ? WHERE id = ?').run(JSON.stringify(prompts), requestId);
    if (approvers.length && !prompts.length) await send.edit(to, messageId, {markdown: ownerText});
  }

  type PairingRow = {id: string; connection_id: string; sender_id: string; sender_name: string | null; transport_thread_id: string; transport_channel_id: string | null; prompt_message_id: string | null;
    approval_prompts_json: string; inbound_event_json: string | null; expires_at: number};
  /** A press on an approval message (5): counts only from an approver's own message, on an open request. */
  async function handlePairingAction(accountId: number, action: {connectionId: string; transportThreadId: string; messageId: string; userId: string; userName?: string; value: string}) {
    const decision = decodePairingDecision(action.value);
    if (!decision) return undefined;
    const approver = host.store.getPrincipal(accountId, action.connectionId, action.userId);
    const request = (db(accountId).prepare('SELECT * FROM channel_pairing_requests WHERE connection_id = ? AND expires_at > ?').all(action.connectionId, Date.now()) as PairingRow[])
      .find(entry => shortIdRef(entry.id) === decision.requestRef);
    if (!approver?.canApprovePairing || !request || request.sender_id === action.userId) return undefined;
    const prompts = JSON.parse(request.approval_prompts_json) as {approverId: string; messageId: string}[];
    if (!prompts.some(prompt => prompt.approverId === action.userId && prompt.messageId === action.messageId)) return undefined;
    const by = pairingLabel(action.userName ?? action.userId);
    return decision.decision === 'approve' ? approve(accountId, request, `${by} approved this request.`) : reject(accountId, request, `${by} denied this request.`);
  }

  async function approve(accountId: number, request: PairingRow, approvedText = 'An Aux admin approved this request.') {
    const event = request.inbound_event_json ? JSON.parse(request.inbound_event_json) as ChannelEvent : undefined;
    // Paired, and no more: who else may approve pairings is the owner's to say (Settings, or the owner given at creation).
    host.store.upsertPrincipal(accountId, {connectionId: request.connection_id, senderId: request.sender_id, displayName: request.sender_name});
    db(accountId).prepare('DELETE FROM channel_pairing_requests WHERE id = ?').run(request.id);
    attempts.delete(`${request.connection_id}:${request.sender_id}`);
    const send = transport(accountId, request.connection_id), platform = (event?.platform ?? send?.platform ?? 'telegram') as ChannelPlatform;
    if (send) {
      const to = {transportThreadId: request.transport_thread_id, transportChannelId: request.transport_channel_id}, text = `${mention(platform, {id: request.sender_id, displayName: request.sender_name ?? request.sender_id})}, you now have access. Aux is running your request.`;
      if (request.prompt_message_id) await send.edit(to, request.prompt_message_id, {markdown: text});
      else await send.post(to, {markdown: text});
      for (const prompt of JSON.parse(request.approval_prompts_json) as {transportThreadId: string; messageId: string}[]) await send.edit({transportThreadId: prompt.transportThreadId}, prompt.messageId, {markdown: approvedText});
    }
    if (event) acceptInboundEvent(event);
    return undefined;
  }
  async function reject(accountId: number, request: PairingRow, deniedText = 'An Aux admin denied this request.') {
    db(accountId).prepare('DELETE FROM channel_pairing_requests WHERE id = ?').run(request.id);
    const send = transport(accountId, request.connection_id), event = request.inbound_event_json ? JSON.parse(request.inbound_event_json) as ChannelEvent : undefined;
    if (!send) return undefined;
    const platform = (event?.platform ?? send.platform) as ChannelPlatform, to = {transportThreadId: request.transport_thread_id, transportChannelId: request.transport_channel_id};
    if (request.prompt_message_id) await send.edit(to, request.prompt_message_id, {markdown: `${mention(platform, {id: request.sender_id, displayName: request.sender_name ?? request.sender_id})}, an approver denied your pairing request.`});
    for (const prompt of JSON.parse(request.approval_prompts_json) as {transportThreadId: string; messageId: string}[]) await send.edit({transportThreadId: prompt.transportThreadId}, prompt.messageId, {markdown: deniedText});
    return undefined;
  }
  /** Settings' approve and reject (by request id). */
  const pairingRequest = (accountId: number, connectionId: string, requestId: string) =>
    db(accountId).prepare('SELECT * FROM channel_pairing_requests WHERE id = ? AND connection_id = ?').get(requestId, connectionId) as PairingRow | undefined;

  /** A button press from a platform: a pairing decision, a picker's choice, else a question card's. */
  const handleAction = (accountId: number, action: Parameters<typeof handlePairingAction>[1]) =>
    decodePairingDecision(action.value) ? handlePairingAction(accountId, action) : PICKER_CHOICE.test(action.value) ? handlePickerAction(accountId, action) : handleSuspensionAction(accountId, action);

  return {
    acceptInboundEvent, handlePairingAction, handleAction, handleSessionEvent, suspended, suspensionChanged,
    approvePairing: async (accountId: number, connectionId: string, requestId: string) => {
      const request = pairingRequest(accountId, connectionId, requestId);
      if (!request) throw new Error('Pairing request not found or expired');
      await approve(accountId, request);
    },
    rejectPairing: async (accountId: number, connectionId: string, requestId: string) => {
      const request = pairingRequest(accountId, connectionId, requestId);
      if (!request) throw new Error('Pairing request not found or expired');
      await reject(accountId, request);
    },
    /** Waits for every batch, run and challenge in flight. */
    async settled() {
      while (work.size || batches.size) await Promise.allSettled([...work, ...batches.size ? [new Promise(resolve => setTimeout(resolve, 50))] : []]);
    },
    /** The channels stop: no more is admitted; pending batches are dropped; work in flight is waited for. */
    async close() {
      closing = true;
      for (const batch of batches.values()) timers.clear(batch.timer);
      batches.clear();
      for (const stream of activeStreams.values()) {
        stream.closed = true;
        if (stream.timer) { clearTimeout(stream.timer); stream.timer = undefined; }
      }
      activeStreams.clear();
      await Promise.allSettled([...work]);
    },
  };
}
