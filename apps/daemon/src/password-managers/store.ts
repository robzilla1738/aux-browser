import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export const PROVIDERS = ['1password', 'apple-passwords', 'bitwarden', 'dashlane', 'lastpass', 'nordpass', 'proton-pass'] as const;
export type Provider = typeof PROVIDERS[number];
export const LABELS: Readonly<Record<Provider, string>> = {'1password': '1Password', 'apple-passwords': 'Apple Passwords', bitwarden: 'Bitwarden', dashlane: 'Dashlane', lastpass: 'LastPass',
  nordpass: 'NordPass', 'proton-pass': 'Proton Pass'};
export const FAILED = 'The password manager did not finish. Your saved data is safe. Try the action again.';
const KEY_PREFIX = 'aux.external-pwm.v1';

export type Code = 'EXTERNAL_UNSUPPORTED_HOST' | 'EXTERNAL_OWNER_UNAVAILABLE' | 'EXTERNAL_OWNER_CHANGED' | 'EXTERNAL_OWNER_MISMATCH' | 'EXTERNAL_OPERATION_CANCELLED' | 'EXTERNAL_NOT_CONNECTED'
  | 'EXTERNAL_SAVE_REFUSED' | 'EXTERNAL_READ_FAILED' | 'EXTERNAL_PASSWORD_MISSING' | 'EXTERNAL_INVALID_KEY' | 'EXTERNAL_DELETE_FAILED'
  | 'EXTERNAL_SOURCE_UNAVAILABLE' | 'EXTERNAL_CONNECTION_CHANGED';
export class ExternalError extends Error {
  readonly code: Code;
  constructor(code: Code, message: string = code) {
    super(message);
    this.code = code;
  }
}

export interface Connection {connectionId: string; provider: Provider}
interface Entry {provider: Provider; activeKey?: string; keys: string[]; deleted: boolean; source?: unknown; sourceStatus?: string}
interface State {version: 1; owner: string; preferencesImported: boolean; entries: Record<string, Entry>; disconnected: Provider[]}

/** What the store reads of the account and writes through. */
export interface StoreHost {
  controlHome: string;
  platform: string;
  /** The owner's parts, or undefined when the account is gone. */
  account(accountId: number): {analyticsId: string; mode: 'local' | 'cloud'; userId?: string | undefined; authStatus: string; hasSession: boolean; suspended: boolean} | undefined;
  /** The account's connections (its `externalPasswordManagers` setting), and changing them. */
  connections(accountId: number): Connection[];
  setConnections(accountId: number, change: (current: Connection[]) => Connection[]): Promise<unknown>;
  /** The home Space's USER.md. */
  userBriefing(accountId: number): string;
  /** A file write through the write boundary. */
  write<R>(work: () => R): R;
}

const atomicWrite = (file: string, text: string) => {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, {mode: 0o600});
  renameSync(temporary, file);
};

