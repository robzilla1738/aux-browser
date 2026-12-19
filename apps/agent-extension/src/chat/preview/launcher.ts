// Mini's launcher in the chat preview (?frame=popup): its sources answer as the real ones do, at different times (the
// app list at once, the browser's history and bookmarks a moment later, chats and Spotlight's files last), so a typing
// check sees the list settle.
import type {PopupHost} from '../../minipopup/Popup.tsx';
import {launcherResults, openingResults, type LauncherData} from '../../minipopup/launcher.ts';
import type {LocalResult} from '../../minipopup/local-results.ts';
import type {CommandContext} from '../../tab-search/context.ts';
import {translator} from '../../tab-search/strings.ts';

const text = translator(() => '');
const context: CommandContext = {
  success: true, paletteDocumentId: 'preview', mode: 'commands', generation: 'preview', nativeInput: {active: false},
  windowId: 1, activeTabId: 1, windowTabIds: [1], incognito: false,
  commands: [{id: 'new-tab', commandId: 34, title: 'New Tab', enabled: true}, {id: 'history', commandId: 40, title: 'Show History', enabled: true}],
  organization: {activeSpaceId: 'home', ownerGeneration: 'preview', revision: '1', spaces: [], tabs: [
    {id: 'docs', title: 'GitHub Docs', url: 'https://docs.github.com/', spaceId: 'home', pinned: false, nativeTabId: 2},
    {id: 'mail', title: 'Inbox (3) - Gmail', url: 'https://mail.google.com/', spaceId: 'home', pinned: false, nativeTabId: 3},
  ]},
};
const TABS = [
  ['Aux', 'https://withaux.com/', true],
  ['Pull requests · Aux', 'https://github.com/pulls', false],
  ['Linear · Inbox', 'https://linear.app/inbox', false],
  ['Figma · Launcher', 'https://www.figma.com/design/launcher', false],
  ['YouTube', 'https://www.youtube.com/', false],
  ['Hacker News', 'https://news.ycombinator.com/', false],
].map(([title, url, active], index) => ({id: 10 + index, windowId: 1, index, title: title as string, url: url as string, active: active as boolean, lastAccessed: Date.now() - index * 90_000}));
const app = (title: string): LocalResult => ({kind: 'app', title, path: `/Applications/${title}.app`, key: title});
const APPS = ['GitHub Desktop', 'Grapher', 'Games', 'Google Chrome', 'Home', 'Hex Fiend', 'Photos', 'Preview', 'Notes', 'Numbers'].map(app);
const PAGES = [
  ['GitHub · Change is constant. GitHub keeps you ahead.', 'https://github.com/'],
  ['Verify Session', 'https://github.com/login/device'],
  ['How do I book a flight in Concur Travel?', 'https://community.concur.com/how-do-i-book'],
  ['How to cook rice on the stove', 'https://cooking.example/rice'],
  ['Google', 'https://www.google.com/'],
  ['Photos - Google Photos', 'https://photos.google.com/'],
] as const;
const FILES = ['github.md', 'github.ts', 'GitHub.log', 'photo-2026.png', 'notes on rice.txt', 'how-do-i-deploy.md'].map((title): LocalResult => ({kind: 'file', title, path: `/Users/someone/Documents/${title}`, key: title}));
const has = (words: string, query: string) => words.toLowerCase().includes(query.toLowerCase());
const after = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))));
});

export const previewLauncher: NonNullable<PopupHost['launcher']> = {
  question: () => async () => {},
  rows: (query: string, data: LauncherData) => launcherResults(query, data, 'preview', text),
  opening: (data: LauncherData) => openingResults(data, 'preview', text),
  load: async publish => publish({context, tabs: TABS}),
  apps: async () => APPS,
  routines: async () => [],
  async files(query, signal) {
    await after(180, signal);
    return FILES.filter(file => has(file.title, query));
  },
  async search(query, _context, publish, signal) {
    await after(25, signal);
    const visits = PAGES.filter(([title, url]) => has(title, query) || has(url, query)).map(([title, url], index) => ({id: `v${index}`, title, url, lastVisitTime: Date.now() - index * 60_000}));
    publish({history: visits, bookmarks: []});
    await after(70, signal);
    publish({chats: {accountId: 1, recent: [], found: has('How to plan a weekend', query) ? [{id: 'weekend', title: 'How to plan a weekend', updatedAt: Date.now()}] : []}});
  },
  file: async item => new File([], item.title),
  focus: async () => {},
  run: async () => {},
};
