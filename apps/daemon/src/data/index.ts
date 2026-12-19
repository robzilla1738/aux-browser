import {mkdirSync, statSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {lazy} from '../lazy.ts';
import type {Logger} from '../log.ts';
import {nativeBinding, nativeHostFunction, nativeRegistryLock, nativeRegistryPublication, type RegistryLock, type RegistryPublication} from '../native.ts';
import {nativeSecureStore} from '../secure-store.ts';
import {createAccountRegistry, PLAIN_SESSIONS, sessionCustody, type AccountRegistry, type SessionCustody} from './accounts.ts';
import {migrateStateDatabase} from './migrate.ts';
import type {LedgerDb, StateDb} from './orm.ts';
import {createPaths, type Homes, type Paths} from './paths.ts';
import {connect, openLedgerDatabase, openStateDatabase, prepareStateDatabase} from './sqlite.ts';

export interface DataLayer {
  paths: Paths;
  accounts: AccountRegistry;
  /** Brings the account's state.db to this build's version on a connection of its own; returns the version found. */
  migrate(accountId: number): number;
  /** The account's state.db connection, opened on first use and kept. If the file was replaced under it, a new one is opened. */
  stateSqlite(accountId: number): DatabaseSync;
  ledgerSqlite(accountId: number): DatabaseSync;
  /** Loads the typed query layer. After it resolves, `stateDb` and `ledgerDb` answer at once. */
  loadOrm(): Promise<typeof import('./orm.ts')>;
  /** The account's state.db as a typed database; `$client` is the same connection `stateSqlite` returns. */
  stateDb(accountId: number): StateDb;
  ledgerDb(accountId: number): LedgerDb;
  /** Substitutes an account's state.db connection (tests); `null` forgets it. */
  use(accountId: number, database: DatabaseSync | null): void;
  /** Closes and forgets one account's connections, or every connection for good. */
  close(accountId?: number): void;
  /** Lets go of one account's ledger (Context Awareness stopping for a removed account), its state.db left open. */
  closeLedger(accountId: number): void;
  /** Loads the Drive bookkeeping code with the API bindings. Opens no databases. */
  loadDriveState(): Promise<void>;
  driveState(accountId: number): import('../sync/agent-files.ts').DriveState;
}

const CHECK_EVERY_MS = 1000;
const inode = (file: string) => {
  try {
    return statSync(file).ino;
  } catch {
    return undefined;
  }
};

export interface DataLayerOptions {
  logger?: Logger;
  /** The native host's registry lock by default (none outside Aux); a test passes its own to check the order. */
  registryLock?: RegistryLock | undefined;
  /** The native host's account publication by default (ordinary native mode only); a test passes its own. */
  registryPublication?: RegistryPublication | undefined;
  /** The native Keychain's custody of account sessions by default (`PLAIN_SESSIONS` outside Aux); a test passes its own. */
  sessionCustody?: SessionCustody | typeof PLAIN_SESSIONS | undefined;
  /** How a database file is opened, migrations included: `connect` by default, the write boundary's
   * (`auxBrokerBoundary().database(() => new DatabaseSync(file))`) in the integrated daemon. */
  openDatabase?: (file: string) => DatabaseSync;
  /** Admits each JSON store's replace (the write boundary's `sync`). */
  write?: <R>(work: () => R) => R;
  /** Admits each JSON store's async replace (the write boundary's `awaited`). */
  writeAsync?: <R>(work: () => R | Promise<R>) => Promise<R>;
  /** The write boundary's `noteUntracked`, for a JSON store's lock that could not be let go. */
  noteUntracked?: () => void;
  /** Refuses an account that does not exist; this layer's own registry by default. The integration passes the
   * supplied registry's check while that registry is still the one accounts are written to. */
  requireAccount?: (accountId: number) => void;
}

/** The native Keychain's custody of account sessions (`aux.session.v1_<a>`), or `PLAIN_SESSIONS` outside Aux (no native
 * host), where the registry file holds them. */
export function nativeSessionCustody(): SessionCustody | typeof PLAIN_SESSIONS {
  const binding = nativeBinding();
  return binding ? sessionCustody(nativeSecureStore((command, json) => nativeHostFunction<(command: string, json: string) => string>(binding, 'run')(command, json))) : PLAIN_SESSIONS;
}

function retire(database: DatabaseSync) {
  for (const statement of ['PRAGMA optimize', 'PRAGMA wal_checkpoint(TRUNCATE)']) {
    try {
      database.exec(statement);
    } catch {
      // The next one still runs, and the connection still closes.
    }
  }
  try {
    database.close();
  } catch {
    // Already closed.
  }
}

export function createDataLayer(homes: Homes, {logger, registryLock = nativeRegistryLock(), registryPublication = nativeRegistryPublication(), sessionCustody: custody = nativeSessionCustody(), openDatabase, requireAccount, write, writeAsync, noteUntracked}: DataLayerOptions = {}): DataLayer {
  const paths = createPaths(homes), accounts = createAccountRegistry(paths, {onEvent: (message, fields) => logger?.warn(message, fields), registryLock, custody, ...write ? {write} : {}, ...writeAsync ? {writeAsync} : {}, ...noteUntracked ? {noteUntracked} : {},
    ...registryPublication ? {publish: registryPublication} : {}});
  const checkAccount = requireAccount ?? ((accountId: number) => void accounts.requireAccount(accountId));
  const state = new Map<number, {database: DatabaseSync; inode: number | undefined; checkedAt: number; substituted?: boolean}>(), ledger = new Map<number, DatabaseSync>();
  const typedState = new Map<number, {client: DatabaseSync; database: StateDb}>(), typedLedger = new Map<number, LedgerDb>();
  const migrated = new Set<number>();
  let orm: typeof import('./orm.ts') | undefined, closed = false;
  const loadOrm = lazy('orm', () => import('./orm.ts'));
  const admitSync = <R>(work: () => R): R => write ? write(work) : work();

  const migrate = (accountId: number) => {
    if (closed) throw Error('The data layer is closed');
    checkAccount(accountId);
    const file = paths.stateDb(accountId);
    let entry = state.get(accountId), owns = false;
    if (!entry) {
      admitSync(() => mkdirSync(path.dirname(file), {recursive: true, mode: 0o700}));
      const database = (openDatabase ?? connect)(file);
      entry = {database, inode: undefined, checkedAt: Date.now()};
      owns = true;
    }
    try {
      const found = migrateStateDatabase({file, accountRoot: paths.accountRoot(accountId), memoryHistoryFile: path.join(paths.accountRoot(accountId), 'memory-private', '.history.jsonl'),
        log: (message, fields) => fields.error ? logger?.error(message, fields) : logger?.info(message, fields), database: entry.database, ...write ? {write} : {}});
      prepareStateDatabase(file, entry.database);
      if (!entry.substituted) entry.inode = inode(file);
      entry.checkedAt = Date.now();
      if (owns) state.set(accountId, entry);
      migrated.add(accountId);
      return found;
    } catch (error) {
      if (owns) try { entry.database.close(); } catch { /* already closed */ }
      throw error;
    }
  };
  const openState = (accountId: number) => {
    if (closed) throw Error('The data layer is closed');
    if (!migrated.has(accountId)) migrate(accountId);
    else checkAccount(accountId);
    const kept = state.get(accountId);
    if (kept) return kept;
    const file = paths.stateDb(accountId), entry = {database: openStateDatabase(file, openDatabase), inode: inode(file), checkedAt: Date.now()};
    state.set(accountId, entry);
    return entry;
  };
  const stateSqlite = (accountId: number) => {
    let entry = state.get(accountId);
    if (!entry) return openState(accountId).database;
    // A restore or a test may replace the file under a running daemon: at most once a second, compare the inode.
    if (!entry.substituted && entry.inode !== undefined && Date.now() - entry.checkedAt >= CHECK_EVERY_MS) {
      entry.checkedAt = Date.now();
      if (inode(paths.stateDb(accountId)) !== entry.inode) {
        logger?.alert('state.db was replaced under the daemon; reopening it', {accountId});
        try {
          entry.database.close();
        } catch {
          // Already closed.
        }
        state.delete(accountId);
        migrated.delete(accountId);
        entry = openState(accountId);
      }
    }
    return entry.database;
  };
  const ledgerSqlite = (accountId: number) => {
    let database = ledger.get(accountId);
    if (!database) {
      if (closed) throw Error('The data layer is closed');
      checkAccount(accountId);
      ledger.set(accountId, database = openLedgerDatabase(paths.ledgerDb(accountId), openDatabase));
    }
    return database;
  };
  const typed = () => {
    if (!orm) throw Error('The query layer is not loaded: await data.loadOrm() first');
    return orm;
  };

  const drives = new Map<number, {database: DatabaseSync; state: import('../sync/agent-files.ts').DriveState}>();
  let driveModule: typeof import('./drive-state.ts') | undefined;
  const loadDriveState = lazy('drive-state', async () => { driveModule = await import('./drive-state.ts'); });
  return {
    paths, accounts, migrate, stateSqlite, ledgerSqlite, loadDriveState,
    driveState(accountId) {
      let found = drives.get(accountId);
      if (!found) {
        if (closed) throw Error('The data layer is closed');
        checkAccount(accountId);
        if (!driveModule) throw Error('Drive bookkeeping is not loaded: await data.loadDriveState() first');
        const database = driveModule.openDriveDb(paths.driveDb(accountId), openDatabase ?? connect, write);
        drives.set(accountId, found = {database, state: driveModule.driveState(database)});
      }
      return found.state;
    },
    loadOrm: async () => orm ??= await loadOrm(),
    stateDb(accountId) {
      const client = stateSqlite(accountId);
      let wrapped = typedState.get(accountId);
      if (wrapped?.client !== client) typedState.set(accountId, wrapped = {client, database: typed().wrapState(client)});
      return wrapped.database;
    },
    ledgerDb(accountId) {
      let database = typedLedger.get(accountId);
      if (!database) typedLedger.set(accountId, database = typed().wrapLedger(ledgerSqlite(accountId)));
      return database;
    },
    use(accountId, database) {
      state.delete(accountId);
      typedState.delete(accountId);
      if (database) state.set(accountId, {database, inode: undefined, checkedAt: 0, substituted: true});
    },
    closeLedger(accountId) {
      const database = ledger.get(accountId);
      if (database) retire(database);
      ledger.delete(accountId);
      typedLedger.delete(accountId);
    },
    close(accountId) {
      if (accountId === undefined) closed = true;
      for (const [id, entry] of state) {
        if (accountId !== undefined && id !== accountId) continue;
        // A connection given by `use` is its owner's to tidy.
        if (entry.substituted) {
          try {
            entry.database.close();
          } catch {
            // Already closed.
          }
        } else retire(entry.database);
        state.delete(id);
        typedState.delete(id);
      }
      for (const [id, database] of ledger) {
        if (accountId !== undefined && id !== accountId) continue;
        retire(database);
        ledger.delete(id);
        typedLedger.delete(id);
      }
      for (const [id, {database}] of drives) {
        if (accountId !== undefined && id !== accountId) continue;
        retire(database);
        drives.delete(id);
      }
    },
  };
}
