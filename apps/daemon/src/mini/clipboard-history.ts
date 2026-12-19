// Mini popup's clipboard history: what was copied on this Mac, newest first, kept in one JSON file per account.
// The watcher (mac-scripts.ts) reports each pasteboard change; this module decides what is kept. It never keeps a copy
// that its app marked concealed or transient (nspasteboard.org: password managers mark the passwords they copy), nor a
// copy made in an app the person told Mini to ignore. Everything else stays on this Mac, in the account's folder.
import {createHash} from 'node:crypto';

export type ClipKind = 'text' | 'link' | 'color' | 'files' | 'image';
export type ClipEntry = {
  id: string;
  kind: ClipKind;
  /** The text copied; for files their paths, one a line; for an image its size, such as "1280 × 720". */
  text: string;
  files?: string[] | undefined;
  /** An image's PNG on disk, in the history's own folder. */
  image?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  /** The app in front when it was copied. */
  app?: string | undefined;
  appName?: string | undefined;
  /** When it was last copied, and first. */
  at: number;
  firstAt: number;
  /** How many times it was copied. */
  copies: number;
  pinned?: boolean | undefined;
};
export type ClipConfig = {enabled: boolean; retentionDays: number; ignoredApps: string[]};
export type ClipState = {version: 1; config: ClipConfig; entries: ClipEntry[]};
/** One pasteboard change, as the watcher reports it. */
export type Capture = {
  text?: string | undefined;
  files?: string[] | undefined;
  image?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  app?: string | undefined;
  appName?: string | undefined;
  /** The copying app marked it concealed, transient or generated (org.nspasteboard.*). */
  concealed?: boolean | undefined;
};

/** Password managers and the Keychain: their copies are passwords, kept out unless the person takes them off the list. */
export const DEFAULT_IGNORED_APPS: readonly string[] = Object.freeze([
  'com.1password.1password', 'com.agilebits.onepassword7', 'com.agilebits.onepassword-osx', 'com.bitwarden.desktop',
  'org.keepassxc.keepassxc', 'com.apple.keychainaccess', 'com.apple.Passwords', 'com.dashlane.dashlanephonefinal',
  'com.lastpass.LastPass', 'in.sinew.Enpass-Desktop', 'com.nordpass.macos.NordPass', 'com.protonpass.macos',
]);
export const RETENTION_CHOICES: readonly number[] = Object.freeze([1, 7, 30, 90, 365]);
export const MAX_ENTRIES = 1000;
/** A copy longer than this is kept cut to it: the rest is rarely what a launcher pastes, and the file stays small. */
export const MAX_TEXT = 200_000;

export const defaultConfig = (): ClipConfig => ({enabled: true, retentionDays: 30, ignoredApps: [...DEFAULT_IGNORED_APPS]});
export const emptyState = (): ClipState => ({version: 1, config: defaultConfig(), entries: []});

/** A stored file read back: anything it lacks or got wrong takes its default, so a damaged file never stops the watcher. */
export function parseState(raw: unknown): ClipState {
  const state = emptyState();
  if (!raw || typeof raw !== 'object') return state;
  const value = raw as {config?: Partial<ClipConfig>; entries?: unknown};
  const config = value.config ?? {};
  if (typeof config.enabled === 'boolean') state.config.enabled = config.enabled;
  if (typeof config.retentionDays === 'number' && config.retentionDays > 0) state.config.retentionDays = config.retentionDays;
  if (Array.isArray(config.ignoredApps)) state.config.ignoredApps = config.ignoredApps.filter((id): id is string => typeof id === 'string' && !!id.trim());
  if (Array.isArray(value.entries))
    for (const entry of value.entries) {
      const clip = entry as Partial<ClipEntry>;
      if (!clip || typeof clip.id !== 'string' || typeof clip.text !== 'string' || typeof clip.at !== 'number') continue;
      const kind: ClipKind = clip.kind && ['text', 'link', 'color', 'files', 'image'].includes(clip.kind) ? clip.kind : 'text';
      state.entries.push({...clip, kind, id: clip.id, text: clip.text, at: clip.at, firstAt: typeof clip.firstAt === 'number' ? clip.firstAt : clip.at, copies: typeof clip.copies === 'number' ? clip.copies : 1});
    }
  return state;
}

