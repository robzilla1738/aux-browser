/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {MAX_CODEX_IMAGE_BYTES} from '../data/codex-image-receipts.ts';
import {sniffImage} from '../tools/files.ts';

const NO_LINKS = process.platform === 'darwin' ? 0x2000_0000 : constants.O_NOFOLLOW;
const types = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif'};
const generatedName = /^ig_[a-z\d_-]{1,180}\.(?:png|jpe?g|webp|gif)$/i;

/** Whether `file` names an image Codex generated in `thread`: an absolute path to a file of Codex's own naming. */
const generated = (file, thread) => typeof file === 'string' && path.isAbsolute(file) && generatedName.test(path.basename(file)) &&
  typeof thread === 'string' && /^[a-z\d_-]{1,128}$/i.test(thread);

async function savedBytes(file, thread, cwd, env) {
  const home = path.resolve(env.CODEX_HOME || path.join(env.HOME || homedir(), '.codex'));
  const roots = [[home, path.join('generated_images', thread)], [cwd, 'generated_images']];
  const parent = path.dirname(path.normalize(file));
  for (const [root, suffix] of roots) {
    const dir = path.join(root, suffix), real = await realpath(dir).catch(() => undefined);
    if (!real || (dir !== parent && real !== parent)) continue;
    // A linked output directory could point at another chat's or user's images.
    const base = await realpath(root).catch(() => undefined);
    if (!base || real !== path.join(base, suffix)) continue;
    const handle = await open(path.join(real, path.basename(file)), constants.O_RDONLY | constants.O_NONBLOCK | NO_LINKS).catch(() => undefined);
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_CODEX_IMAGE_BYTES) return undefined;
      const bytes = Buffer.alloc(stat.size), {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead === bytes.length) return bytes;
    } finally { await handle.close(); }
  }
  return undefined;
}

/** Import the reported image exactly once through the host's new-artifact writer. The event supplies bytes or a
 * file in this Codex thread's generated directory. Arbitrary paths and remote URIs are never opened. A turn on an SSH
 * host reads the file there (`fromHost`, drivers.mjs hostCodexImage: the same rules, applied on the host). */
export async function retainCodexImage(image, {id, cwd, env, save, fromHost}) {
  if (!save) return undefined;
  let data;
  if (typeof image.inline === 'string' && image.inline.length <= 4 * Math.ceil(MAX_CODEX_IMAGE_BYTES / 3)) {
    const decoded = Buffer.from(image.inline, 'base64');
    if (decoded.length <= MAX_CODEX_IMAGE_BYTES && decoded.toString('base64') === image.inline && types[sniffImage(decoded)]) data = decoded;
  }
  if (!data && generated(image.path, image.thread)) {
    data = fromHost ? await fromHost({file: image.path, thread: image.thread, max: MAX_CODEX_IMAGE_BYTES})
      : await savedBytes(image.path, image.thread, cwd, env);
  }
  if (data && (data.length < 1 || data.length > MAX_CODEX_IMAGE_BYTES)) data = undefined;
  const mimeType = data && sniffImage(data), extension = types[mimeType];
  if (!extension) return undefined;
  const stamp = createHash('sha256').update(`${image.thread}\0${id}\0`).update(data).digest('hex').slice(0, 16);
  const name = `codex-image-${stamp}.${extension}`, relative = await save(name, data);
  return {path: relative, mimeType, bytes: data.length};
}
