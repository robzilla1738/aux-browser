import type {RequestAccessToken} from '../auth/cloud-account.ts';
import {serviceFetch} from '../auth/service-fetch.ts';

/** The topics the service answers for, less its payment topic: Aux takes no payment, so nothing here asks for it. */
export const EVENT_TOPICS = ['account', 'devices', 'user-settings', 'drive', 'routines', 'sessions'] as const;
export type EventTopic = typeof EVENT_TOPICS[number];
/** What a poller subscribes to: every topic. */
export const POLLED_TOPICS: readonly EventTopic[] = EVENT_TOPICS;
/** The one error a failed poll reports, whatever failed. */
export const EVENTS_OFFLINE = 'Aux events are offline or unavailable; synchronization will retry.';

export type AuxEvent = {type: string; payload?: Record<string, unknown>};
const EVENT_OF: Record<EventTopic, AuxEvent> = {
  account: {type: 'account.updated'}, devices: {type: 'devices.changed', payload: {deviceId: '*'}},
  'user-settings': {type: 'user-settings.updated'}, drive: {type: 'drive.files-changed'}, routines: {type: 'routines.invalidated'}, sessions: {type: 'sessions.changed'},
};
const PROTOCOL = 'aux-events.poll.v1', RETRY_AFTER_MS = 60_000, MAX_BODY_BYTES = 8192, TIMEOUT_MS = 15_000;
const CURSOR = /^(?:aux-ev1\.[0-9a-f]{64}|aux-ev2(?:\.[0-9a-f]{64}){1,6})$/;

export interface EventPollOptions {
  baseUrl: string;
  /** False once this client is no longer its account's current poller: nothing more is done for it. */
  isCurrent(): boolean;
  /** The current bearer and its account-bound replacement if the service rejects it. */
  accessToken(): Promise<RequestAccessToken>;
  onReady?(): void;
  onError?(error: Error): void;
  /** The producer stop cancels the read-only poll and waits for it before closing storage. */
  registerStop?(stop: () => Promise<void>): void;
}

export class EventPollClient {
  cursor: string | undefined;
  failures = 0;
  running = false;
  #ready = false;
  #listeners: {topics: Set<EventTopic>; listener: (event: AuxEvent) => void}[] = [];
  #timer: NodeJS.Timeout | undefined;
  #inFlight: {controller: AbortController; done: Promise<void>} | undefined;
  readonly #options: EventPollOptions;

  constructor(options: EventPollOptions) {
    this.#options = options;
  }

  subscribe(topics: readonly string[], listener: (event: AuxEvent) => void): () => void {
    const entry = {topics: new Set(topics as EventTopic[]), listener};
    this.#listeners.push(entry);
    return () => void (this.#listeners = this.#listeners.filter(other => other !== entry));
  }

  /** Starts polling: the first poll after a random 0 to 2 s. */
  start() {
    if (this.running) return;
    this.running = true;
    this.#options.registerStop?.(() => this.stop());
    this.#schedule(Math.random() * 2000);
  }

  /** Polls at once, aborting a poll in flight. */
  reconnect() {
    if (!this.running) return;
    this.#inFlight?.controller.abort();
    this.#schedule(0);
  }

  async stop() {
    this.running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#inFlight?.controller.abort();
    await this.#inFlight?.done;
  }

  /** One poll: the request, the answer's checks, the events. A failure of any kind counts once and reports the same. */
  poll(): Promise<void> {
    if (!this.running || !this.#options.isCurrent()) return Promise.resolve();
    if (this.#inFlight) return this.#inFlight.done;
    const controller = new AbortController();
    const done = this.#poll(controller.signal).finally(() => {
      this.#inFlight = undefined;
    });
    this.#inFlight = {controller, done};
    return done;
  }

  async #poll(signal: AbortSignal) {
    const asked = [...new Set(this.#listeners.flatMap(entry => [...entry.topics]))].sort();
    let changed: EventTopic[], cursor: string;
    try {
      ({changed, cursor} = await this.#request(asked, signal));
    } catch {
      if (signal.aborted || !this.running || !this.#options.isCurrent()) return;
      this.failures++;
      this.#ready = false;
      this.#options.onError?.(new Error(EVENTS_OFFLINE));
      return;
    }
    if (signal.aborted || !this.running || !this.#options.isCurrent()) return;
    for (const topic of changed) for (const {topics, listener} of this.#listeners) if (topics.has(topic)) listener(EVENT_OF[topic]);
    this.cursor = cursor;
    this.failures = 0;
    if (!this.#ready) {
      this.#ready = true;
      this.#options.onReady?.();
    }
  }

  async #request(asked: string[], signal: AbortSignal): Promise<{changed: EventTopic[]; cursor: string}> {
    const base = new URL(this.#options.baseUrl);
    if (!asked.length || asked.some(topic => !(EVENT_TOPICS as readonly string[]).includes(topic))) throw new Error('A topic outside the list');
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error('The events address is not a plain https one');
    const url = new URL('/events/poll', base);
    url.searchParams.set('topics', asked.join(','));
    const topicCursor = this.cursor?.startsWith('aux-ev2.') ? this.cursor : undefined;
    if (this.cursor && !topicCursor) url.searchParams.set('cursor', this.cursor);
    const send = (token: string) => {
      signal.throwIfAborted();
      return serviceFetch(url, {headers: {authorization: `Bearer ${token}`, accept: 'application/json', 'x-aux-event-cursor': topicCursor ?? '2'},
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])});
    };
    const {token, replaceRejected} = await this.#options.accessToken();
    let response = await send(token);
    // A 401 is retried once, with a token refreshed on purpose.
    if (response.status === 401) {
      await response.body?.cancel();
      signal.throwIfAborted();
      response = await send(await replaceRejected());
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The service answered ${response.status}`);
    }
    const body = JSON.parse(await capped(response, MAX_BODY_BYTES)) as {protocol?: unknown; cursor?: unknown; retryAfterMs?: unknown; changed?: unknown};
    const changed = body.changed;
    if (body.protocol !== PROTOCOL || typeof body.cursor !== 'string' || !CURSOR.test(body.cursor) || body.retryAfterMs !== RETRY_AFTER_MS
      || !Array.isArray(changed) || changed.length > asked.length || new Set(changed).size !== changed.length || changed.some(topic => !asked.includes(topic as string))) throw new Error('Not an events answer');
    return {changed: changed as EventTopic[], cursor: body.cursor};
  }

  /** The next poll: after a minute, longer after failures (up to 5 minutes), plus up to 5 s. */
  #schedule(ms = Math.min(300_000, 60_000 * 2 ** Math.min(this.failures, 3)) + Math.random() * 5000) {
    clearTimeout(this.#timer);
    if (!this.running) return;
    const timer = setTimeout(() => {
      void this.#pollOnTimer(timer);
    }, ms);
    this.#timer = timer;
    timer.unref();
  }

  async #pollOnTimer(timer: NodeJS.Timeout) {
    try {
      if (this.#inFlight?.controller.signal.aborted) await this.#inFlight.done;
      if (this.#timer === timer) await this.poll();
    } finally {
      if (this.#timer === timer) this.#schedule();
    }
  }
}

/** The answer's text, refused once it passes `limit` bytes. */
async function capped(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('The answer is too large');
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
