import {lstat, realpath, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Stats} from 'node:fs';
import {z} from 'zod';
import {createProjectStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError, notFound} from '../errors.ts';
import {capture} from '../launch.ts';
import {nativeFileActions, type FileAction} from '../native-file-actions.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chats, loadedAgentServer} from './chat-stores.ts';
import {openRepls} from '../lifecycle/live.ts';
import {isHostIdentity} from '../ssh/identity.ts';

export const NEEDS_BINDINGS = true;

type Located = {location: string; requested: string; targetStat: Stats};
type Recorded = 'attached' | 'read' | 'written';
const OUTSIDE = 'Path is outside the allowed folders.';
export const RUNS_CODE = 'This file runs code when opened. Open it anyway, open it with an app you choose, or turn on Full access for this chat to open it directly.';
/** The refusal's code, by which a page offers Open Anyway and calls again with `confirmed`. */
export const RUNS_CODE_APP = 'RUNS_CODE';
/** Standalone/test hosts without the native document capability retain the old private-root refusal. */
export const IN_AUX_FOLDERS = 'Aux can\'t open or show a file in its own folders yet.';
export const COPY_IN_AUX_FOLDERS = 'Aux can\'t copy a file in its own folders yet.';
const BUNDLE = /\.(app|appex|bundle|framework|plugin|prefpane|kext|qlgenerator|mdimporter|saver|workflow|action|xpc|systemextension|osax|scptd)$/i;
/** Files macOS runs, installs or connects with when opened: scripts and Terminal settings, Java and installers, Automator,
 * Shortcuts, Alfred and Keyboard Maestro imports, remote-session files, and the Finder's location files. */
const RUNS = /\.(command|tool|terminal|sh|bash|zsh|fish|csh|tcsh|ksh|py|rb|pl|php|scpt|applescript|jxa|jar|jnlp|pkg|mpkg|dmg|mobileconfig|shortcut|alfredworkflow|alfredsnippets|kmmacros|kmlibrary|rdp|ica|fileloc|webloc|inetloc|url|afploc|ftploc|vncloc|mailloc|telnetloc|newsloc)$/i;

/** Whether `file` is `folder` or inside it. */
export const isInside = (folder: string, file: string) => {
  const relative = path.relative(folder, file);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/** Normalizes `file://` URLs and leading `~/` against `userHome` without touching ordinary paths. */
export function normalizeAskedPath(asked: string, userHome = os.homedir()): string {
  let value = asked;
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value);
    } catch {
      return asked;
    }
  }
  if (value === '~') return userHome;
  if (value.startsWith('~/')) return path.join(userHome, value.slice(2));
  return value;
}

/** Whether any component strictly inside `root` along `target` is a symbolic link or missing. */
async function hasSymlinkWithin(root: string, target: string): Promise<boolean> {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return true;
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const entry = await lstat(current).catch(() => undefined);
    if (!entry || entry.isSymbolicLink()) return true;
  }
  return false;
}

/** Resolves `path_` against each candidate base in order, keeping the result inside `roots` before and after
 * symlinks are followed. A symlink escape inside an allowed root fails immediately with FORBIDDEN. */
async function confineAcrossBases(path_: string, bases: readonly string[], roots: readonly string[]): Promise<Located> {
  const realRoots = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  const candidateBases = path.isAbsolute(path_) ? [bases[0]!] : bases;
  let outsideError: DaemonError | undefined;
  for (const base of candidateBases) {
    const asked = path.resolve(base, path_);
    if (!roots.some(root => isInside(root, asked))) {
      outsideError ??= new DaemonError('FORBIDDEN', OUTSIDE);
      continue;
    }
    const location = await realpath(asked).catch(() => undefined);
    if (!location) continue;
    if (!realRoots.some(root => isInside(root, location))) throw new DaemonError('FORBIDDEN', OUTSIDE);
    return {location, requested: asked, targetStat: await stat(location)};
  }
  if (outsideError) throw outsideError;
  throw notFound('File not found');
}

