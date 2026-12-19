// Every Settings page Aux has built, as search reads them: the index is made from these and nothing else.
import type {PageDefinition} from '../search.ts';
import {ACCOUNT} from './account.ts';
import {AGENT} from './agent.ts';
import {APPEARANCE} from './appearance.ts';
import {ARCHIVED} from './archived.ts';
import {CHANNELS} from './channels.ts';
import {COMMUNICATIONS} from './communications.ts';
import {COMPUTER_USE} from './computer-use.ts';
import {CONTEXT_AWARENESS} from './context-awareness.ts';
import {DEVELOPERS} from './developers.ts';
import {DIAGNOSTICS_PAGE} from './diagnostics-definition.ts';
import {DETECT_TOOLS, LIVE_TAB} from './experimental.ts';
import {EXPERIMENTS, STREAMING_TITLE, WEBKIT} from './experiments.ts';
import {GENERAL} from './general.ts';
import {INBOX} from './inbox.ts';
import {LASSO} from './lasso.ts';
import {MCPS} from './mcps.ts';
import {AGENT_FILES} from './agent-files.ts';
import {MEMORY_FILES, MEMORY_HISTORY} from './memory-files.ts';
import {MEMORY} from './memory.ts';
import {MODELS} from './models-page.ts';
import {NOTIFICATIONS} from './notifications.ts';
import {PERMISSIONS} from './permissions.ts';
import {PLAYBOOKS} from './playbooks.ts';
import {PRIVACY} from './privacy.ts';
import {PROJECTS} from './projects.ts';
import {ROUTINES} from './routines.ts';
import {SHORTCUTS} from './shortcuts-definition.ts';
import {SKILLS} from './skills.ts';
import {SPACES} from './spaces-definition.ts';
import {SHARED} from './shared-definition.ts';
import {LIVE_FOLDERS} from './live-folders-definition.ts';
import {STATISTICS} from './statistics.ts';
import {VOICE} from './voice.ts';
import {t} from '../../strings/t.ts';

export const MINI_POPUP: PageDefinition = {
  page: 'mini-popup',
  title: t('Mini popup'),
  terms: ['raycast', 'launcher', 'spotlight'],
  sections: [
    {title: t('Mini popup'), fields: [{title: t('Enable Mini popup'), description: t('Open Mini popup from anywhere with your shortcut')}, {title: t('Keyboard shortcut')}]},
    {title: t('Clipboard History'), terms: ['clipboard', 'copy', 'paste', 'pasteboard'], fields: [{title: t('Keep clipboard history')}, {title: t('Keep entries for')}, {title: t('Ignored apps')}, {title: t('Clear history')}]},
    {title: t('Quicklinks'), terms: ['bookmark', 'search keyword', 'shortcut link'], fields: []},
    {title: t('Snippets'), terms: ['text expansion', 'template', 'canned reply'], fields: []},
    {title: t('AI Commands'), terms: ['rewrite', 'fix grammar', 'translate', 'prompt'], fields: []},
    {title: t('Script Commands'), terms: ['script', 'shell', 'automation'], fields: []},
  ],
};

export const PAGES: readonly PageDefinition[] = [
  GENERAL, ACCOUNT,
  PRIVACY, NOTIFICATIONS, INBOX,
  {page: 'experiments/webkit', title: t('Browser engine'), terms: [...WEBKIT.terms, 'WebKit', 'Safari', 'switch engines', 'site controls'], sections: [
    {title: t('All Spaces'), fields: [WEBKIT]},
    {title: t('Websites'), terms: [t('Manage sites'), 'site rules', 'per site'], fields: [{title: STREAMING_TITLE}]},
  ]},
  APPEARANCE,
  {page: 'experiments/widgets', title: t('Widgets'), terms: ['new tab', 'mini', 'dashboard', 'gallery', 'pin', 'sidebar widgets'], sections: [
    {title: t('My widgets'), fields: [{title: t('Show widgets')}]},
    {title: t('Discover'), fields: []},
  ]},
  SHORTCUTS, MINI_POPUP, LASSO,
  SPACES, SHARED, LIVE_FOLDERS, PROJECTS,
  AGENT, MODELS, VOICE, MEMORY_FILES, MEMORY_HISTORY, MEMORY, SKILLS, AGENT_FILES, MCPS,
  PERMISSIONS, COMPUTER_USE, CONTEXT_AWARENESS,
  ROUTINES, PLAYBOOKS, CHANNELS,
  {page: 'recordings', title: t('Recordings'), sections: [], terms: ['meetings', 'audio brain', 'notes', 'transcripts', 'summary', 'transcribe', 'transcription', 'transcribe and record', 'audio recording', 'record audio']},
  ARCHIVED, STATISTICS,
  DEVELOPERS, DIAGNOSTICS_PAGE, EXPERIMENTS, COMMUNICATIONS, DETECT_TOOLS, LIVE_TAB,
];
