// Local results for the global launcher. A row identifies what Spotlight or the app index found
// on this Mac. Recheck its identity when chosen, since a file may move while the panel is open.
import {createHmac, randomBytes} from 'node:crypto';
import {constants, existsSync, type BigIntStats} from 'node:fs';
import {open, readFile, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {createMacApps, createProjectStore, storedRead} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {ATTACH_BY_PATH_LIMIT} from '../data/attachments.ts';
import {DaemonError} from '../errors.ts';
import {realPath} from '../engine/permissions.ts';
import {memoryManager} from '../memory/index.ts';
import type {MemoryHit} from '../memory/manager.ts';
import {capture} from '../launch.ts';
import {drawLauncherIcons} from '../launcher-icons.ts';
import {macUtilities, type MacUtilities} from '../open-apps.ts';
import {embedBatchInputSchema, querySignalsInputSchema} from '../schemas/launcher-ml.ts';
import type {Launcher} from '../tools/shell.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {fileBody} from './session-files.ts';

type Kind = 'app' | 'file';
const RESULTS = 64;
const SCAN_LIMIT = 256;
const FINDER = '/System/Library/CoreServices/Finder.app';

export async function spotlightFiles(launcher: Launcher, query: string, signal: AbortSignal, utilities: Pick<MacUtilities, 'mdQuery'> | undefined = macUtilities()): Promise<string[]> {
  signal.throwIfAborted();
  const name = query.trim();
  if (!name || name.includes('\0')) return [];
  // Prefer in-process Spotlight MDQuery from native macos-utilities addon; fall back cleanly to /usr/bin/mdfind.
  if (typeof utilities?.mdQuery === 'function') {
    try {
      const nativeResults = await utilities.mdQuery(name, SCAN_LIMIT, signal);
      signal.throwIfAborted();
      if (Array.isArray(nativeResults)) {
        const nativePaths = new Set<string>();
        for (const item of nativeResults) {
          const file = item?.path;
          if (typeof file === 'string' && path.isAbsolute(file) && !file.endsWith('.app')) {
            nativePaths.add(file);
            if (nativePaths.size >= SCAN_LIMIT) break;
          }
        }
        return [...nativePaths];
      }
    } catch (error) {
      if (signal.aborted) throw error;
      // Fall through to /usr/bin/mdfind when native MDQuery is unavailable or errors.
    }
  }
  const paths = new Set<string>();
  let partial = Buffer.alloc(0);
  let stopped = false;
  // Read complete NUL-delimited paths, including any spaces and newlines in their names.
  const child = launcher('/usr/bin/mdfind', ['-0', '-name', name], {
    cwd: '/', env: {...process.env} as Record<string, string>,
    onStdout(chunk) {
      if (stopped) return;
      const bytes = Buffer.concat([partial, chunk]);
      let start = 0;
      for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
        const file = bytes.toString('utf8', start, end);
        if (path.isAbsolute(file) && !file.endsWith('.app')) paths.add(file);
        start = end + 1;
        if (paths.size >= SCAN_LIMIT) {
          stopped = true;
          child.kill('SIGKILL');
          return;
        }
      }
      partial = bytes.subarray(start);
    }, onStderr() {},
  });
  const abort = () => child.kill('SIGKILL');
  signal.addEventListener('abort', abort, {once: true});
  try {
    const {exitCode} = await child.done;
    signal.throwIfAborted();
    if (!stopped && exitCode !== 0) throw new DaemonError('SERVICE_UNAVAILABLE', 'Spotlight file search is unavailable.');
    return [...paths];
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const CODE_IDS = ['com.apple.dt.xcode', 'com.microsoft.vscode*', 'com.todesktop.230313mzl4w4u92', 'com.exafunction.windsurf', 'dev.zed.zed*', 'com.mitchellh.ghostty', 'com.googlecode.iterm2', 'com.apple.terminal', 'dev.warp.warp*', 'com.jetbrains.', 'com.sublimetext.'];
const FILE_IDS = ['com.apple.finder', 'com.apple.preview', 'com.apple.iwork.', 'md.obsidian', 'notion.id', 'com.apple.textedit'];
const CHAT_IDS = ['com.tinyspeck.slackmacgap', 'com.hnc.discord', 'com.apple.mobilesms', 'com.apple.mail', 'ru.keepcoder.telegram', 'net.whatsapp.whatsapp', 'com.microsoft.teams2', 'com.linear'];
const hasBundleId = (bundleId: string, ids: readonly string[]) => ids.some(id => id.endsWith('*') ? bundleId.startsWith(id.slice(0, -1)) : id.endsWith('.') ? bundleId.startsWith(id) : bundleId === id || bundleId.startsWith(id + '.'));
const launcherAppCategory = (bundleId: string | undefined) => {
  const id = bundleId?.toLowerCase() ?? '';
  if (id.startsWith('dev.aux.')) return 'aux';
  if (hasBundleId(id, CODE_IDS)) return 'code';
  if (hasBundleId(id, FILE_IDS)) return 'files';
  if (hasBundleId(id, CHAT_IDS)) return 'chat';
  return 'other';
};

const routerContextPrefix = (context: {surface: string; pageAvailable: boolean; selectedTabCount: number; invokingApp?: {bundleId: string; name: string} | undefined; topLexicalTier: number}) =>
  `[s=${context.surface} p=${context.pageAvailable ? 1 : 0} t=${Math.min(2, Math.max(0, context.selectedTabCount))} a=${launcherAppCategory(context.invokingApp?.bundleId)} l=${context.topLexicalTier}]`;

const asLauncherSignals = (value: unknown): {intentProbs: number[]; vectorSq8: string; scale: number} | undefined => {
  const answer = value as {intentProbs?: unknown; vectorSq8?: unknown; scale?: unknown};
  if (!Array.isArray(answer?.intentProbs) || answer.intentProbs.length !== 6 || !answer.intentProbs.every(probability => typeof probability === 'number' && Number.isFinite(probability))) return undefined;
  if (typeof answer.vectorSq8 !== 'string' || typeof answer.scale !== 'number' || !Number.isFinite(answer.scale)) return undefined;
  return {intentProbs: answer.intentProbs, vectorSq8: answer.vectorSq8, scale: answer.scale};
};
const asLauncherVectors = (value: unknown): {vectorSq8: string; scale: number}[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const vectors = value.map(item => {
    const vector = item as {vectorSq8?: unknown; scale?: unknown};
    return typeof vector?.vectorSq8 === 'string' && typeof vector.scale === 'number' && Number.isFinite(vector.scale) ? {vectorSq8: vector.vectorSq8, scale: vector.scale} : undefined;
  });
  return vectors.every(vector => vector !== undefined) ? vectors as {vectorSq8: string; scale: number}[] : undefined;
};

export const NEEDS_BINDINGS = true;

/** A top-level string inside a binary plist (bplist00), read in-process: the header, trailer, offset table
 * and every object are fully bounds-checked, multi-byte numbers are big-endian and UTF-16 strings are the
 * format's big-endian units. Anything unexpected answers undefined, and the caller then asks plutil exactly
 * as it always has, so a shape this reader doesn't know costs a spawn, never a wrong or missing identifier.
 * What it saves is the spawn for every well-formed Info.plist on the Mac, which is all of them in practice. */
export function readBinaryPlistString(bytes: Buffer, wanted: string): string | undefined {
  try {
    if (bytes.length < 40 || !bytes.subarray(0, 8).equals(Buffer.from('bplist00'))) return undefined;
    const trailer = bytes.length - 32;
    const offsetSize = bytes[trailer + 6]!, refSize = bytes[trailer + 7]!;
    const count = Number(bytes.readBigUInt64BE(trailer + 8));
    const top = Number(bytes.readBigUInt64BE(trailer + 16));
    const offsetsAt = Number(bytes.readBigUInt64BE(trailer + 24));
    if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 || count < 1 || count > 1_000_000) return undefined;
    if (offsetsAt < 8 || offsetsAt + count * offsetSize > trailer) return undefined;
    const objectAt = (index: number): number | undefined => {
      if (index >= count) return undefined;
      let at = offsetsAt + index * offsetSize, value = 0;
      for (let i = 0; i < offsetSize; i++) value = value * 256 + bytes[at + i]!;
      return value >= 8 && value < trailer ? value : undefined;
    };
    // An object's length: the low nibble, or when that is 0xF the integer object that follows.
    const readLength = (at: number, info: number): {length: number; next: number} | undefined => {
      if (info !== 0xF) return {length: info, next: at};
      if (at >= trailer || bytes[at]! >> 4 !== 0x1) return undefined;
      const width = 1 << (bytes[at]! & 0xF);
      if (width > 8 || at + 1 + width > trailer) return undefined;
      let length = 0;
      for (let i = 0; i < width; i++) length = length * 256 + bytes[at + 1 + i]!;
      return {length, next: at + 1 + width};
    };
    const readString = (index: number): string | undefined => {
      const at = objectAt(index);
      if (at === undefined) return undefined;
      const type = bytes[at]! >> 4;
      const found = readLength(at + 1, bytes[at]! & 0xF);
      if (!found || found.length > 1_000_000) return undefined;
      if (type === 0x5) {
        if (found.next + found.length > trailer) return undefined;
        // ASCII, which UTF-8 reads exactly; a stray high byte decodes as UTF-8, as plutil does.
        return bytes.toString('utf8', found.next, found.next + found.length);
      }
      if (type === 0x6) {
        if (found.next + found.length * 2 > trailer) return undefined;
        let out = '';
        for (let i = 0; i < found.length; i++) out += String.fromCharCode(bytes.readUInt16BE(found.next + i * 2));
        return out;
      }
      return undefined;
    };
    const topAt = objectAt(top);
    if (topAt === undefined || bytes[topAt]! >> 4 !== 0xD) return undefined;
    const entries = readLength(topAt + 1, bytes[topAt]! & 0xF);
    if (!entries || entries.length > 100_000 || entries.next + entries.length * 2 * refSize > trailer) return undefined;
    const referenceAt = (ordinal: number): number => {
      let at = entries.next + ordinal * refSize, value = 0;
      for (let i = 0; i < refSize; i++) value = value * 256 + bytes[at + i]!;
      return value;
    };
    for (let i = 0; i < entries.length; i++) {
      if (readString(referenceAt(i)) !== wanted) continue;
      return readString(referenceAt(entries.length + i));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** CFBundleIdentifier is a plain string in both plist forms; XML is read directly and binary plists are
 * parsed in-process, with plutil only for a shape the reader doesn't know. */
export async function readAppBundleId(appPath: string, daemon: Daemon): Promise<string | undefined> {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  const bytes = await readFile(plistPath).catch(() => undefined);
  if (!bytes) return undefined;
  if (!bytes.subarray(0, 8).equals(Buffer.from('bplist00'))) {
    const match = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(bytes.toString('utf8'));
    return match?.[1]?.trim() || undefined;
  }
  const parsed = readBinaryPlistString(bytes, 'CFBundleIdentifier');
  if (parsed !== undefined) return parsed.trim() || undefined;
  const {exitCode, stdout} = await capture(daemon, '/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath], {timeoutMs: 3000}).catch(() => ({exitCode: 1, stdout: ''}));
  return exitCode === 0 ? stdout.trim() || undefined : undefined;
}

type AppInfo = {mtimeNs: bigint; bundleId: string | undefined};
export function fileMatchScore(file: string, normalizedQuery: string, touchedAt: number, projectFolders: readonly string[], now: number): number {
  const lower = file.toLowerCase(), base = path.basename(file).toLowerCase(), words = base.split(/[^a-z0-9]+/).filter(Boolean);
  const lexical = base === normalizedQuery ? 6 : base.startsWith(normalizedQuery) ? 4.5 : words.some(word => word.startsWith(normalizedQuery)) ? 3 : base.includes(normalizedQuery) ? 2 : lower.includes(normalizedQuery) ? 0.5 : 0;
  const ageDays = Math.max(0, now - touchedAt) / 86_400_000;
  const recency = 3 * Math.exp(-ageDays / 14);
  const project = projectFolders.some(folder => file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep)) ? 2.5 : 0;
  return lexical + recency + project;
}

export function create(core: Core, daemon: Daemon, bindings?: Bindings): ProcedureRecord {
  const installed = createMacApps();
  const projectStore = bindings ? createProjectStore(bindings) : undefined;
  const secret = randomBytes(32);
  let cachedRoots: {controlHome: string; taskHome: string; resolved: readonly string[]; complete: boolean} | undefined;
  const privateRoots = (): readonly string[] => {
    const {controlHome, taskHome} = daemon.config;
    if (cachedRoots?.complete && cachedRoots.controlHome === controlHome && cachedRoots.taskHome === taskHome) return cachedRoots.resolved;
    const resolved = [controlHome, taskHome].map(realPath);
    cachedRoots = {controlHome, taskHome, resolved, complete: existsSync(controlHome) && existsSync(taskHome)};
    return resolved;
  };
  const projectFoldersFor = (accountId: number): readonly string[] => {
    if (!bindings || !projectStore) return [];
    const read = () => (projectStore.list(accountId) as {workspacePath?: string; additionalFolders?: string[]; archivedAt?: unknown}[])
      .filter(project => !project.archivedAt)
      .flatMap(project => [project.workspacePath, ...project.additionalFolders ?? []].filter((folder): folder is string => typeof folder === 'string' && path.isAbsolute(folder)));
    const db = bindings.stateDb(accountId)?.$client;
    return db ? storedRead(db, 'launcher:project-folders', read) as readonly string[] : read();
  };
  const appsMemo = new Map<string, AppInfo>();
  const iconCache = new Map<string, string>();
  const inFlightIcons = new Map<string, Promise<string | undefined>>();
  async function readAppInfo(at: string, info: BigIntStats): Promise<AppInfo> {
    const cached = appsMemo.get(at);
    if (cached?.mtimeNs === info.mtimeNs) return cached;
    const next: AppInfo = {mtimeNs: info.mtimeNs, bundleId: await readAppBundleId(at, daemon)};
    appsMemo.set(at, next);
    return next;
  }
  const extension = core.extensionOnlyProcedure.use(({ctx, next}) => {
    if (ctx.clientKind !== 'agent-manager-extension') throw new DaemonError('FORBIDDEN', 'The Aux browser extension is required.');
    return next();
  });
  function entryKey(kind: Kind, at: string, info: BigIntStats) {
    return createHmac('sha256', secret).update(JSON.stringify([kind, at, String(info.dev), String(info.ino), String(info.birthtimeNs)])).digest('base64url');
  }
  async function inspectCandidate(kind: Kind, candidate: string, roots: readonly string[]) {
    // Resolve links before testing custody and signing an entry. Mac apps often live behind symlinks.
    const at = await realpath(candidate).catch(() => undefined);
    if (!at || roots.some(root => at === root || at.startsWith(root + path.sep))) return;
    const info = await stat(at, {bigint: true}).catch(() => undefined);
    if (!info || (kind === 'app' ? !info.isDirectory() : !info.isFile())) return;
    return {kind, path: at, title: path.basename(candidate, kind === 'app' ? '.app' : undefined), info};
  }
  async function result(kind: Kind, candidate: string, roots: readonly string[]) {
    const candidateRow = await inspectCandidate(kind, candidate, roots);
    if (!candidateRow) return;
    return {...candidateRow, key: entryKey(kind, candidateRow.path, candidateRow.info)};
  }
  async function rows(kind: Kind, paths: string[], rank?: (row: {path: string; info: BigIntStats}) => number) {
    const roots = privateRoots();
    const found = await Promise.all(paths.map(at => inspectCandidate(kind, at, roots)));
    const unique = [...new Map(found.filter(row => row !== undefined).map(row => [row.path, row])).values()];
    if (kind !== 'app') {
      const ranked = rank
        ? unique.map(row => ({row, score: rank(row)})).sort((a, b) => b.score - a.score).slice(0, RESULTS).map(({row}) => row)
        : unique.slice(0, RESULTS);
      return ranked.map(({info, ...row}) => ({...row, key: entryKey(kind, row.path, info)}));
    }
    return Promise.all(unique.map(async ({info, ...row}) => ({...row, key: entryKey(kind, row.path, info), bundleId: (await readAppInfo(row.path, info)).bundleId})));
  }
  const launcherItem = z.object({kind: z.enum(['app', 'file']), path: z.string(), key: z.string()});
  const localItem = launcherItem.extend({action: z.enum(['open', 'reveal', 'attach'])});
  return {
    startLive: extension.input(z.object({sessionId: z.string().min(1)}).strict()).mutation(async ({ctx, input}) => {
      if (!bindings) throw new DaemonError('SERVICE_UNAVAILABLE', 'Slipstream by Aux needs the native daemon.');
      const {startLive} = await import('../computer/live-session.ts');
      return startLive(daemon, bindings, ctx.accountId, input.sessionId);
    }),
    querySignals: extension.input(querySignalsInputSchema).query(async ({ctx, input}) => {
      try {
        const result = asLauncherSignals(await memoryManager(daemon).forAccount(ctx.accountId).querySignals(input.text, routerContextPrefix(input.context)));
        return result ? {available: true as const, ...result} : {available: false as const};
      } catch {
        return {available: false as const};
      }
    }),
    recall: extension.input(z.object({text: z.string().min(1), spaceId: z.string().min(1)}).strict()).query(async ({ctx, input}) => {
      if (!bindings) return [];
      const {memoryCuration} = await import('../memory/curation.ts');
      const curation = await memoryCuration(daemon, bindings);
      const scope = await curation.scopeFor(ctx.accountId, {toolState: {memory: {space: input.spaceId}}});
      if ('closed' in scope && scope.closed) return [];
      const root = daemon.data.paths.accountTaskRoot(ctx.accountId);
      const hits: MemoryHit[] = await curation.search(ctx.accountId, root, scope, {queries: [input.text], maxResults: 5, range: undefined, excludeContextAwareness: true});
      return hits.filter(hit => (hit.similarity ?? 0) >= 0.62).slice(0, 5);
    }),
    embedBatch: extension.input(embedBatchInputSchema).mutation(async ({ctx, input}) => {
      try {
        const vectors = asLauncherVectors(await memoryManager(daemon).forAccount(ctx.accountId).embedBatch(input.texts));
        return vectors && vectors.length === input.texts.length ? {available: true, vectors} : {available: false, vectors: [] as {vectorSq8: string; scale: number}[]};
      } catch {
        return {available: false, vectors: [] as {vectorSq8: string; scale: number}[]};
      }
    }),
    apps: extension.query(async () => rows('app', [FINDER, ...await installed.installed()])),
    files: extension.input(z.object({query: z.string()})).query(async ({ctx, input}) => {
      const launcher = daemon.launcher ?? (await import('../direct-launcher.ts')).directLauncher;
      const candidates = await spotlightFiles(launcher, input.query, ctx.req!.signal);
      ctx.req!.signal.throwIfAborted();
      const folders = projectFoldersFor(ctx.accountId);
      const now = Date.now(), normalized = input.query.trim().toLowerCase();
      return rows('file', candidates, row => fileMatchScore(row.path, normalized, Math.max(Number(row.info.atimeMs), Number(row.info.mtimeMs)), folders, now));
    }),
    icons: extension.input(z.object({items: z.array(launcherItem).max(16)})).query(async ({input}) => {
      const roots = privateRoots();
      const found = await Promise.all(input.items.map(async item => {
        const row = await result(item.kind, item.path, roots);
        if (!row || row.key !== item.key) return;
        return {row, cacheKey: row.key + ':' + row.info.mtimeNs + ':' + row.info.ctimeNs};
      }));
      const icons: Record<string, string> = {};
      const waiting: {key: string; promise: Promise<string | undefined>}[] = [];
      const toDraw: {cacheKey: string; path: string; resolve: (icon: string | undefined) => void}[] = [];
      for (const entry of found) {
        if (!entry) continue;
        const cached = iconCache.get(entry.cacheKey);
        if (cached) {
          iconCache.delete(entry.cacheKey);
          iconCache.set(entry.cacheKey, cached);
          icons[entry.row.key] = cached;
          continue;
        }
        let pending = inFlightIcons.get(entry.cacheKey);
        if (!pending) {
          const deferred = Promise.withResolvers<string | undefined>();
          pending = deferred.promise;
          inFlightIcons.set(entry.cacheKey, pending);
          toDraw.push({cacheKey: entry.cacheKey, path: entry.row.path, resolve: deferred.resolve});
        }
        waiting.push({key: entry.row.key, promise: pending});
      }
      if (toDraw.length) {
        try {
          const drawn = await drawLauncherIcons(daemon, toDraw.map(entry => entry.path)).catch(() => []);
          for (const [index, entry] of toDraw.entries()) {
            const icon = drawn[index];
            if (icon) {
              iconCache.set(entry.cacheKey, icon);
              if (iconCache.size > 512) iconCache.delete(iconCache.keys().next().value!);
            }
            entry.resolve(icon ?? undefined);
          }
        } finally {
          for (const entry of toDraw) {
            entry.resolve(undefined);
            inFlightIcons.delete(entry.cacheKey);
          }
        }
      }
      if (waiting.length) {
        const resolved = await Promise.all(waiting.map(item => item.promise));
        for (const [index, item] of waiting.entries()) {
          const icon = resolved[index];
          if (icon) icons[item.key] = icon;
        }
      }
      return icons;
    }),
    act: extension.meta({method: 'POST', path: '/launcher/selection'}).input(localItem).mutation(async ({input, ctx}) => {
      if (!path.isAbsolute(input.path)) throw new DaemonError('BAD_REQUEST', 'Choose an item from the launcher.');
      const row = await result(input.kind, input.path, privateRoots());
      if (!row || row.key !== input.key) throw new DaemonError('NOT_FOUND', 'This item changed. Search for it again.');
      if (input.action === 'attach') {
        if (row.kind !== 'file') throw new DaemonError('BAD_REQUEST', 'Choose a file to attach.');
        if (ctx.honoCtx?.req.path !== '/launcher/selection') throw new DaemonError('BAD_REQUEST', 'Request the file from the launcher selection endpoint.');
        const file = await open(row.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat({bigint: true});
          if (!info.isFile() || entryKey('file', row.path, info) !== input.key) throw new DaemonError('NOT_FOUND', 'This item changed. Search for it again.');
          if (info.size > ATTACH_BY_PATH_LIMIT) throw new DaemonError('PAYLOAD_TOO_LARGE', 'This attachment is larger than 100 MB.');
          const body = fileBody(file, 0, Number(info.size) - 1);
          return new Response(body, {headers: {'content-type': 'application/octet-stream', 'content-length': String(info.size),
            'content-disposition': 'attachment', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store'}});
        } catch (error) {
          await file.close();
          throw error;
        }
      }
      const args = input.action === 'reveal' ? ['-R', row.path] : [row.path];
      const {exitCode} = await capture(daemon, '/usr/bin/open', args, {timeoutMs: 10000});
      if (exitCode !== 0) throw new DaemonError('INTERNAL_SERVER_ERROR', input.action === 'reveal' ? 'Finder could not reveal this item.' : 'macOS could not open this item.');
    }),
  };
}
