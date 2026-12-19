// Image & file attachment detection and encoding for the inline Terminal TUI.
//
// Detects pasted local file paths (Finder drag-and-drop shell-escaped paths, quoted paths, file:// URIs,
// or newline-separated paths) without interfering with normal pasted code or prose. Encodes images as
// standard Aux multimodal `{type: 'image', data, mimeType}` blocks and text files cleanly alongside text.
import {isUtf8} from 'node:buffer';
import {readFileSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 512 * 1024;

/** Unescapes a single pasted path token (quotes, file:// URI, Finder backslash-escaped spaces, leading ~). */
export function unescapePathToken(raw, cwd = process.cwd()) {
  let token = raw.trim();
  if (!token) return undefined;
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    token = token.slice(1, -1).trim();
  }
  if (!token) return undefined;
  if (token.startsWith('file://')) {
    try { token = fileURLToPath(token); } catch { return undefined; }
  } else {
    // Unescape shell-escaped whitespace & common path punctuation (e.g. macOS Finder paste: `/Users/me/Screen\ Shot.png`).
    token = token.replace(/\\([ \t()[\]{}'"`&$#;~!*?])/g, '$1');
  }
  if (token === '~' || token.startsWith('~/')) {
    token = path.join(os.homedir(), token.slice(2));
  }
  if (!path.isAbsolute(token) && !token.startsWith('./') && !token.startsWith('../')) {
    return undefined;
  }
  return path.resolve(cwd, token);
}

/** Splits pasted text into candidate path tokens (handles newline-separated or space-separated escaped/quoted paths). */
function splitPathCandidates(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 8192) return [];
  const rawLines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (rawLines.length > 1) return rawLines;
  // Single line: split on unescaped whitespace outside quotes.
  const tokens = [];
  let cur = '', quote = '', escaped = false;
  for (const ch of trimmed) {
    if (escaped) { cur += `\\${ch}`; escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (escaped) cur += '\\';
  if (cur) tokens.push(cur);
  return tokens;
}

/** Returns resolved existing local file paths ONLY when EVERY token in `pastedText` resolves to an existing local file. */
export function parsePastedPaths(pastedText, cwd = process.cwd()) {
  const tokens = splitPathCandidates(pastedText);
  if (!tokens.length || tokens.length > 16) return [];
  const resolved = [];
  for (const token of tokens) {
    const candidate = unescapePathToken(token, cwd);
    if (!candidate) return [];
    const st = statSync(candidate, {throwIfNoEntry: false});
    if (!st?.isFile()) return [];
    resolved.push(candidate);
  }
  return resolved;
}

/** Loads a local image or text file as a terminal attachment object. */
export function loadAttachment(filePath, cwd = process.cwd()) {
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(cwd, filePath.startsWith('~/') ? path.join(os.homedir(), filePath.slice(2)) : filePath);
  const st = statSync(resolved, {throwIfNoEntry: false});
  if (!st?.isFile()) throw new Error(`File not found: ${filePath}`);
  const ext = path.extname(resolved).toLowerCase();
  const name = path.basename(resolved);
  const mimeType = IMAGE_MIME[ext];
  if (mimeType) {
    if (st.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image ${name} is too large (${Math.round(st.size / (1024 * 1024))} MB; max 20 MB).`);
    }
    const bytes = readFileSync(resolved);
    return {kind: 'image', name, path: resolved, sizeBytes: bytes.length, mimeType, data: bytes.toString('base64')};
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    throw new Error(`File ${name} is too large to attach inline (${Math.round(st.size / 1024)} KB; max 512 KB). Reference it with @${name} instead.`);
  }
  const bytes = readFileSync(resolved);
  if (!isUtf8(bytes) || bytes.includes(0)) {
    throw new Error(`Cannot attach binary file ${name} (supported images: PNG, JPEG, GIF, WebP; or UTF-8 text files).`);
  }
  return {kind: 'file', name, path: resolved, sizeBytes: bytes.length, text: bytes.toString('utf8')};
}

/** Formats attachment byte size compactly (e.g. `42 KB`). */
export function formatAttachmentSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Encodes prompt text + attachments into either a plain string (when empty) or Aux's multimodal content array. */
export function buildUserMessageContent(text, attachments = []) {
  if (!attachments.length) return text;
  const textBlocks = [];
  const imageBlocks = [];
  for (const item of attachments) {
    if (item.kind === 'image') {
      imageBlocks.push({type: 'image', data: item.data, mimeType: item.mimeType});
    } else if (item.kind === 'file') {
      textBlocks.push(`<attached_file name=${JSON.stringify(item.name)} path=${JSON.stringify(item.path)}>\n${item.text}\n</attached_file>`);
    }
  }
  const combined = [text.trim(), ...textBlocks].filter(Boolean).join('\n\n');
  if (!imageBlocks.length) return combined;
  return [
    ...(combined ? [{type: 'text', text: combined}] : [{type: 'text', text: 'Attached image(s).'}]),
    ...imageBlocks,
  ];
}
