// Settings › Shared as search reads it, loaded with Settings; the page and its rules (shared.ts) load when it opens.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

// Its rows are the person's own links, so each section is found by what is done in it.
export const SHARED: PageDefinition = {page: 'shared', title: t('Shared'), sections: [
  {title: t('Shared by you'), fields: [], terms: ['shared links', 'share a space', 'share a folder', 'share tabs', 'copy link', 'open link', 'stop sharing', 'sign in to share']},
  {title: t('Following'), fields: [], terms: ['followed links', 'add to aux', 'update now', 'stop following']},
]};
