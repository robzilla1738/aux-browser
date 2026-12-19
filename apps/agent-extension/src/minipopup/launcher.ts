import type {SlipstreamPreferences} from '../platform/slipstream.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {auxAddress} from '../platform/pages.ts';
import {browserTabs, searchChats} from '../tab-search/chats.ts';
import {commit} from '../tab-search/commit.ts';
import {asContextReply, type CommandContext} from '../tab-search/context.ts';
import type {Item} from '../tab-search/items.ts';
import {buildSections, catalogMetadataOf, opensAddress, type Sources} from '../tab-search/sections.ts';
import {auxQuickAnswer} from '../tab-search/quick-answer.mjs';
import {translator, type Text} from '../tab-search/strings.ts';
import {t} from '../strings/t.ts';
import {steadied} from '../newtab/omnibox/results.ts';
import {actOnLocalResult, launcherFile, listLauncherApps, searchLauncherFiles, type LocalResult} from './local-results.ts';
import {candidateFeatures} from '../search/candidates.ts';
import {prepareQuery, prepareTarget, routerLexicalTier, scoreLexical, scorePrepared, type PreparedLexicalTarget} from '../search/lexical.ts';
import {ledgerKey, readRankingLedger, recordCommit, decayedScore, recordTabOverride, type RankingLedger, type RankingStorage} from '../search/ledger.ts';
import {decideAskRouting, scoreCandidate} from '../search/ranker.ts';
import type {EmbedBatchReply, QuerySignalsReply} from '../search/types.ts';
import type {CompiledPlaybook, ParamValue, PlaybookRunResult, TeachStatus} from '../platform/playbooks.ts';
import {powerCandidates, type PowerChoice, type PowerData} from './power.ts';
import {quicklinkAddress, readLibrary, swatch, miniLibraryKeys, type MiniLibraryKeys, type Clip, type ClipboardStatus, type PasteReply, type ScriptRun, type ScriptsReply, type SelectionReply, type SystemCommand} from './library.ts';

type BrowserItem = Extract<
  Item,
  {
    kind:
      | 'aux-command'
      | 'aux-logical-tab'
      | 'aux-space'
      | 'open-tab'
      | 'bookmark'
      | 'history'
      | 'chat'
      | 'aux-navigate'
      | 'aux-settings'
      | 'aux-answer';
  }
>;
export type Choice =
  | PowerChoice
  | {kind: 'browser'; item: BrowserItem; context?: CommandContext}
  | {kind: 'local'; item: LocalResult}
  | {kind: 'playbook'; playbook: CompiledPlaybook}
  | {kind: 'teach'; active: boolean; stepCount: number; cancel?: boolean}
  | {kind: 'slipstream'; exact: boolean}
  | {kind: 'ask'}
  | {kind: 'resume'};
/** One row: `kind` says what it is (an application, a tab, a file…), so a list that mixes them reads at a glance. */
export type LauncherResult = {id: string; title: string; detail?: string; verb: string; kind?: string; icon?: string; choice: Choice};
export type LauncherAction = 'primary' | 'copy-url' | 'copy-path' | 'reveal' | 'attach' | 'copy' | 'ask-about' | 'pin' | 'unpin' | 'delete' | 'clear';
export type LauncherData = Partial<Pick<Sources, 'context' | 'tabs' | 'bookmarks' | 'history' | 'chats'>> & {
  slipstream?: boolean;
  apps?: LocalResult[];
  files?: LocalResult[];
  routines?: BrowserItem[];
  playbooks?: CompiledPlaybook[];
  teach?: TeachStatus;
  ledger?: RankingLedger;
  signals?: QuerySignalsReply;
  semanticScores?: ReadonlyMap<string, number>;
  /** Mini's own commands: quicklinks, snippets, AI, system and script commands, and its lists. */
  power?: PowerData;
};

export const actionTitles = (): Record<Exclude<LauncherAction, 'primary'>, string> => ({
  'copy-url': t('Copy URL'), 'copy-path': t('Copy path'), reveal: t('Reveal in Finder'), attach: t('Attach to Ask Aux'),
  copy: t('Copy to Clipboard'), 'ask-about': t('Ask Aux About This'), pin: t('Pin'), unpin: t('Unpin'), delete: t('Delete Entry'), clear: t('Delete All Entries…'),
});

export function secondaryActions({choice}: LauncherResult): LauncherAction[] {
  if (choice.kind === 'clip') return ['copy', 'ask-about', choice.clip.pinned ? 'unpin' : 'pin', 'delete', 'clear'];
  if (choice.kind === 'snippet') return ['copy'];
  if (choice.kind === 'quicklink') return ['copy-url'];
  if (choice.kind === 'local') return choice.item.kind === 'file' ? ['reveal', 'attach', 'copy-path'] : ['reveal', 'copy-path'];
  if (
    choice.kind === 'browser' &&
    'url' in choice.item &&
    choice.item.url &&
    ['open-tab', 'aux-logical-tab', 'bookmark', 'history'].includes(choice.item.kind)
  )
    return ['copy-url'];
  return [];
}

const browserKinds = new Set([
  'aux-command',
  'aux-logical-tab',
  'aux-space',
  'open-tab',
  'bookmark',
  'history',
  'chat',
  'aux-settings',
  'aux-navigate',
  'aux-answer',
]);
const isBrowserItem = (item: Item): item is BrowserItem => browserKinds.has(item.kind);

/** What a browser row is, in the words the row shows at its end. */
function kindOf(item: BrowserItem): string | undefined {
  if (item.id.startsWith('routine:')) return t('Routine');
  switch (item.kind) {
    case 'aux-command': return t('Command');
    case 'aux-logical-tab':
    case 'open-tab': return t('Tab');
    case 'aux-space': return t('Space');
    case 'bookmark': return t('Bookmark');
    case 'history': return t('History');
    case 'chat': return t('Chat');
    case 'aux-settings': return t('Settings');
    case 'aux-navigate': return t('Web page');
    case 'aux-answer': return t('Answer');
  }
  return undefined;
}

