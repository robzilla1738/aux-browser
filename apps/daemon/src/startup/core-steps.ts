import {existsSync, lstatSync, mkdirSync, writeFileSync} from 'node:fs';
import {privateFolder} from '../data/private-folder.ts';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {accountBootstrap} from './accounts.ts';
import {syncAccountBuiltinSkills} from '../skills/builtin-copy.ts';
import {seedAccountFiles} from '../agent/seeds.ts';

export const STARTER_MEMORY_PAGES = ['MEMORY.md', 'TAXONOMY.md', 'USER.md'] as const;

/** A folder made if missing; one that is a link, or not a folder, fails the account's start-up (the folder rule). */
function realFolder(folder: string, write: <R>(work: () => R) => R) {
  write(() => mkdirSync(folder, {recursive: true}));
  const found = lstatSync(folder);
  if (found.isSymbolicLink() || !found.isDirectory()) throw new Error(`${folder} must be a folder of its own, not a link`);
}

export function registerCoreAccountSteps(daemon: Daemon, {bindings, builtinSkills}: {bindings(): Promise<Bindings>; builtinSkills?: string | undefined}) {
  const boot = accountBootstrap(daemon), {paths} = daemon.data;

  boot.step('folders', async ({id}) => {
    const control = paths.accountRoot(id), task = paths.accountTaskRoot(id);
    const write = <R>(work: () => R) => daemon.boundary.sync(work);
    for (const folder of [daemon.config.controlHome, daemon.config.taskHome, path.dirname(control), control, path.dirname(task), task, path.join(task, 'memory')]) privateFolder(folder, write);
    for (const folder of ['skills', 'memory/episodic', 'memory/routines'].map(name => path.join(task, name))) realFolder(folder, write);
    const missing = STARTER_MEMORY_PAGES.filter(page => !existsSync(path.join(task, 'memory', page)));
    if (missing.length) {
      const {STARTER_PAGE_TEXTS} = await import('../memory/starter-pages.ts');
      for (const page of missing) daemon.boundary.sync(() => writeFileSync(path.join(task, 'memory', page), STARTER_PAGE_TEXTS[page]!, {flag: 'wx'}));
    }
    // The account's other seeded files (the prompt thread's src/agent/seeds.ts), each only if missing.
    seedAccountFiles({controlRoot: control, taskRoot: task, boundary: daemon.boundary});
    // An account added after ready is initialized here. The initial accounts get their device before run recovery ends.
    if (daemon.ready) await (await import('./routine-device.ts')).ensureRoutineDeviceAsync((await bindings()).settings(id));
  });

  // 7. Suspended chats: one with no suspension data goes back to idle; an ask-first card (a tool call id containing
  // `_confirm_`) died with its run, so it is cleared and the chat interrupted. Any other open request is left for its page
  // (an answered one, and a sub-agent's approval, are the engine's when it resumes).
  boot.step('recover', ({id}) => {
    // The migration already opened the account's connection, so start-up needs neither the query layer nor a second database open.
    recover(daemon.data.stateSqlite(id));
  });
  const recover = (client: {prepare(sql: string): {all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown}}) => {
    const suspended = client.prepare("SELECT id, suspension FROM sessions WHERE status = 'suspended'").all() as {id: string; suspension: string | null}[];
    for (const {id: chatId, suspension} of suspended) {
      let request: {toolCallId?: string} | null = null;
      try {
        request = suspension ? JSON.parse(suspension) as {toolCallId?: string} : null;
      } catch {}
      if (!request) client.prepare("UPDATE sessions SET status = 'idle', suspension = NULL WHERE id = ?").run(chatId);
      else if (request.toolCallId?.includes('_confirm_')) client.prepare("UPDATE sessions SET status = 'interrupted', suspension = NULL WHERE id = ?").run(chatId);
    }
  };

  if (builtinSkills) boot.step('builtinSkills', ({id}) => void syncAccountBuiltinSkills(paths.accountTaskRoot(id), builtinSkills,
    {write: work => daemon.boundary.sync(work), log: message => daemon.logger.info(message, {accountId: id})}));

  // Load the conversion only for homes with retained rows. Failed rows retry on later starts, including version 20.
  boot.step('routineConversion', async ({id}) => {
    const database = daemon.data.stateSqlite(id);
    if (!database.prepare('SELECT 1 FROM routines_v1 LIMIT 1').get()) return;
    const {convertLegacyRoutines} = await import('./routine-conversion.ts');
    await convertLegacyRoutines(daemon, await bindings(), id);
  });

  let backfill: ReturnType<typeof import('./memory-backfill.ts').createMemoryBackfill> | undefined;
  const made = async () => backfill ??= (await import('./memory-backfill.ts')).createMemoryBackfill(daemon);
  boot.step('memoryBackfill', ({id}) => daemon.background('memory history backfill', async () => {
    const history = path.join(paths.accountRoot(id), 'memory-private', '.history.jsonl');
    if (!existsSync(history)) {
      const row = daemon.data.stateSqlite(id).prepare('SELECT backfill_offset AS backward FROM memory_history_projection_state WHERE id = 1').get() as {backward?: number} | undefined;
      if (row && row.backward === 0) return;
    }
    (await made()).start(id);
  }));
  boot.onForget('memory history backfill', accountId => backfill?.stop(accountId));
  daemon.boundary.registerProducerStop(() => backfill?.stop());

  // 3. The current user, in the background, only for an account with a session.
  boot.step('currentUser', async ({id}) => {
    if (!daemon.data.accounts.getSession(id)) return;
    const {cloudAccount} = await import('../auth/cloud.ts');
    await cloudAccount(daemon, await bindings()).fetchCurrentUser(id);
  });
}
