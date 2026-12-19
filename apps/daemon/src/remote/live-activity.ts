import {z} from 'zod';

export const CLAIM_LIVE_ACTIVITY = 'remoteControl.claimLiveActivity';
const TICK_MS = 4_000, FRESHNESS_MS = 45_000, RETRY_MS = 15_000, LIFETIME_MS = 8 * 60 * 60_000, RESTART_MS = 30 * 60_000;
const claim = z.object({
  accountId: z.number().int(), sessionId: z.string().min(1).max(128), registrationId: z.uuid(),
  activityKey: z.uuidv4().transform(key => key.toLowerCase()).optional(),
}).strict();

export type LiveActivityPair = {accountId: number; deviceId: string; generation: number; scope: string};
export type ActivityStage = 'working' | 'waiting' | 'finished';
type SiteRequest = {action: 'claim'; registrationId: string; activityKey?: string}
  | {action: 'revoke'; registrationId: string}
  | {action: 'update'; registrationId: string; phase: ActivityStage}
  | {action: 'start'; sessionId: string; phase: Exclude<ActivityStage, 'finished'>; title?: string; provider?: string; startedAt?: number};
type Following = {
  pair: LiveActivityPair;
  sessionId: string;
  registrationId: string;
  expires: number;
  last?: ActivityStage;
  sentAt: number;
  retryAt: number;
};

const refusal = (code: string, message: string) => Object.assign(new Error(message), {code});

/** The registration, device-created activity key and stage leave the Mac. The pairing and chat stay local. */
export function createLiveActivityDelivery({approved, stage, post, log = () => {}, now = Date.now}: {
  approved(pair: LiveActivityPair): boolean;
  stage(accountId: number, sessionId: string): Promise<ActivityStage | undefined>;
  post(accountId: number, request: SiteRequest, current?: () => boolean): Promise<{delivered?: boolean; remove?: boolean}>;
  log?(operation: string): void;
  now?: () => number;
}) {
  const links = new Map<string, Following>(), claims = new Map<string, {registrationId: string}>(), started = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined, polling = false;
  const pairKey = (accountId: number, deviceId: string) => JSON.stringify([accountId, deviceId]) + ':';
  const revokeRegistration = (accountId: number, registrationId: string) =>
    post(accountId, {action: 'revoke', registrationId}).catch(() => log('revoke'));

  function stopIdle() {
    if (!links.size && timer) { clearInterval(timer); timer = undefined; }
  }

  async function drop(id: string, item: Following, revoke: boolean) {
    if (links.get(id) !== item) return;
    links.delete(id);
    stopIdle();
    if (revoke) await revokeRegistration(item.pair.accountId, item.registrationId);
  }

  async function refresh(id: string, item: Following) {
    const {pair, sessionId, registrationId} = item, current = () => links.get(id) === item && approved(pair);
    try {
      if (!current() || item.expires <= now()) return drop(id, item, true);
      if (item.retryAt > now()) return;
      const phase = await stage(pair.accountId, sessionId);
      if (!current() || !phase) return drop(id, item, true);
      if (phase === item.last && now() - item.sentAt < FRESHNESS_MS) return;
      const result = await post(pair.accountId, {action: 'update', registrationId, phase}, current);
      if (result.remove || (phase === 'finished' && result.delivered)) return drop(id, item, false);
      if (result.delivered) { item.last = phase; item.sentAt = now(); item.retryAt = 0; }
    } catch (error) {
      if ((error as {status?: number})?.status === 404) return drop(id, item, false);
      item.retryAt = now() + RETRY_MS;
      log('update');
    }
  }

  async function tick() {
    if (polling) return;
    polling = true;
    try { await Promise.all([...links].map(([id, item]) => refresh(id, item))); }
    finally { polling = false; }
  }

  return {
    async claim(pair: LiveActivityPair, input: unknown) {
      const parsed = claim.safeParse(input);
      if (!parsed.success) throw refusal('BAD_REQUEST', 'Invalid Live Activity claim.');
      const {accountId, sessionId, registrationId, activityKey} = parsed.data;
      const id = pairKey(pair.accountId, pair.deviceId) + (activityKey ?? 'legacy');
      if (accountId !== pair.accountId || !approved(pair)) throw refusal('PAIRING_REQUIRED', 'This device is not paired.');
      if (!await stage(accountId, sessionId)) throw refusal('NOT_FOUND', 'This chat is unavailable.');
      const before = links.get(id);
      if (before?.registrationId === registrationId && before.sessionId !== sessionId)
        throw refusal('CONFLICT', 'This activity belongs to another chat.');
      const pending = {registrationId};
      claims.set(id, pending);
      const current = () => claims.get(id) === pending && approved(pair);
      try {
        if (!current()) throw refusal('PAIRING_REQUIRED', 'This device is not paired.');
        await post(accountId, {action: 'claim', registrationId, ...activityKey ? {activityKey} : {}}, current);
        if (!current()) throw refusal('PAIRING_REQUIRED', 'This activity was replaced or the device was unpaired.');
        if (before?.registrationId === registrationId && before.pair.generation === pair.generation && before.pair.scope === pair.scope)
          return {claimed: true};
        const item = {pair, sessionId, registrationId, expires: now() + LIFETIME_MS, sentAt: 0, retryAt: 0};
        links.set(id, item);
        if (!timer) { timer = setInterval(() => void tick(), TICK_MS); timer.unref(); }
        if (before && before.registrationId !== registrationId)
          void revokeRegistration(accountId, before.registrationId);
        return {claimed: true};
      } finally {
        if (claims.get(id) === pending) claims.delete(id);
      }
    },
    /** Starts a chat's Live Activity on the account's phones by push (push-to-start), unless one of them already follows
     * the chat or one was started for it in the last half hour. The phone that shows it claims it like its own. */
    async start(accountId: number, chat: {id: string; title?: string | null; provider?: string}, phase: Exclude<ActivityStage, 'finished'>, startedAt?: number) {
      const key = JSON.stringify([accountId, chat.id]), at = started.get(key);
      if (at !== undefined && now() - at < RESTART_MS) return;
      if ([...links.values()].some(item => item.pair.accountId === accountId && item.sessionId === chat.id)) return;
      for (const [id, time] of started) if (now() - time >= RESTART_MS) started.delete(id);
      started.set(key, now());
      try {
        await post(accountId, {action: 'start', sessionId: chat.id, phase, ...chat.title ? {title: chat.title.slice(0, 1000)} : {}, ...chat.provider ? {provider: chat.provider} : {},
          ...startedAt !== undefined ? {startedAt} : {}});
      } catch {
        started.delete(key);
        log('start');
      }
    },
    tick,
    revoke(accountId: number, deviceId: string) {
      const prefix = pairKey(accountId, deviceId), registrations = new Set<string>();
      for (const [id, claim] of claims) {
        if (!id.startsWith(prefix)) continue;
        claims.delete(id);
        registrations.add(claim.registrationId);
      }
      for (const [id, item] of links) {
        if (!id.startsWith(prefix)) continue;
        void drop(id, item, false);
        registrations.add(item.registrationId);
      }
      for (const registrationId of registrations) void revokeRegistration(accountId, registrationId);
    },
    stop() {
      claims.clear();
      links.clear();
      started.clear();
      stopIdle();
    },
  };
}
