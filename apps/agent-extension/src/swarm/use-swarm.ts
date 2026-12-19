import {useEffect, useEffectEvent, useSyncExternalStore} from 'react';
import type {SwarmClient} from './api.ts';
import type {SwarmDetail, SwarmEvent, SwarmMembership} from './types.ts';

export type ChatSwarm = {membership: SwarmMembership; detail: SwarmDetail};

/** Reads gathered this long after an event, so a burst of posts reads the swarm once. */
const SETTLE_MS = 250;

type Reading = {
  get(): ChatSwarm | undefined;
  /** Whether a read has answered yet, so "in no swarm" is told from "not read yet". */
  isKnown(): boolean;
  subscribe(listener: () => void): () => void;
  read(): void;
};

/** Swarms chats joined while this page was open, by chat, each until its chat page takes it (`useSwarmArrival`). Kept for
 * the page, not a chat's store: a new chat's first message starts its swarm as the page moves to the chat's own address. */
// Both the start response and a membership event can announce the same arrival.
// Remember even a consumed arrival until the chat leaves, so closing the board sticks.
const arrivals = new Map<string, {swarmId: string; pending: boolean}>();
const arrivalListeners = new Set<() => void>();
const arrive = (sessionId: string, swarmId: string, resumed = false) => {
  if (!resumed && arrivals.get(sessionId)?.swarmId === swarmId) return;
  arrivals.set(sessionId, {swarmId, pending: true});
  for (const listener of arrivalListeners) listener();
};

/** The chat started a swarm from this page (the composer's /swarm). */
export const noteSwarmStarted = (sessionId: string, swarmId: string, resumed = false): void => arrive(sessionId, swarmId, resumed);

/** The swarm chat `sessionId` joined while the page was open, taken once: the next ask answers nothing. */
export function takeSwarmArrival(sessionId: string): string | undefined {
  const arrival = arrivals.get(sessionId);
  if (!arrival?.pending) return undefined;
  arrival.pending = false;
  return arrival.swarmId;
}

const readings = new WeakMap<SwarmClient, Map<string, Reading>>();

/** Whether an event can change the swarm a chat is in: in one, that swarm's; in none, any swarm's member or state change,
 * the only ones that bring a chat in (a start or an add, and an unarchive, which brings back every member's chat, opened
 * before the archive or after it). */
export const concernsChat = (event: Pick<SwarmEvent, 'swarmId' | 'reason'>, swarmId: string | null | undefined): boolean =>
  swarmId ? event.swarmId === swarmId : event.reason === 'member' || event.reason === 'state';

function readingOf(client: SwarmClient, sessionId: string): Reading {
  let byChat = readings.get(client);
  if (!byChat) readings.set(client, (byChat = new Map()));
  let reading = byChat.get(sessionId);
  if (reading) return reading;
  let value: ChatSwarm | undefined;
  let swarmId: string | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  let asked = 0;
  let known = false;
  const listeners = new Set<() => void>();
  const set = (next: ChatSwarm | undefined) => {
    const wasKnown = known;
    known = true;
    if (next === value && wasKnown) return;
    value = next;
    for (const listener of listeners) listener();
  };
  const read = async () => {
    const ask = ++asked;
    try {
      const membership = await client.forSession(sessionId);
      if (ask !== asked) return;
      swarmId = membership.swarmId;
      if (!membership.swarmId) {
        if (value) arrivals.delete(sessionId);
        return set(undefined);
      }
      const wasOutside = known && !value;
      const detail = await client.get(membership.swarmId);
      if (ask !== asked) return;
      // Read in no swarm before and in one now: its agent started one (swarm_start) or it was added while it was shown.
      if (wasOutside) arrive(sessionId, membership.swarmId);
      set({membership, detail});
    } catch {
      // A daemon without swarms, or one that cannot be reached: the chat shows no swarm, as it would outside one.
    }
  };
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void read(), SETTLE_MS);
  };
  reading = {
    get: () => value,
    isKnown: () => known,
    read: () => void read(),
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stop = client.watch(event => {
          if (!concernsChat(event, swarmId)) return;
          // A post only moves the preview and the head: it is taken as it came, without reading the swarm again.
          if (event.reason === 'message' && event.message && value && value.detail.swarm.swarmId === event.swarmId) {
            const message = event.message;
            const swarm = value.detail.swarm;
            return set({...value, detail: {...value.detail, swarm: {...swarm, head: Math.max(swarm.head, message.seq), updatedAt: message.time || swarm.updatedAt, lastMessage: message.kind === 'control' ? swarm.lastMessage : message}}});
          }
          soon();
        }, soon);
        void read();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        clearTimeout(timer);
        stop?.();
        stop = undefined;
      };
    },
  };
  byChat.set(sessionId, reading);
  return reading;
}

const none = () => () => {};
const nothing = () => undefined;
const unknown = () => false;

/** The swarm `sessionId` belongs to, or undefined while it belongs to none (or the daemon has no swarms). `started` is a
 * swarm this page just started from the chat: reading again for it does not wait for the daemon's first event. */
export function useChatSwarm(client: SwarmClient | undefined, sessionId: string | undefined, started?: string): ChatSwarm | undefined {
  const reading = client && sessionId ? readingOf(client, sessionId) : undefined;
  const value = useSyncExternalStore(reading?.subscribe ?? none, reading?.get ?? nothing);
  useEffect(() => {
    if (started) reading?.read();
  }, [reading, started]);
  return value;
}

/** Whether the chat's swarm has been read once: until then the panel shows the board loading, not "in no swarm". */
export function useChatSwarmKnown(client: SwarmClient | undefined, sessionId: string | undefined): boolean {
  const reading = client && sessionId ? readingOf(client, sessionId) : undefined;
  return useSyncExternalStore(reading?.subscribe ?? none, reading?.isKnown ?? unknown);
}

/** Calls `arrived` once when the chat joins a swarm while the page is open (not for one it was in already): its page's
 * side panel opens on the board then. */
export function useSwarmArrival(sessionId: string | undefined, arrived: (swarmId: string) => void): void {
  const take = useEffectEvent(() => {
    const swarmId = sessionId ? takeSwarmArrival(sessionId) : undefined;
    if (swarmId) arrived(swarmId);
  });
  useEffect(() => {
    take();
    arrivalListeners.add(take);
    return () => void arrivalListeners.delete(take);
  }, [sessionId]);
}
