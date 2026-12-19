// Which post-quantum service root a client trusts for which address. Builds take their records from roots.ts; the CLI
// adds the address the person set (AUX_API_URL, AUX_RELAY_URL) with the root they set for it (AUX_SERVICE_ROOT).
import {audienceOf, fromBase64url, mlDsaRawFromSpki, type Bytes} from './protocol.ts';

/** `root` is the base64url SPKI of the ML-DSA-65 service root, or null before one exists for the address. A `custom` address
 * (one the person set) without a root keeps the plain connection while its service offers no channel, and is refused with
 * ServiceTrustConfigurationError once it does. */
export type TrustRecord = {base: string; root: string | null; minimumEpoch?: number; custom?: boolean};
export type ServiceTrust = {base: string; audience: string; rootSpki: Bytes | undefined; minimumEpoch: number; custom: boolean};

export class ServiceTrustConfigurationError extends TypeError {
  override name = 'ServiceTrustConfigurationError';
}

const canonicalBase = (value: string) => {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) throw new ServiceTrustConfigurationError(`${value} is not a service address`);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
};
const under = (url: URL, base: string) => {
  const href = `${url.origin}${url.pathname}`;
  return href === base || href.startsWith(`${base}/`);
};

/** The trust for a request to `address`: the record whose address it is under (the longest), else its own origin with no
 * root, which stays on the plain connection. */
export function trustFor(records: readonly TrustRecord[], address: string | URL): ServiceTrust {
  const url = new URL(address);
  const matches = records.map(record => ({record, base: canonicalBase(record.base)})).filter(({base}) => under(url, base)).sort((a, b) => b.base.length - a.base.length);
  const {record, base} = matches[0] ?? {record: {base: url.origin, root: null} as TrustRecord, base: url.origin};
  let rootSpki: Bytes | undefined;
  if (record.root) {
    try {
      rootSpki = fromBase64url(record.root);
      mlDsaRawFromSpki(rootSpki);
    } catch { throw new ServiceTrustConfigurationError(`The post-quantum service root configured for ${base} is not an ML-DSA-65 public key.`); }
  }
  return {base, audience: audienceOf(base), rootSpki, minimumEpoch: Math.max(1, record.minimumEpoch ?? 1), custom: record.custom === true};
}
