// A made-up browser and daemon for the New Tab preview. The omnibox answers from a short list of sites after
// a moment, as the browser would; nothing here reaches a real browser API, a real site or the daemon.
import {widgetStandIn} from '../../settings/preview/widgets.ts';
import {widgetFixture} from '../../widgets/fixture.ts';
import type {Daemon, RawReader} from '../../platform/daemon.ts';
import type {NewTabChrome} from '../mount.tsx';
import type {Match} from '../omnibox/match.ts';
import type {ChangelogEntry} from '../page-rules.ts';
import type {EditorChrome} from '../start.ts';

const SITES = [
  ['Example Domain', 'https://example.com/'],
  ['Examples of good prose', 'https://exampleprose.org/essays'],
  ['GitHub - Pull requests', 'https://github.com/pulls'],
  ['Train times: Lisbon to Porto', 'https://www.cp.pt/passageiros/en/train-times'],
  ['Weather for Lisbon', 'https://weather.example/lisbon'],
  ['Geist typeface', 'https://vercel.com/font'],
] as const;
const SCOPES = [['@tabs', 'Search Tabs'], ['@history', 'Search History'], ['@bookmarks', 'Search Bookmarks'], ['@gemini', 'Ask Gemini']] as const;
const ANSWER_MS = 90;

export type Preview = {daemon: 'up' | 'starting'; isIncognito: boolean; isDefaultBrowser: boolean; hasBanner: boolean; hasWelcome: boolean; /** Updated from 764 to 765, What's new not seen yet (?updated). */ isUpdated?: boolean; paused?: boolean; provider: string; answersInPasses?: boolean; /** A signed-in account with this member number (?member=42), its badge not shown yet. */ member?: number;
  /** Every folder picked or dropped is refused, as the daemon refuses one that is gone (?folder=missing). */ isFolderMissing?: boolean};

