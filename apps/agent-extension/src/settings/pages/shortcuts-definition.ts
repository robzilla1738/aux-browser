// Settings › Shortcuts as search reads it, loaded with Settings; the page and its rules (shortcuts.ts) load when it opens.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const GROUPS = [t('Tabs and windows'), t('Browsing'), t('Page'), t('Split view'), t('Spaces'), t('Sidebar and window'), t('Agent'), t('Developer')] as const;

export const SHORTCUTS: PageDefinition = {
  page: 'shortcuts',
  title: t('Shortcuts'),
  terms: ['keyboard shortcut', 'keyboard shortcuts', t('Keyboard shortcut'), 'hotkey', 'key bindings'],
  sections: [...GROUPS.map(title => ({title, fields: []})), {title: t('Chat'), fields: []}, {title: t('Coding'), fields: []}, {title: t('Manage'), fields: [{title: t('Browser shortcuts'), description: t('Import, export or reset in-app shortcuts. The global Mini popup shortcut is managed separately.')}, {title: t('Extension shortcuts'), description: t('Manage shortcuts for Aux extensions')}]}],
};
