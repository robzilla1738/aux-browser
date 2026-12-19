
const WORDS = 'download downloads file document doc untitled unnamed attachment image img photo picture video audio export output data scan print blob temp tmp new';
const GENERIC = new RegExp(`^(?:${WORDS.replaceAll(' ', '|')})(?:[\\s._-]*\\d+)*[\\s._-]*$`, 'i');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{16,}$/i;
// A real WhatsApp name has " at " between its date and time.
const CAMERA = /^(?:(?:IMG|DSC|DSCN|PXL|VID|MVIMG|GOPR|DJI)[\d\s._-]+|WhatsApp Image[\d\s._-]+(?: at [\d\s._-]+)?)$/i;
const LONG_CODE = /^[a-z0-9]{16,}$/i;
const EXTENSION = /(?:\.tar)?\.[a-z0-9]{1,8}$/i;
const COPY_NUMBER = / \(\d+\)$/;
// Path separators, characters a file system reserves, and control characters.
const UNSAFE = /[/\\<>:"|?*\u0000-\u001f\u007f]/g;
const STEM_LIMIT = 80;

/** A file name as its stem and its extension (with `.tar` kept in front of a compression suffix). */
export function splitName(filename: string): {stem: string; extension: string} {
  const base = filename.slice(Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1);
  const extension = EXTENSION.exec(base)?.[0] ?? '';
  // A name that is only an extension (".env") is all stem.
  return extension.length === base.length ? {stem: base, extension: ''} : {stem: base.slice(0, base.length - extension.length), extension};
}

/** Whether a stem tells a person nothing about the file. */
export function meansNothing(stem: string): boolean {
  const bare = stem.replace(COPY_NUMBER, '').trim();
  if (bare === '' || GENERIC.test(bare) || UUID.test(bare) || HEX.test(bare) || CAMERA.test(bare)) return true;
  return LONG_CODE.test(bare) && (bare.match(/\d+/g) ?? []).length >= 4;
}

/** The daemon's suggested stem made safe for a file name; empty when nothing usable is left. */
export function cleanStem(stem: unknown, extension = ''): string {
  if (typeof stem !== 'string') return '';
  let cleaned = stem.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  while (extension && cleaned.toLowerCase().endsWith(extension.toLowerCase())) {
    cleaned = cleaned.slice(0, -extension.length).trimEnd();
  }
  return cleaned.replace(/^\.+/, '').trim().slice(0, STEM_LIMIT).trimEnd();
}

export type ProposalInput = {filename: string; mime?: string; url?: string; referrer?: string; pageTitle?: string; excerpt?: string};
export type ProposalRequest = {accountId: number; profileId: string; requestId: string; filename: string; mime: string; sourceHost: string; pageTitle?: string; url?: string; excerpt?: string};

/** The body of models.downloadNameProposal: each field cut to its limit, the address without query or fragment. */
export function proposalRequest(ids: {accountId: number; profileId: string; requestId: string}, {filename, mime, url, referrer, pageTitle, excerpt}: ProposalInput): ProposalRequest {
  const {stem, extension} = splitName(filename);
  const address = URL.parse(url ?? '');
  const source = URL.parse(referrer ?? '') ?? address;
  return {
    ...ids,
    filename: `${stem.slice(0, 400 - extension.length)}${extension}`,
    mime: (mime ?? '').slice(0, 200),
    sourceHost: (source?.hostname ?? '').slice(0, 253),
    ...(pageTitle ? {pageTitle: pageTitle.slice(0, 300)} : {}),
    ...(address && /^https?:$/.test(address.protocol) ? {url: `${address.origin}${address.pathname}`.slice(0, 2048)} : {}),
    ...(excerpt ? {excerpt: excerpt.slice(0, 2000)} : {}),
  };
}

/** Whether a download's own text may be read for an excerpt: text, JSON or XML. */
export const isReadable = (mime: string | undefined) => /^text\/|[/+](?:json|xml)$/i.test(mime ?? '');

/** The name to suggest for a reply, or undefined to leave the browser's own. */
export function suggestion(filename: string, reply: unknown): {filename: string; conflictAction: 'uniquify'} | undefined {
  const {extension} = splitName(filename);
  const stem = cleanStem((reply as {stem?: unknown} | null | undefined)?.stem, extension);
  if (meansNothing(stem)) return undefined;
  return {filename: `${stem}${extension}`, conflictAction: 'uniquify'};
}