/** Words that open a request rather than name a thing ("how do I…", "summarize…"). */
const ASKING = /^(how|what|why|when|where|who|whom|whose|which|is|are|am|was|were|do|does|did|can|could|should|would|will|shall|may|might|explain|write|summari[sz]e|tell|help|make|create|draft|compare|translate|plan|give|show me|find me)\b/i;
export function asksAux(query: string): boolean {
  const text = query.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  // A question mark in any script: Latin's, the full-width one Chinese and Japanese use, Arabic's, and Spanish's opening one.
  return /[?？؟]$|^¿/u.test(text) || words >= 4 || (words >= 2 && ASKING.test(text));
}

/** Exact, prefix, word prefix, substring, then abbreviation. Prefer the shorter equally good name. */
export function matchScore(title: string, query: string): number {
  return scoreName(title.toLocaleLowerCase(), query.toLocaleLowerCase());
}

function scoreName(name: string, needle: string): number {
  if (name === needle) return 6;
  if (name.startsWith(needle)) return 5;
  if (name.split(/[^\p{L}\p{N}]+/u).some(word => word.startsWith(needle))) return 4;
  if (name.includes(needle)) return 3;
  if (needle.length < 2 || /\s/u.test(needle)) return 0;
  let i = 0;
  for (const letter of name) if (letter === needle[i] && ++i === needle.length) return 1;
  return 0;
}

type QueryMatches = Pick<LauncherData, 'bookmarks' | 'history' | 'chats' | 'files'>;
export type SearchSnapshot = {query: string; context?: string; data: QueryMatches; complete: boolean};

/** Retain a previous provider hit only when its own title, URL or path still matches the new query. */
export function matchingSnapshot(snapshot: SearchSnapshot | undefined, query: string, context?: string): QueryMatches {
  if (!query || !snapshot || snapshot.context !== context) return {};
  const {data} = snapshot;
  if (snapshot.query === query) return data;
  const needle = query.toLocaleLowerCase();
  const matches = (title: string | undefined, address?: string) =>
    !!(title && scoreName(title.toLocaleLowerCase(), needle)) || !!address?.toLocaleLowerCase().includes(needle);
  return {
    bookmarks: data.bookmarks?.filter(item => matches(item.title, item.url)),
    history: data.history?.filter(item => matches(item.title, item.url)),
    chats: data.chats && {...data.chats, found: data.chats.found.filter(item => matches(item.title))},
    files: data.files?.filter(item => matches(item.title, item.path)),
  };
}

/** Reuse the search index when routing. Exact and prefix hits share the highest router tier. */
export function launcherLexicalTier(term: string, apps: LocalResult[] | undefined, matches: QueryMatches) {
  const query = prepareQuery(term);
  let tier = 0;
  if (apps) for (const {prepared} of indexedApps(apps)) {
    tier = Math.max(tier, scorePrepared(query, prepared).tier);
    if (tier >= 5) return routerLexicalTier(tier);
  }
  for (const item of [...matches.files ?? [], ...matches.bookmarks ?? [], ...matches.history ?? []]) {
    const target = prepareTarget({title: item.title ?? '', subtitle: 'path' in item ? item.path : item.url});
    tier = Math.max(tier, scorePrepared(query, target).tier);
    if (tier >= 5) break;
  }
  return routerLexicalTier(tier);
}

type IndexedApp = {name: string; prepared: PreparedLexicalTarget; row: LauncherResult};
const appCatalogs = new WeakMap<LocalResult[], IndexedApp[]>();

function indexedApps(apps: LocalResult[]): IndexedApp[] {
  let catalog = appCatalogs.get(apps);
  if (catalog) return catalog;
  const titles = new Set<string>();
  const duplicates = new Set<string>();
  for (const app of apps) {
    if (titles.has(app.title)) duplicates.add(app.title);
    titles.add(app.title);
  }
  const verb = t('Open');
  const kind = t('Application');
  catalog = apps.map(item => ({name: item.title.toLocaleLowerCase(), prepared: prepareTarget({title: item.title, path: item.path}), row: {
    id: 'app:' + item.path, title: item.title, verb, kind, icon: item.icon, choice: {kind: 'local', item},
    detail: duplicates.has(item.title) ? item.path.slice(0, item.path.lastIndexOf('/')) || '/' : undefined,
  }}));
  appCatalogs.set(apps, catalog);
  return catalog;
}

