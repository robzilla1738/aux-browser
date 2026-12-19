// Public service calls used by New Tab and the feedback form. They go through the post-quantum service channel
// (packages/service-channel) for every address whose root the build carries, as the daemon's do; the newest signer
// epoch accepted is kept in chrome.storage.local, so every extension page shares it and an update keeps it. The channel loads with the first call,
// never before a page's first paint.
import type {EpochFloor, ServiceTransport} from '../../../../packages/service-channel/client.ts';
import type {TrustRecord} from '../../../../packages/service-channel/trust.ts';
import type {AuxChrome} from './chrome.ts';

declare const AUX_SERVICE_API: string;
declare const chrome: Pick<AuxChrome, 'storage'> | undefined;
const SERVICE = typeof AUX_SERVICE_API === 'string' ? AUX_SERVICE_API : 'https://api.withaux.com';

const floorKey = (audience: string) => `aux.service-channel.floor.v1.${audience}`;
/** The newest signer epoch accepted per service address, never lowered. */
const storageFloor = (storage: AuxChrome['storage']['local']): EpochFloor => ({
  read: async audience => Number((await storage.get(floorKey(audience)))[floorKey(audience)] ?? 0),
  async raise(audience, epoch) {
    if (Number((await storage.get(floorKey(audience)))[floorKey(audience)] ?? 0) < epoch) await storage.set({[floorKey(audience)]: epoch});
  },
});
let transport: Promise<ServiceTransport> | undefined;
let trust: readonly TrustRecord[] | undefined;
const serviceFetch = async (url: string, init?: RequestInit) => (await (transport ??= (async () => {
  const [{createServiceTransport, memoryFloor}, {SERVICE_TRUST}] = await Promise.all([import('../../../../packages/service-channel/client.ts'), import('../../../../packages/service-channel/roots.ts')]);
  const local = typeof chrome === 'undefined' ? undefined : chrome?.storage?.local;
  return createServiceTransport({records: trust ?? SERVICE_TRUST, floor: local ? storageFloor(local) : memoryFloor(), fetch: (input, options) => fetch(input, options)});
})())).fetch(url, init);

/** The service roots in place of the build's, for a test talking to a stand-in service (the product always uses the
 * build's); the next call starts a fresh transport. */
export function useServiceTrust(records: readonly TrustRecord[] | undefined) {
  trust = records;
  transport = undefined;
}

export const SUPPORT_AUX_URL = 'https://withaux.com/support-aux';
const SUPPORTER_REF = /^[A-Za-z0-9_-]{1,64}$/;

/** The checkout for a contribution. With the signed-in account's reference, Stripe hands it back with the payment, so the
 * contribution belongs to that account whatever email pays; without one it is claimed by the checkout email. */
export function supportCheckout(term: 'once' | 'monthly', ref?: string): string {
  const url = new URL(`${SUPPORT_AUX_URL}/checkout/${term}`);
  if (ref) url.searchParams.set('ref', ref);
  return url.href;
}

/** The signed-in account's checkout reference, or none: signed out, Support Aux closed, or the service away. Never a failure. */
export async function supporterRef(session: string | undefined): Promise<string | undefined> {
  if (!session) return undefined;
  try {
    const response = await serviceFetch(`${SERVICE}/api/v1/supporter/ref`, {headers: {authorization: `Bearer ${session}`}, credentials: 'omit', redirect: 'error'});
    const ref = response.ok ? ((await response.json()) as {ref?: unknown} | null)?.ref : undefined;
    return typeof ref === 'string' && SUPPORTER_REF.test(ref) ? ref : undefined;
  } catch {
    return undefined;
  }
}

export async function serviceGet(path: string): Promise<unknown> {
  const response = await serviceFetch(`${SERVICE}${path}`);
  if (!response.ok) throw new Error(`Failed to fetch ${path}: ${response.status}`);
  return response.json();
}

export type FeedbackReply = {ok: true} | {ok: false; code?: string};

/** `session`: the signed-in account's, so the service counts the report against that account; without it the report is anonymous. */
export async function sendFeedback(form: FormData, session?: string): Promise<FeedbackReply> {
  const response = await serviceFetch(`${SERVICE}/api/v1/feedback`, {method: 'POST', body: form, credentials: 'omit', redirect: 'error', ...(session ? {headers: {authorization: `Bearer ${session}`}} : {})});
  const reply: unknown = await response.json().catch(() => null);
  if (!reply || typeof reply !== 'object') return {ok: false};
  if (response.status === 201 && 'ok' in reply && reply.ok === true) return {ok: true};
  return 'code' in reply && typeof reply.code === 'string' ? {ok: false, code: reply.code} : {ok: false};
}
