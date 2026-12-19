import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir, mkdtemp, open, rename, rm, rmdir, stat, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Type} from 'typebox';
import {formatSize, resolveToolPath, text, type Tool, type ToolContext} from './common.ts';
import {getContentDispositionFilename, getUrlFilename, sanitizeDownloadFilename} from './helpers.ts';
import {createWebRequester, type WebFetchContext} from './web.ts';

export const DOWNLOAD_TOOL = 'download';
const HUB = 'https://huggingface.co';
const MODEL_WORKERS = 4;

type DownloadArgs = {url: string; directory?: string; useCookies?: boolean};
type Transfer = ReturnType<typeof createWebRequester>;
type DownloadContext = Pick<ToolContext, 'cwd' | 'taskDir' | 'memoryDir' | 'awaited' | 'stream'> & {
  permitDirectory(directory: string, toolCallId: string, signal: AbortSignal): Promise<string>;
};
type Snapshot = {repo: string; name: string; revision: string; subfolder: string[]};
type Source = {file: URL; hubFile?: string} | {model: Snapshot};
const errno = (error: unknown, code: string) => !!error && typeof error === 'object' && 'code' in error && error.code === code;
const encodePath = (pieces: string[]) => pieces.map(encodeURIComponent).join('/');

function safePiece(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

const HUB_ROUTES = new Set(['api', 'blog', 'collections', 'datasets', 'docs', 'enterprise', 'join', 'login', 'models', 'organizations', 'papers', 'pricing', 'settings', 'spaces', 'tasks']);
const SLUG = /^[a-z0-9_.-]+$/i;

function parseSource(url: URL): Source {
  if (url.hostname !== 'huggingface.co' || url.port) return {file: url};
  const [owner, name, kind, encodedRevision, ...rest] = url.pathname.replace(/^\/|\/$/g, '').split('/');
  if (!owner || HUB_ROUTES.has(owner) || !SLUG.test(owner) || (name && !SLUG.test(name))) return {file: url};
  if (kind && !['tree', 'blob', 'resolve'].includes(kind)) return {file: url};
  const repo = name ? `${owner}/${name}` : owner, revision = encodedRevision ? decodeURIComponent(encodedRevision) : 'main';
  if (!revision.split('/').every(safePiece)) throw new Error('The Hugging Face URL has an invalid revision.');
  const pieces = rest.map(decodeURIComponent);
  if (!pieces.every(safePiece)) throw new Error('The Hugging Face URL has an invalid file or folder path.');
  if (kind === 'blob' || kind === 'resolve') {
    if (!pieces.length) throw new Error('The Hugging Face URL is missing a file path.');
    return {file: new URL(`/${repo}/resolve/${encodeURIComponent(revision)}/${encodePath(pieces)}${url.search}`, HUB), hubFile: pieces.at(-1)!};
  }
  return {model: {repo, name: name ?? owner, revision, subfolder: pieces}};
}

export function downloadDirectory(context: Pick<ToolContext, 'cwd' | 'taskDir' | 'memoryDir'>, given?: string): string {
  if (!given) return path.join(homedir(), 'Downloads');
  if (given === '~') return homedir();
  return resolveToolPath(context, given.startsWith('~/') ? path.join(homedir(), given.slice(2)) : given);
}

type HubFile = {rfilename: string; size?: number; blobId?: string; lfs?: {size?: number; sha256?: string}};
type ExpectedFile = {name: string; size?: number | undefined; lfsSha256?: string | undefined; blobId?: string | undefined};
function snapshotFiles(value: unknown, requested: Snapshot) {
  if (!value || typeof value !== 'object' || !('sha' in value) || typeof value.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(value.sha)
    || !('id' in value) || typeof value.id !== 'string' || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value.id) || !value.id.split('/').every(safePiece)
    || !('siblings' in value) || !Array.isArray(value.siblings)) throw new Error('Hugging Face did not return a complete model file listing.');
  const paths = new Set<string>();
  const files = (value.siblings as HubFile[]).flatMap(file => {
    if (typeof file?.rfilename !== 'string') throw new Error('Hugging Face returned a file with no name.');
    const pieces = file.rfilename.split('/');
    if (!pieces.every(safePiece) || paths.has(file.rfilename)) throw new Error('Hugging Face returned an invalid or duplicate file path.');
    paths.add(file.rfilename);
    if (requested.subfolder.length && !requested.subfolder.every((part, index) => pieces[index] === part)) return [];
    const size = file.lfs?.size ?? file.size;
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) throw new Error('Hugging Face returned an invalid file size.');
    return [{pieces, name: pieces.at(-1)!, size, lfsSha256: file.lfs?.sha256, blobId: file.lfs ? undefined : file.blobId}];
  });
  if (!files.length) throw new Error('There are no files in the requested Hugging Face model or folder.');
  return {repo: value.id, revision: value.sha, files};
}

