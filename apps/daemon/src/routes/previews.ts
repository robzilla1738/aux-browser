import {createHash} from 'node:crypto';
import type {Context} from 'hono';
import {mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat} from 'node:fs/promises';
import path from 'node:path';
import {createProjectStore} from '../aux-modules.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {capture} from '../launch.ts';
import {isInside} from '../namespaces/meta.ts';
import {chats} from '../namespaces/chat-stores.ts';
import {isHostIdentity} from '../ssh/identity.ts';
import type {Env} from '../server/app.ts';
import type {RouteHandler} from './index.ts';

const KINDS = {thumbnail: ['-s', '512'], icon: ['-i', '-s', '128']} as const;
type Kind = keyof typeof KINDS;
/** The most images the cache keeps. */
export const CACHE_LIMIT = 400;

const kindOf = (c: Context<Env>): {kind: Kind; asked: string} | undefined => {
  const kind = c.req.query('kind'), asked = c.req.query('path')?.trim();
  return asked && (kind === 'thumbnail' || kind === 'icon') ? {kind, asked} : undefined;
};

/** The cache keys of files Quick Look drew no image for, newest last (at most CACHE_LIMIT): the same file, unchanged, is not
 * asked again while the daemon runs. */
const noPreview = new Set<string>();
/** The images being drawn, by cache key: a second request for the same one waits for it. */
const drawing = new Map<string, Promise<Buffer | null>>();

/** The image for `file`, inside `folder` once both are resolved through links; null when there is none. */
export async function previewOf(daemon: Daemon, folderKind: string, folder: string, file: string, kind: Kind): Promise<Buffer | null> {
  const [realFolder, realFile] = await Promise.all([realpath(folder), realpath(file)]).catch(() => [null, null]);
  if (!realFolder || !realFile || realFile === realFolder || !isInside(realFolder, realFile)) return null;
  const found = await stat(realFile).catch(() => null);
  if (!found || !(found.isFile() || found.isDirectory())) return null;
  const cache = path.join(daemon.config.controlHome, 'cache', 'previews');
  const key = createHash('sha256').update(JSON.stringify([folderKind, realFile, found.size, found.mtimeMs, kind])).digest('hex');
  const cached = path.join(cache, `${key}.png`);
  const hit = await readFile(cached).catch(() => null);
  if (hit || noPreview.has(cached)) return hit;
  let draw = drawing.get(cached);
  if (!draw) {
    draw = drawPreview(daemon, cache, cached, realFile, kind).finally(() => drawing.delete(cached));
    drawing.set(cached, draw);
  }
  return draw;
}

