import {access, copyFile, lstat, mkdir, open, realpath, writeFile} from 'node:fs/promises';
import {constants, statSync} from 'node:fs';
import path from 'node:path';
import {attachmentName, takenName} from './attachment-name.ts';

export const ATTACH_BY_PATH_REFUSED = 'Only a regular file outside Aux\'s own folders can be attached by its path.';
/** `attachments/<name>`, a leading `./` dropped; anything else is not a stored attachment. */
export function storedAttachmentPath(value: unknown) {
  if (typeof value !== 'string') return null;
  const file = value.replace(/^\.\//, '');
  return /^attachments\/[^/\\\0]+$/.test(file) && !['.', '..'].includes(file.slice(12)) ? file : null;
}
export const ATTACH_BY_PATH_LIMIT = 100 * 1024 * 1024;
export async function prepareFileAttachment(taskDir: string, attachment: {name: string; id?: unknown; mimeType?: unknown; data?: string; path?: unknown; [key: string]: unknown}, awaited: <T>(write: () => Promise<T>) => Promise<T>,
  denied: readonly string[] = []) {
  const stored = typeof attachment.path === 'string' ? attachment.path.replace(/\\/g, '/').replace(/^\.\//, '') : undefined;
  if (stored?.startsWith('attachments/')) {
    const target = path.resolve(taskDir, stored), inside = path.relative(taskDir, target);
    if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`Path "${attachment.path}" escapes the session directory`);
    await access(target);
    return attachment;
  }
  const {data, path: given, ...kept} = attachment, folder = path.join(taskDir, 'attachments');
  await awaited(() => mkdir(folder, {recursive: true})).catch(() => undefined);
  const source = data === undefined && typeof given === 'string' ? await attachablePath(given, denied) : undefined;
  if (data === undefined && !source) throw new Error(`Missing file data for "${attachment.name}": either "data" or "path" must be provided`);
  let name = attachmentName(attachment.name, typeof attachment.mimeType === 'string' ? attachment.mimeType : '');
  if (statSync(path.join(folder, name), {throwIfNoEntry: false})) name = attachmentName(takenName(name, typeof attachment.id === 'string' ? attachment.id : ''), typeof attachment.mimeType === 'string' ? attachment.mimeType : '');
  const target = path.join(folder, name);
  await awaited(() => source ? copyFile(source, target, constants.COPYFILE_EXCL) : writeFile(target, Buffer.from(data!, 'base64'), {flag: 'wx'}));
  return {...kept, path: `./attachments/${name}`};
}

/** A path given for an attachment, as the file to copy: absolute, a regular file reached without a link, at most 100 MB,
 * outside every `denied` folder once links above it are followed. */
async function attachablePath(given: string, denied: readonly string[]): Promise<string> {
  const link = path.isAbsolute(given) ? await lstat(given).catch(() => undefined) : undefined;
  if (!link?.isFile() || link.size > ATTACH_BY_PATH_LIMIT) throw new Error(ATTACH_BY_PATH_REFUSED);
  const real = await realpath(given), closed = await Promise.all(denied.map(root => realpath(root).catch(() => path.resolve(root))));
  if (closed.some(root => real === root || real.startsWith(root + path.sep))) throw new Error(ATTACH_BY_PATH_REFUSED);
  return real;
}

/** Read a completed attachment from its own folder, including when the original upload must be retried after restart. */
export async function readStoredAttachment(root: string, file: string, maxBytes: number) {
  const directory = path.join(root, 'attachments'), target = path.resolve(root, file);
  if (path.dirname(target) !== directory) throw Error('Path is outside the attachments directory.');
  const [rootStat, folderStat, realRoot, realDirectory] = await Promise.all([lstat(root), lstat(directory), realpath(root), realpath(directory)]);
  if (!rootStat.isDirectory() || !folderStat.isDirectory() || realDirectory !== path.join(realRoot, 'attachments')) {
    throw Error('Attachment backup refuses redirected attachment directories.');
  }
  const handle = await open(path.join(realDirectory, path.basename(target)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) throw Error('Only regular files can be synced as attachments.');
    if (fileStat.size > maxBytes) throw Object.assign(Error('Cloud attachment exceeds 100 MiB.'), {code: 'EFBIG'});
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Write a cloud-restored attachment through the same writer as a local upload. */
export async function writeRestoredAttachment(root: string, file: {id: string; name: string; mimeType: string; data: string},
  awaited: <T>(write: () => Promise<T>) => Promise<T>) {
  const absent = (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  };
  if (!(await lstat(root).catch(absent))) await awaited(() => mkdir(root, {recursive: true}));
  if (!(await lstat(root)).isDirectory()) throw Error('Attachment recovery requires a real session directory.');
  const folder = path.join(root, 'attachments'), folderStat = await lstat(folder).catch(absent);
  if (folderStat && (!folderStat.isDirectory() || await realpath(folder) !== path.join(await realpath(root), 'attachments'))) {
    throw Error('Attachment recovery refuses redirected attachment directories.');
  }
  return String((await prepareFileAttachment(root, {...file, type: 'file'}, awaited)).path);
}
