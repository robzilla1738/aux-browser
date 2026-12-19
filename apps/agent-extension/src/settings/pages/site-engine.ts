// The native site-engine command owns all preferences. A rules edit targets
// the Space that supplied the list, even if the user switched in the meantime.
export type SiteEngine = 'webkit' | 'chromium';
export type SiteEngineState = {
  success: boolean;
  enabled: boolean;
  enabling: boolean;
  spaceId: string;
  spaceName: string;
  streaming: boolean;
  rules: {site: string; engine: SiteEngine}[];
};

export type EngineCommand =
  | {operation: 'status' | 'enable' | 'disable'}
  | {operation: 'set-streaming'; spaceId: string; enabled: boolean}
  | {operation: 'set-rule'; spaceId: string; url: string; engine: SiteEngine}
  | {operation: 'remove-rule'; spaceId: string; url: string};

/** Match aux::site_engine::SiteKey for previewing a rule and recognizing
 * duplicates. Send only the origin to Chromium, which computes the actual key. */
export function siteAddress(input: string) {
  const raw = input.trim();
  const scheme = /^https?:\/\//i.exec(raw)?.[0];
  const address = raw.slice(scheme?.length ?? 0);
  if (!address || /^[/?#]/.test(address) || /[\\\t\n\r]/.test(raw)) return;
  const authority = address.split(/[/?#]/, 1)[0]!;
  if (authority.includes('@') || authority.includes('*') || authority.endsWith(':')) return;
  let url: URL;
  try {
    url = new URL(scheme ? raw : 'https://' + raw);
  } catch {
    return;
  }
  const host = url.hostname.replace(/\.$/, '');
  if (!host || host.includes('*') || host.split('.').includes('')) return;
  const local = url.port || host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)
    || !host.includes('.') || host.endsWith('.local') || host.endsWith('.localhost');
  return {url: url.origin, site: local ? url.origin : host};
}
