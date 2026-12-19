import {lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync} from 'node:fs';
import path from 'node:path';
import {mergePermissionConfig, type PermissionConfig} from '../engine/permissions.ts';

/** A folder name is at most this long; a longer title is cut at a word. */
export const NAME_LIMIT = 48;
/** How many names `freeFolder` tries before it gives up (`-2` … `-999`). */
export const NAME_TRIES = 999;
/** What may be left in a folder that still counts as empty. */
const LITTER = new Set(['.DS_Store']);

/** A title or first words as a folder name: lowercase ASCII words joined by hyphens, at most NAME_LIMIT long; '' when
 * nothing is left (a title in another script). */
export function folderSlug(text: string): string {
  const words = text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  let slug = '';
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > NAME_LIMIT) break;
    slug = next;
  }
  return slug || (words[0] ?? '').slice(0, NAME_LIMIT);
}

/** Whatever is at `target`, a link included, without following it; undefined when nothing is. */
const entryAt = (target: string) => lstatSync(target, {throwIfNoEntry: false});
/** A real folder at `target`: not a link, whatever it points at. */
const isFolder = (target: string) => entryAt(target)?.isDirectory() === true;

/** The first of `<root>/<name>`, `<name>-2`, … `<name>-999` that holds nothing on disk (a dangling link counts as
 * something) and no chat names (`named`). Throws when every one is taken. */
export function freeFolder(root: string, name: string, named: (folder: string) => boolean): string {
  for (let index = 1; index <= NAME_TRIES; index++) {
    const folder = path.join(root, index === 1 ? name : `${name}-${index}`);
    if (!entryAt(folder) && !named(folder)) return folder;
  }
  throw new Error(`No free folder name for ${name} in ${root}.`);
}

/** Whether a real folder holds nothing but Finder's litter. A link, a missing or unreadable one is not empty: nothing is
 * removed. */
export function isEmptyFolder(folder: string): boolean {
  if (!isFolder(folder)) return false;
  try {
    return readdirSync(folder).every(name => LITTER.has(name));
  } catch {
    return false;
  }
}

const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/** The chat's permission once `folder` is its working folder: exactly that folder readable and writable, added to the
 * chat's own, whose single values win. Nothing of an access mode is written into it, so plan mode's Read only stays the
 * mode's and never becomes the chat's. */
export const withFolder = (permission: PermissionConfig | null | undefined, folder: string): PermissionConfig =>
  mergePermissionConfig({files: {readableRoots: [folder], writableRoots: [folder]}}, permission ?? {});

export interface FolderChat {
  id: string;
  title?: unknown;
  cwd?: string | null;
  projectId?: string | null;
  parentId?: string | null;
  incognito?: boolean;
  ephemeral?: boolean;
  permission?: PermissionConfig | null;
  toolState?: Record<string, unknown> | null;
}
export interface ChatFolderHost {
  /** The account's task root: where a chat with no folder of its own works (Aux's own, which no CLI may reach). */
  taskRoot(accountId: number): string;
  chat(accountId: number, chatId: string): FolderChat | undefined;
  /** Writes the chat's working folder and permission and tells its listeners. */
  update(accountId: number, chatId: string, fields: {cwd: string; permission: PermissionConfig; toolState: Record<string, unknown>}): void;
  /** Whether a chat other than `chatId` and its sub-agents (of any account) works in `folder` or under it. */
  usedByAnother(chatId: string, folder: string): boolean;
  /** Whether a Project (of any account) works in `folder` or under it. */
  usedByProject(folder: string): boolean;
  /** The chat's first words, when its title is still the default one. */
  firstWords(accountId: number, chatId: string): Promise<string>;
  /** Titles a new chat has before it is given its own. */
  defaultTitles: ReadonlySet<string>;
  /** Moves a folder to the Trash; rejects when it could not. */
  trash(folder: string): Promise<void>;
  /** The write boundary's `sync`. */
  write?<R>(work: () => R): R;
}