// Scoped command and tab catalogs depend on the invocation, not the typed text or arriving provider results.
type PreparedBrowserItem = {
  item: BrowserItem;
  prepared: PreparedLexicalTarget;
  filterText: string;
  filterPrepared: PreparedLexicalTarget;
  position: number;
  limit?: number;
};
type BrowserCatalog = {entries: PreparedBrowserItem[]; bySection: ReadonlyMap<string, PreparedBrowserItem[]>; complete: boolean};
type IndexedRoutine = {item: BrowserItem; prepared: PreparedLexicalTarget};
const routineCatalogs = new WeakMap<BrowserItem[], IndexedRoutine[]>();
const browserCatalogs = new WeakMap<CommandContext, {
  tabs: Sources['tabs'];
  text: Text;
  extensionId: string;
  mode: CommandContext['mode'];
  activeTabId: number | undefined;
  windowTabIds: number[] | undefined;
  commands: CommandContext['commands'];
  organization: CommandContext['organization'];
  logicalTabs: NonNullable<CommandContext['organization']>['tabs'] | undefined;
  spaces: NonNullable<CommandContext['organization']>['spaces'] | undefined;
  revision: string | undefined;
  catalog: BrowserCatalog;
}>();
const emptyTabs: Sources['tabs'] = [];
const browserTargetOf = (item: BrowserItem) => ({title: item.title, subtitle: item.subtitle, url: 'url' in item ? item.url : undefined});
function indexedRoutines(routines: BrowserItem[]): IndexedRoutine[] {
  let catalog = routineCatalogs.get(routines);
  if (catalog) return catalog;
  catalog = routines.map(item => ({item, prepared: prepareTarget(browserTargetOf(item))}));
  routineCatalogs.set(routines, catalog);
  return catalog;
}
function browserCatalog(sources: Sources, text: Text): BrowserCatalog {
  const context = sources.context!;
  const organization = context.organization;
  const cached = browserCatalogs.get(context);
  if (
    cached?.tabs === sources.tabs &&
    cached.text === text &&
    cached.extensionId === sources.extensionId &&
    cached.mode === context.mode &&
    cached.activeTabId === context.activeTabId &&
    cached.windowTabIds === context.windowTabIds &&
    cached.commands === context.commands &&
    cached.organization === organization &&
    cached.logicalTabs === organization?.tabs &&
    cached.spaces === organization?.spaces &&
    cached.revision === organization?.revision
  )
    return cached.catalog;
  const entries: PreparedBrowserItem[] = [];
  const sections = new Map<string, PreparedBrowserItem[]>();
  let complete = true;
  for (const scope of ['actions', 'tabs'] as const) {
    for (const section of buildSections('', {...sources, scope}, text, {uncapped: true})) {
      const entriesInSection: PreparedBrowserItem[] = [];
      section.items.forEach((item, position) => {
        if (!isBrowserItem(item)) return;
        const metadata = catalogMetadataOf(item);
        complete &&= !!metadata;
        const fields = metadata?.fields ?? [item.title, item.subtitle, 'url' in item ? item.url : undefined];
        entriesInSection.push({
          item,
          prepared: prepareTarget(browserTargetOf(item)),
          filterText: fields.join(' ').toLocaleLowerCase(),
          filterPrepared: prepareTarget({title: fields[0] ?? '', subtitle: fields.slice(1).filter(Boolean).join(' ')}),
          position,
          limit: metadata?.limit,
        });
      });
      entries.push(...entriesInSection);
      if (entriesInSection.length) sections.set(section.id, [...sections.get(section.id) ?? [], ...entriesInSection]);
    }
  }
  const catalog = {entries, bySection: sections, complete};
  browserCatalogs.set(context, {
    tabs: sources.tabs,
    text,
    extensionId: sources.extensionId,
    mode: context.mode,
    activeTabId: context.activeTabId,
    windowTabIds: context.windowTabIds,
    commands: context.commands,
    organization,
    logicalTabs: organization?.tabs,
    spaces: organization?.spaces,
    revision: organization?.revision,
    catalog,
  });
  return catalog;
}

/** A colour answer's square of its colour, kept beside the item the search builds. */
const answerSwatches = new WeakMap<BrowserItem, string>();
function answerBrowserItem(query: string, text: Text): BrowserItem | undefined {
  const answer = auxQuickAnswer(query);
  if (!answer) return undefined;
  const item: BrowserItem = {id: 'aux-answer', kind: 'aux-answer', text: answer.text, title: answer.title, subtitle: answer.subtitle, actionLabel: text('actionCopy')};
  const color = (answer as {color?: string}).color;
  if (color) answerSwatches.set(item, swatch(color));
  return item;
}

function navigateBrowserItem(query: string, sources: Sources, text: Text): BrowserItem | undefined {
  const mode = sources.context?.mode;
  if (!sources.context || mode === 'tabs') return undefined;
  const isAddress = opensAddress(query);
  const subtitle = !isAddress ? 'searchTheWeb' : mode === 'navigate' ? 'openInCurrentTab' : 'openInNewTab';
  return {id: 'aux-navigate', kind: 'aux-navigate', text: query, opensAddress: isAddress, title: query, subtitle: text(subtitle), actionLabel: text(isAddress ? 'actionOpen' : 'actionSearch')};
}

function rankedScore(item: {id: string; kind: string; title: string; subtitle?: string; url?: string}, lexical: ReturnType<typeof scoreLexical>, data: LauncherData, prepared: ReturnType<typeof prepareQuery>): number {
  return scoreCandidate(candidateFeatures({
    item,
    lexical,
    preparedQuery: prepared,
    surface: 'mini',
    ledger: data.ledger,
    semanticScores: data.semanticScores,
    intentProbs: data.signals?.available ? data.signals.intentProbs : undefined,
    invokingApp: data.context?.invokingApp,
    now: Date.now(),
  }), 'mini', data.ledger?.deltaWeights);
}

function browserRow(item: BrowserItem, data: LauncherData): LauncherResult {
  return {
    id: item.id,
    title: item.title,
    detail: item.subtitle,
    verb: item.actionLabel ?? t('Open'),
    kind: kindOf(item),
    icon: answerSwatches.get(item) ?? item.faviconUrl,
    choice: {kind: 'browser', item, context: data.context},
  };
}

/** How many of the window's tabs Mini lists before anything is typed. */
const OPENING_TABS = 4;

/** What Mini lists before anything is typed, after its own Ask and Return rows: the window's most recently used tabs,
 * the one in front left out, each as a search for it would list it. */
export function openingResults(data: LauncherData, extensionId: string, text: Text): LauncherResult[] {
  if (!data.context) return [];
  const now = Date.now();
  // Suggest only apps the user has actually launched in this Space and which
  // are still installed. Leave the recent-tab shortcuts in their usual order.
  const apps = !data.context.incognito && data.ledger && data.apps ? indexedApps(data.apps).flatMap(({row}) => {
    const item = data.ledger!.items[row.id];
    return item ? [{row, score: decayedScore(item.score, item.updatedAt, now)}] : [];
  }).sort((a, b) => b.score - a.score).slice(0, 3).map(hit => hit.row) : [];
  if (!data.tabs?.length) return apps;
  const sources: Sources = {
    ...data,
    tabs: data.tabs,
    bookmarks: [],
    history: [],
    chats: undefined,
    context: {...data.context, mode: 'tabs'},
    extensionId,
    closed: [],
    extensions: [],
    now: Date.now(),
  };
  const byTab = new Map<number, BrowserItem>();
  for (const item of buildSections('', sources, text, {uncapped: true}).flatMap(section => section.items)) {
    if (item.kind === 'open-tab') byTab.set(item.tabId, item);
    else if (item.kind === 'aux-logical-tab' && item.nativeTabId !== undefined) byTab.set(item.nativeTabId, item);
  }
  return data.tabs
    .filter(tab => !tab.active && tab.id !== undefined && byTab.has(tab.id))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
    .slice(0, OPENING_TABS)
    .map(tab => browserRow(byTab.get(tab.id!)!, data)).concat(apps);
}

