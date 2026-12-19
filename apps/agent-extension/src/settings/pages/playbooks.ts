// Settings → Experiments → Playbooks, the rules without a screen.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const PLAYBOOKS: PageDefinition = {
  page: 'experiments/playbooks',
  title: t('Playbooks'),
  terms: ['fast action', 'teach', 'macro', 'record', 'replay'],
  sections: [
    {
      title: t('Fast Actions'),
      fields: [
        {
          title: t('Record a new fast action'),
          description: t('Demonstrate browser or Mac steps once, then replay anytime from ⌘K, ⌘T, or Mini for $0 tokens.'),
          terms: ['teach a fast action', 'teach'],
        },
      ],
    },
  ],
};
