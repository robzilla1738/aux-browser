import {chmodSync, lstatSync, mkdirSync} from 'node:fs';

export const PRIVATE_FOLDER_CHANGED = 'Aux account memory directory identity or permissions changed';
type Write = <R>(work: () => R) => R;

export function privateFolder(folder: string, write: Write = work => work()) {
  write(() => mkdirSync(folder, {recursive: true, mode: 0o700}));
  const found = lstatSync(folder), mode = found.mode & 0o777;
  if (found.isSymbolicLink() || !found.isDirectory() || (typeof process.getuid === 'function' && found.uid !== process.getuid()) || (mode !== 0o700 && mode !== 0o755)) {
    throw new Error(PRIVATE_FOLDER_CHANGED);
  }
  if (mode === 0o755) write(() => chmodSync(folder, 0o700));
}

export function migrateHome(home: string, write: Write = work => work()) {
  write(() => mkdirSync(home, {recursive: true, mode: 0o700}));
  const found = lstatSync(home);
  if (!found.isSymbolicLink() && found.isDirectory() && (found.mode & 0o777) === 0o755) write(() => chmodSync(home, 0o700));
}
