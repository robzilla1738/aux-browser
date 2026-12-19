// The person's own network, by a URL host's literal name or address: this Mac, the LAN and Tailscale. Plain HTTP is taken
// there (an MCP server, a test filter list) and refused across the internet. An IP literal is decided on its bytes, so an
// IPv4-mapped or other spelling of a local address counts. The daemon's copy is apps/daemon/src/net/own-network.ts.

/** A dotted IPv4 literal's four bytes. */
function ipv4(text: string): number[] | undefined {
  const parts = text.split('.');
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255) ? parts.map(Number) : undefined;
}

/** An IPv6 literal's eight groups (a trailing dotted IPv4 counts as two), or undefined when it isn't one. */
export function ipv6Groups(text: string): number[] | undefined {
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const groups = (part: string): number[] | undefined => {
    if (!part) return [];
    const pieces = part.split(':'), out: number[] = [];
    for (const [index, piece] of pieces.entries()) {
      if (index === pieces.length - 1 && piece.includes('.')) {
        const v4 = ipv4(piece);
        if (!v4) return undefined;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else if (/^[0-9a-f]{1,4}$/.test(piece)) out.push(parseInt(piece, 16));
      else return undefined;
    }
    return out;
  };
  const head = groups(halves[0]!), tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  return missing >= 1 ? [...head, ...Array<number>(missing).fill(0), ...tail] : undefined;
}

/** The IPv4 address a literal stands for: itself, or the IPv4 an IPv4-mapped IPv6 (`::ffff:a.b.c.d`, `::ffff:7f00:1`) holds. */
export function ipv4Of(text: string): number[] | undefined {
  const plain = ipv4(text);
  if (plain) return plain;
  const groups = ipv6Groups(text);
  if (!groups || groups.slice(0, 5).some(group => group !== 0) || groups[5] !== 0xffff) return undefined;
  return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff];
}

const OWN_SUFFIXES = ['.localhost', '.local', '.lan', '.home.arpa', '.internal', '.ts.net'];

/** Whether a host (a URL's `hostname`, brackets and a zone allowed) is on the person's own Mac, LAN or tailnet: `localhost`,
 * 0/8 and 127/8 (this host), 10/8, 172.16/12, 192.168/16, 169.254/16, Tailscale's 100.64/10, IPv6 `::`, `::1`, unique-local
 * and link-local, the same addresses mapped into IPv6, and names only a local resolver answers (a single label, `.local`,
 * `.lan`, `.home.arpa`, `.internal`, `*.ts.net`, `*.localhost`). */
function isOwnNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '');
  if (host === 'localhost') return true;
  const v4 = ipv4Of(host);
  if (v4) {
    const [a, b] = v4 as [number, number];
    return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ipv6Groups(host);
  if (v6) return v6.every(group => group === 0) || (v6.slice(0, 7).every(group => group === 0) && v6[7] === 1) || (v6[0]! & 0xfe00) === 0xfc00 || (v6[0]! & 0xffc0) === 0xfe80;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return false;
  return !host.includes('.') || OWN_SUFFIXES.some(suffix => host.endsWith(suffix));
}

/** Whether a host is on the person's own Mac (`localhost`, `*.localhost`, 0/8, 127/8, `::`, ::1), LAN (10/8, 172.16/12,
 * 192.168/16, 169.254/16, IPv6 unique-local and link-local, `.local`, `.lan`, `.home.arpa`, `.internal`, a single label) or
 * tailnet (100.64/10, `*.ts.net`), in any spelling. */
export const isPrivateHost = (hostname: string): boolean => isOwnNetworkHost(hostname);