/** Where a path may lead: one of `roots` (resolveLocalPath gives them). A relative path is taken from the first. The file
 * must exist, and once links are followed it must still be in one of them. */
export async function confine(path_: string, roots: string[]): Promise<Located> {
  return confineAcrossBases(path_, [roots[0]!], roots);
}

/** Runs a macOS command; a failure says what failed and how it ended, never the program's own output, which names the file's
 * full path (the page shows a plain daemon line as it comes). */
async function run(daemon: Daemon, file: string, args: string[], failure: string) {
  const {exitCode, error} = await capture(daemon, file, args, {timeoutMs: 30_000});
  if (exitCode !== 0) throw new DaemonError('INTERNAL_SERVER_ERROR', `${failure} (${exitCode === null ? (error ? 'it could not start' : 'it took too long') : `exit code ${exitCode}`}).`);
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const {paths, accounts} = daemon.data;
  const projects = createProjectStore(bindings);
  /** The account's Project folders (archived ones too: their files are still the account's). */
  const projectFolders = (accountId: number) => (projects.list(accountId) as {workspacePath: string; additionalFolders?: string[]}[]).flatMap(project => [project.workspacePath, ...project.additionalFolders ?? []]);
  /** The folders a chat's permission lets it read, as its tools enforce them (engine/toolset.ts effectivePermission). */
  const readableRoots = async (accountId: number, chat: {permissionMode?: string | null; permission?: unknown}) => {
    const {createPermissions} = await import('../engine/permissions.ts');
    const resolved = createPermissions({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome}).resolvePermission({accountRoot: paths.accountTaskRoot(accountId),
      permissionMode: (chat.permissionMode ?? 'guard') as never, accountPermission: bindings.settings(accountId).get('permission') as never, sessionPermission: (chat.permission ?? undefined) as never});
    return (resolved as {files?: {readableRoots?: string[]}}).files?.readableRoots ?? [];
  };
  /** The files a chat itself records, wherever they are, each with how: a file the person attached to it, and a file a
   * successful tool result of it reports reading or writing (`auxFile`, `filesChanged`). A tool call's arguments never
   * count, nor a refused or failed call: they name a path, they don't show the chat reached it. */
  /** An attachment's real path (a folder under /tmp or /var is really under /private), unless the path is itself a link. */
  const attachedPath = async (file: string) => (await lstat(file).catch(() => undefined))?.isSymbolicLink() ? file : realpath(file).catch(() => file);
  const recordedFiles = async (accountId: number, chatId: string, folder: string, target: Stats) => {
    const messages = await (chats(daemon, bindings) as unknown as {listAllMessages(accountId: number, chatId: string): Promise<Record<string, unknown>[]>}).listAllMessages(accountId, chatId);
    const found: [string, Recorded][] = [];
    for (const message of messages) {
      if (message.role === 'user') for (const part of [...Array.isArray(message.content) ? message.content : [], ...Array.isArray(message.attachments) ? message.attachments : []] as Record<string, unknown>[])
        if (typeof part?.path === 'string' && part.path && isInside(folder, path.resolve(folder, part.path))) found.push([await attachedPath(path.resolve(folder, part.path)), 'attached']);
      if (message.role !== 'toolResult' || message.isError === true) continue;
      const details = (message.details ?? {}) as {auxFile?: {path?: unknown; access?: unknown; identity?: {dev: number; ino: number; birthtimeMs: number}}; filesChanged?: {path?: unknown}[]; images?: {path?: unknown}[]};
      const identity = details.auxFile?.identity;
      // The identity pins the file and the lookup below is by the recorded path, so another hard link to it never counts.
      if (typeof details.auxFile?.path === 'string' && path.isAbsolute(details.auxFile.path) && identity?.dev === target.dev && identity.ino === target.ino && identity.birthtimeMs === target.birthtimeMs)
        found.push([details.auxFile.path, details.auxFile.access === 'written' ? 'written' : 'read']);
      for (const change of Array.isArray(details.filesChanged) ? details.filesChanged : []) if (typeof change?.path === 'string' && isInside(folder, path.resolve(folder, change.path))) found.push([path.resolve(folder, change.path), 'written']);
      for (const image of Array.isArray(details.images) ? details.images : []) if (typeof image?.path === 'string' && isInside(folder, path.resolve(folder, image.path))) found.push([path.resolve(folder, image.path), 'written']);
    }
    const recorded = new Map<string, Set<Recorded>>();
    for (const [file, how] of found) recorded.set(file, (recorded.get(file) ?? new Set()).add(how));
    return recorded;
  };
  /** A path the roots don't hold, allowed only because the chat records it: that exact file, never a link (a recorded
   * file swapped for one leads elsewhere), and only where its real path is the one recorded. */
  const recordedOnly = async (accountId: number, chatId: string, folder: string, asked: string, refusal: unknown): Promise<Located & {recorded: Set<Recorded>}> => {
    const candidate = path.resolve(folder, asked), link = await lstat(candidate).catch(() => {
      throw notFound('File not found');
    });
    if (link.isSymbolicLink()) throw refusal;
    const location = await realpath(candidate), targetStat = await stat(location), recorded = (await recordedFiles(accountId, chatId, folder, targetStat)).get(location);
    if (!recorded) throw refusal;
    return {location, requested: candidate, targetStat, recorded};
  };
  /** Whether the chat named works in Full access, which opens a file that runs code with its default app. */
  const fullAccess = async (accountId: number, session?: {id: string}) => {
    const chat = session ? chats(daemon, bindings).get(accountId, session.id) as {permissionMode?: string | null; toolState?: unknown} | undefined : undefined;
    return !!chat && (await import('../engine/permissions.ts')).accessOf(chat) === 'full-access';
  };
  const userHome = () => daemon.config.userHome ?? os.homedir();
  const safeWorkspaceFolders = async (chat: {cwd?: string | null; runtimeConfig?: {workingDirs?: string[]} | null}) => {
    const rawControl = path.resolve(daemon.config.controlHome);
    const realControl = await realpath(rawControl).catch(() => rawControl);
    const home = userHome();
    const candidates = [chat.cwd, ...(chat.runtimeConfig?.workingDirs ?? [])]
      .filter((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0)
      .map(dir => path.resolve(normalizeAskedPath(dir, home)));
    const safe: string[] = [];
    const seen = new Set<string>();
    for (const dir of candidates) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      const real = await realpath(dir).catch(() => dir);
      if (isInside(rawControl, dir) || isInside(realControl, real)) continue;
      safe.push(dir);
    }
    return safe;
  };
  const resolveLocalPath = async ({accountId, path: rawAsked, session}: {accountId: number; path: string; session?: {id: string}}): Promise<Located & {recorded?: Set<Recorded>}> => {
    if (!accounts.getAccount(accountId)) throw notFound('Account not found');
    const chat = session ? chats(daemon, bindings).get(accountId, session.id) as {permissionMode?: string | null; permission?: unknown; cwd?: string | null; runtimeConfig?: {workingDirs?: string[]} | null} | undefined : undefined;
    if (session && !chat) throw notFound('Session not found');
    const asked = normalizeAskedPath(rawAsked, userHome());
    const taskRoot = paths.accountTaskRoot(accountId);
    const folder = session ? path.join(taskRoot, 'sessions', session.id) : undefined;
    const workspaceBases = chat ? (await safeWorkspaceFolders(chat)).filter(dir => dir !== folder) : [];
    const roots = folder && chat
      ? [folder, ...workspaceBases, ...await readableRoots(accountId, chat)]
      : [taskRoot, paths.accountRoot(accountId)];
    const cleanRel = asked.replace(/^(?:\.\/)+/, '');
    const bases = folder
      ? (cleanRel === 'memory' || cleanRel.startsWith('memory/')
        ? [folder, taskRoot, ...workspaceBases]
        : [folder, ...workspaceBases])
      : [taskRoot, paths.accountRoot(accountId)];
    try {
      // A folder on an SSH host (its key, ssh/identity.ts) is no folder here: a path is never looked for in it on this Mac.
      const here = (list: string[]) => [...new Set(list)].filter(dir => !isHostIdentity(dir));
      return await confineAcrossBases(asked, here(bases), here([...roots, ...projectFolders(accountId)]));
    } catch (error) {
      if (!folder || !(error instanceof DaemonError) || error.code !== 'FORBIDDEN') throw error;
      return recordedOnly(accountId, session!.id, folder, asked, error);
    }
  };
  /** A file that would run code when opened with its default app: an app or other bundle, a script, an installer, a file
   * that connects or opens its target, or anything marked executable. Opened so only from a Full access chat (D33). */
  const isBundle = async (location: string) => BUNDLE.test(location) || !!(await stat(path.join(location, 'Contents', 'Info.plist')).catch(() => undefined));
  const runsCode = async ({location, targetStat}: Located) => targetStat.isDirectory()
    ? isBundle(location)
    : RUNS.test(location) || (targetStat.mode & 0o111) !== 0;
  /** Whether a path is inside the installation's control or task root (both realpaths). */
  const privateRoots = Promise.all([daemon.config.controlHome, daemon.config.taskHome].map(root => realpath(root).catch(() => path.resolve(root))));
  const inAuxFolders = async (location: string) => (await privateRoots).some(root => isInside(root, location));
  const privateAction = async (input: {accountId: number; session?: {id: string}}, found: Located, action: FileAction, appPath?: string, approved?: boolean) => {
    const host = nativeFileActions(daemon);
    if (!host) throw new DaemonError('FORBIDDEN', action === 'copy' ? COPY_IN_AUX_FOLDERS : IN_AUX_FOLDERS);
    const roots = [daemon.config.controlHome, daemon.config.taskHome].map(root => path.resolve(root)), canonical = await privateRoots;
    const index = roots.findIndex(root => isInside(root, found.requested));
    let requested = index < 0 ? found.requested : path.resolve(canonical[index]!, path.relative(roots[index]!, found.requested));
    // On case-insensitive APFS, normalize pure letter-case differences for non-symlink paths so Swift's exact
    // `F_GETPATH == request.path` check succeeds, while still sending symlinks verbatim for `O_NOFOLLOW` rejection.
    if (index >= 0 && requested !== found.location && requested.toLowerCase() === found.location.toLowerCase() && !(await hasSymlinkWithin(canonical[index]!, requested))) {
      requested = found.location;
    }
    return host(input.accountId, requested, action, input.session?.id, appPath, approved);
  };
  const listApps = async (location: string) => {
    const [{listOpenApps}, {trim}] = await Promise.all([import('../open-apps.ts'), import('../routes/previews.ts')]);
    return listOpenApps(location, daemon.config.controlHome, trim);
  };
  const openPath = (location: string, args: string[], failure: string) => run(daemon, '/usr/bin/open', [...args, location], failure);
  const p = core.localhostProcedure, schema = (name: string) => bindings.schema(name) as never;
  const loadDrain = async () => (await import('../lifecycle/restart-when-idle.ts')).restartWhenIdleOf(daemon, () => {
    const store = chats(daemon, bindings);
    const server = loadedAgentServer(daemon);
    let activeTurns = 0;
    let activeSubagents = 0;
    const accountIds = daemon.data.accounts.getAll().accounts.map(a => a.id);
    for (const accountId of accountIds) {
      const running = (store.listFull?.(accountId, {statuses: ['running']}) ?? []) as {id: string; parentId?: string | null}[];
      for (const row of running) {
        if (!server || server.isRunning(accountId, row.id)) {
          if (row.parentId) activeSubagents += 1;
          else activeTurns += 1;
        }
      }
    }
    let activeWatchedProcesses = 0;
    const repls = openRepls.get(daemon);
    if (repls) {
      for (const sess of repls.values()) {
        if ((sess as {activeRuns?: number}).activeRuns) activeWatchedProcesses += 1;
      }
    }
    return {activeTurns, activeSubagents, activeWatchedProcesses};
  });
  return {
    open: p.input((schema('openFileSchema') as unknown as z.ZodObject).extend({confirmed: z.boolean().optional()}) as never).mutation(async ({input}: {input: {path: string; accountId: number; session?: {id: string}; mode?: string; confirmed?: boolean}}) => {
      // Reveal shows a file, or a bundle (an app is a folder), in the Finder with `open -R`; a plain folder is opened.
      const found = await resolveLocalPath(input), reveal = input.mode === 'reveal' && (found.targetStat.isFile() || await isBundle(found.location));
      const runs = input.mode !== 'reveal' && await runsCode(found), allowed = runs && (input.confirmed === true || await fullAccess(input.accountId, input.session));
      if (await inAuxFolders(found.location)) {
        // The native route repeats the executable and identity checks before the OS effect.
        if (runs && !allowed && nativeFileActions(daemon)) throw new DaemonError('FORBIDDEN', RUNS_CODE, {appCode: RUNS_CODE_APP});
        await privateAction(input, found, input.mode === 'reveal' ? 'reveal' : 'open', undefined, allowed || undefined);
        return;
      }
      if (!reveal && runs && !allowed) throw new DaemonError('FORBIDDEN', RUNS_CODE, {appCode: RUNS_CODE_APP});
      // `open -R` reveals a file in the Finder; a folder is always opened.
      await (reveal ? openPath(found.location, ['-R'], 'Failed to reveal path') : openPath(found.location, [], 'Failed to open path'));
    }),
    resolvePath: p.input(schema('sessionPathSchema')).output(z.object({absolutePath: z.string()}))
      .query(async ({input}: {input: never}) => ({absolutePath: (await resolveLocalPath(input)).location})),
    copyFile: p.input(schema('sessionPathSchema')).mutation(async ({input}: {input: never}) => {
      const found = await resolveLocalPath(input);
      if (await inAuxFolders(found.location)) {await privateAction(input, found, 'copy'); return;}
      await run(daemon, '/usr/bin/osascript', ['-e', 'on run argv', '-e', 'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', found.location], 'Failed to copy file');
    }),
    listOpenApps: p.input(schema('sessionPathSchema')).output(z.object({apps: z.array(bindings.schema('openAppSchema') as z.ZodType)}))
      .query(async ({input}: {input: never}) => {
        const found = await resolveLocalPath(input);
        return {apps: await inAuxFolders(found.location) && nativeFileActions(daemon) ? await privateAction(input, found, 'list-apps') : await listApps(found.location)};
      }),
    openWith: p.input(schema('openWithSchema')).mutation(async ({input}: {input: {path: string; accountId: number; session?: {id: string}; appPath: string}}) => {
      const found = await resolveLocalPath(input);
      if (await inAuxFolders(found.location)) {
        await privateAction(input, found, 'open-with', input.appPath);
        return;
      }
      // Only an app macOS lists for this very file (what the page offered), for every path. Any file opens in the app the
      // person chose: a script in an editor is being edited.
      const listed = (await import('../open-apps.ts')).opensWith(found.location, input.appPath);
      if (!listed || !(await stat(input.appPath).catch(() => undefined))?.isDirectory()) throw notFound('App not found');
      await openPath(found.location, ['-a', input.appPath], 'Failed to open path');
    }),
    requestRestartWhenIdle: p.input(z.object({
      reason: z.string().max(256).optional(),
      requestedBy: z.string().max(128).optional(),
    }).optional()).mutation(async ({input}) => {
      daemon.boundary.assertOwner();
      return (await loadDrain()).request(input ? {
        ...(input.reason ? {reason: input.reason} : {}),
        ...(input.requestedBy ? {requestedBy: input.requestedBy} : {}),
      } : {});
    }),
    cancelRestartWhenIdle: p.mutation(async () => {
      daemon.boundary.assertOwner();
      return (await loadDrain()).cancel();
    }),
    drainStatus: p.query(async () => (await loadDrain()).status()),
  } as unknown as ProcedureRecord;
}
