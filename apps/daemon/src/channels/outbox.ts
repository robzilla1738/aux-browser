import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {InboundAttachment} from './attachments.ts';
import {chunkChannelText, OUTBOX_MAX_ATTEMPTS, outboxRetryDelayMs, PLATFORM_NAMES, type ChannelPlatform} from './helpers.ts';

export interface ChannelTransport {
  platform: ChannelPlatform;
  post(to: unknown, body: {markdown: string}): Promise<{messageId: string}>;
  edit(to: unknown, messageId: string, body: {markdown: string}): Promise<void>;
  deleteMessage?(to: unknown, messageId: string): Promise<void>;
  addReaction?(to: unknown, messageId: string, emoji: string): Promise<void>;
  removeReaction?(to: unknown, messageId: string, emoji: string): Promise<void>;
  setTyping?(to: unknown, status?: string): Promise<void>;
  clearTyping?(to: unknown): Promise<void>;
  postFiles?(to: unknown, files: unknown[], markdown: string): Promise<void>;
  postPrompt?(to: unknown, prompt: {text: string; buttons?: {label: string; value: string; style?: string}[]}): Promise<{messageId: string}>;
  postPairingPrompt?(userId: string, prompt: {text: string; buttons: {label: string; value: string; style?: string}[]}): Promise<{messageId: string; transportThreadId: string}>;
  postCard?(to: unknown, card: {text: string; rows?: {label: string; value: string}[][]}): Promise<{messageId: string}>;
  editCard?(to: unknown, messageId: string, card: {text: string; rows?: {label: string; value: string}[][]}): Promise<void>;
  /** Discord: a thread started on a message of the channel, and its title. */
  createThread?(to: unknown, messageId: string): Promise<{transportThreadId: string} | undefined>;
  nameThread?(to: unknown, title: string): Promise<void>;
  /** One attachment's bytes, fetched from the platform's own file host (attachments.ts). */
  download?(attachment: InboundAttachment, options: {limit: number; signal: AbortSignal}): Promise<Buffer>;
  resolveUserProfile?(userId: string): Promise<unknown>;
  /** The connection's own stop (the `channels` shutdown stop calls it for every registered runtime). */
  shutdown?(): Promise<void>;
}
export type ChannelTarget = {connectionId: string; transportThreadId: string; transportChannelId: string; platform: ChannelPlatform};
type Row = {id: string; state: string; desired_text: string | null; final_revision: number | null; platform_message_ids: string | null; attempt_count: number; conversation_id: string;
  connection_id: string; session_id: string; payload_json: string};

const ids = (row: Row | undefined): string[] => JSON.parse(row?.platform_message_ids ?? '[]') as string[];
export const undeliveredText = (platform: ChannelPlatform, error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const reason = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(message) ? 'network error' : /forbidden|not in channel|kicked|blocked|401|403/i.test(message) ? 'the bot lost access' : message;
  return `Reply was generated but couldn't be delivered to ${PLATFORM_NAMES[platform]} (${reason}). Open this task in Aux to read it.`;
};

