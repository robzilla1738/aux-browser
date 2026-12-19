import type {DatabaseSync} from 'node:sqlite';
import type {OutboundAttachment} from './attachments.ts';
import * as helpers from './helpers.ts';
import {createOutbox, undeliveredText, type ChannelTarget, type ChannelTransport} from './outbox.ts';
import {createPipeline, type ChannelEvent, type ChannelHost} from './pipeline.ts';
import {createPlatformRuntime, type PlatformRuntime} from './platforms.ts';
import type {ChannelSecrets} from './secrets.ts';
import {channelTimers} from './timers.ts';
import {SecretReferenceError} from '../secret-references.ts';

export const AUX_CHANNEL_ADMISSION_CLOSED = 'AUX_CHANNEL_ADMISSION_CLOSED';

/** 7.3 step 8.2: a failure's text, classified case-insensitively as a whole word; anything else is retried. */
const FINAL: [RegExp, string][] = [
  [/\b(invalid_auth|token_expired|not_authed|unauthorized|telegram_bot_identity_invalid|4004|401)\b|missing bot token|missing slack app token/i, 'AUTH_INVALID'],
  [/\b(account_inactive|token_revoked)\b/i, 'AUTH_REVOKED'],
  [/\bmissing_scope\b/i, 'MISSING_SCOPE'],
  [/\b(telegram_groups_disabled|telegram_privacy_mode)\b/i, 'MISSING_PERMISSION'],
  [/\b(4014|discord_message_content_intent)\b|\bdisallowed intents\b/i, 'MISSING_INTENT'],
  [/\b(discord_application_mismatch|discord_public_key_mismatch)\b/i, 'INVALID_PAYLOAD'],
];
export const failureCode = (text: string) => FINAL.find(([pattern]) => pattern.test(text))?.[1];
const SUPERSEDED = 'superseded', RETRY_CAP_MS = 60_000;
type StoredConnection = {id: string; platform?: string; enabled?: boolean; configJson: unknown; botUserId?: string | null; botName?: string | null};

