
import {blobToBase64, bytesToBase64} from '../../platform/base64.ts';
import type {Attachment} from '../messages.ts';
import {t} from '../../strings/t.ts';
import {providerName} from './models.ts';
import {SOURCE_EXCERPT_MIME} from '../code/excerpt.ts';

export type Chip =
  | {kind: 'tab'; title: string; url: string; faviconUrl?: string | undefined; isUnreachable?: boolean; pane?: 'left' | 'right' | undefined; ghost?: boolean | undefined}
  | {kind: 'selection'; text: string; source: 'text' | 'area' | 'transcript'; note?: string | undefined; turnKey?: string | undefined}
  | {kind: 'file'; name: string; mimeType: string; pasted?: {characterCount: number; byteLength?: number; preview: string} | undefined; image?: string | undefined}
  | {kind: 'folder'; name: string; path: string}
  | {kind: 'model'; name: string; provider: string}
  | {kind: 'chat'; name: string}
  | {kind: 'reading'; name: string}
  | {kind: 'uploading'; name: string};

const LONGEST_SELECTION_NAME = 72;
const SELECTION_DETAIL = {text: t('Selected Text'), area: t('Selected Area'), transcript: t('Annotation')} as const;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A chip from an attachment record (5a); an upload in progress is its own chip. */
export function chipOf(attachment: Attachment, isUploading = false): Chip {
  const name = text(attachment.name);
  if (isUploading) return {kind: 'uploading', name};
  switch (attachment.type) {
    case 'tab':
      return {
        kind: 'tab',
        title: name || text(attachment.url),
        url: text(attachment.url),
        faviconUrl: text(attachment.faviconUrl) || undefined,
        ...(attachment.unreachable === true ? {isUnreachable: true} : {}),
        ...(attachment.pane === 'left' || attachment.pane === 'right' ? {pane: attachment.pane} : {}),
        ...(attachment.ghost === true ? {ghost: true} : {}),
      };
    case 'selection': {
      const note = text(attachment.note) || undefined;
      const turnKey = text(attachment.turnKey) || undefined;
      return {
        kind: 'selection',
        text: text(attachment.elementSummary) || text(attachment.text),
        source: attachment.sourceKind === 'chat' ? 'transcript' : attachment.selectionKind === 'region' ? 'area' : 'text',
        ...(note ? {note} : {}),
        ...(turnKey ? {turnKey} : {}),
      };
    }
    case 'directory':
      return {kind: 'folder', name: name || (text(attachment.path).split('/').at(-1) ?? ''), path: text(attachment.path)};
    // A model or chat mentioned with `@` (6.2c).
    case 'model':
      return {kind: 'model', name: name || text(attachment.modelId), provider: text(attachment.provider)};
    case 'chat':
      return {kind: 'chat', name: name || t('Untitled chat')};
    default: {
      const mimeType = text(attachment.mimeType);
      const data = text(attachment.data);
      const pasted = attachment.pastedText as {characterCount: number; byteLength?: number; preview: string} | undefined;
      return {kind: 'file', name, mimeType, pasted, image: mimeType.startsWith('image/') && data ? `data:${mimeType};base64,${data}` : undefined};
    }
  }
}

/** A selection's name: its text with white space collapsed, whole up to 72 characters, else the first 69 and "..." (5a). */
export function chipName(chip: Chip): string {
  if (chip.kind === 'tab') return chip.title;
  if (chip.kind === 'selection') {
    const collapsed = chip.text.trim().replace(/\s+/g, ' ');
    if (!collapsed) return chip.source === 'area' ? t('Selected area') : t('Selected text');
    return collapsed.length <= LONGEST_SELECTION_NAME ? collapsed : `${collapsed.slice(0, LONGEST_SELECTION_NAME - 3).trimEnd()}...`;
  }
  if (chip.kind === 'file' && chip.pasted) return chip.pasted.preview;
  return chip.name;
}

