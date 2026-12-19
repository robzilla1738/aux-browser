// Aux's own links: aux://chat/<id>, aux://project/<id> and
// aux://continue?tool=…&session=…. The browser hands an opened link to the extension, the ⌘K bar takes a pasted one,
// and both read it here. A bare chat ID pasted on its own reads as a chat.
export type AuxLink =
  | {kind: 'chat'; id: string}
  | {kind: 'project'; id: string}
  | {kind: 'continue'; tool: string; session?: string | undefined; folder?: string | undefined};

/** Aux's chat and Project IDs: letters, digits, `_` and `-` (n_…, r_…, cmp_…, UUIDs, slugs). */
const ID = /^[\w-]{1,256}$/;

export function parseAuxLink(text: string): AuxLink | undefined {
  const typed = text.trim();
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'aux:') return undefined;
  // `aux://chat/x` parses with `chat` as the host; `aux:chat/x` with it as the path.
  const [kind, id, ...rest] = [url.host, ...url.pathname.split('/')].filter(Boolean).map(decodeURIComponent);
  if (rest.length) return undefined;
  if ((kind === 'chat' || kind === 'project') && id && ID.test(id)) return {kind, id};
  if (kind === 'continue' && !id) {
    const tool = url.searchParams.get('tool') ?? '', session = url.searchParams.get('session') ?? undefined, folder = url.searchParams.get('folder') ?? undefined;
    if (!/^[a-z0-9-]{0,32}$/.test(tool)) return undefined;
    return {kind, tool, session, folder};
  }
  return undefined;
}

/** A link for a chat or a Project, as Copy link and the CLIs print it. */
export const auxLink = (kind: 'chat' | 'project', id: string): string => `aux://${kind}/${encodeURIComponent(id)}`;

/** What a pasted text names: an Aux link, or a chat by its bare ID. */
export function namedByPaste(text: string): AuxLink | undefined {
  const link = parseAuxLink(text);
  if (link) return link;
  const typed = text.trim();
  return ID.test(typed) && /[\d_-]/.test(typed) && typed.length >= 8 ? {kind: 'chat', id: typed} : undefined;
}
