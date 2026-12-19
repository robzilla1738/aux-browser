import path from 'node:path';

/** An extension for a name that has none, from its type. */
export const TYPE_EXTENSIONS: Readonly<Record<string, string>> = {'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/heic': '.heic',
  'application/pdf': '.pdf', 'application/json': '.json', 'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'audio/mpeg': '.mp3', 'audio/wav': '.wav',
  'audio/webm': '.webm', 'audio/mp4': '.m4a', 'video/mp4': '.mp4', 'video/quicktime': '.mov'};
const safe = (text: string) => text.replace(/[^A-Za-z0-9._() -]/g, '_');

export function attachmentName(given: string, mimeType: string) {
  const base = safe(path.basename(given || 'attachment')).trim() || 'attachment';
  // A plain text file keeps its own name (`Dockerfile`, `Makefile`, `LICENSE`): `.txt` would only hide what it is.
  return path.extname(base) || mimeType === 'text/plain' ? base : `${base}${TYPE_EXTENSIONS[mimeType] ?? ''}`;
}
/** The name again with the attachment's id, for a name already taken. */
export function takenName(name: string, id: string) {
  const extension = path.extname(name);
  return `${name.slice(0, name.length - extension.length)}-${safe(id)}${extension}`;
}