export function chipDetail(chip: Chip): string {
  switch (chip.kind) {
    case 'tab': {
      // A tab the browser gave Aux no reference for goes as its title and address only (mentions.ts, readyTabs).
      if (chip.isUnreachable) return t('Aux can’t open this page');
      const host = URL.parse(chip.url)?.hostname ?? chip.url;
      const paneBadge = chip.pane === 'left'
        ? (chip.ghost ? t('Left pane · Ghost') : t('Left pane'))
        : chip.pane === 'right'
          ? (chip.ghost ? t('Right pane · Ghost') : t('Right pane'))
          : chip.ghost
            ? t('Ghost')
            : undefined;
      return paneBadge ? `${paneBadge} · ${host}` : host;
    }
    case 'selection':
      return chip.note ? chip.note : SELECTION_DETAIL[chip.source];
    case 'file': {
      if (chip.mimeType === SOURCE_EXCERPT_MIME) return t('Source excerpt');
      if (chip.pasted) {
        if (chip.pasted.byteLength !== undefined && chip.pasted.byteLength >= 1024) {
          return t('Pasted text · {1} KB', (chip.pasted.byteLength / 1024).toFixed(1));
        }
        return t('Pasted text · {1} chars', chip.pasted.characterCount);
      }
      const extension = /\.([^./]+)$/.exec(chip.name)?.[1];
      return (extension ?? chip.mimeType.split('/')[1] ?? '').toUpperCase();
    }
    case 'folder':
      return chip.path;
    case 'model':
      return providerName(chip.provider);
    case 'chat':
      return t('Chat');
    case 'reading':
      return t('Reading…');
    case 'uploading':
      return t('Uploading...');
  }
}

/** An upload in progress has no remove button; a tab chip is a link. */
export const canRemove = (chip: Chip): boolean => chip.kind !== 'reading' && chip.kind !== 'uploading';

/** Backspace or Delete on an empty input removes the last badge, but not while an input method composes (4). */
export const removesLastBadge = (press: {key: string; isComposing: boolean}, text: string, badgeCount: number): boolean =>
  (press.key === 'Backspace' || press.key === 'Delete') && !press.isComposing && text === '' && badgeCount > 0;


const EXTENSION_TYPES: Record<string, string> = {
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pdf: 'application/pdf',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  gif: 'image/gif', jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  avi: 'video/x-msvideo', m4v: 'video/x-m4v', mkv: 'video/x-matroska', mov: 'video/quicktime', mp4: 'video/mp4', mpeg: 'video/mpeg', mpg: 'video/mpeg', ogv: 'video/ogg', webm: 'video/webm',
  css: 'text/css', csv: 'text/csv', htm: 'text/html', html: 'text/html', xml: 'text/xml', md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', env: 'text/plain', log: 'text/plain',
  js: 'text/javascript', mjs: 'text/javascript', jsx: 'text/jsx', ts: 'text/typescript', tsx: 'text/tsx', py: 'text/x-python', sh: 'text/x-shellscript', tsv: 'text/tab-separated-values',
  json: 'application/json', jsonl: 'application/x-ndjson', sql: 'application/sql', toml: 'application/toml', yaml: 'application/yaml', yml: 'application/yaml',
  // Source code and config the browser reports as empty or octet-stream on macOS.
  ...Object.fromEntries(['rs', 'go', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'rb', 'php', 'pl', 'pm', 'lua',
    'r', 'jl', 'dart', 'ex', 'exs', 'erl', 'hs', 'ml', 'mli', 'fs', 'fsx', 'cs', 'vb', 'clj', 'cljs', 'elm', 'nim', 'zig', 'v', 'sol', 'vue', 'svelte', 'astro', 'cjs', 'cts', 'mts',
    'zsh', 'bash', 'fish', 'ps1', 'bat', 'cmd', 'diff', 'patch', 'ini', 'cfg', 'conf', 'properties', 'gitignore', 'gitattributes', 'editorconfig', 'npmrc', 'nvmrc',
    'lock', 'proto', 'graphql', 'gql', 'tf', 'tfvars', 'hcl', 'nix', 'cmake', 'mk', 'gn', 'gni', 'bzl', 'scss', 'sass', 'less', 'styl', 'tex', 'bib', 'rst', 'adoc', 'org',
    'srt', 'vtt', 'ipynb', 'plist', 'xcconfig', 'pbxproj', 'storyboard', 'xib', 'entitlements', 'strings', 'svg'].map(extension => [extension, extension === 'svg' ? 'image/svg+xml' : 'text/plain'])),
};
/** Files people name without an extension that are text. */
const NAME_TYPES: Record<string, string> = Object.fromEntries(['Dockerfile', 'Containerfile', 'Makefile', 'GNUmakefile', 'Rakefile', 'Gemfile', 'Podfile', 'Brewfile', 'Procfile',
  'Justfile', 'Vagrantfile', 'Jenkinsfile', 'Caddyfile', 'BUILD', 'WORKSPACE', 'LICENSE', 'README', 'CHANGELOG', 'AUTHORS', 'CODEOWNERS', 'OWNERS'].map(name => [name.toLowerCase(), 'text/x-source']));
