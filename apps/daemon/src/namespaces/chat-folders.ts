// Each account's coding chats' own folders (data/chat-folders.ts) on this daemon's chat store and launcher: one per daemon,
// for the agent server (a CLI's turn), the sessions namespace (the chat's header, its archive and delete) and start.
// The folders are under one root for every account on this Mac, so whether a chat or a Project holds one is asked of
// every account whose state file is there (never opening one that isn't: opening one creates it).
import {existsSync} from 'node:fs';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {createChatFolders, type ChatFolders, type FolderChat} from '../data/chat-folders.ts';
import {textContent} from '../data/session-helpers.ts';
import {DEFAULT_TITLES} from '../engine/session.ts';
import {capture} from '../launch.ts';
import {chats} from './chat-stores.ts';

const made = new WeakMap<Daemon, ChatFolders>();
/** `%`, `_` and the escape itself, literal in a LIKE pattern. */
const literal = (text: string) => text.replace(/[\\%_]/g, '\\$&');
/** Whether `held` is `folder` or inside it: what moving `folder` to the Trash would take with it. */
const within = (folder: string, held: string) => (relative => !relative.startsWith('..') && !path.isAbsolute(relative))(path.relative(folder, held));

export function chatFolders(daemon: Daemon, bindings: Bindings): ChatFolders {
  let folders = made.get(daemon);
  if (folders) return folders;
  const store = chats(daemon, bindings), {paths, accounts} = daemon.data;
  /** Each account's state database that is there. */
  const databases = () => accounts.allAccountIds().filter(accountId => existsSync(paths.stateDb(accountId))).map(accountId => bindings.stateDb(accountId).$client);
  folders = createChatFolders(daemon.config.chatFolders, {
    taskRoot: paths.accountTaskRoot,
    chat: (accountId, chatId) => store.get(accountId, chatId) as unknown as FolderChat | undefined,
    update: (accountId, chatId, fields) => void store.update(accountId, chatId, fields as unknown as Record<string, unknown>),
    // The chat's own sub-agents work in its folder and go with it (the store's remove), so they hold nothing.
    usedByAnother: (chatId, folder) => databases().some(database => !!database
      .prepare(`WITH RECURSIVE own(id) AS (SELECT ? UNION SELECT sessions.id FROM sessions JOIN own ON sessions.parent_id = own.id)
        SELECT 1 FROM sessions WHERE id NOT IN own AND (cwd = ? OR cwd LIKE ? ESCAPE '\\') LIMIT 1`).get(chatId, folder, `${literal(folder)}/%`)),
    // A Project's folder or one of its additional folders, at `folder` or inside it, is the Project's to keep. (A Project
    // on a folder above, such as the home folder, holds every chat folder below it and is not asked: it would keep all.)
    usedByProject: folder => databases().some(database => (database.prepare('SELECT workspace_path AS workspace, additional_folders AS more FROM projects').all() as {workspace: string; more: string | null}[])
      .some(({workspace, more}) => [workspace, ...(JSON.parse(more || '[]') as string[])].some(held => within(folder, path.resolve(held))))),
    firstWords: async (accountId, chatId) => textContent((await store.listAllMessageRows(accountId, chatId)).find(row => row.msg.role === 'user')?.msg ?? {}),
    defaultTitles: DEFAULT_TITLES,
    // macOS's own `trash` (15 and later), which Finder's Put Back understands; through the daemon's launcher.
    trash: async folder => {
      const result = await capture(daemon, '/usr/bin/trash', [folder], {timeoutMs: 30_000});
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.error?.message || 'The folder could not be moved to the Trash.');
    },
    write: work => daemon.boundary.sync(work),
  });
  made.set(daemon, folders);
  return folders;
}
