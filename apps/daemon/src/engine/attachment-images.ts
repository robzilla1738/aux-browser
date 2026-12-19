import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import path from 'node:path';
import type {ImageContent} from '@earendil-works/pi-ai';
import {storedAttachmentPath} from '../data/attachments.ts';
import {sniffImage} from '../tools/files.ts';
import type {Row} from './convert.ts';
import {keptFrom} from './image-budget.ts';
import type {Attachment} from './conversion-text.ts';
import type {ModelImagePreparer} from '../tools/model-images.ts';

const imageCap = (budget: number) => Math.min(1024 * 1024, Math.floor(budget / 8));
/** What a request may carry in attached images, by the provider's own request limit less room for the prompt and the tool
 * images (8 MiB, convert.ts): Anthropic takes 32 MB a request, OpenAI 50 MB, Gemini 20 MB inline. A local or other
 * server gets Gemini's, the smallest. Base64 makes each byte 4/3. */
export function attachmentImageBudget(model?: {api?: string}): number {
  const api = model?.api ?? '';
  const mib = api.startsWith('anthropic') ? 14 : api.startsWith('openai') || api.startsWith('azure') ? 24 : 6;
  // Never under the 4 MiB every model had before.
  return mib * 1024 * 1024;
}

export function attachmentsOf(row: Row | undefined): Attachment[] {
  return Array.isArray(row?.attachments) ? row.attachments.filter(attachment => attachment && typeof attachment === 'object') : [];
}

async function attachmentFile(folder: string, relative: string): Promise<string | undefined> {
  const target = path.join(folder, relative);
  try {
    if (!(await lstat(folder)).isDirectory()) return;
    const root = await realpath(folder);
    // Only read regular files written under this chat's attachments directory, without following links there.
    return await realpath(target) === path.join(root, relative) ? target : undefined;
  } catch {
    return undefined;
  }
}

async function readImageFile(folder: string, relative: string, limit: number): Promise<Buffer | undefined> {
  const target = await attachmentFile(folder, relative);
  if (!target) return;
  try {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 4 || stat.size > limit) return;
      const buffer = Buffer.alloc(stat.size);
      const {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead === stat.size) return buffer;
    } finally {
      await file.close();
    }
  } catch {
    // The attachment note still tells the model how to find files that could not be read inline.
  }
}

type Candidate = {attachment: Attachment; relative: string | undefined; legacy: string | undefined};
/** A selected area's picture as base64, from its `previewImage` or `image` when that is a data: URL of an image the
 * providers read (the bytes are checked again before they are sent). */
function areaPicture(attachment: Attachment): string | undefined {
  const {selectionKind, previewImage, image} = attachment as {selectionKind?: unknown; previewImage?: unknown; image?: unknown};
  if (selectionKind !== 'region') return;
  for (const value of [image, previewImage]) {
    const data = typeof value === 'string' ? /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(value)?.[1] : undefined;
    if (data && sniffImage(Buffer.from(data.slice(0, 64), 'base64'))) return data;
  }
}
/** The file attachments that can be images, oldest first, as the conversion reads them: a user message's own, or its
 * metadata row's before it. */
function candidates(rows: readonly Row[]): Candidate[] {
  return rows.flatMap((message, index) => {
    if (message.role !== 'user') return [];
    const previous = rows[index - 1];
    return (previous?.role === 'user-message-metadata' ? attachmentsOf(previous) : attachmentsOf(message)).flatMap(attachment => {
      // A selected area's picture, when the selection carries it as image data: sent as the image it is.
      if (attachment.type === 'selection') {
        const picture = areaPicture(attachment);
        return picture ? [{attachment, relative: undefined, legacy: picture}] : [];
      }
      if ((attachment.type ?? 'file') !== 'file') return [];
      const relative = storedAttachmentPath(attachment.path), data: unknown = 'data' in attachment ? attachment.data : undefined;
      const image = !!relative && (/\.(png|jpe?g|gif|webp|heic|heif)$/i.test(relative) || /^image\/(png|jpeg|gif|webp|heic|heif)$/.test(attachment.mimeType ?? ''));
      // An older attachment that carries its bytes counts only when they are an image.
      const legacy = !attachment.path && typeof data === 'string' && sniffImage(Buffer.from(data.slice(0, 64), 'base64')) ? data : undefined;
      return image || legacy ? [{attachment, relative: image ? relative : undefined, legacy}] : [];
    });
  });
}

async function imageOf({attachment, relative, legacy}: Candidate, folder: string, cap: number, prepareImage?: ModelImagePreparer): Promise<ImageContent | undefined> {
  if (relative && prepareImage) {
    const type = attachment.mimeType ?? (() => {
      const extension = path.extname(relative).toLowerCase();
      return extension === '.png' ? 'image/png' : extension === '.gif' ? 'image/gif' : extension === '.webp' ? 'image/webp' : extension === '.heic' || extension === '.heif' ? 'image/heic' : 'image/jpeg';
    })();
    const target = await attachmentFile(folder, relative), prepared = target ? await prepareImage(target, type, cap) : undefined;
    return prepared && prepared.bytes <= cap ? {type: 'image', mimeType: prepared.mimeType, data: prepared.data} : undefined;
  }
  const bytes = relative ? await readImageFile(folder, relative, cap)
    : legacy !== undefined && Buffer.byteLength(legacy, 'base64') <= cap ? Buffer.from(legacy, 'base64') : undefined;
  const mimeType = bytes && sniffImage(bytes);
  return bytes && mimeType ? {type: 'image', mimeType, data: bytes.toString('base64')} : undefined;
}

/** Hydrated bytes stay in the provider request; the newest images are preferred. Each attachment that can be an image
 * counts at its cap, which it never exceeds, so the tool images' stepped cut (`keptFrom`) chooses the kept ones from
 * their number alone: one more photo either joins them and changes no earlier message, or the oldest leave down to half
 * the model's budget (`attachmentImageBudget`: 14 photos for Anthropic, 24 for OpenAI, 8 for others at 768 KB) in one step, rather
 * than one at a time with each new photo rewriting what the provider has cached. Only the kept ones are prepared. */
export async function attachmentImages(rows: readonly Row[], folder: string, prepareImage?: ModelImagePreparer, budget = attachmentImageBudget()): Promise<ReadonlyMap<Attachment, ImageContent>> {
  const cap = imageCap(budget), found = candidates(rows), kept = found.slice(keptFrom(found.map(() => cap), budget));
  const read = await Promise.all(kept.map(candidate => imageOf(candidate, folder, cap, prepareImage)));
  return new Map(kept.flatMap((candidate, at) => read[at] ? [[candidate.attachment, read[at]]] : []));
}