export function launcherResults(raw: string, data: LauncherData, extensionId: string, text: Text): LauncherResult[] {
  const query = raw.trim();
  if (!query) return [];
  const preparedQuery = prepareQuery(query);
  const sources: Sources = {
    ...data,
    tabs: data.tabs ?? emptyTabs,
    bookmarks: data.bookmarks ?? [],
    history: data.history ?? [],
    chats: data.chats,
    context: data.context,
    extensionId,
    closed: [],
    extensions: [],
    now: Date.now(),
  };
  const choices = new Map<string, {row: LauncherResult; score: number; tier: number}>();
  const add = (row: LauncherResult, score: number, tier = 0) => {
    if (score && (choices.get(row.id)?.score ?? 0) < score) choices.set(row.id, {row, score, tier});
  };
  const addBrowser = (item: BrowserItem, score: number, scoredLexical?: ReturnType<typeof scoreLexical>) => {
    if (item.id === 'aux-command:ask-aux' || !score) return;
    const lexical = scoredLexical ?? scoreLexical(query, {title: item.title, subtitle: item.subtitle, url: 'url' in item ? item.url : undefined});
    const ranked = item.kind === 'aux-answer' || item.kind === 'aux-navigate' ? score : rankedScore({...item, url: 'url' in item ? item.url : undefined}, lexical, data, preparedQuery);
    add(browserRow(item, data), Math.max(score >= 8 ? score : 0, ranked), lexical.tier);
  };
  // The catalog pass scores every row once and remembers which it fully scored: the provider pass below lists
  // many of the same rows, and a row's score is a function of the row and the query, so scoring it again would
  // compute the same number it already has. A row the pass didn't fully score — no lexical or semantic tier, so
  // it returned before ranking — is not in this set and the provider pass scores it as it always has, and rows
  // with a fixed score (the answer, a typed address) are never in it either: their second pass is what gives them it.
  const catalogued = new Set<string>();
  const catalog = data.context ? browserCatalog(sources, text) : undefined;
  if (catalog) {
    for (const entry of catalog.entries) {
      if (entry.limit !== undefined && entry.position >= entry.limit) continue;
      const {item} = entry;
      const lexical = scorePrepared(preparedQuery, entry.prepared);
      const score = lexical.tier || ((data.semanticScores?.get(item.id) ?? 0) >= 0.45 ? 1 : 0);
      if (score && item.kind !== 'aux-answer' && item.kind !== 'aux-navigate') catalogued.add(item.id);
      addBrowser(item, score, lexical);
    }
  }
  const addDynamicBrowser = (item: BrowserItem, entry?: PreparedBrowserItem) => {
    if (item.kind === 'aux-answer') addBrowser(item, 10);
    else if (item.kind === 'aux-navigate') {
      if (item.opensAddress) addBrowser(item, 8);
    } else if (data.context && !catalogued.has(item.id)) addBrowser(item, matchScore(item.title, query) || 2, entry && scorePrepared(preparedQuery, entry.prepared));
  };
  if (catalog?.complete && data.context?.mode === 'commands') {
    const needle = query.toLocaleLowerCase();
    const matchingEntries = (section: string) => {
      const matches: PreparedBrowserItem[] = [];
      for (const entry of catalog.bySection.get(section) ?? []) {
        if (!entry.filterText.includes(needle) && scorePrepared(preparedQuery, entry.filterPrepared).tier < 4) continue;
        matches.push(entry);
        if (entry.limit !== undefined && matches.length >= entry.limit) break;
      }
      return matches;
    };
    const answer = answerBrowserItem(query, text);
    if (answer) addDynamicBrowser(answer);
    for (const entry of matchingEntries('aux-commands')) addDynamicBrowser(entry.item, entry);
    const navigate = navigateBrowserItem(query, sources, text);
    if (navigate) addDynamicBrowser(navigate);
    for (const entry of matchingEntries('aux-logical-tabs')) addDynamicBrowser(entry.item, entry);
    for (const entry of matchingEntries('aux-spaces')) addDynamicBrowser(entry.item, entry);
    for (const entry of matchingEntries('open-tabs')) addDynamicBrowser(entry.item, entry);
    for (const scope of ['chats', 'bookmarks', 'history'] as const)
      for (const item of buildSections(query, {...sources, scope}, text).flatMap(section => section.items))
        if (isBrowserItem(item)) addDynamicBrowser(item);
    for (const entry of matchingEntries('aux-settings')) addDynamicBrowser(entry.item, entry);
  } else {
    for (const item of buildSections(query, sources, text).flatMap(section => section.items))
      if (isBrowserItem(item)) addDynamicBrowser(item);
  }
  if (!data.context) {
    const url = URL.parse(query.includes('://') ? query : 'https://' + query);
    if (
      url &&
      ['https:', 'http:'].includes(url.protocol) &&
      (query.includes('://') || url.hostname.includes('.')) &&
      !/\s/u.test(query)
    )
      addBrowser(
        {kind: 'aux-navigate', id: 'aux-navigate', title: query, text: url.href, opensAddress: true, actionLabel: t('Open')},
        8,
      );
  }
  if (data.routines) for (const {item, prepared} of indexedRoutines(data.routines)) addBrowser(item, matchScore(item.title, query), scorePrepared(preparedQuery, prepared));
  const needle = query.trim().toLocaleLowerCase();
  // A command, never a match on a sentence about Slipstream. Rank prefixes alongside ordinary results.
  if (data.slipstream) {
    const title = 'Slipstream by Aux';
    const name = query.toLowerCase();
    const exact = name === 'slipstream' || name === title.toLowerCase() || name === t('Start Slipstream by Aux').toLowerCase();
    if (exact || (name.startsWith('slip') && title.toLowerCase().startsWith(name))) {
      const id = 'slipstream';
      const lexical = scoreLexical(query, {title});
      const score = rankedScore({id, kind: 'aux-command', title}, lexical, data, preparedQuery);
      add({id, title, kind: t('Command'), verb: t('Start'), choice: {kind: 'slipstream', exact}}, exact ? 1 : score, lexical.tier);
    }
  }
  const wantsRecord = ['teach', 'record', 'recording'].some(word => needle.includes(word));
  let minPlaybookScore = Infinity;
  if (data.playbooks?.length) {
    const fastKind = t('Fast action');
    const runVerb = t('Run');
    for (const playbook of data.playbooks) {
      const searchSubtitle = [playbook.slug, playbook.target, playbook.description, 'fast action playbook macro'].filter(Boolean).join(' ');
      const lexical = scoreLexical(query, {title: playbook.name, subtitle: searchSubtitle});
      const id = 'playbook:' + playbook.id;
      if (lexical.tier === 0 && (data.semanticScores?.get(id) ?? 0) < 0.45) continue;
      const steps = playbook.steps.length;
      const detail = [playbook.target, steps ? (steps === 1 ? t('1 step') : t('{1} steps', steps)) : undefined, '$0'].filter(Boolean).join(' · ');
      const row: LauncherResult = {id, title: playbook.name, detail, verb: runVerb, kind: fastKind, choice: {kind: 'playbook', playbook}};
      const score = rankedScore({id, kind: 'routine', title: playbook.name, subtitle: searchSubtitle}, lexical, data, preparedQuery);
      if (score < minPlaybookScore) minPlaybookScore = score;
      add(row, score, lexical.tier);
    }
  }
  if (data.teach !== undefined) {
    if (data.teach.active) {
      const stopTitle = t('Stop & save fast action');
      const stopTerms = 'stop teaching teach record save macro playbook fast action';
      const stopLexical = scoreLexical(query, {title: stopTitle, subtitle: stopTerms});
      if (stopLexical.tier > 0) {
        const detail = data.teach.stepCount === 1
          ? t('Recording · 1 step · Stop & save')
          : t('Recording · {1} steps · Stop & save', data.teach.stepCount);
        const row: LauncherResult = {
          id: 'teach:toggle',
          title: stopTitle,
          detail,
          verb: t('Stop & save'),
          kind: t('Fast action'),
          choice: {kind: 'teach', active: true, stepCount: data.teach.stepCount},
        };
        add(row, rankedScore({id: row.id, kind: 'routine', title: stopTitle, subtitle: stopTerms}, stopLexical, data, preparedQuery), stopLexical.tier);
      }
      const cancelTitle = t('Cancel fast action recording');
      const cancelTerms = 'cancel stop teach record discard fast action';
      const cancelLexical = scoreLexical(query, {title: cancelTitle, subtitle: cancelTerms});
      if (cancelLexical.tier > 0) {
        const row: LauncherResult = {
          id: 'teach:cancel',
          title: cancelTitle,
          detail: t('Discard recorded steps and hide the recording bar'),
          verb: t('Cancel'),
          kind: t('Fast action'),
          choice: {kind: 'teach', active: true, stepCount: data.teach.stepCount, cancel: true},
        };
        add(row, rankedScore({id: row.id, kind: 'routine', title: cancelTitle, subtitle: cancelTerms}, cancelLexical, data, preparedQuery), cancelLexical.tier);
      }
    } else {
      const teachTitle = t('Record new fast action…');
      const teachTerms = 'teach record new fast action macro playbook';
      const lexical = scoreLexical(query, {title: teachTitle, subtitle: teachTerms});
      if (lexical.tier > 0) {
        const row: LauncherResult = {
          id: 'teach:toggle',
          title: teachTitle,
          detail: t('Teach Aux browser or Mac steps once to replay for $0'),
          verb: t('Record'),
          kind: t('Fast action'),
          choice: {kind: 'teach', active: false, stepCount: 0},
        };
        const baseScore = rankedScore({id: row.id, kind: 'routine', title: teachTitle, subtitle: teachTerms}, lexical, data, preparedQuery);
        // Saved runnable Fast Actions always outrank "Record new fast action…" unless the user explicitly searched "teach"/"record".
        const adjustedScore = Number.isFinite(minPlaybookScore) && !wantsRecord ? Math.min(baseScore, minPlaybookScore - 0.01) : baseScore;
        add(row, adjustedScore, lexical.tier);
      }
    }
  }
  if (data.power) for (const {row, terms, leads} of powerCandidates(query, data.power)) {
    if (leads) {
      add(row, 10, 6);
      continue;
    }
    const lexical = scoreLexical(query, {title: row.title, subtitle: terms});
    if (lexical.tier === 0 && (data.semanticScores?.get(row.id) ?? 0) < 0.45) continue;
    add(row, rankedScore({id: row.id, kind: 'routine', title: row.title, subtitle: terms}, lexical, data, preparedQuery), lexical.tier);
  }
  if (data.apps) for (const {prepared, row} of indexedApps(data.apps)) {
    const lexical = scorePrepared(preparedQuery, prepared);
    if (lexical.tier === 0 && (data.semanticScores?.get(row.id) ?? 0) < 0.45) continue;
    add(row, rankedScore({id: row.id, kind: 'app', title: row.title, subtitle: row.detail}, lexical, data, preparedQuery), lexical.tier);
  }
  for (const item of data.files ?? []) {
    const fileRow: LauncherResult = {
      id: 'file:' + item.path, title: item.title, detail: item.path.slice(0, item.path.lastIndexOf('/')) || '/',
      verb: t('Open'), kind: t('File'), choice: {kind: 'local', item},
    };
    const lexical = scoreLexical(query, {title: item.title, subtitle: item.path});
    add(fileRow, rankedScore({id: fileRow.id, kind: 'file', title: item.title, subtitle: item.path}, lexical, data, preparedQuery) || 2, lexical.tier);
  }
  const rows = [...choices.values()]
    .sort((a, b) => primaryResultPriority(b.row) - primaryResultPriority(a.row) || b.score - a.score || a.row.title.length - b.row.title.length || a.row.title.localeCompare(b.row.title))
    .map(each => each.row);
  const ask: LauncherResult = {id: 'ask', title: t('Ask Aux'), verb: t('Send'), choice: {kind: 'ask'}};
  // An answer worked out or an address typed is what the text is; otherwise intent decides whether Ask Aux leads.
  const isFound = primaryResultPriority(rows[0]) > 0;
  const topLocalLexicalTier = Math.max(0, ...[...choices.values()].map(choice => choice.tier));
  const opens = rows.some(row => row.choice.kind === 'browser' && row.choice.item.kind === 'aux-navigate' && row.choice.item.opensAddress);
  const hasAnswer = rows.some(row => row.choice.kind === 'browser' && row.choice.item.kind === 'aux-answer');
  const route = data.signals?.available
    ? decideAskRouting({
        surface: 'mini',
        intentProbs: data.signals.intentProbs,
        pageAvailable: data.context?.contextActions?.pageAvailable ?? false,
        topLocalLexicalTier,
        hasQuickAnswer: hasAnswer,
        opensAddress: opens,
        askBias: data.ledger?.askBias.mini,
      })
    : 'none';
  const leads = !isFound && topLocalLexicalTier < 5 && (asksAux(query) || route !== 'none');
  return leads ? [ask, ...rows] : [...rows, ask];
}

