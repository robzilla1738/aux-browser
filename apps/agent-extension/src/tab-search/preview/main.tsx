// The command bar preview: the page's own component and behaviour over a made-up browser and daemon. The address
// chooses the mode and scheme; the bar at the top changes them by reloading.
import '../../tokens/tokens.css';
import '../tab-search.css';
import './preview.css';
import {createRoot} from 'react-dom/client';
import type {AuxChrome} from '../../platform/chrome.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {nativeSessionsStandIn} from '../../continue/stand-in.ts';
import {createBar} from '../bar.ts';
import type {CommandContext, Mode} from '../context.ts';
import {focusField} from '../focus.ts';
import {TabSearch} from '../TabSearch.tsx';
import {SCOPES, type Scope} from '../scopes.ts';
import {applyPreviewDirection} from '../../strings/dir.ts';
import {keyOf} from '../../chat/keys/keymap.ts';
import {actionTitle} from '../../chat/keys/serve.ts';
import {ASK_CHAT_ACTIONS, type ChatActionsReply} from '../../chat/keys/remote.ts';
import type {ChatActionId} from '../../chat/chat-actions.ts';

applyPreviewDirection();
const query = new URLSearchParams(location.search);
const mode = (query.get('mode') ?? 'new-tab') as Mode;
const scheme = query.get('scheme') ?? 'light';
// `chat=front` puts a chat page in front that answers ⌘K with what it can do; `messages=slow` holds the message search
// open, so "In messages" shows that it is looking.
const chatInFront = query.get('chat') === 'front';
const messagesHeld = query.get('messages') === 'slow';
const HOUR = 3_600_000;
const now = Date.now();

const sites = [
  ['GitHub', 'https://github.com/octocat/aux/pulls'],
  ['Y Combinator', 'https://www.ycombinator.com/'],
  ['Figma', 'https://www.figma.com/files/recent'],
  ['Linear — Aux', 'https://linear.app/aux/team/AUX/active'],
  ['Hacker News', 'https://news.ycombinator.com/'],
  ['The Verge', 'https://www.theverge.com/'],
];
const page = (index: number) => ({title: sites[index % sites.length]![0]!, url: sites[index % sites.length]![1]!});

const context: CommandContext = {
  success: true,
  paletteDocumentId: 'preview',
  mode,
  generation: 'g1',
  nativeInput: {active: false},
  windowId: 1,
  incognito: false,
  activeTabId: 1,
  activeUrl: chatInFront ? 'chrome-extension://preview/aux-app.html#/u/1/tasks/c1' : 'https://github.com/octocat/aux/pulls',
  pictureInPicture: {active: false, available: false},
  developer: {success: true, developerMode: false, devToolsAvailable: true},
  commands: [
    {id: 'ask-aux', commandId: 1, title: 'Ask Aux', enabled: true, shortcut: '⌘J'},
    {id: 'new-window', commandId: 2, title: 'New window', enabled: true, shortcut: '⌘N'},
    {id: 'split', commandId: 34132, title: 'Split view', enabled: true},
    {id: 'reload', commandId: 3, title: 'Reload page', enabled: true, shortcut: '⌘R'},
  ],
  contextActions: {pageAvailable: true, selectedAvailable: false, selectedCount: 0},
  switcherAvailable: true,
  ghostAvailable: true,
  windowTabIds: [1, 2, 3, 4, 5],
  organization: {
    ownerGeneration: 'o1',
    revision: '1',
    activeSpaceId: 'home',
    spaces: [
      {id: 'home', title: 'Home', order: '1'},
      {id: 'work', title: 'Work', order: '2', icon: '💼'},
    ],
    tabs: [1, 2, 3, 4, 5].map(id => ({id: `L${id}`, ...page(id - 1), spaceId: 'home', pinned: false, nativeTabId: id})),
  },
};

const chrome = {
  runtime: {
    id: 'preview',
    getURL: (path: string) => `/${path}`,
    sendMessage: async (message: {type?: string}) => {
      if (message.type === ASK_CHAT_ACTIONS) return chatInFront ? frontChat : undefined;
      console.info('runChatAction', message);
      return {ok: true};
    },
  },
  extension: {inIncognitoContext: false},
  i18n: {getMessage: () => ''},
  tabs: {query: async () => [1, 2, 3, 4, 5].map(id => ({id, windowId: 1, ...page(id - 1)})), create: async () => {}, update: async () => {}, sendMessage: async () => {}},
  windows: {update: async () => {}},
  sessions: {getRecentlyClosed: async () => [{lastModified: (now - HOUR) / 1000, tab: {windowId: 1, sessionId: 's1', title: 'The Verge', url: 'https://www.theverge.com/'}}], restore: async () => {}},
  // Ids are the site's, as the browser's are the entry's: the same page keeps its row from one query to the next.
  bookmarks: {
    search: async (text: string) => sites.flatMap(([title, url], index) => (title!.toLowerCase().includes(text.toLowerCase()) ? [{id: `b${index}`, title: title!, url, dateAdded: now - index * HOUR}] : [])),
    getRecent: async () => sites.map(([title, url], index) => ({id: `b${index}`, title: title!, url, dateAdded: now - index * 24 * HOUR})),
  },
  history: {search: async ({text}: {text: string}) => sites.flatMap(([title, url], index) => (`${title} ${url}`.toLowerCase().includes(text.toLowerCase()) ? [{id: `h${index}`, title, url, lastVisitTime: now - index * HOUR}] : []))},
  management: {getAll: async () => [], launchApp: async () => {}},
  storage: {session: {set: async () => {}}, local: {onChanged: {addListener() {}, removeListener() {}}}},
  auxBrowserPreferences: {
    getCommandContext: async () => context,
    commitCommand: async (request: Record<string, unknown>) => (console.info('commitCommand', request), {success: true}),
    onCommandInvocation: {addListener() {}, removeListener() {}},
    getBrowserColorScheme: async () => scheme,
  },
} as unknown as AuxChrome;