export function createExternalPasswordManagers(host: StoreHost) {
  const queues = new Map<string, {tail: Promise<unknown>; next: number; cancelledBelow: number}>();

  /** The owner (3.2): who the store belongs to, checked again at each step. */
  function ownerOf(accountId: number): {owner: string; analyticsId: string} {
    if (host.platform !== 'darwin' && host.platform !== 'win32') throw new ExternalError('EXTERNAL_UNSUPPORTED_HOST');
    const account = host.account(accountId);
    if (!account || account.suspended || account.authStatus !== 'active' || (account.mode === 'cloud' && (!account.userId || !account.hasSession))) throw new ExternalError('EXTERNAL_OWNER_UNAVAILABLE');
    return {owner: `${account.analyticsId}:${account.mode}:${account.mode === 'cloud' ? account.userId : 'local'}`, analyticsId: account.analyticsId};
  }
  const fileOf = (owner: string, analyticsId: string) => path.join(host.controlHome, 'external-password-managers', `${analyticsId}.${createHash('sha256').update(owner).digest('hex').slice(0, 16)}.json`);
  function read(owner: string, analyticsId: string): State {
    const file = fileOf(owner, analyticsId);
    if (!existsSync(file)) return {version: 1, owner, preferencesImported: false, entries: {}, disconnected: []};
    const state = JSON.parse(readFileSync(file, 'utf8')) as State;
    if (state.owner !== owner) throw new ExternalError('EXTERNAL_OWNER_MISMATCH');
    return {...state, entries: state.entries ?? {}, disconnected: state.disconnected ?? []};
  }
  function write(owner: string, analyticsId: string, state: State) {
    const file = fileOf(owner, analyticsId);
    host.write(() => {
      mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      atomicWrite(file, `${JSON.stringify(state, null, 2)}\n`);
    });
  }

  /** One operation on the account's store, after those before it; `cancelling` fails every one queued before it. */
  function run<T>(accountId: number, work: (step: () => {owner: string; analyticsId: string}) => T | Promise<T>, {cancelling = false} = {}): Promise<T> {
    const start = ownerOf(accountId), key = start.owner;
    let queue = queues.get(key);
    if (!queue) queues.set(key, queue = {tail: Promise.resolve(), next: 0, cancelledBelow: 0});
    const ticket = queue.next++, current = queue;
    if (cancelling) current.cancelledBelow = ticket;
    // Each step: not cancelled, and the owner as it was.
    const step = () => {
      if (ticket < current.cancelledBelow) throw new ExternalError('EXTERNAL_OPERATION_CANCELLED');
      const now = ownerOf(accountId);
      if (now.owner !== start.owner) throw new ExternalError('EXTERNAL_OWNER_CHANGED');
      return now;
    };
    const result = current.tail.then(() => work(step));
    current.tail = result.catch(() => undefined);
    return result;
  }

  const connected = (accountId: number, provider: Provider) => host.connections(accountId).find(connection => connection.provider === provider);
  const keyPrefix = (connectionId: string) => `${KEY_PREFIX}.${connectionId}.`;

  function deleteSteps(accountId: number, step: () => {owner: string; analyticsId: string}, provider: Provider) {
    const connection = connected(accountId, provider);
    if (!connection) return false;
    const {owner, analyticsId} = step(), state = read(owner, analyticsId), entry = state.entries[connection.connectionId];
    if (entry) {
      entry.deleted = true;
      write(owner, analyticsId, state);
      for (const name of [...entry.keys]) {
        if (!name.startsWith(keyPrefix(connection.connectionId))) throw new ExternalError('EXTERNAL_INVALID_KEY');
        step();
        entry.keys = entry.keys.filter(key => key !== name);
        write(owner, analyticsId, state);
      }
      delete entry.activeKey;
      write(owner, analyticsId, state);
    }
    return true;
  }

  /** The note in the home Space's USER.md (3.6): the connected managers, or none. Ambiguous markers leave it alone. */
  function updateNote(accountId: number) {
    try {
      const file = host.userBriefing(accountId), labels = host.connections(accountId).map(connection => LABELS[connection.provider]);
      const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
      const next = withPreferenceNote(current, labels);
      if (next !== undefined && next !== current) host.write(() => {
        mkdirSync(path.dirname(file), {recursive: true});
        atomicWrite(file, next);
      });
    } catch {
      // The note is best effort; the procedure still succeeds.
    }
  }

  return {
    async list(accountId: number) {
      return run(accountId, step => {
        const {owner, analyticsId} = step(), state = read(owner, analyticsId);
        return host.connections(accountId).map(connection => {
          const entry = state.entries[connection.connectionId];
          // No unlock password is ever stored, so an active key never reads.
          const storageError = !!entry && ((!!entry.activeKey) || (entry.deleted && entry.keys.length > 0));
          return {connectionId: connection.connectionId, provider: connection.provider, hasUnlockPassword: false, storageError, ...entry?.sourceStatus ? {sourceStatus: entry.sourceStatus} : {}};
        });
      });
    },
    /** Connecting with an unlock password asks for a save too: the whole request is refused, and nothing is connected. */
    async connect(accountId: number, provider: Provider, password?: string) {
      if (password !== undefined) throw new ExternalError('EXTERNAL_SAVE_REFUSED');
      return run(accountId, async step => {
        const {owner, analyticsId} = step(), state = read(owner, analyticsId);
        if (!connected(accountId, provider)) {
          // A new connection reuses a local entry's id for the provider that is not deleted.
          const reused = Object.entries(state.entries).find(([, entry]) => entry.provider === provider && !entry.deleted)?.[0];
          await host.setConnections(accountId, current => [...current, {connectionId: reused ?? randomUUID(), provider}]);
        }
        if (state.disconnected.includes(provider)) write(owner, analyticsId, {...state, disconnected: state.disconnected.filter(item => item !== provider)});
        updateNote(accountId);
        return {success: true as const};
      });
    },
    /** Refused, whatever is asked: Aux keeps no manager's unlock password. */
    async save(_accountId: number, _provider: Provider, _password: string): Promise<never> {
      throw new ExternalError('EXTERNAL_SAVE_REFUSED');
    },
    async reveal(accountId: number, provider: Provider): Promise<{password: string}> {
      return run(accountId, step => {
        const connection = connected(accountId, provider);
        if (!connection) throw new ExternalError('EXTERNAL_NOT_CONNECTED');
        const {owner, analyticsId} = step();
        if (!read(owner, analyticsId).entries[connection.connectionId]?.activeKey) throw new ExternalError('EXTERNAL_PASSWORD_MISSING');
        // No save ever set an active key; one in the file names nothing that can be read.
        throw new ExternalError('EXTERNAL_READ_FAILED');
      });
    },
    async deletePassword(accountId: number, provider: Provider) {
      return run(accountId, step => (deleteSteps(accountId, step, provider), {success: true as const}), {cancelling: true});
    },
    async disconnect(accountId: number, provider: Provider) {
      return run(accountId, async step => {
        const connection = connected(accountId, provider);
        if (!connection) return {success: true as const};
        deleteSteps(accountId, step, provider);
        const {owner, analyticsId} = step(), state = read(owner, analyticsId);
        if (!state.disconnected.includes(provider)) write(owner, analyticsId, {...state, disconnected: [...state.disconnected, provider]});
        await host.setConnections(accountId, current => current.filter(item => item.connectionId !== connection.connectionId));
        updateNote(accountId);
        return {success: true as const};
      }, {cancelling: true});
    },
    /** Once per owner. Aux has no vault (decision 7), so an older home's choices come only from the registry file. */
    async importPreferences(accountId: number) {
      return run(accountId, step => {
        const {owner, analyticsId} = step(), state = read(owner, analyticsId);
        if (!state.preferencesImported) {
          write(owner, analyticsId, {...state, preferencesImported: true});
          updateNote(accountId);
        }
        return [] as {pwmAccountId: string; providers: Provider[]}[];
      });
    },
    async migrationPlan(accountId: number) {
      return run(accountId, step => (step(), {candidates: [] as unknown[], pendingAccounts: [] as unknown[]}));
    },
    async importPassword(accountId: number, connection: Connection) {
      return run(accountId, step => {
        step();
        const current = connected(accountId, connection.provider);
        if (current && current.connectionId !== connection.connectionId) throw new ExternalError('EXTERNAL_CONNECTION_CHANGED');
        // No old vault to read from (decision 7).
        throw new ExternalError('EXTERNAL_SOURCE_UNAVAILABLE');
      });
    },
  };
}

