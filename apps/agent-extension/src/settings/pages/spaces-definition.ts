// Settings → Spaces as search reads it, loaded with Settings; the page and its rules (spaces.ts) load when it opens.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const ROWS = {
  exportAll: {title: t('Export Spaces'), description: t('Every Space, with its pins, tabs, folders and bookmarks, in one file you keep.')},
  bookmarks: {title: t('Export as bookmarks'), description: t('Every Space as a bookmarks file any browser can import.')},
  import: {title: t('Import Spaces'), description: t('Add the Spaces in a file as new Spaces. Nothing here is replaced.')},
} as const;

export const SPACES: PageDefinition = {page: 'spaces', title: t('Spaces'), sections: [
  // A row per Space, each with its own switch: the section is found by what the switches do.
  {title: t('Sync'), fields: [], terms: ['sync this space', 'per-space sync', 'on this mac only', 'keep a space on this mac', 'spaces sync']},
  {title: t('Export and import'), fields: [ROWS.exportAll, ROWS.bookmarks, ROWS.import]},
]};