const chats = [
  {id: 'c1', title: 'Plan the command bar redesign', updatedAt: now - 2 * HOUR},
  {id: 'c2', title: 'Why does the daemon start slowly?', updatedAt: now - 26 * HOUR},
];
// The chat in front, as its page answers: what something on it takes now, with the keymap's keys, and its menu.
const offered: ChatActionId[] = ['changes', 'commit', 'push', 'pr', 'review', 'fork', 'model', 'access', 'export'];
const frontChat: ChatActionsReply = {
  pageId: 'page-1',
  chatId: 'c1',
  title: 'Plan the command bar redesign',
  actions: offered.map(id => ({id, title: actionTitle(id), ...(keyOf(id) ? {chord: keyOf(id)!.chord} : {})})),
  menu: [
    {key: 'Rename', label: 'Rename', isDestructive: false},
    {key: 'Pin', label: 'Pin', isDestructive: false},
    {key: 'Archive', label: 'Archive', isDestructive: false},
    {key: 'Delete', label: 'Delete', isDestructive: true},
  ],
};

// Messages the account's chats hold, found by their words as the daemon's index finds them.
const messages = [
  {sessionId: 'c1', title: 'Plan the command bar redesign', updatedAt: now - 2 * HOUR, match: {turnId: 't4', role: 'assistant', snippet: '…the command bar keeps its rows put while a newer query is searched, so nothing jumps under the pointer…'}},
  {sessionId: 'c2', title: 'Why does the daemon start slowly?', updatedAt: now - 26 * HOUR, match: {turnId: 't2', role: 'user', snippet: 'The daemon takes four seconds to start after a restart; the bar waits on it before it lists any chats.'}},
  {sessionId: 'c3', title: 'Sidebar drag and drop', updatedAt: now - 72 * HOUR, match: {turnId: 't9', role: 'activity', snippet: 'src/sidebar/drag.ts: the bar of the drop target is drawn 2px above the row it lands before.'}},
];
const sessions: Record<string, string> = {'n_7Hc2kQ9x': 'Ship the Spaces import step', c1: 'Plan the command bar redesign'};
const projects: Record<string, string> = {'p_aux-web': 'aux-web'};
// Other tools' sessions (the Other tools scope), from the same made-up stores the sheet's preview reads.
const otherSessions = nativeSessionsStandIn({state: query.get('sessions') === 'long titles' ? 'long titles' : 'as usual'});
const zeroVector = btoa(String.fromCharCode(...new Array(384).fill(0)));
const daemon = {
  binding: async () => ({accountId: 1, browserProfile: {profileId: 'P1'}}),
  get: async (route: string, parameters: {q?: string}) => (route.endsWith('/recents') ? chats : chats.filter(chat => chat.title.toLowerCase().includes(parameters.q!.toLowerCase()))),
  query: async (path: string, input?: {text?: string; q?: string; sessionId?: string; projectId?: string}, signal?: AbortSignal) => {
    if (path === 'chats.search') {
      if (messagesHeld) await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
      const words = input!.q!.toLowerCase().split(/\s+/).filter(Boolean);
      return {chats: messages.filter(chat => words.every(word => `${chat.title} ${chat.match.snippet}`.toLowerCase().includes(word)))};
    }
    if (path === 'sessions.get') return sessions[input!.sessionId!] ? {id: input!.sessionId, title: sessions[input!.sessionId!]} : null;
    if (path === 'projects.get') return projects[input!.projectId!] ? {id: input!.projectId, name: projects[input!.projectId!]} : null;
    if (path.startsWith('nativeSessions.')) return otherSessions(path, input as Record<string, unknown>);
    if (path !== 'launcher.querySignals') return undefined;
    const asking = (input?.text ?? '').split(/\s+/).length > 2;
    return {available: true, intentProbs: asking ? [0.01, 0.01, 0.02, 0.9, 0.03, 0.03] : [0.9, 0.02, 0.02, 0.02, 0.02, 0.02], vectorSq8: zeroVector, scale: 0};
  },
  mutate: async (path: string, input?: Record<string, unknown>) => (path.startsWith('nativeSessions.') ? otherSessions(path, input ?? {}) : {available: false, vectors: []}),
} as unknown as Daemon;

const bar = createBar({
  chrome,
  loadDaemon: async () => daemon,
  isHidden: () => false,
  nextFrame: run => void requestAnimationFrame(run),
  focusField,
  applyScheme: () => void (document.documentElement.dataset.auxScheme = scheme),
  close: () => console.info('close'),
  copy: text => navigator.clipboard.writeText(text),
  newId: () => crypto.randomUUID(),
  now: Date.now,
});
createRoot(document.getElementById('root')!).render(<TabSearch bar={bar} />);

const controls = document.getElementById('preview-bar') as HTMLFormElement;
for (const control of controls.querySelectorAll('select')) {
  control.value = query.get(control.name) ?? control.value;
  control.addEventListener('change', () => (location.search = new URLSearchParams(new FormData(controls) as unknown as Record<string, string>).toString()));
}

const initialQuery = query.get('q');
if (initialQuery) setTimeout(() => bar.typed(initialQuery, false), 0);
// A scope to open in (`?scope=sessions`), as its ⌘ number chooses it.
const initialScope = SCOPES.indexOf(query.get('scope') as Scope);
if (initialScope >= 0) setTimeout(() => bar.scopeKey({key: String(initialScope + 1), metaKey: true, ctrlKey: false, altKey: false, shiftKey: false}), 50);