// ?answers=passes: the omnibox answers as the browser's autocomplete does while a word is typed. Each keystroke gets a
// first answer at once (what was typed, the history that matches, and the last answer's suggestions carried over until
// the engine's new ones arrive, as AutocompleteResult::CopyOldMatches keeps them) and a second when the search engine's
// suggestions arrive, 90 to 210 ms later, reordered, with an entity row and favicons. It is what a typing check needs to
// see the list settle.
const icon = (color: string, letter: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${color}"/><text x="16" y="22" font-size="17" font-family="system-ui" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`)}`;
const PAGES = [
  ['google.com', 'https://www.google.com/', 'Google', icon('#4285f4', 'G')],
  ['github.com', 'https://github.com/', 'How people build software · GitHub', icon('#24292f', 'G')],
  ['gmail.com', 'https://mail.google.com/', 'Gmail', icon('#ea4335', 'M')],
  ['gothamist.com', 'https://gothamist.com/', 'Gothamist', icon('#111', 'g')],
] as const;
const WORDS = ['github', 'github login', 'github desktop', 'github copilot', 'gmail', 'google', 'google maps', 'gothic', 'gotham', 'gothamist', 'got milk', 'gothub'];
/** Letters in order, as the browser's fuzzy history match finds "github" for "gthb"; with one wrong letter allowed. */
const near = (word: string, typed: string) => {
  let misses = 0;
  for (let at = 0; at < typed.length; at++) if (word[at] !== typed[at] && ++misses > 1) return false;
  return word.length >= typed.length;
};
function passesFor(text: string, previous: Match[], isSecond: boolean): Match[] {
  const typed = text.toLowerCase();
  const search = (contents: string, type = 'search-suggest', description = ''): Match => ({type, contents, description, destinationUrl: `https://www.google.com/search?q=${encodeURIComponent(contents)}`, fillIntoEdit: contents, isSearchType: true});
  const typedRow = search(text, 'search-what-you-typed', 'Google Search');
  const pages = PAGES.filter(([host]) => near(host, typed)).map(([host, url, title, favicon]): Match => ({type: 'history-url', contents: title, description: host, destinationUrl: url, fillIntoEdit: host, iconUrl: favicon, supportsDeletion: true}));
  if (!isSecond) {
    const kept = previous.filter(row => row.type?.startsWith('search-suggest') || (row.type === 'history-url' && !pages.some(page => page.destinationUrl === row.destinationUrl)));
    return [typedRow, ...pages, ...kept].slice(0, 8);
  }
  const fresh = WORDS.filter(word => near(word, typed) && word !== typed).slice(0, 4).map(word => search(word));
  const entity = typed.length > 2 && near('github', typed) ? [search('GitHub', 'search-suggest-entity', 'Company')] : [];
  return [typedRow, ...pages, ...entity, ...fresh];
}

type Listener<Parameters extends unknown[]> = (...parameters: Parameters) => void;
const event = <Parameters extends unknown[]>() => {
  const listeners = new Set<Listener<Parameters>>();
  return {addListener: (listener: Listener<Parameters>) => void listeners.add(listener), removeListener: (listener: Listener<Parameters>) => void listeners.delete(listener), emit: (...parameters: Parameters) => listeners.forEach(listener => listener(...parameters))};
};

function matchesFor(text: string, scope: string | undefined): Match[] {
  const typed = text.toLowerCase();
  if (!scope && typed.startsWith('@')) return SCOPES.filter(([keyword]) => keyword.startsWith(typed.split(' ')[0]!)).map(([keyword, description]) => ({type: 'starter-pack', contents: keyword, description, keywordChipHint: keyword, fillIntoEdit: keyword, destinationUrl: `chrome://scope/${keyword.slice(1)}`}));
  const sites = SITES.filter(([title, url]) => `${title} ${url}`.toLowerCase().includes(typed)).map(([title, url], index): Match => ({
    type: scope === '@tabs' ? 'open-tab' : 'history-url',
    description: title,
    contents: url.replace(/^https?:\/\/(www\.)?/, ''),
    destinationUrl: url,
    fillIntoEdit: url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''),
    supportsDeletion: true,
    ...(index === 1 || scope === '@tabs' ? {actions: [{hint: 'Switch to this tab'}]} : {}),
  }));
  if (scope) return sites;
  const search: Match = {type: 'search-what-you-typed', contents: text, description: 'DuckDuckGo Search', destinationUrl: `https://duckduckgo.com/?q=${encodeURIComponent(text)}`, fillIntoEdit: text, isSearchType: true};
  // The engine's own suggestions, as the browser sends them: "" for the description a plain suggestion does not have,
  // and now and then a row with no words at all, which the list must not draw.
  const suggestions = [' login', ' status'].map((more): Match => ({type: 'search-suggest', contents: `${text}${more}`, description: '', destinationUrl: `https://duckduckgo.com/?q=${encodeURIComponent(text + more)}`, fillIntoEdit: `${text}${more}`, isSearchType: true}));
  const wordless: Match = {type: 'search-suggest', contents: '', description: '', destinationUrl: 'https://duckduckgo.com/', fillIntoEdit: '', isSearchType: true};
  // An address the text begins is the likeliest match, and comes first.
  const begins = sites.findIndex(site => site.fillIntoEdit!.startsWith(typed));
  return [...(begins >= 0 ? [sites[begins]!, search, ...sites.filter((_, index) => index !== begins)] : [search, ...sites]), ...suggestions, wordless];
}

import {STAND_IN_AGENT_FILES, STAND_IN_SKILLS} from '../../chat/session/stand-in.ts';

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
/** The Chats section's rows, as `sessions.listPreviewItems` gives them: today, yesterday, this week and earlier. */
const PREVIEW_CHATS = [
  {id: 'c1', title: 'Compare train times to Porto', previewText: 'The 9:09 Alfa Pendular is fastest, 2 h 49 min.', updatedAt: hoursAgo(1), status: 'running'},
  {id: 'c2', title: 'Book a table near the harbour', previewText: 'Which evening works for you?', updatedAt: hoursAgo(3), status: 'suspended', suspension: {kind: 'ask-user-question'}},
  {id: 'c3', title: 'Summarize the quarterly report', previewText: 'Revenue grew 12% on the quarter, led by services.', updatedAt: hoursAgo(26), status: 'idle'},
  {id: 'c4', title: 'Find a Geist font license', previewText: 'Geist is under the SIL Open Font License 1.1.', updatedAt: hoursAgo(80), status: 'idle'},
  {id: 'c5', title: 'Weather for the weekend in Lisbon', previewText: 'Sunny, 21 °C on Saturday.', updatedAt: hoursAgo(200), status: 'idle'},
  {id: 'c6', title: 'Draft a reply to the landlord', previewText: 'Here is a short, polite draft.', updatedAt: hoursAgo(400), status: 'idle', archived: true},
];
const PREVIEW_TABS = [{targetId: 't1', title: 'Train times: Lisbon to Porto', url: 'https://www.cp.pt/trains'}, {targetId: 't2', title: 'Harbour restaurants', url: 'https://maps.example/harbour'}];

