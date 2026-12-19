import {t} from '../../strings/t.ts';

export const COLORS = ['mono', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'fuchsia', 'pink', 'slate'] as const;
export type Color = (typeof COLORS)[number];
export const DEFAULTS = {icon: 'folder', color: 'mono' as Color};
export const NAME_LIMIT = 80;

/** A Project's id is made from its name by the folder-name rule: what cannot be in a folder name becomes a dash. */
export const idOf = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

export function nameError(name: string): string | undefined {
  if (!name.trim()) return t('A Project name is required.');
  if (name.trim().length > NAME_LIMIT) return t('Use {1} characters or fewer.', NAME_LIMIT);
  return idOf(name) ? undefined : t('Use a name that can be used as a folder name.');
}

/** A long path keeps both ends. */
export const middled = (path: string, limit = 44): string => (path.length <= limit ? path : `${path.slice(0, Math.ceil(limit / 2) - 1)}…${path.slice(-(Math.floor(limit / 2) - 1))}`);

/** What Create still needs: a name (a wrong one is said as an error instead), then a folder. */
export const whyNotSaved = (name: string, folder: string | undefined): string | undefined => (!name.trim() ? t('Add a name to continue.') : folder ? undefined : t('Choose a folder to continue.'));
export const canSave = (name: string, folder: string | undefined, isBusy: boolean): boolean => !isBusy && nameError(name) === undefined && Boolean(folder);
export const folderRefusal = (reply: {status?: string; path?: string} | undefined): string | undefined => (reply?.status === 'unavailable' ? t('Folder selection is unavailable in this browser.') : undefined);
