// The `mini` namespace: what Mini popup's power rows need from the Mac. Clipboard history (a pasteboard watcher and the
// history it keeps), pasting into the app in front, that app's selected text for AI commands and Ask about, the system
// commands, and the person's own script commands. Only Aux's extension calls it (Mini and Settings).
import {createHash} from 'node:crypto';
import {constants, mkdirSync, readFileSync} from 'node:fs';
import {open, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {z} from 'zod';
import type {Daemon} from '../daemon.ts';
import type {Launched, Launcher} from '../direct-launcher.ts';
import {DaemonError} from '../errors.ts';
import {programEnv} from '../launch.ts';
import {
  emptyState, parseState, preview, prune, recordCapture, RETENTION_CHOICES, searchEntries,
  type Capture, type ClipEntry, type ClipState,
} from '../mini/clipboard-history.ts';
import {JXA_IMAGE_PREVIEW, JXA_PASTE, JXA_READ_PASTEBOARD, JXA_SELECTION, JXA_WATCH_PASTEBOARD, JXA_WRITE_PASTEBOARD, SYSTEM_COMMAND_IDS, SYSTEM_COMMANDS} from '../mini/mac-scripts.ts';
import {argumentValue, outputFor, scanScriptCommands} from '../mini/script-commands.ts';
import {writeFileAtomicSync} from '../tools/files.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {fileBody} from './session-files.ts';

const OSASCRIPT = '/usr/bin/osascript';
const isMac = () => process.platform === 'darwin';
export const DEFAULT_SCRIPT_FOLDER = path.join(os.homedir(), 'Library', 'Application Support', 'Aux', 'Script Commands');

type Run = {exitCode: number | null; stdout: string; stderr: string; timedOut: boolean};
/** Runs a program to its end, with a deadline. */
function runProgram(launcher: Launcher, file: string, args: string[], {cwd = '/', env, timeoutMs = 10_000, input}: {cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string} = {}): Promise<Run> {
  return new Promise(resolve => {
    const out: Buffer[] = [], err: Buffer[] = [];
    let timedOut = false;
    let launched: Launched;
    try {
      launched = launcher(file, args, {cwd, env: env ?? {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir()}, unconfined: true,
        stdin: input === undefined ? 'ignore' : 'pipe', onStdout: chunk => out.push(chunk), onStderr: chunk => err.push(chunk)});
      if (input !== undefined && launched.stdin) {
        // An early exit closes the reader. The exit status below reports the failure.
        launched.stdin.on('error', () => {});
        launched.stdin.end(input);
      }
    } catch (error) {
      resolve({exitCode: null, stdout: '', stderr: String((error as Error).message ?? error), timedOut});
      return;
    }
    const timer = setTimeout(() => { timedOut = true; launched.kill('SIGKILL'); }, timeoutMs);
    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString('utf8');
    launched.done.then(({exitCode}) => ({exitCode}), () => ({exitCode: null})).then(({exitCode}) => {
      clearTimeout(timer);
      resolve({exitCode, stdout: text(out), stderr: text(err), timedOut});
    });
  });
}
const jxa = (launcher: Launcher, script: string, args: string[], timeoutMs = 10_000) => runProgram(launcher, OSASCRIPT, ['-l', 'JavaScript', '-e', script, ...args], {timeoutMs});
/** An Accessibility or Automation refusal, as osascript words it. */
const refusedPermission = (stderr: string) => /not allowed|not authori[sz]ed|assistive access|-1743|-1719|-25211/i.test(stderr);

type Store = {state: ClipState; images: string; save(): void; flush(): void; drop(entries: readonly Pick<ClipEntry, 'image'>[]): void};
type Watcher = {accountId: number; ignoredApps: string; process?: Launched; stopped: boolean; ready: boolean; restarts: number; timer?: NodeJS.Timeout};

const stores = new WeakMap<Daemon, Map<number, Store>>();
const watchers = new WeakMap<Daemon, Watcher>();
type MiniConfig = {scriptFolders: string[]};

export function create(core: Core, daemon: Daemon): ProcedureRecord {
  const extension = core.extensionOnlyProcedure.use(({ctx, next}) => {
    if (ctx.clientKind !== 'agent-manager-extension') throw new DaemonError('FORBIDDEN', 'The Aux browser extension is required.');
    return next();
  });
  const launcher = async (): Promise<Launcher> => daemon.launcher ?? (await import('../direct-launcher.ts')).directLauncher;
  const write = (file: string, content: string) => daemon.boundary.sync(() => writeFileAtomicSync(file, content, 0o600));

  function storeFor(accountId: number): Store {
    let byAccount = stores.get(daemon);
    if (!byAccount) stores.set(daemon, byAccount = new Map());
    const existing = byAccount.get(accountId);
    if (existing) return existing;
    const root = daemon.data.paths.accountRoot(accountId);
    const file = path.join(root, 'clipboard-history.json');
    const images = path.join(root, 'clipboard-images');
    let state: ClipState;
    try {
      state = parseState(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      state = emptyState();
    }
    let pending: NodeJS.Timeout | undefined;
    const store: Store = {
      state, images,
      save() {
        pending ??= setTimeout(store.flush, 400).unref();
      },
      flush() {
        if (!pending) return;
        clearTimeout(pending);
        pending = undefined;
        try {
          write(file, JSON.stringify(store.state));
        } catch (error) {
          daemon.logger?.warn?.('Mini clipboard history was not saved', {error: String(error)});
        }
      },
      drop(entries) {
        for (const {image} of entries) {
          if (typeof image !== 'string' || path.dirname(image) !== images || path.extname(image) !== '.png') continue;
          void rm(image, {force: true}).catch(error => daemon.logger?.warn?.('Mini could not remove a clipboard image', {error: String(error)}));
        }
      },
    };
    const pruned = prune(state, Date.now());
    if (pruned.dropped.length) {
      store.state = pruned.state;
      store.drop(pruned.dropped);
      store.save();
    }
    byAccount.set(accountId, store);
    return store;
  }

  function configFile(accountId: number) {
    return path.join(daemon.data.paths.accountRoot(accountId), 'mini-popup.json');
  }
  function readConfig(accountId: number): MiniConfig {
    try {
      const raw = JSON.parse(readFileSync(configFile(accountId), 'utf8')) as Partial<MiniConfig>;
      const folders = Array.isArray(raw.scriptFolders) ? raw.scriptFolders.filter((folder): folder is string => typeof folder === 'string' && path.isAbsolute(folder)) : undefined;
      return {scriptFolders: folders ?? [DEFAULT_SCRIPT_FOLDER]};
    } catch {
      return {scriptFolders: [DEFAULT_SCRIPT_FOLDER]};
    }
  }

  function stopWatcher() {
    const watcher = watchers.get(daemon);
    if (!watcher) return;
    watcher.stopped = true;
    clearTimeout(watcher.timer);
    watcher.process?.kill('SIGKILL');
    watchers.delete(daemon);
  }
  async function startWatcher(accountId: number) {
    if (!isMac()) return false;
    const store = storeFor(accountId);
    if (!store.state.config.enabled) {
      stopWatcher();
      return false;
    }
    const running = watchers.get(daemon);
    const ignoredApps = JSON.stringify(store.state.config.ignoredApps);
    if (running?.accountId === accountId && running.ignoredApps === ignoredApps && !running.stopped) return true;
    stopWatcher();
    mkdirSync(store.images, {recursive: true, mode: 0o700});
    const watcher: Watcher = {accountId, ignoredApps, stopped: false, ready: false, restarts: 0};
    watchers.set(daemon, watcher);
    const run = await launcher();
    const spawn = async () => {
      if (watcher.stopped) return;
      let partial = '';
      // A character split across two pipe chunks is joined before it is read.
      const decoder = new StringDecoder('utf8');
      const started = Date.now();
      try {
        watcher.process = run(OSASCRIPT, ['-l', 'JavaScript', '-e', JXA_WATCH_PASTEBOARD, store.images, ignoredApps], {
          cwd: '/', env: {PATH: '/usr/bin:/bin'}, unconfined: true,
          onStdout(chunk) {
            partial += decoder.write(chunk);
            let end: number;
            while ((end = partial.indexOf('\n')) >= 0) {
              const line = partial.slice(0, end);
              partial = partial.slice(end + 1);
              onCapture(watcher, line);
            }
          },
          onStderr() {},
        });
        await watcher.process.done;
      } catch (error) {
        if (!watcher.stopped) daemon.logger?.warn?.('Mini clipboard watcher could not run', {error: String(error)});
      }
      watcher.ready = false;
      if (watcher.stopped) return;
      // A watcher that ran a while restarts at once. Repeated launch failures back off.
      watcher.restarts = Date.now() - started > 60_000 ? 0 : watcher.restarts + 1;
      watcher.timer = setTimeout(spawn, Math.min(60_000, 500 * 2 ** watcher.restarts));
      watcher.timer.unref?.();
    };
    void spawn();
    return true;
  }
  function onCapture(watcher: Watcher, line: string) {
    let capture: Capture & {ready?: boolean};
    try {
      capture = JSON.parse(line) as Capture & {ready?: boolean};
    } catch {
      return;
    }
    if (capture.ready) {
      watcher.ready = !watcher.stopped;
      return;
    }
    const store = storeFor(watcher.accountId);
    if (watcher.stopped) {
      store.drop([capture]);
      return;
    }
    // An image is known by its bytes, so copying or pasting the same picture again keeps one entry and one file.
    let imageHash: string | undefined;
    if (capture.image) {
      try {
        imageHash = createHash('sha256').update(readFileSync(capture.image)).digest('hex');
      } catch {
        return;
      }
    }
    const result = recordCapture(store.state, capture, Date.now(), imageHash);
    if (result.skipped) {
      store.drop([capture]);
      return;
    }
    // An image saved beside text the copy also held is not kept; neither is one already kept under another file.
    if (capture.image && result.kept?.image !== capture.image && !result.dropped.some(entry => entry.image === capture.image)) store.drop([capture]);
    store.state = result.state;
    store.drop(result.dropped);
    store.save();
  }
  daemon.onStop('background', () => {
    stopWatcher();
    for (const store of stores.get(daemon)?.values() ?? []) store.flush();
  });

  const status = (accountId: number) => {
    const store = storeFor(accountId);
    const watcher = watchers.get(daemon);
    return {available: isMac(), watching: !!watcher?.ready && !watcher.stopped && watcher.accountId === accountId, config: store.state.config,
      count: store.state.entries.length, retentionChoices: RETENTION_CHOICES};
  };
  const entryOf = (accountId: number, id: string) => {
    const entry = storeFor(accountId).state.entries.find(each => each.id === id);
    if (!entry) throw new DaemonError('NOT_FOUND', 'This copy is no longer in the history.');
    return entry;
  };
  async function putOnPasteboard(value: {text?: string; files?: string[]; image?: string}) {
    if (!isMac()) throw new DaemonError('SERVICE_UNAVAILABLE', 'The clipboard is only on macOS.');
    const result = await runProgram(await launcher(), OSASCRIPT, ['-l', 'JavaScript', '-e', JXA_WRITE_PASTEBOARD], {input: JSON.stringify(value), timeoutMs: 5000});
    if (result.exitCode !== 0 || result.stdout.trim() !== 'ok') throw new DaemonError('INTERNAL_SERVER_ERROR', 'macOS did not take it on the clipboard.');
  }
  async function pasteFront(delayMs: number) {
    const result = await jxa(await launcher(), JXA_PASTE, [String(delayMs)], 5000 + delayMs);
    if (result.exitCode === 0) return {pasted: true as const};
    return {pasted: false as const, reason: refusedPermission(result.stderr) ? 'accessibility' as const : 'failed' as const};
  }
  const valueOf = (entry: ClipEntry) => entry.files?.length ? {files: entry.files} : entry.image ? {image: entry.image} : {text: entry.text};
  const touch = (accountId: number, entry: ClipEntry) => {
    // Pasting from the history moves the copy to the top; the watcher sees the write too and counts it once.
    const store = storeFor(accountId);
    store.state = {...store.state, entries: [{...entry, at: Date.now()}, ...store.state.entries.filter(each => each.id !== entry.id)]};
    store.save();
  };

  return {
    clipboardStatus: extension.query(({ctx}) => status(ctx.accountId)),
    clipboardWatch: extension.mutation(async ({ctx}) => {
      await startWatcher(ctx.accountId);
      return status(ctx.accountId);
    }),
    clipboardConfigure: extension.input(z.object({
      enabled: z.boolean().optional(),
      retentionDays: z.number().int().min(1).max(3650).optional(),
      ignoredApps: z.array(z.string().min(1).max(256)).max(200).optional(),
    }).strict()).mutation(async ({ctx, input}) => {
      const store = storeFor(ctx.accountId);
      const config = {...store.state.config, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))};
      const pruned = prune({...store.state, config}, Date.now());
      store.state = pruned.state;
      store.drop(pruned.dropped);
      store.save();
      store.flush();
      if (config.enabled) await startWatcher(ctx.accountId);
      else stopWatcher();
      return status(ctx.accountId);
    }),
    clipboardList: extension.input(z.object({
      query: z.string().max(500).default(''),
      limit: z.number().int().min(1).max(500).default(200),
      kind: z.enum(['text', 'link', 'color', 'files', 'image']).optional(),
    }).strict()).query(({ctx, input}) => searchEntries(storeFor(ctx.accountId).state, input.query, {limit: input.limit, kind: input.kind}).map(preview)),
    /** Load the selected entry in full. The list carries only a short preview for each row. */
    clipboardText: extension.input(z.object({id: z.string().min(1).max(64)}).strict()).query(async ({ctx, input}) => {
      const entry = entryOf(ctx.accountId, input.id);
      const {text, image} = entry;
      if (!image || !isMac() || path.dirname(image) !== storeFor(ctx.accountId).images) return {text};
      const result = await jxa(await launcher(), JXA_IMAGE_PREVIEW, [image], 4000);
      const png = result.stdout.trim();
      return result.exitCode === 0 && png ? {text, thumbnail: 'data:image/png;base64,' + png} : {text};
    }),
    // Ask Aux attaches the original PNG only on selection. The renderer never supplies a filesystem path.
    clipboardImage: extension.meta({method: 'POST', path: '/mini/clipboard-image'}).input(z.object({id: z.string().min(1).max(64)}).strict()).mutation(async ({ctx, input}) => {
      const {image, kind} = entryOf(ctx.accountId, input.id);
      if (ctx.honoCtx?.req.path !== '/mini/clipboard-image' || kind !== 'image' || !image || path.dirname(image) !== storeFor(ctx.accountId).images)
        throw new DaemonError('NOT_FOUND', 'This image is no longer in the history.');
      const file = await open(image, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      if (!file) throw new DaemonError('NOT_FOUND', 'This image is no longer in the history.');
      try {
        const info = await file.stat();
        if (!info.isFile() || !info.size) throw new DaemonError('NOT_FOUND', 'This image is no longer in the history.');
        return new Response(fileBody(file, 0, info.size - 1), {headers: {'content-type': 'image/png', 'content-length': String(info.size),
          'x-content-type-options': 'nosniff', 'cache-control': 'no-store'}});
      } catch (error) {
        await file.close();
        throw error;
      }
    }),
    /** The text on the pasteboard now, whether or not the history keeps it: an AI command's text when nothing is selected. */
    clipboardRead: extension.query(async () => {
      if (!isMac()) return {text: ''};
      const result = await jxa(await launcher(), JXA_READ_PASTEBOARD, [], 4000);
      try {
        const text = JSON.parse(result.stdout.trim()) as unknown;
        return {text: typeof text === 'string' ? text.slice(0, 200_000) : ''};
      } catch {
        return {text: ''};
      }
    }),
    clipboardCopy: extension.input(z.object({id: z.string().min(1).max(64)}).strict()).mutation(async ({ctx, input}) => {
      const entry = entryOf(ctx.accountId, input.id);
      await putOnPasteboard(valueOf(entry));
      touch(ctx.accountId, entry);
    }),
    clipboardPaste: extension.input(z.object({id: z.string().min(1).max(64), delayMs: z.number().int().min(0).max(2000).default(180)}).strict()).mutation(async ({ctx, input}) => {
      const entry = entryOf(ctx.accountId, input.id);
      await putOnPasteboard(valueOf(entry));
      touch(ctx.accountId, entry);
      return pasteFront(input.delayMs);
    }),
    clipboardPin: extension.input(z.object({id: z.string().min(1).max(64), pinned: z.boolean()}).strict()).mutation(({ctx, input}) => {
      const store = storeFor(ctx.accountId);
      entryOf(ctx.accountId, input.id);
      store.state = {...store.state, entries: store.state.entries.map(entry => entry.id === input.id ? {...entry, pinned: input.pinned || undefined} : entry)};
      store.save();
    }),
    clipboardRemove: extension.input(z.object({id: z.string().min(1).max(64)}).strict()).mutation(({ctx, input}) => {
      const store = storeFor(ctx.accountId);
      const gone = store.state.entries.filter(entry => entry.id === input.id);
      store.state = {...store.state, entries: store.state.entries.filter(entry => entry.id !== input.id)};
      store.drop(gone);
      store.save();
    }),
    clipboardClear: extension.input(z.object({keepPinned: z.boolean().default(true)}).strict()).mutation(({ctx, input}) => {
      const store = storeFor(ctx.accountId);
      const gone = store.state.entries.filter(entry => !(input.keepPinned && entry.pinned));
      store.state = {...store.state, entries: store.state.entries.filter(entry => input.keepPinned && entry.pinned)};
      store.drop(gone);
      store.save();
      return status(ctx.accountId);
    }),
    pasteText: extension.input(z.object({text: z.string().min(1).max(200_000), paste: z.boolean().default(true), delayMs: z.number().int().min(0).max(2000).default(180)}).strict()).mutation(async ({input}) => {
      await putOnPasteboard({text: input.text});
      return input.paste ? pasteFront(input.delayMs) : {pasted: false as const, reason: 'copied' as const};
    }),
    selection: extension.input(z.object({bundleId: z.string().max(256).optional()}).strict()).query(async ({input}) => {
      if (!isMac()) return {};
      const result = await jxa(await launcher(), JXA_SELECTION, [input.bundleId ?? ''], 4000);
      try {
        const reply = JSON.parse(result.stdout.trim()) as {app?: string; appName?: string; windowTitle?: string; selectedText?: string; error?: string};
        return {app: reply.app, appName: reply.appName, windowTitle: reply.windowTitle, selectedText: reply.selectedText?.slice(0, 100_000),
          needsAccessibility: !!reply.error && refusedPermission(reply.error)};
      } catch {
        return {needsAccessibility: refusedPermission(result.stderr)};
      }
    }),
    system: extension.input(z.object({command: z.enum(SYSTEM_COMMAND_IDS)}).strict()).mutation(async ({input}) => {
      if (!isMac()) throw new DaemonError('SERVICE_UNAVAILABLE', 'System commands are only on macOS.');
      const command = SYSTEM_COMMANDS[input.command];
      const result = 'applescript' in command
        ? await runProgram(await launcher(), OSASCRIPT, ['-e', command.applescript], {timeoutMs: 30_000})
        : await runProgram(await launcher(), command.program, command.args, {timeoutMs: 10_000});
      if (result.exitCode === 0) return {ok: true as const};
      // -128 is the person pressing Cancel in macOS's own confirmation: nothing failed.
      if (/-128\b/.test(result.stderr)) return {ok: false as const, reason: 'cancelled' as const};
      if (refusedPermission(result.stderr)) return {ok: false as const, reason: 'permission' as const};
      throw new DaemonError('INTERNAL_SERVER_ERROR', result.stderr.trim().split('\n').at(-1) || 'macOS did not run the command.');
    }),
    scripts: extension.query(async ({ctx}) => {
      const {scriptFolders} = readConfig(ctx.accountId);
      return {folders: scriptFolders, defaultFolder: DEFAULT_SCRIPT_FOLDER, commands: await scanScriptCommands(scriptFolders)};
    }),
    setScriptFolders: extension.input(z.object({folders: z.array(z.string().min(1).max(4096)).max(20)}).strict()).mutation(({ctx, input}) => {
      const folders = [...new Set(input.folders.map(folder => folder.replace(/^~(?=$|\/)/, os.homedir())))];
      if (folders.some(folder => !path.isAbsolute(folder))) throw new DaemonError('BAD_REQUEST', 'Give each folder as a full path.');
      write(configFile(ctx.accountId), JSON.stringify({...readConfig(ctx.accountId), scriptFolders: folders}, null, 2));
      return {folders};
    }),
    revealScriptFolder: extension.input(z.object({folder: z.string().min(1).max(4096)}).strict()).mutation(async ({ctx, input}) => {
      const {scriptFolders} = readConfig(ctx.accountId);
      if (!scriptFolders.includes(input.folder)) throw new DaemonError('NOT_FOUND', 'This folder is not one of your script folders.');
      mkdirSync(input.folder, {recursive: true});
      await runProgram(await launcher(), '/usr/bin/open', [input.folder]);
    }),
    runScript: extension.input(z.object({path: z.string().min(1).max(4096), args: z.array(z.string().max(10_000)).max(3).default([])}).strict()).mutation(async ({ctx, input}) => {
      // A row's path is run only while it is still a script command in one of the person's folders.
      const commands = await scanScriptCommands(readConfig(ctx.accountId).scriptFolders);
      const command = commands.find(each => each.path === input.path);
      if (!command) throw new DaemonError('NOT_FOUND', 'This script is no longer in your script folders.');
      const args = command.arguments.map((spec, index) => argumentValue(spec, input.args[index] ?? ''));
      const started = Date.now();
      const result = await runProgram(await launcher(), command.path, args, {
        cwd: command.currentDirectoryPath ?? path.dirname(command.path), env: await programEnv(), timeoutMs: command.mode === 'fullOutput' ? 300_000 : 60_000,
      });
      const output = outputFor(command.mode, result.stdout, result.stderr);
      return {ok: result.exitCode === 0 && !result.timedOut, exitCode: result.exitCode, timedOut: result.timedOut, mode: command.mode,
        output: output.text, last: output.last, durationMs: Date.now() - started};
    }),
  };
}
