import type {Experiment} from '../../platform/experiments.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
import {DETECT, FLAGS, LIVE_TAB_ROW, ONBOARDING, START} from './experimental.ts';

export const SLIPSTREAM = {
  title: 'Slipstream by Aux',
  description: t('Keep speaking while Aux works across tasks, using fast local actions and your selected model.'),
  terms: ['slipstream', 'computer use', 'mac apps', 'multi-task', 'voice', 'dictation', 'mic', 'mini popup', 'real time', 'steer', 'keyboard shortcut', 'global hotkey', 'ctrl shift s', t('Keyboard shortcut'), t('Work in Mac apps'), t('Voice & Dictation')],
};

export const LEAD = t('Newer features that are still changing.');

export const ROWS: readonly {experiment: Experiment; title: string; description: string; terms: readonly string[]}[] = [
  {experiment: 'ghostTabs', title: t('Ghost tabs'), description: t('Open a clean tab from ⌘T or ⌘L with no cookies or history.'), terms: ['ghost', 'private', 'clean room', 'incognito']},
  {experiment: 'liveFolders', title: t('Live folders'), description: t('Sidebar folders that fill themselves from a feed or GitHub.'), terms: ['rss', 'atom', 'feed', 'github']},
  {experiment: 'sinceLastVisit', title: t('Since last visit'), description: t('Highlight what changed on a page since you last read it.'), terms: ['updated', 'changes', 'highlight', 'diff']},
  {experiment: 'popOutSmartCopy', title: t('Pop Out and Smart Copy'), description: t('Float part of a page on top, or copy a quote with a link back.'), terms: ['pop out element', 'smart copy', 'float', 'quote', 'copy link']},
];

export const STREAMING_SERVICES = ['Netflix', 'Disney+', 'Prime Video', 'HBO Max', 'Hulu', 'Peacock', 'Discovery+', 'Paramount+', 'Spotify', 'YouTube', 'Google Play'];
export const WEBKIT = {
  title: 'WebKit',
  description: t('Choose which sites open in WebKit. Turning it off keeps your choices.'),
  terms: ['web engine', 'chromium', 'browser engine', 'streaming', 'playback', 'FairPlay', 'DRM', ...STREAMING_SERVICES],
};

export const STREAMING_TITLE = t('Automatically use WebKit for streaming sites');

export const AGENT_ROWS = {
  contextAwareness: {
    title: t('Context Awareness'),
    description: t('Observe apps and windows locally so Aux can answer questions about your work.'),
    terms: ['screen', 'ocr', 'activity', 'capture'],
  },
  widgets: {
    title: t('Widgets'),
    description: t('Pin live updates to New Tab and Mini, or ask Aux to build a widget.'),
    terms: ['dashboard', 'gallery', 'card'],
  },
  playbooks: {
    title: t('Playbooks'),
    description: t('Record browser and Mac steps once and replay them without the model.'),
    terms: ['fast action', 'teach', 'macro', 'record', 'replay'],
  },
} as const;

export const COMMUNICATIONS_ROW = {
  title: t('Communications'),
  description: t('Let Aux send messages, write email, and make calls for you in your voice.'),
} as const;

export const FAILURE = t('Couldn’t change this experiment.');

export const EXPERIMENTS: PageDefinition = {
  page: 'experiments',
  title: t('Experiments'),
  terms: ['experimental', 'beta', 'flags'],
  sections: [
    {title: SLIPSTREAM.title, terms: SLIPSTREAM.terms, fields: []},
    {title: t('Browser'), fields: ROWS.map(({title, description, terms}) => ({title, description, terms}))},
    {title: t('Agent'), fields: [AGENT_ROWS.contextAwareness, AGENT_ROWS.playbooks, AGENT_ROWS.widgets]},
    {
      title: t('Internal'),
      fields: [
        ...FLAGS.map(({title, description}) => ({title, description})),
        ONBOARDING,
        START,
        COMMUNICATIONS_ROW,
        DETECT,
        LIVE_TAB_ROW,
      ],
    },
  ],
};
