import type {Daemon} from '../daemon.ts';

/** Each daemon's open REPL sessions, by their chat's id (a REPL session is an ephemeral chat of its own). */
export const openRepls = new WeakMap<Daemon, Map<string, {accountId: number}>>();
export const hasLiveRepl = (daemon: Daemon, accountId: number, chatId: string) => openRepls.get(daemon)?.get(chatId)?.accountId === accountId;
