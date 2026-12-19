// A picture shown to the owner in this chat. Only a tool call can open a source path.
// Remote readers receive the chat's own copy through the existing image receipt channel.
import {randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {open, realpath} from 'node:fs/promises';
import path from 'node:path';
import {Type} from 'typebox';
import {MAX_CODEX_IMAGE_BYTES, type CodexImageReceipt} from '../data/codex-image-receipts.ts';
import {formatSize, remoteOf, resolveToolPath, text, type Tool, type ToolContext} from './common.ts';
import {permittedPath, sniffImage} from './files.ts';
import {writeNewSessionFile} from './session-tmp.ts';

export const ATTACH_IMAGE = 'attach_image';
const NO_LINKS = process.platform === 'darwin' ? 0x2000_0000 : constants.O_NOFOLLOW;
const extensions: Record<string, string> = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif'};

function checkSize(size: number) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_CODEX_IMAGE_BYTES)
    throw Error(`Choose a nonempty image up to ${formatSize(MAX_CODEX_IMAGE_BYTES)}.`);
}

export function saveChatImage(taskDir: string, data: Buffer): CodexImageReceipt {
  checkSize(data.length);
  const mimeType = sniffImage(data);
  if (!mimeType || !extensions[mimeType]) throw Error('Choose a PNG, JPEG, WebP or GIF image.');
  const name = `aux-image-${randomBytes(8).toString('hex')}.${extensions[mimeType]}`;
  writeNewSessionFile(taskDir, ['artifacts'], name, data);
  return {path: `artifacts/${name}`, mimeType, bytes: data.length};
}

export async function readPicture(context: ToolContext, given: string, id: string, signal?: AbortSignal) {
  const source = resolveToolPath(context, given);
  const remote = remoteOf(context, source);
  if (remote) {
    const file = await permittedPath(context, given, 'read', id, signal);
    const stat = await remote.stat(file);
    if (stat?.type !== 'file') throw Error('Choose an image file.');
    checkSize(stat.size);
    return remote.read(file);
  }
  // Resolve directory aliases such as /tmp before the permission check, then pin the
  // approved location. Never follow a substituted file or directory at open time.
  const absolute = path.join(await realpath(path.dirname(source)), path.basename(source));
  const file = await permittedPath(context, absolute, 'read', id, signal);
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | NO_LINKS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('Choose an image file.');
    checkSize(stat.size);
    const bytes = Buffer.alloc(stat.size);
    const {bytesRead} = await handle.read(bytes, 0, stat.size, 0);
    if (bytesRead !== stat.size) throw Error('The image changed while reading it. Try again.');
    return bytes;
  } finally {
    await handle.close();
  }
}

export function createAttachImageTool(context: ToolContext): Tool<{path: string}> {
  return {
    name: ATTACH_IMAGE, label: 'Attach image',
    description: 'Show an existing screenshot or picture in this chat on Mac and phone. Call once per picture with its file path. Returns a private chat copy. No generation or external upload.',
    parameters: Type.Object({path: Type.String({minLength: 1})}),
    async execute(id, {path}, signal) {
      signal?.throwIfAborted();
      const data = await readPicture(context, path, id, signal);
      const save = () => {
        signal?.throwIfAborted();
        return saveChatImage(context.taskDir, data);
      };
      const image = context.awaited ? await context.awaited(save) : context.write ? context.write(save) : save();
      return text(`Attached ${image.path}. The user sees the picture in the chat. Describe it without repeating its path.`,
        {providerName: 'Aux', images: [image]});
    },
  };
}
