// The memory folder's starter pages (services/memory-seed.json, written into a new memory folder by curation.ts) and
// every earlier text Aux has written for them. A page that is byte for byte one of these was written by Aux, not by the
// person, so agent sync never counts it as a change of theirs (sync/agent-files.ts): on a new Mac the account's own
// copy wins, and an account still holding an older starter page takes the current one.
import {createHash} from 'node:crypto';
import memorySeed from '../services/memory-seed.json' with {type: 'json'};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const EARLIER: Readonly<Record<string, readonly string[]>> = {
  'memory/MEMORY.md': ['33ffa2fcd7e0a52d3263baaa976daa7c8c96a6bc0e02164e476221b770fa0642'],
  'memory/TAXONOMY.md': ['5c7bb8837c8bac0e9fa1b6736a8aa8155d92b6105349a6d6cea0d2f62bb97257'],
  'memory/USER.md': ['b61f970410f8a96e185a913686ed971f2969174bf2acfc97230351a2317ba05f'],
};

/** Each starter page's text, by its name in the memory folder (start-up writes the missing ones, startup/core-steps.ts). */
export const STARTER_PAGE_TEXTS: Readonly<Record<string, string>> = memorySeed as Record<string, string>;

/** Each starter page's current sha256, by synced path. */
export const CURRENT_STARTER_PAGES: ReadonlyMap<string, string> = new Map(
  Object.entries(STARTER_PAGE_TEXTS).map(([page, text]) => [`memory/${page}`, sha256(text)]),
);

/** Whether these bytes (by sha256) are a starter page Aux wrote at this path, current or earlier. */
export const isStarterPage = (file: string, hash: string | undefined): boolean =>
  hash !== undefined && (CURRENT_STARTER_PAGES.get(file) === hash || (EARLIER[file]?.includes(hash) ?? false));

/** Whether this Mac holds the current starter page and the account an earlier one: the current text should go up. */
export const isStarterUpgrade = (file: string, local: string | undefined, remote: string): boolean =>
  local !== undefined && local !== remote && CURRENT_STARTER_PAGES.get(file) === local && isStarterPage(file, remote);