export function createChannels(host: ChannelHost & {
  /** The write boundary's stop registration. */
  onStop(label: 'channels' | 'outbox', stop: () => Promise<void>): void;
  store: ChannelHost['store'] & {insertConnection(accountId: number, values: Record<string, unknown>): unknown; setConnectionPolicy(accountId: number, connectionId: string, policy: unknown): void;
    listConnections(accountId: number): {id: string; enabled: boolean; configJson: unknown}[]; updateConnection(accountId: number, id: string, changes: Record<string, unknown>): void};
  connectionConfigValid(config: unknown): boolean;
  /** The connections' secrets (secrets.ts); without them a connection's start fails "Missing bot token". */
  secrets?: ChannelSecrets;
  /** A token holding a 1Password reference, read as its connection starts (secret-references.ts). */
  resolveSecret?(value: string): Promise<string>;
}) {
  const runtimes = new Map<string, ChannelTransport>(), retries = new Map<string, NodeJS.Timeout>(), timers = channelTimers();
  /** Each connection's current instance (7.3 step 4), its reconnect timer and its failed attempts. */
  const instances = new Map<string, {runtime?: PlatformRuntime; aborted: boolean; held?: ChannelEvent[]}>(), reconnects = new Map<string, NodeJS.Timeout>(), attempts = new Map<string, number>();
  // A failed disconnect must keep the old transport reachable for retry without making it available for delivery.
  const retiring = new Map<string, {runtime: ChannelTransport; work?: Promise<boolean>}>();
  const key = (accountId: number, connectionId: string) => `${accountId}:${connectionId}`;
  let closing = false;
  const operations = new Set<Promise<unknown>>();
  const tracked = <T>(work: Promise<T>) => {
    const done = () => void operations.delete(work);
    operations.add(work);
    work.then(done, done);
    return work;
  };
  const transport = (accountId: number, connectionId: string) => runtimes.get(key(accountId, connectionId));
  const conversationTarget = (accountId: number) => (row: {conversation_id: string; connection_id: string}): ChannelTarget | undefined => {
    const found = host.database(accountId).prepare('SELECT * FROM channel_conversations WHERE id = ?').get(row.conversation_id) as
      {transport_thread_id: string; transport_channel_id: string; platform: string} | undefined;
    return found && {connectionId: row.connection_id, transportThreadId: found.transport_thread_id, transportChannelId: found.transport_channel_id, platform: found.platform as helpers.ChannelPlatform};
  };
  const retryLater = (accountId: number, outboxId: string, delayMs: number) => {
    timers.clear(retries.get(outboxId));
    retries.set(outboxId, timers.set(() => {
      retries.delete(outboxId);
      const target = conversationTarget(accountId);
      void outbox.recover(accountId, outboxId, target).then(() => {
        const row = outbox.row(accountId, outboxId);
        return row && outbox.tellUndelivered(accountId, outboxId, target(row), platform => undeliveredText(platform, 'network'));
      }).catch(error => host.logger.warn('[Channels] outbox retry failed', {accountId, outboxId, error}));
    }, delayMs).unref());
  };
  const outbox = createOutbox({database: host.database, transport, closing: () => closing, onRetry: retryLater});
  const pipeline = createPipeline(host, outbox, transport, timers);

  function initialize(accountId: number) {
    if (closing) return Promise.reject(new Error(AUX_CHANNEL_ADMISSION_CLOSED));
    return tracked(initializing(accountId));
  }
  async function initializing(accountId: number) {
    outbox.prune(accountId);
    const enabled = host.store.listConnections(accountId).filter(connection => connection.enabled);
    const outcomes = await Promise.allSettled(enabled.map(connection => startConnection(accountId, connection)));
    const failed = outcomes.filter(outcome => outcome.status === 'rejected').length;
    if (failed) host.logger.warn(`[Channels] ${failed} connection(s) failed to start`, {accountId});
    if (closing) return;
    const failures: unknown[] = [];
    await Promise.all(outbox.waiting(accountId).map(async row => {
      if (row.state === 'retry_wait') retryLater(accountId, row.id, Math.max(0, (row.next_attempt_at ?? 0) * 1000 - Date.now()));
      else await outbox.recover(accountId, row.id, conversationTarget(accountId)).catch(error => failures.push(error));
    }));
    if (failures.length) throw new AggregateError(failures, 'Aux outbox recovery failed');
  }
  /** One connection's start (7.3, "Starting one connection"): also Settings' restart and the reconnect timer. */
  function startConnection(accountId: number, connection: StoredConnection) {
    return closing ? Promise.reject(new Error(AUX_CHANNEL_ADMISSION_CLOSED)) : tracked(starting(accountId, connection));
  }
  async function starting(accountId: number, connection: StoredConnection) {
    if (!host.connectionConfigValid(connection.configJson)) {
      host.store.updateConnection(accountId, connection.id, {status: 'error', statusCode: 'INVALID_PAYLOAD', statusMessage: 'Invalid connection config'});
      throw new Error('Invalid connection config');
    }
    const k = key(accountId, connection.id);
    // A runtime the hook registered (a test's stand-in) is the connection's as it is.
    if (runtimes.has(k) && !instances.has(k)) return host.store.updateConnection(accountId, connection.id, {status: 'connected', statusCode: null, statusMessage: null});
    clearTimeout(reconnects.get(k));
    reconnects.delete(k);
    const stopped = stopInstance(k);
    const instance: {runtime?: PlatformRuntime; aborted: boolean; held?: ChannelEvent[]} = {aborted: false, held: []};
    instances.set(k, instance);
    const current = () => instances.get(k) === instance && !instance.aborted && !closing;
    // Register the pending start before yielding so removal can cancel it.
    try {
      await stopped;
    } catch (error) {
      if (instances.get(k) === instance) instances.delete(k);
      throw error;
    }
    if (!current()) throw new Error(SUPERSEDED);
    try {
      host.store.updateConnection(accountId, connection.id, {status: 'connecting', statusCode: null, statusMessage: null});
      const config = (connection.configJson ?? {}) as {platform?: helpers.ChannelPlatform; applicationId?: string; publicKey?: string};
      const platform = (config.platform ?? connection.platform) as helpers.ChannelPlatform;
      // A token is kept as typed, so one holding a 1Password reference is read now.
      const secret = async (kind: 'bot' | 'app') => {
        const value = host.secrets?.read(accountId, connection.id, platform, kind);
        return value && host.resolveSecret ? host.resolveSecret(value) : value;
      };
      const botToken = await secret('bot');
      if (!botToken) throw new Error('Missing bot token');
      const appToken = platform === 'slack' ? await secret('app') : undefined;
      if (platform === 'slack' && !appToken) throw new Error('Missing Slack app token');
      if (!current()) throw new Error(SUPERSEDED);
      const runtime = instance.runtime = createPlatformRuntime({accountId, connectionId: connection.id, platform, botToken, appToken, applicationId: config.applicationId,
        // A message read while the start is still under way (Telegram polls from the adapter's start) waits until the
        // runtime is registered, so its answer has a transport to go out on.
        publicKey: config.publicKey, logger: host.logger, onEvent: event => {
          if (current()) void (instance.held ? instance.held.push(event) : pipeline.acceptInboundEvent(event));
        },
        onAction: action => { if (current()) return pipeline.handleAction(accountId, {connectionId: connection.id, ...action}); }});
      const identity = await runtime.start();
      if (!current()) throw new Error(SUPERSEDED);
      // The bot's identity: a changed user id or name is stored, and the display name becomes the name.
      const name = identity.botName?.trim();
      if ((identity.botUserId && identity.botUserId !== connection.botUserId) || (name && name !== connection.botName))
        host.store.updateConnection(accountId, connection.id, {botUserId: identity.botUserId ?? connection.botUserId ?? null, botName: name ?? connection.botName ?? null, ...name ? {displayName: name} : {}});
      runtimes.set(k, runtime);
      attempts.delete(k);
      host.store.updateConnection(accountId, connection.id, {status: 'connected', statusCode: null, statusMessage: null});
      const held = instance.held ?? [];
      delete instance.held;
      for (const event of held) pipeline.acceptInboundEvent(event);
    } catch (error) {
      if (!current()) throw new Error(SUPERSEDED);
      if (instance.runtime) await closeTransport(k, instance.runtime).catch(error => {
        host.logger.warn('[Channels] Failed connection did not close', {accountId, connectionId: connection.id, error});
      });
      if (!current()) throw new Error(SUPERSEDED);
      instances.delete(k);
      const text = error instanceof Error ? error.message : String(error);
      // A reference 1Password didn't give is not retried: each try would ask the person again.
      const code = error instanceof SecretReferenceError ? 'AUTH_INVALID' : failureCode(text);
      if (code) host.store.updateConnection(accountId, connection.id, {status: 'error', statusCode: code, statusMessage: text});
      else {
        const attempt = (attempts.get(k) ?? 0) + 1;
        attempts.set(k, attempt);
        host.store.updateConnection(accountId, connection.id, {status: 'backing_off', statusCode: 'PLATFORM_UNAVAILABLE', statusMessage: text});
        if (!closing) reconnects.set(k, setTimeout(() => {
          reconnects.delete(k);
          const now = host.store.listConnections(accountId).find(entry => entry.id === connection.id);
          if (now?.enabled && host.connectionConfigValid(now.configJson)) startConnection(accountId, now as StoredConnection).catch(failure => host.logger.warn('[Channels] reconnect failed', {accountId, connectionId: connection.id, error: failure}));
        }, Math.random() * Math.min(RETRY_CAP_MS, 1000 * 2 ** (attempt - 1))).unref());
      }
      throw error;
    }
  }
  function closeTransport(k: string, runtime: ChannelTransport): Promise<boolean> {
    const entry = retiring.get(k) ?? {runtime};
    if (entry.work) return entry.work;
    const work = Promise.resolve().then(() => entry.runtime.shutdown?.()).then(() => {
      retiring.delete(k);
      return true;
    }, error => {
      delete entry.work;
      throw new AggregateError([error], 'Aux channel did not close');
    });
    entry.work = work;
    retiring.set(k, entry);
    return work;
  }

  /** Stop delivery immediately and wait for the instance to finish disconnecting. */
  function stopInstance(k: string) {
    const instance = instances.get(k), registered = runtimes.get(k);
    instances.delete(k);
    runtimes.delete(k);
    if (instance) instance.aborted = true;
    const runtime = retiring.get(k)?.runtime ?? instance?.runtime ?? registered;
    return runtime ? closeTransport(k, runtime) : Promise.resolve(false);
  }
  async function stopConnection(accountId: number, connectionId: string, {retired = false} = {}) {
    const k = key(accountId, connectionId);
    clearTimeout(reconnects.get(k));
    reconnects.delete(k);
    attempts.delete(k);
    if (!instances.has(k) && !runtimes.has(k) && !retiring.has(k)) return;
    if (!retired) host.store.updateConnection(accountId, connectionId, {status: 'disconnected'});
    await stopInstance(k);
  }

  host.onStop('channels', async () => {
    closing = true;
    for (const timer of reconnects.values()) clearTimeout(timer);
    reconnects.clear();
    const failures: unknown[] = [];
    const failed = (outcomes: PromiseSettledResult<unknown>[]) => failures.push(...outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : []));
    failed(await Promise.allSettled([pipeline.close()]));
    const keys = new Set([...runtimes.keys(), ...instances.keys(), ...retiring.keys()]);
    const stops = Promise.allSettled([...keys].map(stopInstance));
    await Promise.allSettled([...operations]);
    failed(await stops);
    if (failures.length) throw new AggregateError(failures, 'Aux channels did not settle');
  });
  // `outbox`: retry timers cleared, then every send in flight waited for.
  host.onStop('outbox', async () => {
    for (const timer of retries.values()) timers.clear(timer);
    retries.clear();
    const [outcome] = await Promise.allSettled([outbox.close()]);
    if (outcome.status === 'rejected') throw new AggregateError([outcome.reason], 'Aux channel outbox did not settle');
  });

  const hook = {
    ...helpers,
    acceptInboundEvent: pipeline.acceptInboundEvent, handlePairingAction: pipeline.handlePairingAction,
    enqueueAssistantResponse: outbox.enqueue, deliverAssistantSnapshot: outbox.deliver,
    recoverOutboxRow: (accountId: number, outboxId: string) => outbox.recover(accountId, outboxId, conversationTarget(accountId)),
    registerChannelRuntime: (accountId: number, connectionId: string, runtime: ChannelTransport) => void runtimes.set(key(accountId, connectionId), runtime),
    unregisterChannelRuntime: (accountId: number, connectionId: string) => void runtimes.delete(key(accountId, connectionId)),
    insertConnection: host.store.insertConnection, setConnectionPolicy: host.store.setConnectionPolicy, upsertPrincipal: host.store.upsertPrincipal,
    setPrincipalPairingApproval: host.store.setPrincipalPairingApproval,
    tables: (accountId: number) => {
      const all = (table: string, order: string) => (host.database(accountId) as DatabaseSync).prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all().map(row => ({...row}));
      return {conversations: all('channel_conversations', 'rowid'), pairing: all('channel_pairing_requests', 'rowid'), principals: all('channel_principals', 'rowid'),
        pending: all('channel_pending_events', 'id'), outbox: all('channel_outbox', 'rowid')};
    },
    /** Runs at once the batches and outbox retries due within `ms`, as that much time passing would. */
    elapse: timers.elapse,
    /** Every batch, run and challenge in flight, then every outbox send in flight (the conformance flow's `settle`). */
    settled: async () => {
      await pipeline.settled();
      await outbox.close();
    },
  };
  /** Direct outbound delivery to a connected channel thread (used by routine-to-channel delivery and HEARTBEAT.md alerts). */
  async function postDirect(
    accountId: number,
    target: {connectionId: string; transportThreadId: string; transportChannelId?: string | undefined},
    markdown: string,
    files?: readonly OutboundAttachment[],
  ): Promise<{messageIds: string[]; uploadedFiles: number}> {
    if (closing) throw new Error(AUX_CHANNEL_ADMISSION_CLOSED);
    const send = transport(accountId, target.connectionId);
    if (!send) throw new Error(`Channel connection ${target.connectionId} is not connected.`);
    const to: ChannelTarget = {
      connectionId: target.connectionId,
      transportThreadId: target.transportThreadId,
      transportChannelId: target.transportChannelId ?? target.transportThreadId,
      platform: send.platform,
    };
    const messageIds: string[] = [];
    const text = markdown.trim();
    if (text) {
      for (const part of helpers.chunkChannelText(send.platform, text)) {
        const {messageId} = await send.post(to, {markdown: part});
        messageIds.push(messageId);
      }
    }
    let uploadedFiles = 0;
    if (files?.length && send.postFiles) {
      await send.postFiles(to, [...files], '');
      uploadedFiles = files.length;
    }
    return {messageIds, uploadedFiles};
  }

  return {hook, initialize, startConnection, stopConnection, pipeline, outbox, transport, postDirect};
}
export type Channels = ReturnType<typeof createChannels>;