export function createChatFolders(root: string, host: ChatFolderHost) {
  const write = host.write ?? (<R>(work: () => R) => work());
  /** Whether `folder` is a place Aux makes chat folders: inside the root by name, and, when something is there, a real
   * folder whose real path is inside the root's (a link never leads out of it). */
  const owns = (folder: string | null | undefined): folder is string => {
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || !inside(root, path.resolve(folder))) return false;
    const entry = entryAt(folder);
    if (!entry) return true;
    if (!entry.isDirectory()) return false;
    try {
      return inside(realpathSync(root), realpathSync(folder));
    } catch {
      return false;
    }
  };
  /** Whether anything other than this chat holds the folder: another chat or a Project. */
  const held = (chatId: string, folder: string) => host.usedByAnother(chatId, folder) || host.usedByProject(folder);
  /** A chat that gets a folder of its own: in no Project, not a sub-agent or side chat (they work in their chat's), not
   * incognito or temporary (they leave nothing), and with no folder yet: Aux's own task folders, or its own folder gone
   * (or something not a folder, a link, put where it was). */
  const needsOne = (accountId: number, chat: FolderChat) => {
    if (chat.projectId || chat.parentId || chat.incognito || chat.ephemeral) return false;
    const cwd = chat.cwd ? path.resolve(chat.cwd) : '', taskRoot = host.taskRoot(accountId);
    return !cwd || cwd === taskRoot || inside(taskRoot, cwd) || (inside(root, cwd) && !owns(cwd)) || (owns(cwd) && !entryAt(cwd));
  };
  const nameOf = async (accountId: number, chat: FolderChat) => {
    const title = typeof chat.title === 'string' && !host.defaultTitles.has(chat.title) ? chat.title : '';
    return folderSlug(title) || folderSlug(title ? '' : await host.firstWords(accountId, chat.id).catch(() => '')) || `chat-${chat.id.slice(0, 8).toLowerCase()}`;
  };
  /** The chat's own folder while it has one and no Project: where it is, whether it is still there, and whether anything
   * else holds it (another chat, a fork that kept it, or a Project), so that deleting this chat never takes it. */
  const of = (chat: FolderChat): {path: string; exists: boolean; shared: boolean} | null => {
    if (chat.projectId || !owns(chat.cwd)) return null;
    const folder = path.resolve(chat.cwd);
    return {path: folder, exists: isFolder(folder), shared: held(chat.id, folder)};
  };
  /** Removes a folder when it is Aux's, empty and held by nothing; true when it went. */
  const removeEmpty = (folder: string, chatId: string) => {
    if (!owns(folder) || !isEmptyFolder(folder) || held(chatId, folder)) return false;
    write(() => {
      for (const name of LITTER) rmSync(path.join(folder, name), {force: true});
      rmdirSync(folder);
    });
    return true;
  };
  return {
    root,
    owns,
    of,
    /** Before a CLI's turn: the chat's folder, made when it has none (`needsOne`), and the chat moved into it. Undefined
     * when the chat keeps the folder it has. Its own folder gone missing is made again where it was. */
    async prepare(accountId: number, chatId: string): Promise<string | undefined> {
      const chat = host.chat(accountId, chatId);
      if (!chat || !needsOne(accountId, chat)) return undefined;
      // Its own folder that went missing is made again where it was; one with anything else there now gets a new name.
      if (owns(chat.cwd) && !entryAt(chat.cwd)) {
        write(() => (mkdirSync(root, {recursive: true}), mkdirSync(chat.cwd!)));
        return path.resolve(chat.cwd);
      }
      const name = await nameOf(accountId, chat);
      write(() => mkdirSync(root, {recursive: true}));
      if (!isFolder(root)) throw new Error(`${root} is not a folder.`);
      for (let tries = 0; tries < NAME_TRIES; tries++) {
        const folder = freeFolder(root, name, candidate => held(chatId, candidate));
        try {
          write(() => mkdirSync(folder));
        } catch (error) {
          // Another chat, or something else, took the name in the meantime: the next free one.
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
        const current = host.chat(accountId, chatId) ?? chat;
        host.update(accountId, chatId, {cwd: folder, permission: withFolder(current.permission, folder),
          toolState: {...current.toolState, bash: {...current.toolState?.bash as object, cwd: folder}}});
        return folder;
      }
      throw new Error(`No free folder name for ${name} in ${root}.`);
    },
    workFolder(chat: FolderChat): string | undefined {
      const own = of(chat);
      return own?.exists && !host.usedByProject(own.path) ? own.path : undefined;
    },
    /** A chat deleted or archived: its own folder goes when it is empty and nothing else holds it. */
    removeIfEmpty: (chat: FolderChat): boolean => {
      const own = of(chat);
      return !!own?.exists && !own.shared && removeEmpty(own.path, chat.id);
    },
    /** At start: every empty folder under the root that no chat or Project works in goes (`worksIn`, the working folders
     * of every account's chats). The names of the ones removed. */
    sweep(worksIn: ReadonlySet<string>): string[] {
      let names: string[];
      try {
        names = readdirSync(root);
      } catch {
        return [];
      }
      return names.filter(name => {
        const folder = path.join(root, name);
        return !worksIn.has(folder) && removeEmpty(folder, '');
      });
    },
    /** Moves the chat's own folder to the Trash, for a delete that asked. Refused for a folder another chat or a Project
     * holds, and for anything that is not a real folder of Aux's. */
    async trash(chat: FolderChat): Promise<void> {
      const own = of(chat);
      if (!own?.exists) return;
      if (own.shared) throw new Error('Another chat or a Project works in this folder, so it was kept.');
      await host.trash(own.path);
    },
  };
}
export type ChatFolders = ReturnType<typeof createChatFolders>;