/** Quick Look's image of `file` into the cache at `cached`, or null (remembered when Quick Look ran and drew none). */
async function drawPreview(daemon: Daemon, cache: string, cached: string, file: string, kind: Kind): Promise<Buffer | null> {
  // qlmanage names its output after the file; it gets a folder of its own, then the image is moved into the cache.
  await mkdir(cache, {recursive: true});
  const work = await mkdtemp(path.join(cache, '.drawing-'));
  try {
    const {exitCode} = await capture(daemon, '/usr/bin/qlmanage', ['-t', ...KINDS[kind], '-o', work, file], {timeoutMs: 15_000});
    if (exitCode !== 0) return null;
    const made = (await readdir(work)).find(name => name.endsWith('.png'));
    // Quick Look ran and drew nothing: the file has no preview. A draw that timed out or failed to start is tried again.
    if (!made) {
      noPreview.add(cached);
      if (noPreview.size > CACHE_LIMIT) noPreview.delete(noPreview.values().next().value!);
      return null;
    }
    await rename(path.join(work, made), cached);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
  await trim(cache);
  return readFile(cached).catch(() => null);
}

/** Keeps the newest CACHE_LIMIT images (here, and in the "Open with" icons' folder, src/open-apps.ts). */
export async function trim(cache: string) {
  const images = await Promise.all((await readdir(cache)).filter(name => name.endsWith('.png')).map(async name => ({name, at: (await stat(path.join(cache, name)).catch(() => null))?.mtimeMs ?? 0})));
  for (const {name} of images.sort((a, b) => b.at - a.at).slice(CACHE_LIMIT)) await rm(path.join(cache, name), {force: true});
}

const png = (c: Context<Env>, image: Buffer, cacheControl: string) => c.body(new Uint8Array(image), 200, {'content-type': 'image/png', 'content-length': String(image.length), 'cache-control': cacheControl, 'x-content-type-options': 'nosniff'});

/** A file directly in a Project's folder. */
export const projectFilePreview: RouteHandler = async (c, daemon, services) => {
  const asked = kindOf(c);
  if (!asked) throw new DaemonError('BAD_REQUEST', 'Invalid Project file preview request');
  const projects: {get(accountId: number, id: string): {workspacePath: string} | undefined} = createProjectStore(await services.bindings());
  const project = projects.get(c.get('accountId') as number, c.req.param('projectId')!);
  const name = asked.asked.replaceAll('\\', '/');
  if (!project || name === '.' || name.startsWith('.') || path.isAbsolute(name) || path.posix.normalize(name) !== name || name.includes('/')) throw new DaemonError('NOT_FOUND', 'Project file not found');
  // A Project on an SSH host: the file is the host's, copied here for Quick Look.
  const image = isHostIdentity(project.workspacePath)
    ? await hostPreviewOf(daemon, c.get('accountId') as number, {...project, id: c.req.param('projectId')!}, name, asked.kind)
    : await previewOf(daemon, 'project', project.workspacePath, path.join(project.workspacePath, name), asked.kind);
  if (!image) throw new DaemonError('NOT_FOUND', 'Project file preview not found');
  return png(c, image, 'private, no-cache');
};

// ── SSH Projects: begin ──
/** The image for a file at the top of an SSH Project's folder: its real path on the host must be inside the folder's.
 * Cached by host, real path, size, modification time and kind, as a file here is; the file is copied here only to draw a
 * new image, into a folder of its own, and removed once drawn. */
async function hostPreviewOf(daemon: Daemon, accountId: number, project: {id: string; workspacePath: string}, name: string, kind: Kind): Promise<Buffer | null> {
  const {sshRuntime} = await import('../ssh/index.ts'), {copyFromHost, hostFileStamp} = await import('../ssh/host-place.ts');
  const workspace = sshRuntime(daemon).workspaceFor(accountId, project);
  if (!workspace) return null;
  const found = await hostFileStamp(workspace, workspace.folder, path.posix.join(workspace.folder, name)).catch(() => null);
  if (!found) return null;
  const cache = path.join(daemon.config.controlHome, 'cache', 'previews');
  const key = createHash('sha256').update(JSON.stringify(['ssh', workspace.hostId, found.path, found.size, found.mtime, kind])).digest('hex');
  const cached = path.join(cache, `${key}.png`);
  const hit = await readFile(cached).catch(() => null);
  if (hit || noPreview.has(cached)) return hit;
  let draw = drawing.get(cached);
  if (!draw) {
    draw = (async () => {
      // A folder has no bytes to copy: Quick Look draws a folder's icon from an empty folder of the same name.
      await mkdir(cache, {recursive: true});
      const work = await mkdtemp(path.join(cache, '.host-')), copy = path.join(work, path.posix.basename(found.path));
      try {
        if (found.directory) await mkdir(copy);
        else await copyFromHost(workspace, found.path, copy);
        return await drawPreview(daemon, cache, cached, copy, kind);
      } finally {
        await rm(work, {recursive: true, force: true});
      }
    })().catch(() => null).finally(() => drawing.delete(cached));
    drawing.set(cached, draw);
  }
  return draw;
}
// ── SSH Projects: end ──

/** A file under the chat's own `artifacts/`. */
export const artifactPreview: RouteHandler = async (c, daemon, services) => {
  const asked = kindOf(c);
  if (!asked) throw new DaemonError('BAD_REQUEST', 'Invalid artifact preview request');
  const accountId = c.get('accountId') as number, sessionId = c.req.param('sessionId')!;
  const known = chats(daemon, await services.bindings()).get(accountId, sessionId);
  const name = asked.asked.replaceAll('\\', '/'), folder = path.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', sessionId);
  const usable = known && !path.isAbsolute(name) && name !== '.' && !name.split('/').includes('..') && name.startsWith('artifacts/');
  const image = usable ? await previewOf(daemon, 'artifact', path.join(folder, 'artifacts'), path.join(folder, name), asked.kind) : null;
  if (!image) throw new DaemonError('NOT_FOUND', 'Artifact preview not found');
  return png(c, image, 'private, no-store');
};