function requireDownload(response: Response): Response {
  if (response.status !== 200) throw new Error(`The server returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`);
  return response;
}

async function writeBody(response: Response, destination: string, context: DownloadContext, signal: AbortSignal, expected?: ExpectedFile) {
  requireDownload(response);
  if (!response.body) throw new Error('The server did not send a file.');
  if (expected && response.headers.get('content-type')?.toLowerCase().startsWith('text/html') &&
    !['.html', '.htm'].includes(path.extname(expected.name).toLowerCase())) throw new Error('Hugging Face returned a web page instead of the model file.');
  const digest = expected?.lfsSha256 ?? (expected?.size !== undefined ? expected.blobId : undefined);
  const hash = digest && (expected?.lfsSha256 ? createHash('sha256') : createHash('sha1').update(`blob ${expected!.size}\0`));
  const output = (context.stream ?? (open => open()))(() => createWriteStream(destination, {flags: 'wx', mode: 0o600}));
  const body = Readable.fromWeb(response.body as never);
  await pipeline(body, async function* (chunks) {
    for await (const bytes of chunks) {
      if (hash) hash.update(bytes);
      yield bytes;
    }
  }, output, {signal});
  const {size} = await stat(destination);
  if (expected?.size !== undefined && size !== expected.size) throw new Error(`The file was incomplete (${size} bytes received, ${expected.size} expected).`);
  if (hash && hash.digest('hex') !== digest!.toLowerCase()) throw new Error(`The checksum for ${expected!.name} did not match the model snapshot.`);
  return size;
}

/** Pick a name by creating it, so concurrent downloads never overwrite each other or another file. */
async function publish(staged: string, directory: string, name: string, kind: 'file' | 'model'): Promise<string> {
  const {name: stem, ext} = kind === 'model' ? {name, ext: ''} : path.parse(name);
  for (let index = 1; ; index++) {
    const destination = path.join(directory, index === 1 ? name : `${stem}-${index}${ext}`);
    try {
      if (kind === 'model') await mkdir(destination, {mode: 0o700});
      else await (await open(destination, 'wx', 0o600)).close();
    } catch (error) {
      if (errno(error, 'EEXIST')) continue;
      throw error;
    }
    try {
      // Staging is inside this directory, so publication uses a same-volume rename without requiring hard links.
      await rename(staged, destination);
    } catch (error) {
      await (kind === 'model' ? rmdir(destination) : unlink(destination));
      throw error;
    }
    return destination;
  }
}