const START = '<!-- aux:password-manager-preference:v2:start -->', END = '<!-- aux:password-manager-preference:v2:end -->';
const listed = (labels: string[]) => labels.length < 3 ? labels.join(' and ') : `${labels.slice(0, -1).join(', ')}, and ${labels.at(-1)}`;
/** USER.md with the password-manager note in place (or removed with none connected); undefined when the markers are ambiguous. */
export function withPreferenceNote(current: string, labels: string[]): string | undefined {
  const starts = current.split(START).length - 1, ends = current.split(END).length - 1, at = current.indexOf(START), endAt = current.indexOf(END);
  if (starts > 1 || ends > 1 || starts !== ends || (starts === 1 && endAt < at)) return undefined;
  const block = labels.length ? [START, '## Password managers', '', `The user keeps their sign-ins in ${listed(labels)}.`,
    'When a login needs one of them, use that manager\'s own browser interface, or its skill when there is one.', END].join('\n') : '';
  if (starts === 1) {
    const before = current.slice(0, at).replace(/\n+$/, ''), after = current.slice(endAt + END.length).replace(/^\n+/, '');
    return [before, block, after].filter(Boolean).join('\n\n').replace(/\n+$/, '') + (current.endsWith('\n') ? '\n' : '');
  }
  if (!block) return current;
  return `${current.replace(/\n+$/, '')}\n\n${block}\n`;
}
