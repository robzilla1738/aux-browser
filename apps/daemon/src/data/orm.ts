// The typed query layer: drizzle over node:sqlite, with Aux's table definitions. Loaded on first use
// (data/index.ts `loadOrm`), never before the daemon is ready.
import type {DatabaseSync} from 'node:sqlite';
import * as operators from 'drizzle-orm';
import {drizzle} from 'drizzle-orm/node-sqlite';
import * as ledger from './schema/ledger.ts';
import * as state from './schema/state.ts';

export {ledger, state};
/** The turn projection (6.3) and a chat's store for the engine. */
export * as turns from './turns.ts';
export * as chats from './chat-store.ts';
/** The query operators Aux's stores take as bindings (eq, and, or, inArray, sql, desc …). */
export {operators};

export const wrapState = (client: DatabaseSync) => drizzle({client, schema: state});
export const wrapLedger = (client: DatabaseSync) => drizzle({client, schema: ledger});
export type StateDb = ReturnType<typeof wrapState>;
export type LedgerDb = ReturnType<typeof wrapLedger>;
