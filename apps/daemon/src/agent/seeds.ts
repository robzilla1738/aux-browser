import {lstatSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {WriteBoundary} from '../boundary.ts';

/** Aux's seed texts (the entry's `ACCOUNT_SEED_FILES`, Aux's to word). */
export const ACCOUNT_SEED_FILES: Readonly<Record<'AGENTS.md' | 'SOUL.md', string>> = Object.freeze({
  'AGENTS.md': '# Instructions\n\n<!-- Your standing instructions for your agent: how you like things done. Write them here or in Settings › Agent. -->\n',
  'SOUL.md': '# Character\n\n<!-- Your agent\'s character: its voice and manner. Write it here or in Settings › Agent. -->\n',
});
export const PRIVATE_MEMORY_FOLDER = 'memory-private';

/** The account's seeds and private memory folder. `controlRoot` is `control/u/<a>`, `taskRoot` is `task/u/<a>`; both exist. */
export function seedAccountFiles({controlRoot, taskRoot, boundary}: {controlRoot: string; taskRoot: string; boundary: Pick<WriteBoundary, 'sync' | 'assertOwner'>}): {written: string[]} {
  boundary.assertOwner();
  const folder = path.join(controlRoot, PRIVATE_MEMORY_FOLDER);
  boundary.sync(() => mkdirSync(folder, {recursive: true, mode: 0o700}));
  const found = lstatSync(folder);
  if (found.isSymbolicLink() || !found.isDirectory()) throw new Error(`${folder} must be a folder of its own, not a link`);
  const written: string[] = [];
  for (const [name, text] of Object.entries(ACCOUNT_SEED_FILES)) {
    const file = path.join(taskRoot, name);
    try {
      // `wx`: written only when missing, even if another writer makes it in between.
      boundary.sync(() => writeFileSync(file, text, {flag: 'wx', mode: 0o600}));
      written.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return {written};
}
