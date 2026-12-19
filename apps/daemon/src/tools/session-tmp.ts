import {closeSync, constants, existsSync, mkdirSync, openSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {realPath} from './sandbox.ts';
import type {Daemon} from '../daemon.ts';

const NO_LINKS = process.platform === 'darwin' ? 0x2000_0000 : constants.O_NOFOLLOW;
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_LINKS, FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | NO_LINKS;
export const TMP_LINKED = 'The chat\'s tmp folder is reached through a link, so Aux did not write to it.';
export const FOLDER_LINKED = 'A folder of the chat\'s is reached through a link, so Aux did not write to it.';
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** The task folder and its artifacts directory must exist before the native host can admit the chat. */
export function ensureTaskFolder(daemon: Daemon, accountId: number, chatId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(chatId)) throw new Error('Not a chat id');
  const folder = path.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', chatId);
  const artifacts = path.join(folder, 'artifacts');
  if (!existsSync(artifacts)) daemon.boundary.sync(() => mkdirSync(artifacts, {recursive: true, mode: 0o755}));
  return folder;
}

/** `<chat task folder>/tmp`, and anything under it. */
export const sessionTmpDir = (sessionDir: string, ...parts: string[]): string => path.join(sessionDir, 'tmp', ...parts);

/** The real path of the folder `parts` (`tmp`, or a folder under it; the confirm cards' `artifacts/.confirm`) in the chat's
 * task folder `<account's task folder>/sessions/<chat>`, each level made if missing and found to be a folder reached through
 * no link. */
function linkFree(sessionDir: string, parts: readonly string[]): string {
  const chat = path.resolve(sessionDir), group = path.dirname(chat), account = path.dirname(group);
  mkdirSync(account, {recursive: true});
  let folder = realPath(account);
  for (const [index, part] of [path.basename(group), path.basename(chat), ...parts].entries()) {
    folder = path.join(folder, part);
    try {
      mkdirSync(folder, index < 2 ? {} : {mode: 0o700});
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error;
    }
    try {
      closeSync(openSync(folder, FOLDER));
    } catch (error) {
      throw codeOf(error) === 'ELOOP' || codeOf(error) === 'ENOTDIR' ? new Error(parts[0] === 'tmp' ? TMP_LINKED : FOLDER_LINKED) : error;
    }
  }
  return folder;
}

/** The chat's `tmp`, made if missing. */
export function ensureSessionTmpDir(sessionDir: string): string {
  linkFree(sessionDir, ['tmp']);
  return sessionTmpDir(sessionDir);
}

/** A new file in the chat's `tmp` (under `folders` there), open for writing: `name`, or `name` with `-2`, `-3`… before
 * its extension when that is taken (a link under the name counts as taken, and is never followed). */
export function openNewSessionTmpFile(sessionDir: string, name: string, ...folders: string[]): {file: string; fd: number} {
  const real = linkFree(sessionDir, ['tmp', ...folders]), {name: stem, ext} = path.parse(name);
  for (let copy = 1; ; copy++) {
    const named = copy === 1 ? name : `${stem}-${copy}${ext}`;
    try {
      return {file: sessionTmpDir(sessionDir, ...folders, named), fd: openSync(path.join(real, named), NEW_FILE, 0o600)};
    } catch (error) {
      if (codeOf(error) === 'ELOOP') throw new Error(TMP_LINKED);
      if (codeOf(error) !== 'EEXIST' || copy >= 1000) throw error;
    }
  }
}

/** `data` as a new file in the chat's `tmp`; answers where it is. */
export function writeNewSessionTmpFile(sessionDir: string, name: string, data: string | Uint8Array, ...folders: string[]): string {
  const {file, fd} = openNewSessionTmpFile(sessionDir, name, ...folders);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  return file;
}

/** `data` as the new file `name` in the chat's folder `folders` outside `tmp` (the confirm card's picture, whose name is
 * part of its path rule): a command with the chat's folder to write in can have prepared the folder or the name, so each
 * level is opened with no link followed and the file is made new under exactly that name, or not at all. */
export function writeNewSessionFile(sessionDir: string, folders: readonly [string, ...string[]], name: string, data: string | Uint8Array): string {
  const real = linkFree(sessionDir, folders);
  let fd;
  try {
    fd = openSync(path.join(real, name), NEW_FILE, 0o600);
  } catch (error) {
    throw codeOf(error) === 'ELOOP' ? new Error(FOLDER_LINKED) : error;
  }
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  return path.join(sessionDir, ...folders, name);
}
