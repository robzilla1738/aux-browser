// One durable command ledger per chat. The daemon writes only on command admission and completion, never per token.
// It is bounded: a command is kept for an hour, and at most COMMANDS_KEPT per chat. A page sends a command again only
// within 25 s, and nothing but the phone's outbox sends a command again later; that is always a prompt, which can wait on
// a Mac that is off for days. So a prompt let go raises `reconcileBefore` to its message's time, and a prompt whose
// message is that old or older is looked for in the transcript (its row carries the command id) before it runs.
import {createHash} from 'node:crypto';
import {rmSync} from 'node:fs';
import {readdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {FileJsonStoreBackend} from '../data/json-file.ts';

export type CommandEntry = {type: 'prompt' | 'interrupt' | 'queue' | 'steer' | 'continue'; fingerprint: string; state: 'pending' | 'committed';
  turnId: string | null; at?: number; messageAt?: number | null};
type LedgerFile = {version: 1; commands: Record<string, CommandEntry>; reconcileBefore?: number};
type FolderStamp = {dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint};

const sameFolderStamp = (a: FolderStamp, b: FolderStamp) =>
  a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const EMPTY_CORRUPT: ReadonlySet<string> = new Set();

export const COMMAND_KEPT_MS = 60 * 60 * 1000, COMMANDS_KEPT = 256;

export class DurableCommandLedger {
  readonly #accountRoot: (accountId: number) => string;
  readonly #write: <T>(work: () => T) => T;
  readonly #writeAsync: <T>(work: () => T | Promise<T>) => Promise<T>;
  readonly #now: () => number;
  readonly #kept: number;
  readonly #corruptDirs = new Map<string, {stamp: FolderStamp; corrupt: Set<string>}>();
  readonly #activeFolderOps = new Map<string, number>();
  readonly #folderGen = new Map<string, number>();
  /** `commandsKept` is COMMANDS_KEPT but in a test of the cap, which would otherwise make that many durable writes. */
  constructor(accountRoot: (accountId: number) => string, write: <T>(work: () => T) => T = work => work(),
              writeAsync: <T>(work: () => T | Promise<T>) => Promise<T> = async work => work(),
              {now = Date.now, commandsKept = COMMANDS_KEPT}: {now?: () => number; commandsKept?: number} = {}) {
    this.#accountRoot = accountRoot;
    this.#write = write;
    this.#writeAsync = writeAsync;
    this.#now = now;
    this.#kept = commandsKept;
  }

  #file(accountId: number, sessionId: string) {
    const name = createHash('sha256').update(sessionId).digest('hex');
    return path.join(this.#accountRoot(accountId), 'agent-chat-commands', `${name}.json`);
  }

  async #folderStamp(folder: string): Promise<FolderStamp | null> {
    const info = await stat(folder, {bigint: true}).catch(() => null);
    return info ? {dev: info.dev, ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs} : null;
  }

  #bumpFolderGen(folder: string) {
    this.#folderGen.set(folder, (this.#folderGen.get(folder) ?? 0) + 1);
  }

  async #corruptNames(folder: string): Promise<{stamp: FolderStamp | null; corrupt: ReadonlySet<string>}> {
    const stamp = await this.#folderStamp(folder);
    if (!stamp) {
      this.#corruptDirs.delete(folder);
      return {stamp: null, corrupt: EMPTY_CORRUPT};
    }
    const cached = this.#corruptDirs.get(folder);
    if (cached && sameFolderStamp(cached.stamp, stamp)) return cached;
    const corrupt = new Set<string>();
    const entries = await readdir(folder).catch(() => null);
    if (!entries) {
      this.#corruptDirs.delete(folder);
      return {stamp: null, corrupt: EMPTY_CORRUPT};
    }
    for (const entry of entries) {
      const idx = entry.indexOf('.json.corrupt-');
      if (idx > 0) corrupt.add(entry.slice(0, idx));
    }
    const fresh = {stamp, corrupt};
    this.#corruptDirs.set(folder, fresh);
    return fresh;
  }

  async #store(accountId: number, sessionId: string) {
    const file = this.#file(accountId, sessionId), name = path.basename(file, '.json');
    const folder = path.dirname(file);
    const {corrupt} = await this.#corruptNames(folder);
    if (corrupt.has(name)) throw new Error('Chat command ledger requires recovery.');
    const info = await stat(file).catch(() => null);
    if (info && info.size === 0) throw new Error('Chat command ledger requires recovery.');
    const backend = new FileJsonStoreBackend<LedgerFile>(file, {version: 1, commands: {}}, {
      write: this.#write, writeAsync: this.#writeAsync,
      onCorrupt: () => {
        this.#corruptDirs.delete(folder);
        this.#bumpFolderGen(folder);
      },
      recover: () => { throw new Error('Chat command ledger requires recovery.'); },
    });
    return {folder, corrupt, backend};
  }

  /** Runs a locked ledger mutation while advancing the folder's cached mtime stamp when no concurrent op or corruption overlapped. */
  async #withStoreLock<R>(accountId: number, sessionId: string, fn: (raw: LedgerFile) => {result: R; next?: LedgerFile}): Promise<R> {
    const {folder, corrupt, backend} = await this.#store(accountId, sessionId);
    const active = (this.#activeFolderOps.get(folder) ?? 0) + 1;
    this.#activeFolderOps.set(folder, active);
    if (active > 1) this.#bumpFolderGen(folder);
    const gen = this.#folderGen.get(folder) ?? 0;
    try {
      const result = await backend.withLockAsync(fn);
      if (active === 1 && (this.#folderGen.get(folder) ?? 0) === gen) {
        const stampAfter = await this.#folderStamp(folder);
        if (stampAfter) this.#corruptDirs.set(folder, {stamp: stampAfter, corrupt: new Set(corrupt)});
      }
      return result;
    } finally {
      const remaining = (this.#activeFolderOps.get(folder) ?? 1) - 1;
      if (remaining <= 0) this.#activeFolderOps.delete(folder);
      else this.#activeFolderOps.set(folder, remaining);
    }
  }

  #valid(raw: LedgerFile) {
    if (raw?.version !== 1 || !raw.commands || typeof raw.commands !== 'object' || Array.isArray(raw.commands))
      throw new Error('Chat command ledger requires recovery.');
    for (const entry of Object.values(raw.commands)) {
      if (!entry || !['prompt', 'interrupt', 'queue', 'steer', 'continue'].includes(entry.type) || !/^[a-f0-9]{64}$/.test(entry.fingerprint)
        || !['pending', 'committed'].includes(entry.state) || !(entry.turnId === null || typeof entry.turnId === 'string')
        || !(entry.at === undefined || Number.isFinite(entry.at)) || !(entry.messageAt == null || Number.isFinite(entry.messageAt)))
        throw new Error('Chat command ledger requires recovery.');
    }
    if (!(raw.reconcileBefore === undefined || Number.isFinite(raw.reconcileBefore))) throw new Error('Chat command ledger requires recovery.');
    return raw;
  }

  /** The ledger with `id` added and what may go let go: commands older than COMMAND_KEPT_MS (an entry from before
   * `at` was kept counts as old), then the oldest past the commands kept. A prompt let go raises `reconcileBefore`. */
  #admitted(current: LedgerFile, id: string, entry: CommandEntry): LedgerFile {
    const now = this.#now(), ordered = Object.entries({...current.commands, [id]: entry}).sort(([, a], [, b]) => (a.at ?? 0) - (b.at ?? 0));
    const fresh = ordered.filter(([, kept]) => (kept.at ?? 0) > now - COMMAND_KEPT_MS);
    const kept = fresh.slice(-this.#kept), gone = ordered.filter(each => !kept.includes(each));
    const forgotten = gone.filter(([, prompt]) => prompt.type === 'prompt').map(([, prompt]) => prompt.messageAt ?? prompt.at ?? now);
    return {...current, commands: Object.fromEntries(kept),
      ...forgotten.length ? {reconcileBefore: Math.max(current.reconcileBefore ?? -Infinity, ...forgotten)} : {}};
  }

  async get(accountId: number, sessionId: string, commandId: string): Promise<CommandEntry | undefined> {
    const {backend} = await this.#store(accountId, sessionId);
    const commands = this.#valid(await backend.readAsync()).commands;
    return Object.hasOwn(commands, commandId) ? commands[commandId] : undefined;
  }

  /** Records a new command as admitted now, or answers the entry its id already has. */
  async reserve(accountId: number, sessionId: string, commandId: string, entry: Omit<CommandEntry, 'at'>): Promise<CommandEntry | undefined> {
    return this.#withStoreLock<CommandEntry | undefined>(accountId, sessionId, raw => {
      const current = this.#valid(raw), previous = Object.hasOwn(current.commands, commandId) ? current.commands[commandId] : undefined;
      if (previous) return {result: previous};
      return {result: undefined, next: this.#admitted(current, commandId, {...entry, at: this.#now()})};
    });
  }

  /** Single locked admission step: checks conflict on an existing id, validates/reserves a new id via `prepare()`,
   * and returns whether `messageAt` may have been evicted before this command arrived. */
  async admit(accountId: number, sessionId: string, commandId: string, options: {
    type: CommandEntry['type'];
    fingerprint: string;
    prepare(): Omit<CommandEntry, 'at'>;
    messageAt?(): unknown;
  }): Promise<{previous: CommandEntry | undefined; mayHaveForgotten: boolean}> {
    return this.#withStoreLock<{previous: CommandEntry | undefined; mayHaveForgotten: boolean}>(accountId, sessionId, raw => {
      const current = this.#valid(raw);
      const previous = Object.hasOwn(current.commands, commandId) ? current.commands[commandId] : undefined;
      if (previous) {
        if (previous.type !== options.type || previous.fingerprint !== options.fingerprint)
          throw new Error('Command id reused with different payload');
        return {result: {previous, mayHaveForgotten: true}};
      }
      const entry = options.prepare();
      const next = this.#admitted(current, commandId, {...entry, at: this.#now()});
      const messageAt = options.messageAt?.();
      const {reconcileBefore} = next;
      const mayHaveForgotten = reconcileBefore !== undefined && (typeof messageAt !== 'number' || messageAt <= reconcileBefore);
      return {result: {previous: undefined, mayHaveForgotten}, next};
    });
  }

  /** Whether a prompt whose message has this time may have been let go here, so the transcript is to be asked. A
   * message with no time may be any. */
  async mayHaveForgotten(accountId: number, sessionId: string, messageAt: unknown): Promise<boolean> {
    const {backend} = await this.#store(accountId, sessionId);
    const {reconcileBefore} = this.#valid(await backend.readAsync());
    return reconcileBefore !== undefined && (typeof messageAt !== 'number' || messageAt <= reconcileBefore);
  }

  /** A deleted chat's ledger goes with it. */
  async remove(accountId: number, sessionId: string): Promise<void> {
    const file = this.#file(accountId, sessionId), folder = path.dirname(file);
    this.#corruptDirs.delete(folder);
    this.#bumpFolderGen(folder);
    await this.#writeAsync(() => rmSync(file, {force: true}));
  }

  /** A pending command that was refused, so it took nothing: it goes, and its id may be sent again. */
  async abandon(accountId: number, sessionId: string, commandId: string): Promise<void> {
    await this.#withStoreLock(accountId, sessionId, raw => {
      const current = this.#valid(raw), {[commandId]: _gone, ...commands} = current.commands;
      return {result: undefined, next: {...current, commands}};
    });
  }

  async commit(accountId: number, sessionId: string, commandId: string): Promise<void> {
    await this.#withStoreLock(accountId, sessionId, raw => {
      const current = this.#valid(raw), entry = Object.hasOwn(current.commands, commandId) ? current.commands[commandId] : undefined;
      if (!entry) throw new Error('Chat command ledger lost its pending command.');
      return {result: undefined, next: {...current, commands: {...current.commands, [commandId]: {...entry, state: 'committed' as const}}}};
    });
  }
}
