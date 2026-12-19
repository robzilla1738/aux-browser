import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createOutbox} from '../src/channels/outbox.ts';
import {createPipeline} from '../src/channels/pipeline.ts';
import {STATE_DDL} from '../src/data/schema/ddl.ts';

export const GROUP = {transportThreadId: 'telegram:-100', transportChannelId: 'telegram:-100', kind: 'group', isThread: false};
export const DIRECT = {transportThreadId: 'telegram:77', transportChannelId: 'telegram:77', kind: 'direct', isThread: false};
export const OWNER = {id: 'owner', displayName: 'Robin', isBot: false}, STRANGER = {id: 'stranger', displayName: 'Sam', isBot: false};

/**
 * `models`: the account's models; a provider named `claude-code` is a local agent CLI's. `usual`: its default model.
 * `transport`: methods added to the stand-in transport, or replacing its own. `realOutbox`: replies go through the real
 * outbox (and so the transport's `post`) instead of being dropped. `run`: what a begun turn does, given the chat and its
 * rows; by default it replies "Noted." and leaves the chat idle. `usage`: the plan usage windows `/usage` is given.
 */
export function channel({platform = 'telegram', access = 'everyone', whileRunning = 'queue', models = [{provider: 'openai', id: 'gpt-x', name: 'GPT X'}], usual = {provider: 'openai', modelId: 'gpt-x'},
  transport: extra = {}, realOutbox = false, run = ({reply}) => reply('Noted.'), folder = () => '/nonexistent', usage = []} = {}) {
  // The chats are kept in a map here, so a conversation's chat is not a row its foreign key can find.
  const db = new DatabaseSync(':memory:', {enableForeignKeyConstraints: false});
  for (const statement of STATE_DDL) db.exec(statement);
  db.prepare("INSERT INTO channel_connections (id, platform, display_name, enabled) VALUES ('c1', ?, 'Bot', 1)").run(platform);
  const principals = new Set(['owner']), approvers = new Set(['owner']), chats = new Map(), rows = new Map(), runs = [], turns = [], steered = [], framed = [], running = new Set(), failures = [], posted = [], calls = [], suspensions = [];
  const local = selection => !selection || selection.provider === 'claude-code';
  const senderOf = messages => messages.at(-1).metadata.channel.senderId;
  const host = {
    database: () => db, logger: {warn: (message, fields) => void failures.push(fields?.error ?? message)},
    store: {getConnection: () => ({id: 'c1', platform, enabled: true, configJson: {projectId: null}, botName: 'AuxBot'}),
      getConnectionPolicy: () => ({dm: {access}, group: {access, requireMention: true}, delivery: {whileRunning, interruptCommands: ['/stop'], debounceMs: 0}}),
      getPrincipal: (_accountId, _connectionId, senderId) => principals.has(senderId) ? {canApprovePairing: approvers.has(senderId)} : undefined,
      listPrincipals: () => [...principals].map(senderId => ({senderId, displayName: senderId, canApprovePairing: approvers.has(senderId)})),
      upsertPrincipal: (_accountId, {senderId}) => void principals.add(senderId), setPrincipalPairingApproval: (_accountId, _connectionId, senderId, can) => void (can ? approvers.add(senderId) : approvers.delete(senderId))},
    chats: {get: (_accountId, id) => chats.get(id), getByChannelRouteKey: (_accountId, key) => [...chats.values()].find(chat => chat.channelRouteKey === key), listAllMessageRows: (_accountId, id) => rows.get(id) ?? [],
      insert: (_accountId, options) => (chats.set(`chat-${chats.size + 1}`, {id: `chat-${chats.size + 1}`, status: 'idle', ...options}), [...chats.values()].at(-1)),
      update: (_accountId, id, fields) => void chats.set(id, {...chats.get(id), ...fields})},
    server: {
      async begin(_accountId, chatId, messages) {
        runs.push([chatId, senderOf(messages)]);
        turns.push({chatId, messages});
        const kept = rows.get(chatId) ?? rows.set(chatId, []).get(chatId);
        kept.push(...messages.map(msg => ({msg})));
        await run({chatId, messages, reply: text => void kept.push({msg: {role: 'assistant', content: [{type: 'text', text}]}}), status: status => void chats.set(chatId, {...chats.get(chatId), status})});
      },
      steer: async (_accountId, chatId, messages) => void (steered.push([chatId, senderOf(messages)]), turns.push({chatId, messages, steer: true})),
      interruptSteer: async (_accountId, chatId, messages) => void turns.push({chatId, messages, interrupt: true}), waitForIdle: async () => {}, isRunning: (_accountId, chatId) => running.has(chatId), acceptsSteering: async () => true,
      resolveSuspension: async (_accountId, chatId, toolCallId, response) => void suspensions.push([chatId, toolCallId, response]), rejectSuspension: async (_accountId, chatId, toolCallId, error) => void suspensions.push([chatId, toolCallId, {error}])},
    models: () => ({listAvailable: async () => models}), usage: async () => usage, defaultModel: () => usual, notify: async () => {},
    // As the daemon answers it (namespaces/agent-server.ts): the chat's own model, the default, then the first that is no CLI's.
    answersOnlyModel: async (_accountId, own) => {
      const first = models.find(model => !local(model));
      return !local(own) ? own : !local(usual) ? usual : first && {provider: first.provider, modelId: first.id};
    },
    frame: input => (framed.push(input), input.text),
    context: input => ({kind: input.isNewChat ? 'channel_context' : 'channel_sender_context', text: `sender ${input.user.id} access=${input.user.access} approver=${input.user.canApprovePairing}`, metadata: {platform: input.platform, conversationKind: input.chatType}, input}),
    attachments: {folder, awaited: write => write()}, approvalScope: scope => `scope: ${JSON.stringify(scope)}`,
  };
  let made = 0;
  const logged = name => async (...args) => void calls.push([name, ...args.slice(1)]);
  const transport = {platform, post: async (_target, message) => (posted.push(message.markdown), {messageId: `m${++made}`}), edit: async (_target, id, message) => void calls.push(['edit', id, message.markdown]),
    addReaction: logged('react'), removeReaction: logged('unreact'), deleteMessage: logged('delete'), ...extra};
  const outbox = realOutbox ? createOutbox({database: () => db, transport: () => transport, closing: () => false, onRetry: (_accountId, outboxId) => void calls.push(['retry', outboxId])})
    : {enqueue: () => 'o1', deliver: async () => ({platformMessageIds: []}), tellUndelivered: async () => false};
  const pipeline = createPipeline(host, outbox, () => transport);
  let sent = 0;
  /** One message, handed on and run. `failing`: the failures the logger is expected to hold afterwards. */
  const say = async (sender, text, {conversation = platform === 'telegram' ? GROUP : undefined, addressed = true, attachments = [], failing = []} = {}) => {
    pipeline.acceptInboundEvent({accountId: 0, connectionId: 'c1', platform, receivedAt: Date.now(), conversation, sender,
      message: {id: `message-${++sent}`, text, mention: {addressed, ...addressed ? {reason: 'native'} : {}}, mentions: []}, attachments});
    await pipeline.settled();
    assert.deepEqual(failures.splice(0).map(failure => failure instanceof Error ? failure.message : failure), failing);
  };
  const conversations = () => db.prepare('SELECT scope_key, session_id FROM channel_conversations ORDER BY rowid').all().map(row => ({...row}));
  return {say, db, pipeline, outbox, chats, rows, runs, turns, steered, framed, running, principals, approvers, conversations, posted, calls, suspensions};
}