const PREVIEW_PROJECT = {id: 'p-atlas', name: 'atlas', workspacePath: '/Users/someone/Aux/projects/atlas'};

export function standIn(preview: Preview, say: (what: string) => void): {chrome: NewTabChrome & EditorChrome; loadDaemon(): Promise<Daemon & RawReader>} {
  const results = event<[string, {input: string; matches: Match[]}]>();
  const keyword = event<[string, {keyword?: string; shortName?: string; isKeywordSelected?: boolean}]>();
  let sessions = 0;
  let scope: string | undefined;
  let isDefault = preview.isDefaultBrowser;
  let lastAnswer: Match[] = [];
  const done = async () => undefined;
  const banner: ChangelogEntry = {version: '1.0.0', date: new Date().toISOString(), content: {title: 'Memory, per Space', description: 'Each Space now keeps its own memory. Aux learns what matters there and nowhere else.', action: 'See what’s new'}};
  const chrome: NewTabChrome & EditorChrome = {
    extension: {inIncognitoContext: preview.isIncognito},
    runtime: {getManifest: () => ({version: '2.0.0'})},
    tabs: {getCurrent: async () => undefined, create: async ({url}) => say(`would open ${url} in a new tab`)},
    topSites: {get: async () => SITES.slice(0, 6).map(([title, url]) => ({title, url}))},
    history: {deleteUrl: async ({url}) => say(`would remove ${url} from history`)},
    // Aux 101's flag, as onboarding's finish leaves it (?welcome).
    // and the member badge never shown on this profile.
    // What's new last seen on 764, the build before this one (?updated).
    storage: {local: {get: async key => ({[key]: key === 'aux.ntp.welcome.v1' ? preview.hasWelcome : key === 'aux.ntp.whats-new.v1' && preview.isUpdated ? 764 : undefined}), set: async items => say(`would remember ${JSON.stringify(items)}`), remove: async () => say('would clear Aux 101 for good')}},
    auxBrowserPreferences: {
      getDefaultBrowserState: async () => ({isDefault, canSet: true, policyDisabled: false}),
      setAsDefaultBrowser: async () => void (isDefault = true),
      getBrowserVersion: async () => (preview.isUpdated ? '1.0.0 (765)' : '1.0.0'),
      retryDaemon: async () => say('would restart the daemon'),
    },
    auxOmnibox: {
      createSession: async () => ({sessionId: `preview-${++sessions}`}),
      notifySessionStarted: done,
      notifySessionAbandoned: done,
      destroySession: async () => void (scope = undefined),
      stopAutocomplete: done,
      onFocusChanged: done,
      setPopupSelection: done,
      queryAutocomplete: async (id, text) => {
        if (!preview.answersInPasses || scope || text.startsWith('@')) return void setTimeout(() => results.emit(id, {input: text, matches: matchesFor(text, scope)}), ANSWER_MS);
        const first = passesFor(text, lastAnswer, false);
        setTimeout(() => (lastAnswer = first, results.emit(id, {input: text, matches: first})), 4);
        setTimeout(() => (lastAnswer = passesFor(text, lastAnswer, true), results.emit(id, {input: text, matches: lastAnswer})), 90 + Math.random() * 120);
      },
      openPopupSelection: async (_id: string, request: {selection: {line: number}}) => say(`would open line ${request.selection.line} in this tab`),
      openAutocompleteMatch: async (_id, request) => say(`would hand ${request.url} to the browser`),
      deleteAutocompleteMatch: async (_id, request) => say(`would delete the suggestion ${request.url}`),
      executeAction: async (_id, request) => say(`would switch to the tab at ${request.url}`),
      activateKeyword: async (id, request) => {
        scope = `@${request.url.split('/').at(-1)}`;
        keyword.emit(id, {keyword: scope, shortName: SCOPES.find(([each]) => each === scope)?.[1].replace(/^(Search|Ask) /, '') ?? scope, isKeywordSelected: true});
      },
      onAutocompleteResultChanged: results,
      onInputTextChanged: event(),
      onKeywordSelectedChanged: keyword,
      onSessionInvalidated: event(),
    } as NewTabChrome['auxOmnibox'] & EditorChrome['auxOmnibox'],
  };
  const options = new URLSearchParams(location.search);
  const example = widgetFixture();
  const places = options.get('placement')?.split(',');
  example.widgets.forEach((widget,index) => {
    const dock = places?.[index];
    if(dock==='bottom'||dock==='top'||dock==='left'||dock==='right')widget.position={dock};
  });
  const reply = widgetStandIn(false,example.widgets);
  const answer = async (path: string, input?: unknown) => {
    (((window as unknown) as {__ntCalls?: unknown[]}).__ntCalls ??= []).push([path, input]);
    if (path.startsWith('sessions.')) localStorage.setItem('ntSent', JSON.stringify([...(JSON.parse(localStorage.getItem('ntSent') ?? '[]') as unknown[]), [path, input]]));
    // ?provider=none is a home with nothing connected: no default and no models.
    if (path === 'settings.getAll') return preview.provider === 'none' ? {} : {defaultModel: {provider: preview.provider, modelId: 'preview-model', thinkingLevel: 'medium', fastMode: false}};
    if (path === 'models.listAvailable') return preview.provider === 'none' ? [] : [{provider: preview.provider, id: 'preview-model', name: 'Preview Model', availableThinkingLevels: ['low', 'medium', 'high'], supportsVision: true}];
    if (path.startsWith('widgets.')) return options.has('widgets') ? reply(path,input as Record<string,unknown>) : {enabled:false, widgets:[]};
    if (path === 'agentRuntime.job') return {state: 'idle'};
    if (path === 'accounts.get') return preview.paused ? {mode: 'cloud', authStatus: 'paused'} : preview.member ? {mode: 'cloud', authStatus: 'active', name: 'Robin Vale', email: 'robin@example.com', memberNumber: preview.member, memberSince: '2026-11-30T15:00:00.000Z'} : {mode: 'local', authStatus: 'active'};
    if (path === 'projects.listSkills') return STAND_IN_SKILLS;
    // One git Project; a folder picked or dropped is in it (Work in folder).
    if (path === 'projects.list') return [PREVIEW_PROJECT];
    if (path === 'projects.get') return {...PREVIEW_PROJECT, newChat: {git: true, workspace: 'local'}};
    if (path === 'projects.forFolder' && preview.isFolderMissing) throw new Error(`There is no folder at ${(input as {folder: string}).folder}.`);
    if (path === 'projects.forFolder') return {project: PREVIEW_PROJECT, created: false, folder: (input as {folder: string}).folder, git: true};
    if (path === 'projects.warmWorktree') return {warming: true};
    if (path === 'projects.listAgentFiles') return STAND_IN_AGENT_FILES;
    if (path === 'sessions.listPreviewItems') {
      const {statuses, archived, q} = (input ?? {}) as {statuses?: string[]; archived?: string; q?: string};
      return PREVIEW_CHATS.filter(chat => (!statuses || statuses.includes(chat.status)) && (archived === 'only') === Boolean(chat.archived) && (!q || chat.title.toLowerCase().includes(q.toLowerCase())));
    }
    if (path === 'sessions.create') return {id: 'chat-preview'};
    if (path === 'swarm.start') {
      say('would open the new team beside the chat');
      return {sessionId: 'chat-preview', swarmId: 'swarm-preview', created: true};
    }
    if (path === 'sessions.goal') return {id: 'chat-preview'};
    if (path === 'sessions.createAndPrompt') return new Promise(resolve => setTimeout(() => (say('would open the new chat'), resolve({id: 'chat-preview'})), 600));
    return null;
  };
  const daemon = {binding: async () => ({accountId: 4, browserProfile: null}), query: answer, mutate: answer, post: async (_path: string, body: unknown) => {
      const {method, params} = (body as {command: {method: string; params: unknown}}).command;
      (((window as unknown) as {__ntCalls?: unknown[]}).__ntCalls ??= []).push([method, params]);
      return new Response(JSON.stringify(method === 'Aux.listTabs' ? {items: PREVIEW_TABS} : method === 'Aux.pickDirectory' ? {status: 'ok', path: `${PREVIEW_PROJECT.workspacePath}/packages/web`} : {}), {status: 200});
    }, get: async () => (preview.hasBanner ? [banner] : [])} as unknown as Daemon & RawReader;
  return {chrome, loadDaemon: () => (preview.daemon === 'up' ? Promise.resolve(daemon) : Promise.reject(new Error('The daemon is still starting.')))};
}