/** The file chooser's accept list: anything. A file of any type is saved in the chat's `attachments/`, where the agent can work
 * with it; images are also shown to the model. */
export const ACCEPTED_FILES = '';
export const UNREADABLE_FILE = t('Failed to read file, please try again!');
/** The most one attached file may be, which a file added to a Project shares (`MAX_IMPORT_BYTES`,
 * vendor/aux-daemon/namespaces/projects.mjs): the cloud's 100 MiB per-file sync limit, so every attachment syncs. Each file
 * goes up in its own call, and in base64 it fits the daemon's 256 MiB socket message. A larger one is refused before it is
 * read; attach it by path from a chat's folder instead. */
export const ATTACHMENT_LIMIT_BYTES = 100 * 1024 * 1024;
export const tooLarge = (name: string): string => t('{1} is larger than 100 MB.', name);

/** A file's type: the browser's when it is an image, a video or text; else by its extension or well-known name; undefined
 * when neither says (`attachedFiles` then looks at the bytes). */
export function fileType(file: {name: string; type: string}): string | undefined {
  if (/^(image|video|text)\//.test(file.type)) return file.type;
  const name = file.name.split('/').at(-1) ?? '';
  const extension = name.includes('.') ? name.split('.').at(-1)!.toLowerCase() : '';
  return EXTENSION_TYPES[extension] ?? NAME_TYPES[name.toLowerCase()] ?? (file.type && file.type !== 'application/octet-stream' ? file.type : undefined);
}

/** UTF-8 text with no NUL byte in its first 64 KiB: a text or code file whatever its name. */
export async function looksLikeText(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  if (head.includes(0)) return false;
  try {
    // Only a partial sample can end in the middle of a valid code point.
    new TextDecoder('utf-8', {fatal: true}).decode(head, {stream: head.length < file.size});
    return true;
  } catch {
    return false;
  }
}

/** Plain text >= 32 KiB (UTF-8 bytes) auto-converts into a clean text-file attachment chip; ⌘⇧V pastes inline. */
export const PASTED_TEXT_BYTES = 32 * 1024;
export const PASTED_TEXT_FROM = PASTED_TEXT_BYTES;
const PREVIEW_CHARACTERS = 80;
const PREVIEW_TOKEN = new RegExp(`\\S{1,${PREVIEW_CHARACTERS + 1}}`, 'g');
const utf8Encoder = new TextEncoder();

/** First 80 characters with leading/trailing whitespace trimmed and internal runs collapsed to one space,
 * without scanning or allocating the whole input on megabyte pastes. */
function textPreview(text: string): string {
  PREVIEW_TOKEN.lastIndex = 0;
  let out = '';
  for (let match = PREVIEW_TOKEN.exec(text); match !== null; match = PREVIEW_TOKEN.exec(text)) {
    out = out ? `${out} ${match[0]}` : match[0];
    if (out.length > PREVIEW_CHARACTERS) {
      PREVIEW_TOKEN.lastIndex = 0;
      return `${out.slice(0, PREVIEW_CHARACTERS - 1)}…`;
    }
  }
  return out;
}

export const utf8ByteLength = (value: string): number => utf8Encoder.encode(value).byteLength;

export const isLongPastedText = (value: string, thresholdBytes = PASTED_TEXT_BYTES): boolean =>
  utf8ByteLength(value) >= thresholdBytes;

/** Converts large pasted plain text (>=32 KiB) into a text-file attachment chip without uploading to external storage. */
export function pastedText(text: string, id: string, toBase64: (text: string) => string) {
  return textFile(text, id, 'Pasted text.txt', toBase64);
}

/** Text as a file attachment with a preview line for its chip: pasted text, or context gathered for a mention (a diff, a log). */
export function textFile(text: string, id: string, name: string, toBase64: (text: string) => string = textAsBase64) {
  const encoded = toBase64 === textAsBase64 ? utf8Encoder.encode(text) : undefined;
  return {
    id,
    type: 'file',
    name,
    mimeType: 'text/plain',
    data: encoded ? bytesToBase64(encoded) : toBase64(text),
    pastedText: {
      characterCount: text.length,
      byteLength: encoded ? encoded.byteLength : utf8ByteLength(text),
      preview: textPreview(text),
    },
  };
}

export const textAsBase64 = (text: string): string => bytesToBase64(utf8Encoder.encode(text));

/** A file's bytes as base64, sliced in multiple-of-3 chunks so the page gets its turn between chunks. */
export const fileAsBase64 = (file: Blob): Promise<string> => blobToBase64(file);

/** Files from a chooser, a paste or a drop, read into attachments with their bytes; a file too large or not read gives the
 * notice. A file of a type nothing names is taken as text when its bytes are text, else as a binary file the agent can open. */
export async function attachedFiles(files: readonly File[]): Promise<{attached: Attachment[]; notice: string}> {
  const attached: Attachment[] = [];
  let notice = '';
  for (const file of files) {
    if (file.size > ATTACHMENT_LIMIT_BYTES) {
      notice = tooLarge(file.name);
      continue;
    }
    try {
      const mimeType = fileType(file) ?? (await looksLikeText(file) ? 'text/plain' : 'application/octet-stream');
      attached.push({id: crypto.randomUUID(), type: 'file', name: file.name, mimeType, data: await fileAsBase64(file)});
    } catch {
      notice = UNREADABLE_FILE;
    }
  }
  return {attached, notice};
}

export type DroppedFolder = {name: string; path: string};

function decodeFileUri(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  if (trimmed.startsWith('file://')) {
    try {
      const parsed = new URL(trimmed);
      const pathname = decodeURIComponent(parsed.pathname).replace(/\/+$/, '');
      return pathname.startsWith('/') ? pathname : undefined;
    } catch {
      return undefined;
    }
  }
  if (/^\/(?:Users|Volumes|Applications|Library|opt|tmp|var|private|home)\//.test(trimmed)) {
    return trimmed.replace(/\/+$/, '');
  }
  return undefined;
}

function extractDroppedPaths(transfer: Pick<DataTransfer, 'files' | 'items'> & {getData?(format: string): string}): string[] {
  const paths: string[] = [];
  const rawUri = transfer.getData?.('text/uri-list') ?? '';
  const rawPlain = transfer.getData?.('text/plain') ?? '';
  for (const source of [rawUri, rawPlain]) {
    if (!source) continue;
    for (const line of source.split(/\r?\n/)) {
      const decoded = decodeFileUri(line);
      if (decoded && !paths.includes(decoded)) paths.push(decoded);
    }
  }
  return paths;
}

/** Extracts dropped files AND local folders (attaching folder path references directly without uploading bytes).
 * `hasFolder` is true only when a dropped folder's OS path was withheld by the browser and could not be resolved. */
export function droppedFiles(
  transfer: Pick<DataTransfer, 'files' | 'items'> & {getData?(format: string): string},
): {files: File[]; folders: DroppedFolder[]; hasFolder: boolean} {
  const candidatePaths = extractDroppedPaths(transfer);
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === 'file');
  const folders: DroppedFolder[] = [];
  const seenFolders = new Set<string>();
  const addFolder = (folderPath: string, fallbackName?: string) => {
    const clean = folderPath.replace(/\/+$/, '');
    if (!clean || seenFolders.has(clean)) return;
    seenFolders.add(clean);
    folders.push({name: fallbackName || clean.split('/').at(-1) || clean, path: clean});
  };

  if (!items.length) {
    // Handle pure URI/path drops of folders (e.g. from VS Code, Finder URI list, or terminal).
    const looseFiles = Array.from(transfer.files ?? []);
    if (!looseFiles.length && candidatePaths.length) {
      for (const candidate of candidatePaths) addFolder(candidate);
      return {files: [], folders, hasFolder: false};
    }
    return {files: looseFiles, folders, hasFolder: false};
  }

  const files: File[] = [];
  let hasUnresolvedFolder = false;
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      const file = item.getAsFile() as (File & {path?: string}) | null;
      const directPath = typeof file?.path === 'string' && file.path.startsWith('/') ? file.path : undefined;
      const matchedPath = directPath ?? candidatePaths.find(p => p.split('/').at(-1) === entry.name) ?? (candidatePaths.length === 1 ? candidatePaths[0] : undefined);
      if (matchedPath) addFolder(matchedPath, entry.name);
      else hasUnresolvedFolder = true;
    } else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return {files, folders, hasFolder: hasUnresolvedFolder};
}
export const FOLDER_DROP_NOTICE = t('Folder path is not available for this drop. Use Files and folders instead.');

export const carriesPictures = (attachments: readonly Attachment[]): boolean =>
  attachments.some(attachment => (attachment.type === 'file' && text(attachment.mimeType).startsWith('image/')) || (attachment.type === 'selection' && attachment.selectionKind === 'region'));
