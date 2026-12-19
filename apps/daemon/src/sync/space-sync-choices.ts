import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import path from 'node:path';

export const SPACE_SYNC_FILE = 'space-sync.json';
export type SpaceChoice = {sync: boolean; setAt: number};
export type SpaceChoices = Record<string, SpaceChoice>;

const isChoice = (value: unknown): value is SpaceChoice => !!value && typeof value === 'object' && typeof (value as SpaceChoice).sync === 'boolean' &&
  Number.isSafeInteger((value as SpaceChoice).setAt);

export function createSpaceSyncChoices({controlRoot, write, now = Date.now}: {controlRoot(accountId: number): string; write<R>(action: () => Promise<R>): Promise<R>; now?(): number}) {
  const file = (accountId: number) => path.join(controlRoot(accountId), SPACE_SYNC_FILE);
  /** One write at a time for each account, so a change is never lost to another made at once. */
  const queues = new Map<number, Promise<unknown>>();

  /** The choices made on this Mac; none when the file isn't there. A file that can't be read is an error, never "sync
   * everything": that would upload a Space the person keeps here. */
  async function read(accountId: number): Promise<SpaceChoices> {
    let text: string;
    try { text = await readFile(file(accountId), 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const saved = (() => { try { return JSON.parse(text) as {version?: unknown; spaces?: unknown}; } catch { return undefined; } })();
    const spaces = saved?.version === 1 && saved.spaces && typeof saved.spaces === 'object' ? Object.entries(saved.spaces) : undefined;
    if (!spaces || !spaces.every(([, choice]) => isChoice(choice))) throw Object.assign(Error(`${SPACE_SYNC_FILE} can't be read; it is left as it is`), {code: 'SPACE_CHOICES_INVALID'});
    return Object.fromEntries(spaces) as SpaceChoices;
  }

  /** Changes the choices file with `change`, one change at a time for each account. */
  function update(accountId: number, change: (choices: SpaceChoices) => SpaceChoices): Promise<SpaceChoices> {
    const run = (queues.get(accountId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const before = await read(accountId), choices = change(before);
      if (isDeepStrictEqual(choices, before)) return before;
      const target = file(accountId), temporary = `${target}.${randomUUID()}.tmp`;
      await write(async () => {
        await mkdir(path.dirname(target), {recursive: true});
        await writeFile(temporary, JSON.stringify({version: 1, spaces: choices}), {mode: 0o600});
        await rename(temporary, target);
      });
      return choices;
    });
    queues.set(accountId, run);
    return run;
  }

  /** Records whether each Space syncs, made now. */
  const set = (accountId: number, made: Record<string, boolean>) => update(accountId, choices => {
    const setAt = now();
    return {...choices, ...Object.fromEntries(Object.entries(made).map(([spaceId, sync]) => [spaceId, {sync, setAt}]))};
  });

  /** Drops the choices organization sync is done with (organizationSync.mjs `spentChoices`): each only as it was read, so a
   * choice made since stays. */
  const forget = (accountId: number, spent: SpaceChoices) => update(accountId, choices =>
    Object.fromEntries(Object.entries(choices).filter(([spaceId, choice]) => !isDeepStrictEqual(choice, spent[spaceId]))));

  return {read, set, forget};
}