export function createOutbox({database, transport, closing, onRetry}: {
  database(accountId: number): DatabaseSync;
  /** The registered transport for a connection, if any. */
  transport(accountId: number, connectionId: string): ChannelTransport | undefined;
  /** True once the daemon is closing: no delivery is admitted. */
  closing(): boolean;
  /** Sets a retry timer for a row (recovered with `recover`). */
  onRetry(accountId: number, outboxId: string, delayMs: number): void;
}) {
  const row = (accountId: number, id: string) => database(accountId).prepare('SELECT * FROM channel_outbox WHERE id = ?').get(id) as Row | undefined;
  const set = (accountId: number, id: string, fields: Record<string, unknown>) => {
    const names = Object.keys(fields);
    database(accountId).prepare(`UPDATE channel_outbox SET ${names.map(name => `${name} = ?`).join(', ')}, updated_at = unixepoch() WHERE id = ?`).run(...Object.values(fields) as never[], id);
  };

  /** A reply's row by its logical key: one already `reconcile_required` or `sent` is left as it is. */
  function enqueue({accountId, connectionId, conversationId, sessionId, runId, desiredText, final, logicalKey}: {accountId: number; connectionId: string; conversationId: string; sessionId: string;
    runId?: string | null; desiredText: string; final: boolean; logicalKey?: string}): string {
    const key = logicalKey ?? `${conversationId}:${sessionId}:${runId ?? ''}:assistant-response`, db = database(accountId);
    const found = db.prepare('SELECT * FROM channel_outbox WHERE logical_key = ?').get(key) as Row | undefined;
    if (found && (found.state === 'reconcile_required' || found.state === 'sent')) return found.id;
    const id = found?.id ?? randomUUID();
    db.prepare(`INSERT INTO channel_outbox (id, connection_id, conversation_id, session_id, run_id, logical_key, state, desired_text, final_revision, platform_message_ids, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, 'posting', ?, ?, ?, ?)
      ON CONFLICT(logical_key) DO UPDATE SET state = 'posting', desired_text = excluded.desired_text, final_revision = excluded.final_revision, updated_at = unixepoch()`)
      .run(id, connectionId, conversationId, sessionId, runId ?? null, key, desiredText, final ? 1 : found?.final_revision ?? null, found?.platform_message_ids ?? null, found?.payload_json ?? '{}');
    return id;
  }

  /** Sends in flight, which the `outbox` stop waits for, plus per-outbox serialization so preview edits never race final delivery. */
  const inFlight = new Set<Promise<unknown>>();
  const perOutbox = new Map<string, Promise<unknown>>();
  const lastDeliveredFirstPart = new Map<string, string>();
  /** One delivery of the reply's text: the first part posted (or edited in), the rest posted once final. */
  function deliver(accountId: number, target: ChannelTarget, input: {outboxId: string; text: string; isFinal: boolean; bestEffort?: boolean}): Promise<{platformMessageIds: string[]}> {
    const previous = perOutbox.get(input.outboxId) ?? Promise.resolve();
    const sending = previous.catch(() => undefined).then(() => send(accountId, target, input));
    perOutbox.set(input.outboxId, sending);
    const done = () => {
      inFlight.delete(sending);
      if (perOutbox.get(input.outboxId) === sending) perOutbox.delete(input.outboxId);
    };
    inFlight.add(sending);
    sending.then(done, done);
    return sending;
  }
  async function send(accountId: number, target: ChannelTarget, {outboxId, text, isFinal, bestEffort}: {outboxId: string; text: string; isFinal: boolean; bestEffort?: boolean}): Promise<{platformMessageIds: string[]}> {
    if (closing()) throw new Error('AUX_CHANNEL_ADMISSION_CLOSED');
    const transport_ = transport(accountId, target.connectionId), current = row(accountId, outboxId);
    if (!transport_) return {platformMessageIds: ids(current)};
    if (current && (current.state === 'reconcile_required' || current.state === 'sent')) return {platformMessageIds: ids(current)};
    const parts = chunkChannelText(target.platform, text), known = ids(current), to = target;
    try {
      if (!known.length) {
        set(accountId, outboxId, {state: 'posting'});
        try {
          const {messageId} = await transport_.post(to, {markdown: parts[0]!});
          known.push(messageId);
          lastDeliveredFirstPart.set(outboxId, parts[0]!);
          set(accountId, outboxId, {platform_message_ids: JSON.stringify(known)});
        } catch (error) {
          // It may have arrived: never post it again.
          lastDeliveredFirstPart.delete(outboxId);
          set(accountId, outboxId, {state: 'reconcile_required', last_error_code: 'OUTBOX_AMBIGUOUS_SEND'});
          throw error;
        }
      } else if (lastDeliveredFirstPart.get(outboxId) !== parts[0]!) {
        try {
          await transport_.edit(to, known[0]!, {markdown: parts[0]!});
          lastDeliveredFirstPart.set(outboxId, parts[0]!);
        } catch (error) {
          // Interim live-streaming preview edits are best-effort: keep the message id and wait for the next edit or final flush.
          if (!isFinal && bestEffort) return {platformMessageIds: known};
          throw error;
        }
      }
      if (isFinal) {
        // A part that arrived in an earlier attempt is not posted again: each id is saved as its part arrives.
        for (const part of parts.slice(known.length)) {
          known.push((await transport_.post(to, {markdown: part})).messageId);
          set(accountId, outboxId, {platform_message_ids: JSON.stringify(known)});
        }
        set(accountId, outboxId, {state: 'sent', platform_message_ids: JSON.stringify(known), delivered_at: Math.floor(Date.now() / 1000)});
        lastDeliveredFirstPart.delete(outboxId);
      }
      return {platformMessageIds: known};
    } catch (error) {
      lastDeliveredFirstPart.delete(outboxId);
      const now = row(accountId, outboxId);
      if (now && now.state !== 'reconcile_required' && now.state !== 'sent') {
        const attempts = now.attempt_count + 1;
        if (attempts >= OUTBOX_MAX_ATTEMPTS) set(accountId, outboxId, {state: 'failed', attempt_count: attempts, last_error_code: 'NETWORK'});
        else {
          const delay = outboxRetryDelayMs(attempts);
          set(accountId, outboxId, {state: 'retry_wait', attempt_count: attempts, last_error_code: 'NETWORK', next_attempt_at: Math.floor((Date.now() + delay) / 1000)});
          onRetry(accountId, outboxId, delay);
        }
      }
      throw new Error(undeliveredText(target.platform, error));
    }
  }

  /** A row taken up again (a retry timer, start-up's recovery): delivered again with its ids; errors are swallowed, the
   * row's state says what happened. */
  async function recover(accountId: number, outboxId: string, target: (row: Row) => ChannelTarget | undefined, {nativeStream = false}: {nativeStream?: boolean} = {}) {
    const found = row(accountId, outboxId);
    if (!found || found.state === 'reconcile_required' || found.state === 'sent' || found.state === 'failed') return undefined;
    if (nativeStream && !ids(found).length) return void set(accountId, outboxId, {state: 'reconcile_required'});
    const to = target(found);
    if (!found.desired_text || !to) return undefined;
    return deliver(accountId, to, {outboxId, text: found.desired_text, isFinal: found.final_revision !== null}).catch(() => undefined);
  }

  /** A reply that will not arrive (its row `reconcile_required` or `failed`): the conversation is told once, in `text`, so the
   * person is not left with silence, and never twice (the row's payload keeps that it was said). Answers whether it was posted. */
  async function tellUndelivered(accountId: number, outboxId: string, to: ChannelTarget | undefined, text: (platform: ChannelPlatform) => string): Promise<boolean> {
    const found = row(accountId, outboxId), transport_ = to && transport(accountId, to.connectionId);
    if (closing() || !found || !to || !transport_ || (found.state !== 'reconcile_required' && found.state !== 'failed')) return false;
    const payload = JSON.parse(found.payload_json || '{}') as {undeliveredTold?: boolean};
    if (payload.undeliveredTold) return false;
    set(accountId, outboxId, {payload_json: JSON.stringify({...payload, undeliveredTold: true})});
    const telling = transport_.post(to, {markdown: text(to.platform)}).then(() => true, () => false), done = () => void inFlight.delete(telling);
    inFlight.add(telling);
    void telling.then(done);
    return telling;
  }

  /** Start-up: `sent` and `failed` rows untouched for 30 days go. */
  const prune = (accountId: number) => database(accountId).prepare("DELETE FROM channel_outbox WHERE state IN ('sent', 'failed') AND updated_at < unixepoch() - 30 * 86400").run();
  const waiting = (accountId: number) => database(accountId).prepare("SELECT id, state, next_attempt_at FROM channel_outbox WHERE state IN ('retry_wait', 'posting')").all() as {id: string; state: string; next_attempt_at: number | null}[];
  async function close() {
    while (inFlight.size) await Promise.allSettled([...inFlight]);
  }
  return {enqueue, deliver, recover, tellUndelivered, prune, waiting, row, close};
}
export type Outbox = ReturnType<typeof createOutbox>;
