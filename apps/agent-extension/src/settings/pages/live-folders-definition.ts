// Settings › Live folders as search reads it, loaded with Settings; the page and its rules (live-folders.ts) load when it opens.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

// Its rows are the person's own folders, so the first section is found by what is done in it.
export const LIVE_FOLDERS: PageDefinition = {page: 'live-folders', title: t('Live folders'), sections: [
  {title: t('Folders'), fields: [], terms: ['live folder', 'new live folder', 'rss', 'atom', 'feed', 'subscribe to a feed', 'github pull requests', 'review requests', 'refresh', 'mark all read', 'stop updating']},
  {title: t('GitHub'), fields: [{title: t('Connection')}, {title: t('Token')}], terms: ['github token', 'gh auth login', 'forget token']},
]};
