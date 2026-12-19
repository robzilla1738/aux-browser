// The index of previews: every page Aux has built and every state it can be looked at in, each a link to
// the preview that shows it. For the on-screen pass; nothing here ships.
import '../tokens/tokens.css';
import './index.css';
import {APP_PAGES} from '../app/preview/states.ts';
import {STATES as COMPOSER_STATES} from '../chat/preview/states.ts';
import {PAGE_STATES} from '../settings/preview/states.ts';
import {SETUP_PAGES} from '../setup/preview/states.ts';
import {applyPreviewDirection} from '../strings/dir.ts';

applyPreviewDirection();

type Entry = {title: string; links: {label: string; href: string}[]};
const to = (page: string, query: Record<string, string>) => `${page}?${new URLSearchParams(query)}`;

const SECTIONS: {heading: string; note: string; entries: Entry[]}[] = [
  {
    heading: 'Settings',
    note: 'aux-settings.html. Scheme, window style, eligible account and embedded are pickers on the preview itself.',
    entries: PAGE_STATES.map(({page, title, states}) => ({title, links: states.map(state => ({label: state, href: to('aux-settings-preview.html', {page, state})}))})),
  },
  {
    heading: 'Setup, sign-in and recovery',
    note: 'aux-setup.html. A step is its words and its real controls.',
    entries: SETUP_PAGES.map(({title, path, states, signedIn}) => ({title, links: states.map(state => ({label: state || 'as usual', href: to('aux-setup-preview.html', {path, ...(state ? {state} : {}), ...(signedIn ? {signedIn: ''} : {})})}))})),
  },
  {
    heading: 'New Tab',
    note: 'aux-newtab.html, its own HTML over a made-up browser. Theme is a picker on the preview.',
    entries: [
      {title: 'Search', links: [{label: 'daemon up, agent nudge', href: to('aux-newtab-preview.html', {mode: 'search'})}, {label: 'browser nudge', href: to('aux-newtab-preview.html', {mode: 'search', provider: 'other'})}, {label: 'daemon not answering', href: to('aux-newtab-preview.html', {mode: 'search', daemon: 'starting'})}, {label: 'update banner', href: to('aux-newtab-preview.html', {mode: 'search', banner: ''})}, {label: 'Aux is the default browser', href: to('aux-newtab-preview.html', {mode: 'search', provider: 'other', default: ''})}]},
      {title: 'Aux', links: [{label: 'the panel open', href: to('aux-newtab-preview.html', {mode: 'ask'})}]},
      {title: 'Incognito', links: [{label: 'Search', href: to('aux-newtab-preview.html', {mode: 'search', incognito: ''})}, {label: 'Aux', href: to('aux-newtab-preview.html', {mode: 'ask', incognito: ''})}]},
    ],
  },
  {
    heading: 'Chat',
    note: 'The chat’s frame: aux-chat.html is the panel; the full page’s frame is what aux-app.html puts a chat in (below). The conversation (recorded fixtures and made-up chats, replayed or stored) is a picker on the preview.',
    entries: (['panel', 'page', 'popup'] as const).map(frame => ({title: frame === 'panel' ? 'The panel' : frame === 'page' ? 'The full page' : 'The mini popup (aux-minipopup.html)', links: COMPOSER_STATES.map((state, composer) => ({label: state.name, href: to('aux-chat-preview.html', {composer: String(composer), frame})}))})),
  },
  {
    heading: 'The app around a chat',
    note: 'aux-app.html: the Chats page, the Projects page and a Project. Scheme and window style are pickers on the preview.',
    entries: APP_PAGES.map(({title, hash, states}) => ({title, links: states.map(state => ({label: state, href: to('aux-app-preview.html', {hash, state})}))})),
  },
  {
    heading: 'In-page frames',
    note: 'aux-frame.html: the selection handle, the Lasso popup and the translate pill, each over a light or a dark page.',
    entries: (
      [
        ['selection-handle', ['at the end of a selection', 'at the start of a selection']],
        ['lasso', ['a text selection', 'a region', 'a finished exchange', 'Apply failed']],
        ['translate-status', ['translating', 'translated from Japanese', 'an error']],
      ] as const
    ).map(([frame, states]) => ({title: frame, links: states.map((label, state) => ({label, href: to('aux-frames-preview.html', {frame, state: String(state)})}))})),
  },
];

const element = <Name extends keyof HTMLElementTagNameMap>(name: Name, text = '', attributes: Record<string, string> = {}) => Object.assign(document.createElement(name), {textContent: text, ...attributes});
const main = document.getElementById('root')!;
main.append(element('h1', 'Aux’s own pages'), element('p', 'Each link opens a page in one state, over stand-ins: nothing here reaches the browser’s settings, the profile or the daemon.'));
for (const section of SECTIONS) {
  const block = element('section');
  block.append(element('h2', section.heading), element('p', section.note));
  for (const entry of section.entries) {
    const row = element('div', '', {className: 'index-row'});
    const links = element('ul');
    for (const link of entry.links) {
      const item = element('li');
      item.append(element('a', link.label, {href: link.href}));
      links.append(item);
    }
    row.append(element('h3', entry.title), links);
    block.append(row);
  }
  main.append(block);
}