export function primaryResultPriority(row: LauncherResult | undefined): number {
  if (row?.choice.kind === 'slipstream' && row.choice.exact) return 1;
  // A quicklink's keyword and the words after it ("gh react") is what the text is, as an address typed is.
  if (row?.choice.kind === 'quicklink' && row.choice.argument) return 1;
  if (row?.choice.kind !== 'browser') return 0;
  const item = row.choice.item;
  if (item.kind === 'aux-answer') return 2;
  return item.kind === 'aux-navigate' && item.opensAddress ? 1 : 0;
}

export function steadyResults(showing: readonly LauncherResult[], next: readonly LauncherResult[]): LauncherResult[] {
  const isAsk = (row: LauncherResult) => row.choice.kind === 'ask';
  const pinned = next.filter(row => primaryResultPriority(row) > 0);
  const ordinary = (row: LauncherResult) => !isAsk(row) && !primaryResultPriority(row);
  const rows = [...pinned, ...steadied(showing.filter(ordinary), next.filter(ordinary), row => row.id)];
  const ask = next.find(isAsk);
  return ask ? (isAsk(next[0]!) ? [ask, ...rows] : [...rows, ask]) : rows;
}

type LauncherChrome = AuxChrome & {windows: {create(options: {url: string}): Promise<unknown>}};
export function createLauncher(chrome: LauncherChrome, daemon: Daemon) {
  const text = translator(chrome.i18n.getMessage);
  const copy = (value: string) => navigator.clipboard.writeText(value);
  const storage = chrome.storage?.local as unknown as Parameters<typeof readLibrary>[0] & {onChanged?: {addListener(listener: (changes: object) => void): void; removeListener(listener: (changes: object) => void): void}} | undefined;
  // Resolve once for this document. A last keystroke flushed as Mini hides
  // must still write to the original Space, even if another window gained focus.
  let keys: MiniLibraryKeys | undefined;
  const libraryKeys = async () => keys ??= miniLibraryKeys((await daemon.binding()).chatSpace);
  /** An address opened for Mini: a new tab in the window Mini was opened over, else a new window. */
  async function openAddress(url: string) {
    const current = asContextReply(await chrome.auxBrowserPreferences.getCommandContext());
    if (current.success) {
      await chrome.tabs.create({url, windowId: current.windowId, active: true});
      await chrome.windows.update(current.windowId, {focused: true});
    } else await chrome.windows.create({url});
  }
  const power = {
    /** Mini's own commands, read as Mini opens: the library from the profile, the scripts and clipboard state from the daemon. */
    async load(signal: AbortSignal): Promise<PowerData> {
      const [library, status, scripts] = await Promise.all([
        libraryKeys().then(current => readLibrary(storage, current)),
        (daemon.query('mini.clipboardStatus', {}, signal) as Promise<ClipboardStatus>).catch(() => undefined),
        (daemon.query('mini.scripts', {}, signal) as Promise<ScriptsReply>).catch(() => undefined),
      ]);
      return {library, scripts: scripts?.commands ?? [], system: !!status?.available, clipboard: status ? status.available && status.config.enabled : undefined};
    },
    changes(refresh: () => void) {
      const changed = (updates: object) => {
        if (keys && (keys.quicklinks in updates || keys.snippets in updates || keys.aiCommands in updates)) refresh();
      };
      storage?.onChanged?.addListener(changed);
      return () => storage?.onChanged?.removeListener(changed);
    },
    clips: (query: string, signal?: AbortSignal) => daemon.query('mini.clipboardList', {query, limit: 300}, signal) as Promise<Clip[]>,
    pasteClip: (id: string) => daemon.mutate('mini.clipboardPaste', {id}) as Promise<PasteReply>,
    copyClip: (id: string) => daemon.mutate('mini.clipboardCopy', {id}) as Promise<unknown>,
    pinClip: (id: string, pinned: boolean) => daemon.mutate('mini.clipboardPin', {id, pinned}) as Promise<unknown>,
    removeClip: (id: string) => daemon.mutate('mini.clipboardRemove', {id}) as Promise<unknown>,
    clearClips: () => daemon.mutate('mini.clipboardClear', {keepPinned: true}) as Promise<unknown>,
    pasteText: (value: string, paste = true) => daemon.mutate('mini.pasteText', {text: value, paste}) as Promise<PasteReply>,
    /** The text selected in the app Mini was opened over; nothing where macOS keeps it from Aux. */
    selection: (bundleId?: string) => daemon.query('mini.selection', bundleId ? {bundleId} : {}) as Promise<SelectionReply>,
    /** What is on the clipboard now, as text: an AI command's text when nothing is selected, and a snippet's {clipboard}.
     * Read from the Mac whether or not the history keeps copies; the page's own clipboard read where the daemon can't. */
    async lastCopied() {
      const reply = await (daemon.query('mini.clipboardRead', {}) as Promise<{text: string}>).catch(() => undefined);
      if (reply) return reply.text;
      return navigator.clipboard?.readText?.().catch(() => '') ?? '';
    },
    clipDetail: (id: string, signal?: AbortSignal) => daemon.query('mini.clipboardText', {id}, signal) as Promise<{text: string; thumbnail?: string}>,
    async clipImage(id: string) {
      const reply = await daemon.post('/mini/clipboard-image', {id});
      if (!reply.ok) throw new Error(t('Could not read this file.'));
      return new File([await reply.blob()], 'Clipboard.png', {type: 'image/png'});
    },
    system: (command: SystemCommand) => daemon.mutate('mini.system', {command}) as Promise<{ok: true} | {ok: false; reason: 'cancelled' | 'permission'}>,
    runScript: (path: string, args: string[]) => daemon.mutate('mini.runScript', {path, args}) as Promise<ScriptRun>,
    async readNote() {
      const {note} = await libraryKeys();
      const value = storage && (await storage.get(note))[note];
      return typeof value === 'string' ? value : '';
    },
    async writeNote(text: string) {
      const {note} = keys ?? await libraryKeys();
      await storage?.set({[note]: text});
    },
    openAddress,
    async openSettings() {
      const {accountId} = await daemon.binding();
      await openAddress(chrome.runtime.getURL(auxAddress('/u/' + accountId + '/settings/mini-popup')));
    },
  };
  return {
    power,
    file: (item: LocalResult) => launcherFile(daemon, item),
    focus: (id: number) => chrome.windows.update(id, {focused: true}),
    rows: (query: string, data: LauncherData) => launcherResults(query, data, chrome.runtime.id, text),
    opening: (data: LauncherData) => openingResults(data, chrome.runtime.id, text),
    async load(publish: (data: LauncherData) => void, signal: AbortSignal) {
      const context = asContextReply(await chrome.auxBrowserPreferences.getCommandContext());
      if (!context.success || signal.aborted) return;
      publish({context});
      const tabs = await browserTabs(chrome, {windowId: context.windowId});
      if (!signal.aborted) publish({tabs});
    },
    icons: (items: readonly LocalResult[]) => daemon.query('launcher.icons', {items: items.map(({kind, path, key}) => ({kind, path, key}))}) as Promise<Record<string, string>>,
    querySignals: async (text: string, context: object, signal?: AbortSignal) => (await daemon.query('launcher.querySignals', {text, context}, signal)) as QuerySignalsReply,
    embedBatch: async (texts: string[]) => (await daemon.mutate('launcher.embedBatch', {texts})) as EmbedBatchReply,
    readLedger: (spaceId?: string, incognito = false) => {
      const storage = chrome.storage?.local as RankingStorage | undefined;
      return storage ? readRankingLedger(storage, {spaceId, incognito}) : Promise.resolve(undefined);
    },
    rankingChanges(spaceId: string | undefined, refresh: () => void) {
      const changes = chrome.storage?.local.onChanged;
      const key = ledgerKey(spaceId);
      const changed = (updates: object) => { if (key in updates) refresh(); };
      changes?.addListener(changed);
      return () => changes?.removeListener(changed);
    },
    recordCommit: (itemKey: string, query: string, spaceId?: string, incognito = false, comparison?: Parameters<typeof recordCommit>[4]) => {
      const storage = chrome.storage?.local as RankingStorage | undefined;
      return storage ? recordCommit(storage, itemKey, query, {spaceId, incognito}, comparison) : Promise.resolve(undefined);
    },
    recordTabOverride: (override: 'to-ask' | 'to-search', spaceId?: string, incognito = false) => {
      const storage = chrome.storage?.local as RankingStorage | undefined;
      return storage ? recordTabOverride(storage, override, 'mini', {spaceId, incognito}) : Promise.resolve(undefined);
    },
    apps: () => listLauncherApps(daemon),
    files: (query: string, signal: AbortSignal) => searchLauncherFiles(daemon, query, signal),
    async routines(signal: AbortSignal) {
      const {accountId} = await daemon.binding();
      const list = (await daemon.query('routines.list', {accountId}, signal)) as {id: string; name: string; type?: string}[];
      return list
        .filter(item => item.type !== 'internal')
        .map(
          (item): BrowserItem => ({
            id: 'routine:' + item.id,
            kind: 'aux-settings',
            title: item.name,
            subtitle: t('Routine'),
            url: auxAddress('/u/' + accountId + '/settings/routines/' + encodeURIComponent(item.id)),
          }),
        );
    },
    async playbooks(signal: AbortSignal) {
      const {accountId} = await daemon.binding();
      const list = (await daemon.query('playbooks.list', {accountId}, signal)) as CompiledPlaybook[];
      return Array.isArray(list) ? list : [];
    },
    async teach(signal: AbortSignal) {
      const {accountId} = await daemon.binding();
      return (await daemon.query('playbooks.teachStatus', {accountId}, signal)) as TeachStatus;
    },
    async runPlaybook(id: string, params?: Record<string, ParamValue>): Promise<PlaybookRunResult> {
      const {accountId} = await daemon.binding();
      const result = (await daemon.mutate('playbooks.run', {accountId, id, ...(params && Object.keys(params).length ? {params} : {})})) as PlaybookRunResult;
      if (result && result.ok === false && !result.steps?.length && !result.output) throw new Error(result.error || t('Unable to run the playbook.'));
      return result;
    },
    async toggleTeach(active: boolean) {
      const runtime = chrome.runtime as {sendMessage?: (msg: object) => Promise<unknown>};
      if (typeof runtime.sendMessage === 'function') {
        try {
          await runtime.sendMessage({type: active ? 'aux-teach:stop' : 'aux-teach:start'});
          return;
        } catch {
          // Fall back directly to daemon mutation if worker listener is unavailable.
        }
      }
      const {accountId} = await daemon.binding();
      await daemon.mutate(active ? 'playbooks.teachStop' : 'playbooks.teachStart', {accountId});
    },
    async search(query: string, context: CommandContext, publish: (data: LauncherData) => void, signal: AbortSignal) {
      const jobs = [
        chrome.bookmarks.search(query).then(bookmarks => publish({bookmarks})),
        daemon
          .binding()
          .then(async ({accountId}) => publish({chats: {accountId, recent: [], found: await searchChats(daemon, query, 50, signal)}})),
      ];
      if (!context.incognito)
        jobs.push(chrome.history.search({text: query, maxResults: 50, startTime: 0}).then(history => publish({history})));
      const settled = await Promise.allSettled(jobs);
      for (const job of settled) if (job.status === 'rejected' && !signal.aborted)
        console.warn('Mini browser search:', job.reason);
    },
    async run(row: LauncherResult, action: LauncherAction) {
      const {choice} = row;
      if (choice.kind === 'ask' || choice.kind === 'resume' || choice.kind === 'slipstream') return;
      if (choice.kind === 'quicklink') {
        // Copied with no words typed, a link that takes them is copied as written, {query} and all.
        const address = action === 'copy-url' && choice.argument === undefined ? choice.link.url : quicklinkAddress(choice.link, choice.argument ?? '');
        return action === 'copy-url' ? copy(address) : openAddress(address);
      }
      if (choice.kind === 'manage') return power.openSettings();
      if (choice.kind === 'system') {
        const result = await power.system(choice.command);
        if (!result.ok && result.reason === 'permission') throw new Error(t('macOS didn’t let Aux do this. Allow Aux in System Settings › Privacy & Security › Automation, then try again.'));
        return;
      }
      // Lists, AI commands, scripts, snippets and copied entries need Mini's own steps (Launcher.tsx).
      if (choice.kind === 'view' || choice.kind === 'ai' || choice.kind === 'script' || choice.kind === 'clip' || choice.kind === 'snippet' || choice.kind === 'selection') return;
      if (choice.kind === 'playbook') {
        const {accountId} = await daemon.binding();
        const result = (await daemon.mutate('playbooks.run', {accountId, id: choice.playbook.id})) as PlaybookRunResult;
        if (result && result.ok === false && !result.steps?.length && !result.output) throw new Error(result.error || t('Unable to run the playbook.'));
        return result;
      }
      if (choice.kind === 'teach') {
        const runtime = chrome.runtime as {sendMessage?: (msg: object) => Promise<unknown>};
        const msgType = choice.cancel ? 'aux-teach:cancel' : choice.active ? 'aux-teach:stop' : 'aux-teach:start';
        if (typeof runtime.sendMessage === 'function') {
          try {
            await runtime.sendMessage({type: msgType});
            return;
          } catch {
            // Fall back directly to daemon mutation.
          }
        }
        const {accountId} = await daemon.binding();
        const mutation = choice.cancel ? 'playbooks.teachCancel' : choice.active ? 'playbooks.teachStop' : 'playbooks.teachStart';
        await daemon.mutate(mutation, {accountId});
        return;
      }
      if (choice.kind === 'local') {
        if (action === 'copy-path') return copy(choice.item.path);
        if (action !== 'primary' && action !== 'reveal') return;
        await actOnLocalResult(daemon, choice.item, action === 'primary' ? 'open' : action);
        return;
      }
      const {item, context} = choice;
      if (action === 'copy-url' && 'url' in item && item.url) return copy(item.url);
      if (item.kind === 'aux-answer') return copy(item.text);
      if (!context && item.kind === 'aux-navigate') {
        const current = asContextReply(await chrome.auxBrowserPreferences.getCommandContext());
        if (current.success) {
          await commit(item, current, {chrome, text, copy, loadDaemon: async () => daemon, now: Date.now});
          await chrome.windows.update(current.windowId, {focused: true});
        } else await chrome.windows.create({url: item.text});
        return;
      }
      if (!context) throw new Error(t('The browser window changed. Open the launcher again.'));
      const latest = asContextReply(await chrome.auxBrowserPreferences.getCommandContext());
      if (!latest.success || latest.generation !== context.generation || latest.windowId !== context.windowId)
        throw new Error(t('The browser window changed. Open the launcher again.'));
      // These pages belong in the invoking window, including when Mini itself has keyboard focus.
      if (item.kind === 'aux-settings')
        await chrome.tabs.create({url: chrome.runtime.getURL(item.url), windowId: context.windowId, active: true});
      else await commit(item, context, {chrome, text, copy, loadDaemon: async () => daemon, now: Date.now});
    },
  };
}

type LauncherHostBase = ReturnType<typeof createLauncher>;
type LauncherLearningKeys = 'power' | 'icons' | 'querySignals' | 'embedBatch' | 'readLedger' | 'rankingChanges' | 'recordCommit' | 'recordTabOverride' | 'playbooks' | 'teach' | 'runPlaybook' | 'toggleTeach';
export type LauncherHost = {slipstreamPreferences?: SlipstreamPreferences; startLive?(): Promise<void>; widgets?: import('../widgets/surface.ts').WidgetHost} & Omit<LauncherHostBase, LauncherLearningKeys> & Partial<Pick<LauncherHostBase, LauncherLearningKeys>>;