const COLOR = /^(#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|hsl)a?\([\d\s.,%/]+\))$/i;
/** What a copied text is: one web address, one color, or text. */
export function classify(text: string): Exclude<ClipKind, 'files' | 'image'> {
  const value = text.trim();
  if (COLOR.test(value)) return 'color';
  if (!/\s/.test(value)) {
    const url = URL.parse(value);
    if (url && ['http:', 'https:', 'mailto:', 'ftp:'].includes(url.protocol) && (url.protocol === 'mailto:' || url.hostname.includes('.') || url.hostname === 'localhost')) return 'link';
  }
  return 'text';
}

/** The same copy is the same entry: copying it again moves it to the top. */
export function clipId(capture: Pick<Capture, 'text' | 'files' | 'image'>, imageHash?: string): string {
  const key = capture.files?.length ? 'files\0' + capture.files.join('\0') : imageHash ? 'image\0' + imageHash : 'text\0' + (capture.text ?? '');
  return createHash('sha256').update(key).digest('base64url').slice(0, 22);
}

export type RecordResult = {state: ClipState; kept?: ClipEntry; dropped: ClipEntry[]; skipped?: 'disabled' | 'concealed' | 'ignored-app' | 'empty'};

/** Adds one pasteboard change. `dropped` lists the entries that left (their images to delete). */
export function recordCapture(state: ClipState, capture: Capture, now: number, imageHash?: string): RecordResult {
  if (!state.config.enabled) return {state, dropped: [], skipped: 'disabled'};
  if (capture.concealed) return {state, dropped: [], skipped: 'concealed'};
  if (capture.app && state.config.ignoredApps.includes(capture.app)) return {state, dropped: [], skipped: 'ignored-app'};
  const files = capture.files?.filter(file => typeof file === 'string' && file.startsWith('/'));
  const text = capture.text && capture.text.length > MAX_TEXT ? capture.text.slice(0, MAX_TEXT) : capture.text;
  let fields: Pick<ClipEntry, 'kind' | 'text' | 'files' | 'image' | 'width' | 'height'>;
  if (files?.length) fields = {kind: 'files', text: files.join('\n'), files};
  else if (text?.trim()) fields = {kind: classify(text), text};
  else if (capture.image) fields = {kind: 'image', text: capture.width && capture.height ? capture.width + ' × ' + capture.height : '', image: capture.image, width: capture.width, height: capture.height};
  else return {state, dropped: [], skipped: 'empty'};
  const id = clipId({text: fields.text, files: fields.files, image: fields.image}, fields.kind === 'image' ? imageHash ?? fields.image : undefined);
  const prior = state.entries.find(entry => entry.id === id);
  const dropped: ClipEntry[] = [];
  // A second copy of the same image keeps the first file; the new one is not needed.
  if (prior?.image && fields.image && prior.image !== fields.image) dropped.push({...prior, image: fields.image});
  const kept: ClipEntry = {
    ...fields, id, image: prior?.image ?? fields.image, app: capture.app || undefined, appName: capture.appName || undefined,
    at: now, firstAt: prior?.firstAt ?? now, copies: (prior?.copies ?? 0) + 1, pinned: prior?.pinned,
  };
  const pruned = prune({...state, entries: [kept, ...state.entries.filter(entry => entry.id !== id)]}, now);
  return {state: pruned.state, kept, dropped: [...dropped, ...pruned.dropped]};
}

/** Drops what is older than the retention and what is past the cap; pinned entries stay. */
export function prune(state: ClipState, now: number): {state: ClipState; dropped: ClipEntry[]} {
  const oldest = now - state.config.retentionDays * 86_400_000;
  const entries: ClipEntry[] = [], dropped: ClipEntry[] = [];
  let unpinned = 0;
  for (const entry of [...state.entries].sort((a, b) => b.at - a.at)) {
    if (entry.pinned) entries.push(entry);
    else if (entry.at >= oldest && unpinned < MAX_ENTRIES) {
      entries.push(entry);
      unpinned++;
    } else dropped.push(entry);
  }
  return {state: {...state, entries}, dropped};
}

/** Entries for a search: pinned first, then newest. Each word of the query has to be in the text, the app or the kind. */
export function searchEntries(state: ClipState, query: string, {limit = 200, kind}: {limit?: number; kind?: ClipKind | undefined} = {}): ClipEntry[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches = state.entries.filter(entry => {
    if (kind && entry.kind !== kind) return false;
    if (!words.length) return true;
    const haystack = (entry.text + ' ' + (entry.appName ?? '') + ' ' + entry.kind).toLocaleLowerCase();
    return words.every(word => haystack.includes(word));
  });
  return matches.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.at - a.at).slice(0, limit);
}

/** What the list shows of an entry: the text cut to a line, with nothing large sent to the popup. */
export function preview(entry: ClipEntry): ClipEntry & {preview: string; lines: number; chars: number} {
  const {text} = entry;
  const lines = entry.kind === 'image' ? 0 : text.split('\n').length;
  const first = text.replace(/\s+/g, ' ').trim();
  return {...entry, text: text.length > 4000 ? text.slice(0, 4000) : text, preview: first.length > 300 ? first.slice(0, 300) + '…' : first, lines, chars: text.length};
}
