import {z} from 'zod';
import type {LiveActivityPair} from './live-activity.ts';

export const PREVIEW_ALERTS_PROCEDURE = 'remoteControl.previewAlerts';
const RETRY_MS = [0, 2000, 8000, 20_000], NOTICE_LIFETIME_MS = 30 * 60_000;
const request = z.discriminatedUnion('action', [
  z.object({action: z.literal('follow'), accountId: z.number().int(), sessionId: z.string().min(1).max(128), registrationId: z.uuid()}).strict(),
  z.object({action: z.literal('stop'), accountId: z.number().int(), registrationId: z.uuid()}).strict(),
  z.object({action: z.literal('open'), accountId: z.number().int(), registrationId: z.uuid(), noticeId: z.uuid()}).strict(),
]);
type Notice = {id: string; sessionId: string; previewId: string; expiresAt: number};
export type PreviewAlert = {id: string; pair: LiveActivityPair; projectId: string; notice?: Notice};
type SiteRequest = {action: 'claim' | 'revoke'; registrationId: string} | {action: 'notify'; registrationId: string; noticeId: string};
const failed = (code: string, message: string) => Object.assign(new Error(message), {code});
const samePair = (one: LiveActivityPair, other: LiveActivityPair) =>
  one.accountId === other.accountId && one.deviceId === other.deviceId && one.generation === other.generation && one.scope === other.scope;

export function createPreviewAlerts({approved, project, preview, read, edit, post, now = Date.now, delay}: {
  approved(pair: LiveActivityPair): boolean;
  project(accountId: number, sessionId: string): string | undefined;
  preview(accountId: number, sessionId: string, noticeId: string): Promise<{id: string} | undefined>;
  read(accountId: number): PreviewAlert[];
  edit(accountId: number, work: (subscriptions: PreviewAlert[]) => PreviewAlert[]): void;
  post(accountId: number, request: SiteRequest, current: () => boolean): Promise<void>;
  now?: () => number;
  delay?(ms: number): Promise<void>;
}) {
  const sleep = delay ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms).unref()));
  let stopped = false;
  const deliveries = new Map<string, Promise<void>>();
  const find = (pair: LiveActivityPair, id: string) => read(pair.accountId).find(item => item.id === id && samePair(item.pair, pair));
  const current = (pair: LiveActivityPair) => !stopped && approved(pair);
  const revokeRemote = (accountId: number, id: string) =>
    post(accountId, {action: 'revoke', registrationId: id}, () => !stopped).catch(() => {});
  const remove = (pair: LiveActivityPair, id: string) => edit(pair.accountId, list => list.filter(item => item.id !== id || !samePair(item.pair, pair)));

  async function notify(item: PreviewAlert, notice: Notice) {
    const {pair, id: registrationId} = item;
    const isCurrent = () => current(pair) && find(pair, registrationId)?.notice?.id === notice.id &&
      project(pair.accountId, notice.sessionId) === item.projectId && now() < notice.expiresAt;
    for (const interval of RETRY_MS) {
      if (interval) await sleep(interval);
      if (!isCurrent()) return;
      try {
        await post(pair.accountId, {action: 'notify', registrationId, noticeId: notice.id}, isCurrent);
        return;
      } catch (error) {
        if ((error as {status?: number})?.status === 404) {
          if (isCurrent()) remove(pair, registrationId);
          return;
        }
      }
    }
  }

  function enqueue(item: PreviewAlert, notice: Notice) {
    const previous = deliveries.get(item.id) ?? Promise.resolve();
    const delivery = previous.catch(() => {}).then(() => notify(item, notice)).finally(() => {
      if (deliveries.get(item.id) === delivery) deliveries.delete(item.id);
    });
    deliveries.set(item.id, delivery);
    return delivery;
  }

  return {
    async call(pair: LiveActivityPair, input: unknown) {
      const parsed = request.safeParse(input);
      if (!parsed.success) throw failed('BAD_REQUEST', 'Invalid preview notification request.');
      const data = parsed.data, accountId = pair.accountId, id = data.registrationId.toLowerCase();
      if (data.accountId !== accountId || !current(pair)) throw failed('PAIRING_REQUIRED', 'This device is not paired.');
      if (data.action === 'stop') {
        remove(pair, id);
        return {stopped: true};
      }
      if (data.action === 'open') {
        const following = find(pair, id), notice = following?.notice;
        if (!notice || notice.id !== data.noticeId.toLowerCase() || notice.expiresAt <= now() ||
          project(accountId, notice.sessionId) !== following.projectId) return {available: false};
        const target = await preview(accountId, notice.sessionId, notice.id);
        if (target?.id !== notice.previewId || !current(pair) || find(pair, id)?.notice?.id !== notice.id ||
          project(accountId, notice.sessionId) !== following.projectId) return {available: false};
        return {available: true, sessionId: notice.sessionId, projectId: following.projectId, preview: target};
      }
      const projectId = project(accountId, data.sessionId);
      if (!projectId) throw failed('NOT_FOUND', 'This chat has no available Project.');
      const bucket = (list: PreviewAlert[]) => list.filter(item => approved(item.pair));
      const permit = (list: PreviewAlert[]) => !list.some(item => item.id === id && (!samePair(item.pair, pair) || item.projectId !== projectId));
      if (!permit(bucket(read(accountId)))) throw failed('CONFLICT', 'This notification already belongs to another Project or device.');
      await post(accountId, {action: 'claim', registrationId: id}, () => current(pair));
      if (!current(pair) || project(accountId, data.sessionId) !== projectId) throw failed('PAIRING_REQUIRED', 'This device or Project changed.');
      edit(accountId, stored => {
        const list = bucket(stored);
        if (!permit(list)) throw failed('CONFLICT', 'This notification already belongs to another Project or device.');
        if (list.some(item => item.id === id)) return list;
        const remaining = list.filter(item => !samePair(item.pair, pair) || item.projectId !== projectId);
        if (remaining.length >= 128 || remaining.filter(item => samePair(item.pair, pair)).length >= 64)
          throw failed('PREVIEW_REGISTRATION_LIMIT', 'This Mac has too many preview subscriptions.');
        return [...remaining, {id, pair, projectId}];
      });
      return {following: true};
    },
    async ready(accountId: number, sessionId: string, id: string) {
      const projectId = project(accountId, sessionId);
      const follows = read(accountId).some(item => item.projectId === projectId && current(item.pair));
      if (!projectId || !follows) return;
      const target = await preview(accountId, sessionId, id);
      if (!target || project(accountId, sessionId) !== projectId) return;
      const deliveries: PreviewAlert[] = [], notice = {id, sessionId, previewId: target.id, expiresAt: now() + NOTICE_LIFETIME_MS};
      edit(accountId, list => list.map(item => {
        if (item.projectId !== projectId || !current(item.pair) || item.notice?.id === id) return item;
        deliveries.push(item);
        return {...item, notice};
      }));
      await Promise.all(deliveries.map(item => enqueue(item, notice)));
    },
    revoke(accountId: number, deviceId: string) {
      const revoked = read(accountId).filter(item => item.pair.deviceId === deviceId);
      edit(accountId, list => list.filter(item => item.pair.deviceId !== deviceId));
      for (const item of revoked) void revokeRemote(accountId, item.id);
    },
    stop() { stopped = true; },
  };
}
