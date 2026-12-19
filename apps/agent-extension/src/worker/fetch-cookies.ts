
import {isPrivateHost} from '../platform/private-host.ts';

export const NOT_HTTPS = 'Only an https address’s cookies can be read, or an http one on this Mac or its network.';

/** `crossSite`: the address was reached by a redirect from another site. Then, as Chrome does for a cross-site request, only
 * the cookies marked `SameSite=None` go: Strict, Lax and unmarked ones (Lax by default) are left out. Partitioned cookies are
 * never read (`getAll` with no partition key), so a site that keeps its sign-in in one is read signed out. */
export async function fetchCookies(getAll: (details: {url: string}) => Promise<{name: string; value: string; sameSite?: string}[]>, {url, crossSite}: Record<string, unknown>) {
  const address = typeof url === 'string' ? URL.parse(url) : null;
  const ownHttp = address?.protocol === 'http:' && isPrivateHost(address.hostname);
  if (!address || (address.protocol !== 'https:' && !ownHttp) || address.username || address.password) throw new Error(NOT_HTTPS);
  const cookies = (await getAll({url: address.href})).filter(cookie => crossSite !== true || cookie.sameSite === 'no_restriction');
  return {cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')};
}