type Hop = {toolCallId: string; signal: AbortSignal; useCookies?: boolean | undefined};
async function downloadSnapshot(model: Snapshot, staged: string, request: Transfer['request'], context: DownloadContext, hop: Hop,
  update?: (partial: ReturnType<typeof text>) => void) {
  const metadata = new URL(`/api/models/${model.repo}/revision/${encodeURIComponent(model.revision)}?blobs=true`, HUB);
  const {repo, revision, files} = await request(metadata, hop, async response => snapshotFiles(await requireDownload(response).json(), model));
  const controller = new AbortController(), signal = AbortSignal.any([hop.signal, controller.signal]);
  let next = 0, count = 0, size = 0;
  update?.(text(`Downloading ${model.repo} (${files.length} files)…`, {title: `Download ${model.name}`}));
  const workers = Array.from({length: Math.min(files.length, MODEL_WORKERS)}, async () => {
    while (next < files.length) {
      signal.throwIfAborted();
      const item = files[next++]!;
      try {
        const destination = path.join(staged, ...item.pieces);
        const url = new URL(`/${repo}/resolve/${revision}/${encodePath(item.pieces)}`, HUB);
        await mkdir(path.dirname(destination), {recursive: true});
        const received = await request(url, {...hop, signal}, response => writeBody(response, destination, context, signal, item));
        size += received;
        count++;
        update?.(text(`Downloaded ${count} of ${files.length} files (${formatSize(size)}).`, {title: `Download ${model.name}`}));
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    }
  });
  // Settle all writers before removing the staging folder after an error.
  await Promise.allSettled(workers);
  signal.throwIfAborted();
  return {repo, revision, count, size};
}

export function createDownloadTool(context: DownloadContext, web: WebFetchContext): Tool<DownloadArgs> & {close(): Promise<void>} {
  const transfer = createWebRequester(web);
  const request: Transfer['request'] = async (target, hop, consume) => {
    await web.permitUrl(target.href);
    return transfer.request(target, hop, consume);
  };
  const awaited = context.awaited ?? (work => Promise.resolve().then(work));
  return {
    name: DOWNLOAD_TOOL, label: 'Download', description: 'Download a file or Hugging Face model to the user’s Downloads folder, or to the directory the user asked for.',
    parameters: Type.Object({
      url: Type.String({description: 'Direct HTTP(S) file URL or Hugging Face model URL. A repository or tree link downloads the model files, and a blob or resolve link downloads one file.'}),
      directory: Type.Optional(Type.String({description: 'Use the destination the user asked for. Defaults to the user’s Downloads folder.'})),
      useCookies: Type.Optional(Type.Boolean({description: 'Use the user’s site session when the download requires a sign-in.'})),
    }),
    async execute(toolCallId, args, signal = new AbortController().signal, onUpdate) {
      const url = new URL(args.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('URL must start with http:// or https://');
      const source = parseSource(url);
      const directory = await context.permitDirectory(downloadDirectory(context, args.directory), toolCallId, signal);
      const hop = {toolCallId, signal, useCookies: args.useCookies};
      return awaited(async () => {
        signal.throwIfAborted();
        await mkdir(directory, {recursive: true});
        const staging = await mkdtemp(path.join(directory, '.aux-download-'));
        try {
          if ('model' in source) {
            const {model} = source, staged = path.join(staging, 'model');
            const {repo, revision, count, size} = await downloadSnapshot(model, staged, request, context, hop, onUpdate);
            signal.throwIfAborted();
            const dest = await publish(staged, directory, model.name, 'model');
            return text(`Downloaded ${repo} to ${dest} (${count} files, ${formatSize(size)}).\nRevision ${revision}.`, {title: `Downloaded ${model.name}`, saved: dest, size, count, revision});
          }
          const staged = path.join(staging, 'file');
          const {name, size} = await request(source.file, hop, async response => {
            const name = sanitizeDownloadFilename(getContentDispositionFilename(response.headers.get('content-disposition')) ?? source.hubFile ?? getUrlFilename(response.url || source.file.href));
            return {name, size: await writeBody(response, staged, context, signal, source.hubFile ? {name: source.hubFile} : undefined)};
          });
          signal.throwIfAborted();
          const dest = await publish(staged, directory, name, 'file');
          return text(`Downloaded to ${dest} (${formatSize(size)}).`, {title: `Downloaded ${name}`, saved: dest, size});
        } finally {
          await rm(staging, {recursive: true, force: true});
        }
      });
    },
    close: transfer.close,
  };
}
