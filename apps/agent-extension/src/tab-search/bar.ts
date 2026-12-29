import type {AuxChrome, Bookmark, ClosedSession, CommandInvocation, Extension, HostReply, Tab, Visit} from '../platform/chrome.ts';
import {profileIdsOf} from '../platform/binding.ts';
import type {Daemon} from '../platform/daemon.ts';
import {auxAddress} from '../platform/pages.ts';
import {browserTabs, recentChats, searchChats, type ChatPreview} from './chats.ts';
import {askChatActions, chatShownAt, type ChatActionsReply, type Sender} from '../chat/keys/remote.ts';
import {namedByPaste} from '../platform/aux-links.ts';
import {MESSAGE_QUERY_MIN, resolvePasted, searchMessages, type MessageHit, type Pasted} from './messages.ts';
import type {NativeSession} from '../continue/native-sessions.ts';
import {commit as commitClosing, opensInGhost} from './commit.ts';
import {asContextReply, withExperiments, type CommandContext} from './context.ts';
import {ALL_ON, readExperiments} from '../platform/experiments.ts';
import {fileSections, isValidStem, stemOf, type FilesView, type PreparedRename, type Receipt} from './files.ts';
import {formatDurationMs, parseInlineParamInput, requiredMissingParams, type CompiledPlaybook, type ParamValue, type PlaybookRunResult, type TeachStatus} from '../platform/playbooks.ts';
import type {ClosingItem, Item, RecentFile, Section} from './items.ts';
import {clampSelection, stepSelection} from './keyboard.ts';
import {SCHEME_KEY} from './scheme.ts';
import {hasNoModel} from '../chat/composer/no-model.ts';
import {buildSections, connectModelRow} from './sections.ts';
import {siteIndex, type Page, type SiteIndex} from './sites.ts';
import {SCOPE_TITLES, scopeForKey, type Scope} from './scopes.ts';
import {translator, type StringName} from './strings.ts';
import {candidateFeatures} from '../search/candidates.ts';
import {prepareQuery, routerLexicalTier, scoreLexical} from '../search/lexical.ts';
import {ledgerKey, readRankingLedger, recordCommit, recordTabOverride, type RankingLedger, type RankingStorage} from '../search/ledger.ts';
import {createSemanticCache, isCacheableResult, type SemanticCache} from '../search/semantic-cache.ts';
import type {QuerySignalsReply} from '../search/types.ts';

const SEARCH_PAUSE_MS = 80;
/** Delay before showing the "In messages" loading skeleton so fast searches never flash a placeholder section. */
const MESSAGE_SKELETON_DELAY_MS = 220;
const CLOSED_SESSIONS_FETCHED = 25;
const SEARCH_ROWS = 50;
/** How long a Return waits for the daemon's chats: one that is slower is left out, rather than holding the bar (5.4). */
const CHATS_WAIT_MS = 3_000;
/** Bucket `env.now()` for relative timestamps so arrow keys and hover reuse the built list. */
const RELATIVE_TIME_BUCKET_MS = 15_000;
/** The history the person's sites are read from (sites.ts): the pages of the last 90 days, the latest first. */
const SITE_HISTORY_MS = 90 * 86_400_000;
const SITE_HISTORY_PAGES = 3_000;

export type FieldSelection = 'all' | {text: string; start: number; end: number; direction: 'forward' | 'backward'};

/** A search source's last answer and the trimmed query it answers. */
type Found<Entry> = {query: string; entries: Entry[]};
const NOTHING_FOUND = {query: '', entries: []};
const CLEARED_SEARCH = {history: NOTHING_FOUND, bookmarks: NOTHING_FOUND, foundChats: NOTHING_FOUND, foundMessages: NOTHING_FOUND, searchingMessages: undefined, pasted: undefined, foundSessions: NOTHING_FOUND} satisfies Partial<BarState>;

/** While a newer query is searched, an older answer stands narrowed to it, so its rows stay put rather than leave and come back each keystroke. */
function narrowed<Entry>(found: Found<Entry>, query: string, words: (entry: Entry) => (string | undefined)[]): Entry[] {
  if (found.query === query) return found.entries;
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return found.entries.filter(entry => {
    const haystack = words(entry).join(' ').toLocaleLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

/** What the bar needs from the page around it. */
export type Env = {
  chrome: AuxChrome;
  /** The daemon client, in its own chunk so the first paint does not wait for it. */
  loadDaemon(): Promise<Daemon>;
  isHidden(): boolean;
  nextFrame(run: () => void): void;
  /** True once the editor can receive the next keystroke. */
  focusField(selection: FieldSelection): boolean;
  applyScheme(incognito?: boolean): void;
  close(): void;
  copy(text: string): Promise<void>;
  newId(): string;
  now(): number;
};

export type BarState = {
  field: string;
  /** Follows the field, except while an input method composes. */
  query: string;
  context: CommandContext | undefined;
  error: string;
  selected: number;
  /** The category ⌘1 to ⌘5 narrowed the bar to (section 4.6). */
  scope: Scope | undefined;
  /** Counts refreshes, so the same query is searched again after each one. */
  revision: number;
  settled: {query: string; revision: number; scope: Scope | undefined} | undefined;
  tabs: Tab[];
  closed: ClosedSession[];
  extensions: Extension[];
  /** The last 90 days of history, which the person's sites are read from. */
  visited: Visit[];
  /** Whether a model is connected; undefined until the daemon says. */
  hasModel: boolean | undefined;
  /** Whether the account has a swarm: until it has, the bar offers none of Swarm (it starts from /swarm in a chat). */
  hasSwarms: boolean;
  /** Backspace took the site's completion away; it stays away until more is typed (4.2b). */
  completionPrevented: boolean;
  bookmarks: Found<Bookmark>;
  history: Found<Visit>;
  accountId: number | undefined;
  recentChats: ChatPreview[];
  foundChats: Found<ChatPreview>;
  /** The messages found for a query, and the query still being searched for them. */
  foundMessages: Found<MessageHit>;
  searchingMessages: string | undefined;
  /** What a pasted link or ID names, for the query that names it. */
  pasted: {query: string; pasted: Pasted} | undefined;
  /** What the chat in front can do now, as its page said; none when no page answered. */
  chatActions: ChatActionsReply | undefined;
  /** Other tools' sessions found in the Other tools scope (Continue in Aux). */
  foundSessions: Found<NativeSession>;
  files: FilesView | undefined;
  playbooks: CompiledPlaybook[];
  teach: TeachStatus | undefined;
  playbookRun: {playbook: CompiledPlaybook; phase: 'params' | 'running' | 'done'; params?: Record<string, ParamValue>; result?: PlaybookRunResult; error?: string} | undefined;
  isAsking: boolean;
  /** The Ghost toggle: an address, search or page opened now opens in a Ghost (section 9.2). */
  ghost: boolean;
  ranking?: {ledger?: RankingLedger; signals?: QuerySignalsReply; semanticScores?: ReadonlyMap<string, number>; memories?: {id: string; title: string; subtitle: string; url: string; similarity?: number}[]};
};

export type Presentation = {
  sections: Section[];
  items: Item[];
  selectedItem: Item | undefined;
  placeholder: string;
  /** The scope the bar is narrowed to, where one applies. */
  scope: Scope | undefined;
  showsNoResults: boolean;
  /** The query, or the scope just chosen, has not been answered yet. */
  isSearching: boolean;
  /** Whether Tab can turn the bar to asking Aux here, and whether it has. */
  canAsk: boolean;
  isAsking: boolean;
  /** Whether the capsule says which way Tab goes: while asking, or once something is typed (4.3). */
  showsTabHint: boolean;
  /** Whether a Ghost can open from here, whether the toggle shows (once something is typed, and while it is on), whether
   * it is on, and whether the selected row opens in a Ghost. */
  canGhost: boolean;
  showsGhost: boolean;
  ghost: boolean;
  opensInGhost: boolean;
  /** The whole text the field would hold with the site's completion accepted; drawn after the caret (4.2b). */
  completion: string | undefined;
};

const INITIAL: BarState = {
  field: '',
  query: '',
  context: undefined,
  error: '',
  selected: 0,
  scope: undefined,
  ranking: undefined,
  revision: 0,
  settled: undefined,
  tabs: [],
  closed: [],
  extensions: [],
  visited: [],
  hasModel: undefined,
  hasSwarms: false,
  completionPrevented: false,
  ...CLEARED_SEARCH,
  accountId: undefined,
  recentChats: [],
  chatActions: undefined,
  files: undefined,
  playbooks: [],
  teach: undefined,
  playbookRun: undefined,
  isAsking: false,
  ghost: false,
};

/** The openings that can ask Aux: an address, a new tab or the commands, where the agent's ask command is on. */
const asksIn = (context: CommandContext | undefined): boolean =>
  (context?.mode === 'commands' || context?.mode === 'new-tab' || context?.mode === 'navigate') && context.commands.some(command => command.id === 'ask-aux' && command.enabled);

const waitedFor = (request: AbortController) => AbortSignal.any([request.signal, AbortSignal.timeout(CHATS_WAIT_MS)]);
const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

export type Bar = ReturnType<typeof createBar>;

export function createBar(env: Env) {
  const {chrome} = env;
  const host = chrome.auxBrowserPreferences;
  const text = translator(chrome.i18n.getMessage);

  type Listed = {
    context: BarState['context'];
    files: BarState['files'];
    playbooks: BarState['playbooks'];
    teach: BarState['teach'];
    playbookRun: BarState['playbookRun'];
    query: BarState['query'];
    scope: BarState['scope'];
    isAsking: BarState['isAsking'];
    tabs: BarState['tabs'];
    closed: BarState['closed'];
    extensions: BarState['extensions'];
    sites: SiteIndex;
    hasModel: BarState['hasModel'];
    hasSwarms: BarState['hasSwarms'];
    completionPrevented: BarState['completionPrevented'];
    history: BarState['history'];
    bookmarks: BarState['bookmarks'];
    accountId: BarState['accountId'];
    recentChats: BarState['recentChats'];
    foundChats: BarState['foundChats'];
    foundMessages: BarState['foundMessages'];
    searchingMessages: BarState['searchingMessages'];
    pasted: BarState['pasted'];
    chatActions: BarState['chatActions'];
    foundSessions: BarState['foundSessions'];
    ranking: BarState['ranking'];
    nowBucket: number;
    sections: Section[];
    items: Item[];
    indexById: Map<string, number>;
    placeholder: string;
    effectiveScope: Scope | undefined;
    canAsk: boolean;
    effectiveIsAsking: boolean;
  };

  let state = INITIAL;
  let listed: Listed | undefined;
  let presented: {state: BarState; nowBucket: number; value: Presentation} | undefined;
  const listeners = new Set<() => void>();

  let opening = 0;
  let documentId: string | undefined;
  let heldInvocations = new Map<string, CommandInvocation>();
  let switcherUpdate: CommandInvocation | undefined;
  let acceptedGeneration: string | undefined;
  let hasTyped = false;
  let wasReset = true;
  let isHandingOver = false;
  /** Settings › Experiments' switches, read with each opening's context. */
  let experiments = ALL_ON;
  let submitsWhenListed = false;
  let committingOpening: number | undefined;
  let selectedByUser: string | undefined;
  let fileActions = 0;
  let nameRequest: {accountId: number; profileId: string; requestId: string} | undefined;
  let refreshes = 0;
  let pendingRegularRefresh: number | undefined;
  let standingLoads: Promise<unknown> = Promise.resolve();
  let recentChatsRequest: AbortController | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let chatSearch: AbortController | undefined;
  let signalsTimer: ReturnType<typeof setTimeout> | undefined;
  let signalsSearch: AbortController | undefined;
  let semanticCache: SemanticCache | undefined;

  const isIncognito = (context = state.context) => context?.incognito === true || chrome.extension.inIncognitoContext;

  let sites: {visited: Visit[]; tabs: Tab[]; context: CommandContext | undefined; index: SiteIndex} | undefined;
  /** The person's sites, read again only when history, the tabs or the opening change. */
  function sitesOf(): SiteIndex {
    const {visited, tabs, context} = state;
    if (sites?.visited === visited && sites.tabs === tabs && sites.context === context) return sites.index;
    const incognito = isIncognito(context);
    const inWindow = incognito && context?.windowTabIds ? new Set(context.windowTabIds) : undefined;
    const eligibleTabs = context === undefined
      ? tabs.filter(tab => !tab.incognito)
      : tabs.filter(tab => Boolean(tab.incognito) === incognito && (!inWindow || (tab.id !== undefined && inWindow.has(tab.id))));
    const pages: Page[] = [
      ...(incognito ? [] : visited.flatMap(visit => (visit.url ? [{url: visit.url, title: visit.title, visits: visit.visitCount, typed: visit.typedCount, lastVisit: visit.lastVisitTime}] : []))),
      ...eligibleTabs.flatMap(tab => (tab.url ? [{url: tab.url, title: tab.title, isOpen: true}] : [])),
      ...(incognito ? [] : (context?.organization?.tabs.filter(tab => !tab.spaceId || tab.spaceId === context.organization?.activeSpaceId).map(tab => ({url: tab.url, title: tab.title, isOpen: true})) ?? [])),
    ];
    sites = {visited, tabs, context, index: siteIndex(pages)};
    return sites.index;
  }

  function listOf(now = env.now(), nowBucket = Math.floor(now / RELATIVE_TIME_BUCKET_MS)): Listed {
    if (
      listed &&
      listed.context === state.context &&
      listed.files === state.files &&
      listed.playbooks === state.playbooks &&
      listed.teach === state.teach &&
      listed.playbookRun === state.playbookRun &&
      listed.query === state.query &&
      listed.scope === state.scope &&
      listed.isAsking === state.isAsking &&
      listed.tabs === state.tabs &&
      listed.closed === state.closed &&
      listed.extensions === state.extensions &&
      listed.sites === sitesOf() &&
      listed.hasModel === state.hasModel &&
      listed.hasSwarms === state.hasSwarms &&
      listed.completionPrevented === state.completionPrevented &&
      listed.history === state.history &&
      listed.bookmarks === state.bookmarks &&
      listed.accountId === state.accountId &&
      listed.recentChats === state.recentChats &&
      listed.foundChats === state.foundChats &&
      listed.foundMessages === state.foundMessages &&
      listed.searchingMessages === state.searchingMessages &&
      listed.pasted === state.pasted &&
      listed.chatActions === state.chatActions &&
      listed.foundSessions === state.foundSessions &&
      listed.ranking === state.ranking &&
      listed.nowBucket === nowBucket
    )
      return listed;
    const {context, files, playbookRun, query} = state;
    const mode = context?.mode;
    const searched = query.trim();
    const canAsk = asksIn(context) && !files && !playbookRun;
    const effectiveIsAsking = canAsk && state.isAsking;
    const missingParams = playbookRun ? requiredMissingParams(playbookRun.playbook) : [];
    // Asking Aux, the list is the one way on: the words go to a new chat, on the default model.
    // With no model connected, the one way on is connecting one, said as soon as Tab is pressed.
    const sections: Section[] = effectiveIsAsking
      ? state.hasModel === false
        ? [{id: 'aux-ask-query', title: '', items: [connectModelRow(text)]}]
        : searched
          ? [{id: 'aux-ask-query', title: '', items: [{id: 'aux-ask-query', kind: 'aux-ask-query', text: query, title: text('askAux'), subtitle: query, actionLabel: text('actionSend')}]}]
          : []
      : playbookRun
          ? [
              {
                id: 'aux-playbook-run',
                title: playbookRun.playbook.name,
                items: playbookRun.phase === 'params'
                  ? [
                      {
                        id: 'aux-playbook-submit',
                        kind: 'aux-playbook-submit',
                        title: text('runFastAction', playbookRun.playbook.name),
                        subtitle: text('playbookParamHint', missingParams.map(p => `${p.name}=…`).join(' ')),
                        actionLabel: text('actionRun'),
                      },
                      {id: 'aux-playbook-back', kind: 'aux-playbook-back', title: text('backToCommands')},
                    ]
                  : playbookRun.phase === 'running'
                    ? [
                        {
                          id: 'aux-playbook-running',
                          kind: 'note',
                          title: `Running ${playbookRun.playbook.name}…`,
                          subtitle: playbookRun.playbook.target,
                        },
                      ]
                    : (() => {
                        const res = playbookRun.result;
                        const out = res?.output;
                        const ok = res?.ok !== false && !playbookRun.error;
                        const elapsed = formatDurationMs(res?.durationMs);
                        const statusHead = ok
                          ? (res?.repaired ? 'Self-healed & completed' : 'Completed')
                          : 'Failed';
                        const meta = [statusHead, elapsed, res ? (res.llmCalls === 0 ? '$0' : `${res.llmCalls} repair`) : undefined].filter(Boolean).join(' · ');
                        const summaryText = playbookRun.error || res?.error || out?.summary || (res?.steps?.length ? `${res.steps.length} ${res.steps.length === 1 ? 'step' : 'steps'} completed` : 'Done');
                        const copyText = out?.text || out?.summary || res?.error || playbookRun.error;
                        const rows: Item[] = [];
                        if (out?.url) {
                          rows.push({
                            id: 'aux-playbook-open-url',
                            kind: 'aux-playbook-open-url',
                            url: out.url,
                            title: out.title || out.url,
                            subtitle: `${meta} — ${summaryText}`,
                            actionLabel: text('actionOpen'),
                          });
                        } else {
                          rows.push({
                            id: 'aux-playbook-outcome',
                            kind: copyText ? 'aux-playbook-copy' : 'note',
                            ...(copyText ? {text: copyText, actionLabel: text('actionCopy')} : {}),
                            title: meta,
                            subtitle: summaryText,
                          } as Item);
                        }
                        if (copyText && out?.url) {
                          rows.push({
                            id: 'aux-playbook-copy',
                            kind: 'aux-playbook-copy',
                            text: copyText,
                            title: 'Copy output',
                            subtitle: (out.text || summaryText).slice(0, 120),
                            actionLabel: text('actionCopy'),
                          });
                        }
                        rows.push({
                          id: 'aux-playbook-view-settings',
                          kind: 'aux-playbook-view-settings',
                          playbookId: playbookRun.playbook.id,
                          title: 'View full output & steps',
                          subtitle: 'Open Fast Actions in Settings',
                          actionLabel: text('actionOpen'),
                        });
                        rows.push({
                          id: 'aux-playbook-rerun',
                          kind: 'aux-playbook-rerun',
                          title: text('runFastAction', playbookRun.playbook.name),
                          actionLabel: text('actionRun'),
                        });
                        rows.push({id: 'aux-playbook-back', kind: 'aux-playbook-back', title: text('backToCommands')});
                        return rows;
                      })(),
              },
            ]
          : files
          ? fileSections(files, query, text)
          : buildSections(
              query,
              {
                ...state,
                history: narrowed(state.history, searched, visit => [visit.title, visit.url]),
                bookmarks: narrowed(state.bookmarks, searched, bookmark => [bookmark.title, bookmark.url]),
                chats: state.accountId === undefined ? undefined : {accountId: state.accountId, recent: state.recentChats, found: narrowed(state.foundChats, searched, chat => [chat.title])},
                chatActions: state.chatActions,
                messages: state.accountId === undefined ? undefined : {accountId: state.accountId, hits: narrowed(state.foundMessages, searched, hit => [hit.title, hit.snippet]), isSearching: state.searchingMessages === searched},
                pasted: state.accountId !== undefined && state.pasted?.query === searched ? {accountId: state.accountId, pasted: state.pasted.pasted} : undefined,
                sessions: state.accountId === undefined ? undefined : {accountId: state.accountId, found: narrowed(state.foundSessions, searched, session => [session.title, session.firstPrompt, session.cwd, session.branch])},
                playbooks: state.playbooks.length ? state.playbooks : undefined,
                teach: state.teach,
                extensionId: chrome.runtime.id,
                now,
                sites: sitesOf(),
                completionPrevented: state.completionPrevented,
                hasModel: state.hasModel,
                hasSwarms: state.hasSwarms,
                ranking: state.ranking,
              },
              text,
            );
    const items = sections.flatMap(section => section.items);
    const indexById = new Map<string, number>();
    for (let i = 0; i < items.length; i++) {
      const id = items[i]!.id;
      if (!indexById.has(id)) indexById.set(id, i);
    }
    const effectiveScope = files || playbookRun || effectiveIsAsking ? undefined : state.scope;
    const placeholderText = playbookRun
      ? (playbookRun.phase === 'params'
          ? text('placeholderPlaybookParams', missingParams.map(p => p.label).join(', '))
          : playbookRun.playbook.name)
      : text(
          effectiveIsAsking
            ? 'placeholderAsk'
            : effectiveScope
              ? SCOPE_TITLES[effectiveScope]
              : files?.kind === 'rename'
                ? 'placeholderRename'
                : files
                  ? 'placeholderFiles'
                  : mode === 'commands'
                    ? 'placeholderCommands'
                    : mode === 'new-tab' || mode === 'navigate'
                      ? 'placeholderAddress'
                      : 'placeholderTabs',
        );
    listed = {
      context,
      files,
      playbooks: state.playbooks,
      teach: state.teach,
      playbookRun,
      query,
      scope: state.scope,
      isAsking: state.isAsking,
      tabs: state.tabs,
      closed: state.closed,
      extensions: state.extensions,
      sites: sitesOf(),
      hasModel: state.hasModel,
      hasSwarms: state.hasSwarms,
      completionPrevented: state.completionPrevented,
      history: state.history,
      bookmarks: state.bookmarks,
      accountId: state.accountId,
      recentChats: state.recentChats,
      foundChats: state.foundChats,
      foundMessages: state.foundMessages,
      searchingMessages: state.searchingMessages,
      pasted: state.pasted,
      chatActions: state.chatActions,
      foundSessions: state.foundSessions,
      ranking: state.ranking,
      nowBucket,
      sections,
      items,
      indexById,
      placeholder: placeholderText,
      effectiveScope,
      canAsk,
      effectiveIsAsking,
    };
    return listed;
  }

  function present(): Presentation {
    const now = env.now();
    const nowBucket = Math.floor(now / RELATIVE_TIME_BUCKET_MS);
    if (presented?.state === state && presented.nowBucket === nowBucket) return presented.value;
    const current = listOf(now, nowBucket);
    const {query, settled} = state;
    const searched = query.trim();
    // "No results" that is up stays up while a longer query in the same scope is searched (more typed after the one that found
    // nothing), rather than going and coming back per keystroke. Any other query may find something, so it waits for its own
    // answer. A new scope clears `settled`, so its search starts without it.
    const found = settled?.query.trim() ?? '';
    const holdsNoResults = presented?.value.showsNoResults === true && settled !== undefined && settled.scope === state.scope && searched.length > found.length && searched.startsWith(found);
    const value: Presentation = {
      sections: current.sections,
      items: current.items,
      selectedItem: current.items[clampSelection(state.selected, current.items.length)],
      placeholder: current.placeholder,
      scope: current.effectiveScope,
      canAsk: current.canAsk,
      isAsking: current.effectiveIsAsking,
      showsTabHint: current.canAsk && (current.effectiveIsAsking || hasTypedText()),
      ...ghostOf(current.items[clampSelection(state.selected, current.items.length)], current.effectiveIsAsking),
      completion: completionOf(current.items, state),
      showsNoResults: !current.effectiveIsAsking && current.sections.length === 0 && !state.error && ((settled?.query === query && settled.revision === state.revision && settled.scope === state.scope) || holdsNoResults),
      isSearching: !querySettled(),
    };
    presented = {state, nowBucket, value};
    return value;
  }

  /** A Ghost can open where the host offers one and the bar opens pages: not asking Aux, not in the files. The toggle
   * shows there once something is typed, and stays while it is on (section 4.3). */
  function ghostOf(item: Item | undefined, isAsking: boolean) {
    const canGhost = state.context?.ghostAvailable === true && state.context.mode !== 'tabs' && !isAsking && !state.files && !state.playbookRun;
    const ghost = canGhost && state.ghost;
    return {canGhost, showsGhost: canGhost && (hasTypedText() || ghost), ghost, opensInGhost: ghost && opensInGhost(item)};
  }

  /** The address ⌘L opens with is the page's, not something typed (4.6). */
  function isPrefilled() {
    return !hasTyped && state.context?.mode === 'navigate' && state.field !== '' && state.field === state.context.activeUrl;
  }

  /** The field holds something the person typed: the Tab hint and the Ghost toggle come in with it (4.3, 9.2). */
  const hasTypedText = () => state.field !== '' && !isPrefilled();

  /** The site's completion shows while its row leads and is selected, in one line of finished (not composing) text. */
  function completionOf(items: readonly Item[], {field, query, selected, completionPrevented}: BarState): string | undefined {
    const first = items[0];
    if (first?.kind !== 'aux-site' || completionPrevented || field !== query || clampSelection(selected, items.length) !== 0) return undefined;
    return first.completion.length > field.length && first.completion.toLocaleLowerCase().startsWith(field.toLocaleLowerCase()) ? first.completion : undefined;
  }

  const querySettled = () => {
    const {query, revision, scope, files, playbookRun, settled} = state;
    return files || playbookRun || (!query.trim() && !scope) || scope === 'tabs' || scope === 'actions' ||
      (settled?.query === query && settled.revision === revision && settled.scope === scope);
  };

  function submitSelection() {
    if (committingOpening === opening || !isAccepted(state.context)) return;
    const {selectedItem, isAsking} = present();
    // Asking Aux lists its one row whatever the search finds, and the site comes from what the person already has, so
    // Return on either does not wait for the search.
    if (!querySettled() && state.context.mode !== 'tabs' && !isAsking && selectedItem?.kind !== 'aux-site') {
      submitsWhenListed = true;
      return;
    }
    submitsWhenListed = !selectedItem && !querySettled();
    if (selectedItem) return commit(selectedItem);
  }

  function set(patch: Partial<BarState>, picked?: string) {
    if (patch.selected !== undefined || ('context' in patch && patch.context === undefined)) selectedByUser = picked;
    state = {...state, ...patch};
    if (selectedByUser) {
      const index = listOf().indexById.get(selectedByUser) ?? -1;
      if (index < 0) {
        // The chosen row left the list (a newer answer dropped it): the selection goes back to the top, and a Return
        // waiting for that answer is dropped rather than committing a row nobody chose.
        selectedByUser = undefined;
        submitsWhenListed = false;
        state = {...state, selected: 0};
      } else if (state.selected !== index) state = {...state, selected: index};
    }
    for (const listener of listeners) listener();
    if (submitsWhenListed) void submitSelection();
  }

  const selectAll = () =>
    env.nextFrame(() => {
      if (!hasTyped && !isHandingOver) env.focusField('all');
    });

  const rankingStorage = () => {
    const context = state.context;
    if (!context || context.incognito) return undefined;
    return chrome.storage?.local as RankingStorage | undefined;
  };
  const rankingSpace = () => state.context?.organization?.activeSpaceId ?? 'default';

  function loadLedger(context: CommandContext) {
    const storage = chrome.storage?.local as RankingStorage | undefined;
    if (!storage || context.incognito) return;
    void readRankingLedger(storage, {spaceId: context.organization?.activeSpaceId ?? 'default', incognito: context.incognito}).then(ledger => {
      if (state.context?.generation !== context.generation) return;
      const learned = Object.keys(ledger.items).length > 0 || ledger.deltaWeights.some(Boolean) || ledger.askBias['cmd-t'] !== 0 || ledger.askBias.mini !== 0;
      if (learned || state.ranking?.ledger) set({ranking: {...state.ranking, ledger: learned ? ledger : undefined}});
    }).catch(() => {});
  }

  function semanticFor(context: CommandContext): SemanticCache {
    semanticCache ??= createSemanticCache({
      incognito: context.incognito,
      spaceId: context.organization?.activeSpaceId,
      onReset: () => {
        if (state.context?.generation === context.generation && state.ranking?.semanticScores)
          set({ranking: {...state.ranking, semanticScores: undefined}});
      },
      indexedDB: globalThis.indexedDB,
      daemon: {mutate: async (path, input) => (await env.loadDaemon()).mutate(path, input)},
    });
    return semanticCache;
  }

  function scheduleSignals(query: string, revision: number, scope: Scope | undefined) {
    clearTimeout(signalsTimer);
    signalsSearch?.abort();
    const searched = query.trim();
    const context = state.context;
    if (!searched || scope || !context || isIncognito(context) || (context.mode !== 'new-tab' && context.mode !== 'navigate') || state.files || state.playbookRun) return;
    const controller = (signalsSearch = new AbortController());
    const invocation = opening;
    const isCurrent = () => invocation === opening && state.query === query && state.revision === revision && state.scope === scope && !controller.signal.aborted;
    signalsTimer = setTimeout(() => {
      if (!isCurrent()) return;
      const currentItems = listOf().items.filter(item => !item.kind.startsWith('aux-ask') && item.kind !== 'aux-context-action' && item.kind !== 'aux-navigate');
      const maximumTier = Math.max(0, ...currentItems.map(item => scoreLexical(searched, {title: item.title, subtitle: item.subtitle, url: 'url' in item ? item.url : undefined}).tier));
      const topLexicalTier = routerLexicalTier(maximumTier);
      let daemon: Daemon | undefined;
      void Promise.resolve()
        .then(async () => {
          daemon = await env.loadDaemon();
          return await daemon.query('launcher.querySignals', {
            text: searched,
            context: {
              surface: 'cmd-t',
              pageAvailable: context.contextActions?.pageAvailable ?? false,
              selectedTabCount: context.contextActions?.selectedCount ?? 0,
              invokingApp: context.invokingApp,
              topLexicalTier,
            },
          }, controller.signal) as QuerySignalsReply;
        })
        .then(async signals => {
          if (!isCurrent()) return;
          if (!signals.available) {
            set({ranking: {...(state.ranking?.ledger ? {ledger: state.ranking.ledger} : {}), signals}});
            return;
          }
          const rows = listOf().items.filter(item => isCacheableResult(item.kind)).map(item => ({key: item.id, kind: item.kind, title: item.title, subtitle: item.subtitle ?? ''}));
          const cache = semanticFor(context);
          const accountId = state.accountId;
          const spaceId = context.organization?.activeSpaceId;
          void cache.prime(rows).then(() => {
            if (!isCurrent()) return;
            const semanticScores = cache.scoreSemantic(signals.vectorSq8, signals.scale, rows);
            if (!context.incognito) void cache.scheduleEmbedBatch(rows).catch(() => {});
            if (semanticScores.size > 0 || state.ranking?.semanticScores) {
              set({ranking: {...state.ranking, semanticScores}});
            }
          }).catch(() => {});
          const hits = daemon && signals.intentProbs[5] >= 0.45 && !context.incognito && accountId !== undefined && spaceId
            ? await daemon.query('launcher.recall', {text: searched, spaceId}, controller.signal).catch(() => undefined) as {path: string; title: string; excerpt: string; chunkId: string; similarity?: number}[] | undefined
            : undefined;
          const memories = hits
            ?.filter(hit => (hit.similarity ?? 0) >= 0.62)
            .map(hit => {
              const marker = '/memory/';
              const at = hit.path.lastIndexOf(marker);
              const file = at >= 0 ? hit.path.slice(at + marker.length) : undefined;
              const route = `/u/${accountId}/settings/memories/files${file ? `?path=${encodeURIComponent(file)}` : ''}`;
              return {id: hit.chunkId, title: hit.title, subtitle: hit.excerpt, url: `chrome-extension://${chrome.runtime.id}/${auxAddress(route)}`, similarity: hit.similarity};
            });
          if (!isCurrent()) return;
          set({
            ranking: {
              ...(state.ranking?.ledger ? {ledger: state.ranking.ledger} : {}),
              ...(state.ranking?.semanticScores ? {semanticScores: state.ranking.semanticScores} : {}),
              signals,
              ...(memories !== undefined ? {memories} : {}),
            },
          });
        })
        .catch(() => undefined);
    }, 40);
  }

  // ---- Openings (5.1) and the native field's hand-over (5.3)

  async function fetchContext() {
    const mine = opening;
    let reply;
    try {
      let answer;
      [answer, experiments] = await Promise.all([host.getCommandContext(), readExperiments(host)]);
      reply = withExperiments(asContextReply(answer), experiments);
      // The native sheet can reopen before its asynchronous focus check.
      // Never bind the new window to the preceding document's daemon client.
      if (mine === opening && reply.success && !isIncognito(reply) && chrome.auxAccount?.setProfileAccount) {
        const {documentChatSpace, reopenForChatSpace} = await import('../platform/document-space.ts');
        if (mine !== opening) return;
        const current = await documentChatSpace(chrome, reply.windowId);
        if (mine !== opening) return;
        if (reply.organization?.activeSpaceId && current?.spaceId !== reply.organization.activeSpaceId) return reopenForChatSpace();
      }
    } catch (failure) {
      if (mine === opening) set({error: messageOf(failure)});
      return;
    }
    if (mine !== opening) return;
    if (reply.paletteDocumentId && !documentId) {
      documentId = reply.paletteDocumentId;
      const held = heldInvocations.get(documentId);
      heldInvocations.clear();
      if (held) return invoked(held);
    }
    if (!reply.success) return set({error: reply.error});
    if (chrome.auxAccount?.setProfileAccount) loadTabs(refreshes);
    if (reply.nativeInput.active) return handOver(reply, mine);
    accept(reply);
  }

  function syncContextPrivacy(context: CommandContext) {
    const incognito = isIncognito(context);
    env.applyScheme(incognito);
    if (incognito) {
      pendingRegularRefresh = undefined;
      recentChatsRequest?.abort();
      chatSearch?.abort();
      clearTimeout(signalsTimer);
      signalsSearch?.abort();
      if (state.visited.length || state.closed.length || state.recentChats.length || state.history.entries.length || state.foundChats.entries.length || state.foundSessions.entries.length || state.accountId !== undefined || state.ranking !== undefined || state.playbooks.length || state.teach !== undefined || state.playbookRun !== undefined || state.scope === 'history' || state.scope === 'chats' || state.scope === 'sessions') {
        set({
          visited: [],
          closed: [],
          recentChats: [],
          history: NOTHING_FOUND,
          foundChats: NOTHING_FOUND,
          foundMessages: NOTHING_FOUND,
          searchingMessages: undefined,
          pasted: undefined,
          chatActions: undefined,
          foundSessions: NOTHING_FOUND,
          accountId: undefined,
          ranking: undefined,
          playbooks: [],
          teach: undefined,
          playbookRun: undefined,
          ...(state.scope === 'history' || state.scope === 'chats' || state.scope === 'sessions' ? {scope: undefined} : {}),
        });
      }
      return;
    }
    if (pendingRegularRefresh === refreshes) {
      pendingRegularRefresh = undefined;
      loadRegularStandingSources(refreshes);
    }
  }

  function accept(context: CommandContext) {
    if (switcherUpdate?.documentId === context.paletteDocumentId && switcherUpdate.generation === context.generation) {
      context = {...context, switcherAvailable: switcherUpdate.switcherAvailable};
    }
    acceptedGeneration = context.generation;
    syncContextPrivacy(context);
    loadLedger(context);
    loadChatActions(context);
    const address = context.mode === 'navigate' && !hasTyped && (wasReset || state.field === '') ? context.activeUrl : undefined;
    const firstContext = !state.context;
    set({context, ...(address && {field: address, query: address})});
    if (firstContext || address) scheduleSearch();
    if (address) selectAll();
  }

  /** What the chat in front can do: its tab's page is asked by the chat's ID, else this window's agent panel. */
  function loadChatActions(context: CommandContext) {
    if (isIncognito(context)) return;
    const chatId = chatShownAt(context.activeUrl, chrome.runtime.id);
    void askChatActions({spaceId: context.organization?.activeSpaceId, ...(chatId ? {chatId} : {windowId: context.windowId})}, chrome.runtime as Sender).then(chatActions => {
      if (acceptedGeneration === context.generation) set({chatActions});
    });
  }

  async function handOver(first: CommandContext, mine: number) {
    isHandingOver = true;
    syncContextPrivacy(first);
    for (let context = first; ; ) {
      const input = context.nativeInput;
      if (!input.active) return;
      // What was typed in the host's field counts as typed here: nothing may select or replace it.
      hasTyped ||= input.text !== '';
      set({context, field: input.text, query: input.text, selected: 0});
      scheduleSearch();
      if (!input.composing) {
        const [start, end] = [Math.min(input.selectionStart, input.selectionEnd), Math.max(input.selectionStart, input.selectionEnd)];
        const selection: FieldSelection = {text: input.text, start, end, direction: input.selectionStart > input.selectionEnd ? 'backward' : 'forward'};
        // A reused document is hidden while Aux verifies its Space. Until
        // Blink can actually focus the field, the native editor owns typing.
        // Its revision catches edits that arrive while we wait for the reveal.
        while (!env.focusField(selection)) {
          await new Promise<void>(resolve => env.nextFrame(resolve));
          if (mine !== opening) return;
        }
      }
      let acknowledged;
      try {
        acknowledged = withExperiments(asContextReply(await host.getCommandContext({generation: context.generation, inputRevision: input.revision})), experiments);
      } catch (failure) {
        if (mine !== opening) return;
        isHandingOver = false;
        submitsWhenListed = false;
        return set({error: messageOf(failure)});
      }
      if (mine !== opening) return;
      if (!acknowledged.success || acknowledged.generation !== context.generation) {
        isHandingOver = false;
        return set({error: text('errorInputChanged')});
      }
      if (acknowledged.nativeInput.active) {
        context = acknowledged;
        continue;
      }
      // Neither still typing nor accepted: the host has not decided, and nothing changes here.
      isHandingOver = false;
      if (!acknowledged.nativeInput.accepted) return;
      // Either editor can receive Return while focus moves. Both describe one
      // choice in this opening, so drain the request only once on acceptance.
      submitsWhenListed ||= acknowledged.nativeInput.submit === true && !state.isAsking;
      return accept(acknowledged);
    }
  }

  function invoked(invocation: CommandInvocation) {
    if (invocation.switcherAvailable !== undefined) {
      if (documentId && invocation.documentId !== documentId) return;
      switcherUpdate = invocation;
      const current = state.context;
      if (current && current.generation === invocation.generation) {
        set({context: {...current, switcherAvailable: invocation.switcherAvailable}});
      }
      return;
    }
    if (!documentId) {
      heldInvocations.set(invocation.documentId, invocation);
      return;
    }
    if (invocation.documentId !== documentId) return;
    // An edit in the native field also sends a show notice. The acknowledgement
    // already checks its revision and returns the latest text if it changed.
    // Restarting here would discard the sole reply carrying a native Return.
    if (invocation.shown && invocation.inputPending && isHandingOver) return;
    opening++;
    // A palette document can be reused. Invalidate every read, including
    // browser APIs that do not accept an AbortSignal, before publishing state.
    refreshes++;
    pendingRegularRefresh = undefined;
    recentChatsRequest?.abort();
    clearTimeout(searchTimer);
    chatSearch?.abort();
    clearTimeout(signalsTimer);
    signalsSearch?.abort();
    semanticCache?.close();
    semanticCache = undefined;
    acceptedGeneration = undefined;
    isHandingOver = false;
    fileActions++;
    cancelNameRequest();
    if (!invocation.shown) {
      submitsWhenListed = false;
      return set(INITIAL);
    }
    // A native edit also sends a show notice. It can arrive after we have copied the
    // text but before its acknowledgement. A later refresh must not select that paste.
    wasReset = !invocation.inputPending;
    if (wasReset) {
      hasTyped = false;
      submitsWhenListed = false;
    }
    // Only native typing in flight survives a show. Never carry the previous
    // Space's results into a new opening, even if a replacement source fails.
    set(wasReset ? INITIAL : {...INITIAL, field: state.field, query: state.query});
    // A reused sheet may still have its footer or Ghost button focused. Restore the
    // editor before the first edit command, without interrupting native composition.
    if (wasReset) env.focusField('all');
    void fetchContext();
    refresh();
  }

  // ---- Sources (5.2) and searching (5.4)

  function loadRegularStandingSources(mine: number) {
    recentChatsRequest?.abort();
    const chats = (recentChatsRequest = new AbortController());
    const keep = <Value>(read: () => Promise<Value>, patch: (value: Value) => Partial<BarState>) =>
      Promise.resolve()
        .then(read)
        .then(value => void (mine === refreshes && !isIncognito() && set(patch(value))));
    const regularStanding = Promise.allSettled([
      keep(() => chrome.sessions.getRecentlyClosed({maxResults: CLOSED_SESSIONS_FETCHED}), closed => ({closed})),
      keep(
        async () => {
          const daemon = await env.loadDaemon();
          // One limit for the account and the route: a binding served from the last one is not kept, so asking again
          // reaches the daemon, and a busy daemon must not hold a waiting Return past it (5.4).
          const waited = waitedFor(chats);
          const {accountId} = await daemon.binding(waited);
          return {accountId, recentChats: await recentChats(daemon, waited)};
        },
        loaded => loaded,
      ),
    ]);
    standingLoads = Promise.allSettled([standingLoads, regularStanding]);
    // In the background, not part of a search settling: the history the person's sites are read from, and whether a
    // model is connected to answer Ask (a failure leaves each as it was).
    void keep(() => chrome.history.search({text: '', maxResults: SITE_HISTORY_PAGES, startTime: env.now() - SITE_HISTORY_MS}), visited => ({visited})).catch(() => {});
    void keep(
      async () => {
        const daemon = await env.loadDaemon();
        const waited = waitedFor(chats);
        const {accountId} = await daemon.binding(waited);
        return {hasModel: !hasNoModel((await daemon.query('models.listAvailable', {accountId}, waited)) as unknown[] | undefined)};
      },
      loaded => loaded,
    ).catch(() => {});
    void keep(
      async () => {
        const daemon = await env.loadDaemon();
        const waited = waitedFor(chats);
        const {accountId} = await daemon.binding(waited);
        // An account whose swarms are all archived still has Swarms to go to.
        const listed = async (archived: boolean) => (((await daemon.query('swarm.list', {accountId, ...(archived ? {archived} : {})}, waited)) as {swarms?: unknown[]} | undefined)?.swarms?.length ?? 0) > 0;
        return {hasSwarms: (await listed(false)) || (await listed(true))};
      },
      loaded => loaded,
    ).catch(() => {});
    void keep(
      async () => {
        const daemon = await env.loadDaemon();
        const waited = waitedFor(chats);
        const {accountId} = await daemon.binding(waited);
        const [playbooks, teach] = await Promise.all([
          (daemon.query('playbooks.list', {accountId}, waited) as Promise<CompiledPlaybook[]>).catch(() => []),
          (daemon.query('playbooks.teachStatus', {accountId}, waited) as Promise<TeachStatus>).catch(() => undefined),
        ]);
        return {playbooks: Array.isArray(playbooks) ? playbooks : [], teach};
      },
      loaded => loaded,
    ).catch(() => {});
  }

  function loadTabs(mine: number) {
    const tabs = browserTabs(chrome, {}).then(tabs => {
      if (mine === refreshes) set({tabs});
    });
    standingLoads = Promise.allSettled([standingLoads, tabs]);
  }

  function refresh() {
    if (env.isHidden()) return;
    selectAll();
    const mine = ++refreshes;
    recentChatsRequest?.abort();
    // A source that fails keeps the list it had; one from a superseded refresh is dropped.
    const keep = <Value>(read: () => Promise<Value>, patch: (value: Value) => Partial<BarState>) =>
      Promise.resolve()
        .then(read)
        .then(value => void (mine === refreshes && set(patch(value))));
    standingLoads = Promise.allSettled([
      keep(() => chrome.management.getAll(), extensions => ({extensions})),
    ]);
    // Aux tabs can carry chat titles. Resolve their Space first in the native browser.
    if (state.context || !chrome.auxAccount?.setProfileAccount) loadTabs(mine);
    // Defer regular-profile standing sources (sessions, history, daemon chats) until the opening's
    // context confirms this is not a spanning-mode Incognito command bar.
    if (state.context === undefined && !chrome.extension.inIncognitoContext) {
      pendingRegularRefresh = mine;
    } else if (!isIncognito()) {
      pendingRegularRefresh = undefined;
      loadRegularStandingSources(mine);
    } else {
      pendingRegularRefresh = undefined;
    }
    env.applyScheme(isIncognito());
    set({revision: state.revision + 1});
    scheduleSearch();
  }

  function scheduleSearch() {
    clearTimeout(searchTimer);
    chatSearch?.abort();
    const {query, revision, scope} = state;
    const searched = query.trim();
    // With nothing typed, only a scope lists anything beyond the standing sources: its category's recent entries.
    scheduleSignals(query, revision, scope);
    if (!state.context || state.files || state.playbookRun || (!searched && !scope)) return;
    const incognito = isIncognito();
    const named = searched ? namedByPaste(searched) : undefined;
    const chats = (chatSearch = new AbortController());
    const isCurrent = () => !chats.signal.aborted && state.query === query && state.revision === revision && state.scope === scope;
    const keep = <Value>(read: () => Promise<Value>, patch: (value: Value) => Partial<BarState>) =>
      Promise.resolve()
        .then(read)
        .then(value => void (isCurrent() && set(patch(value))));
    searchTimer = setTimeout(() => {
      const currentIncognito = incognito || isIncognito();
      void Promise.allSettled([
        // The chat search route needs a query; with none the recent chats stand.
        !currentIncognito && (!scope || scope === 'chats') && searched && keep(async () => searchChats(await env.loadDaemon(), searched, SEARCH_ROWS, waitedFor(chats)), entries => ({foundChats: {query: searched, entries}})),
        // Other tools' sessions are read only in their scope: newest first with nothing typed.
        !currentIncognito && scope === 'sessions' && keep(async () => {
          const daemon = await env.loadDaemon();
          const waited = waitedFor(chats);
          const {accountId} = await daemon.binding(waited);
          return ((await daemon.query('nativeSessions.list', {accountId, ...(searched ? {query: searched} : {}), limit: SEARCH_ROWS}, waited)) as {sessions: NativeSession[]}).sessions;
        }, entries => ({foundSessions: {query: searched, entries}})),
        !currentIncognito && (!scope || scope === 'history') && keep(() => chrome.history.search({text: searched, maxResults: SEARCH_ROWS, startTime: 0}), entries => ({history: {query: searched, entries}})),
        (!scope || scope === 'bookmarks') && keep(() => (searched ? chrome.bookmarks.search(searched) : chrome.bookmarks.getRecent(SEARCH_ROWS)), entries => ({bookmarks: {query: searched, entries}})),
        // The words in the chats' messages (a pasted ID or link is no words), and what a pasted one names.
        !currentIncognito && (!scope || scope === 'chats') && searched.length >= MESSAGE_QUERY_MIN && !named && messageSearch(searched, chats.signal, isCurrent),
        !currentIncognito && !scope && named && named.kind !== 'continue' && keep(async () => {
          const daemon = await env.loadDaemon();
          return resolvePasted(daemon, (await daemon.binding()).accountId, named, waitedFor(chats));
        }, pasted => ({pasted: pasted && {query: searched, pasted}})),
        standingLoads,
      ]).then(() => void (isCurrent() && set({settled: {query, revision, scope}})));
    }, SEARCH_PAUSE_MS);
  }

  /** The messages holding the words; if the search takes longer than a beat, "In messages" shows that it is looking. */
  async function messageSearch(searched: string, signal: AbortSignal, isCurrent: () => boolean) {
    let finished = false;
    const skeletonTimer = setTimeout(() => {
      if (!finished && !signal.aborted && isCurrent()) set({searchingMessages: searched});
    }, MESSAGE_SKELETON_DELAY_MS);
    const stopSkeleton = () => {
      finished = true;
      clearTimeout(skeletonTimer);
    };
    signal.addEventListener('abort', stopSkeleton, {once: true});
    try {
      const daemon = await env.loadDaemon();
      const entries = await searchMessages(daemon, (await daemon.binding(signal)).accountId, searched, SEARCH_ROWS, AbortSignal.any([signal, AbortSignal.timeout(CHATS_WAIT_MS)]));
      stopSkeleton();
      if (isCurrent()) set({foundMessages: {query: searched, entries}, ...(state.searchingMessages !== undefined ? {searchingMessages: undefined} : {})});
    } catch {
      stopSkeleton();
      if (isCurrent() && state.searchingMessages !== undefined) set({searchingMessages: undefined});
    } finally {
      signal.removeEventListener('abort', stopSkeleton);
    }
  }

  /** The last answers stand, narrowed to the new query, until its own arrive (`narrowed`). */
  function setQuery(query: string) {
    submitsWhenListed = false;
    const ledger = state.ranking?.ledger;
    // Backspace took the completion away until more is typed.
    const completionPrevented = state.completionPrevented && query.length <= state.query.length;
    // Intent, recalled memories and cosine scores belong only to the exact query.
    const ranking = ledger ? {ledger} : undefined;
    set({field: query, query, selected: 0, completionPrevented, ranking});
    scheduleSearch();
  }

  /** Narrows the bar to `scope`, keeping what is typed; undefined widens it again. */
  function chooseScope(scope: Scope | undefined) {
    submitsWhenListed = false;
    // The address ⌘L opens with is the page's, not something typed: a scope lists its whole category instead of
    // searching it for that address (which found nothing in Bookmarks).
    set({scope, selected: 0, settled: undefined, ranking: state.ranking?.ledger ? {ledger: state.ranking.ledger} : undefined, ...CLEARED_SEARCH, ...(scope && isPrefilled() ? {field: '', query: ''} : {})});
    scheduleSearch();
  }

  // ---- Committing (9) and the recent-files views (7)

  const isAccepted = (context: CommandContext | undefined): context is CommandContext => context !== undefined && context.generation === acceptedGeneration;

  /** One commit at a time, only in an accepted opening; the bar closes if it is still the same opening. */
  async function closing(act: (context: CommandContext) => Promise<unknown>) {
    const {context} = state;
    if (committingOpening === opening || !isAccepted(context)) return;
    const mine = opening;
    committingOpening = mine;
    set({error: ''});
    try {
      await act(context);
      if (mine === opening) env.close();
    } catch (failure) {
      if (mine === opening) set({error: messageOf(failure)});
    } finally {
      if (committingOpening === mine) committingOpening = undefined;
    }
  }

  /** An action that keeps the bar open. A newer one, a hide or a reopen drops this one's result and error. */
  async function staying(act: (context: CommandContext, isCurrent: () => boolean) => Promise<Partial<BarState> | void>) {
    const {context} = state;
    if (!isAccepted(context)) return;
    const mine = opening;
    const action = ++fileActions;
    const isCurrent = () => mine === opening && action === fileActions;
    cancelNameRequest();
    set({error: ''});
    try {
      const patch = await act(context, isCurrent);
      if (isCurrent() && patch) set(patch);
    } catch (failure) {
      if (isCurrent()) set({error: messageOf(failure)});
    }
  }

  const done = <Reply extends HostReply>(reply: Reply, fallback: StringName): Reply => {
    if (!reply.success) throw new Error(reply.error || text(fallback));
    return reply;
  };

  async function listFiles({generation}: CommandContext): Promise<Partial<BarState>> {
    const reply = done(await host.listRecentFiles({generation}), 'errorFileAction');
    return {files: {kind: 'list', files: (reply.files ?? []) as RecentFile[], receipts: (reply.receipts ?? []) as Receipt[]}, field: '', query: '', selected: 0};
  }

  /** The done view after a rename or its undo; both replies carry the same fields. */
  const renamed = (reply: Record<string, unknown>): Partial<BarState> => ({
    files: {kind: 'done', filename: String(reply.filename), receiptId: String(reply.receiptId), isUndone: reply.undone === true},
    field: '',
    query: '',
    selected: 0,
  });

  function cancelNameRequest() {
    const request = nameRequest;
    if (!request) return;
    nameRequest = undefined;
    // Best effort: the daemon drops the request by itself when its answer is never collected.
    void env
      .loadDaemon()
      .then(daemon => daemon.mutate('models.downloadNameCancel', request))
      .catch(() => {});
  }

  async function suggestName(prepared: PreparedRename, context: CommandContext, isCurrent: () => boolean): Promise<Partial<BarState> | void> {
    const daemon = await env.loadDaemon();
    const binding = await daemon.binding();
    const [profileId] = profileIdsOf(binding);
    if (binding.accountId !== prepared.accountId || !profileId) throw new Error(text('errorProfileChanged'));
    const request = (nameRequest = {accountId: binding.accountId, profileId, requestId: env.newId()});
    const {stem} = (await daemon.mutate('models.downloadNameProposal', {...request, filename: prepared.filename, mime: prepared.mime, sourceHost: prepared.sourceHost})) as {stem: string};
    if (nameRequest === request) nameRequest = undefined;
    if (!isCurrent()) return;
    const [latest, bindingNow] = [asContextReply(await host.getCommandContext()), await daemon.binding()];
    if (!latest.success || latest.generation !== context.generation || bindingNow.accountId !== request.accountId || profileIdsOf(bindingNow)[0] !== profileId)
      throw new Error(text('errorFileReviewExpired'));
    if (!isValidStem(stem)) throw new Error(text('errorStem'));
    env.nextFrame(() => isCurrent() && env.focusField('all'));
    return {field: stem, query: stem};
  }

  function commit(item: Item): Promise<void> | void {
    const {files} = state;
    switch (item.kind) {
      case 'note':
        return;
      case 'aux-scope':
        return chooseScope(item.scope);
      case 'aux-files-open':
      case 'aux-files-list':
        return staying(listFiles);
      case 'aux-files-back':
        fileActions++;
        cancelNameRequest();
        return set({files: undefined, field: '', query: '', selected: 0, error: ''});
      case 'aux-file':
        return staying(async ({generation}, isCurrent) => {
          if (item.file.source === 'chosen') return void done(await host.revealRecentFile({generation, downloadId: item.file.id}), 'errorFileAction');
          const prepared = done(await host.prepareDownloadRename({generation, downloadId: item.file.id}), 'errorFileAction') as unknown as PreparedRename;
          const stem = stemOf(prepared);
          env.nextFrame(() => isCurrent() && env.focusField('all'));
          return {files: {kind: 'rename', prepared}, field: stem, query: stem, selected: 0};
        });
      case 'aux-rename-apply':
        return staying(async ({generation}) => {
          if (files?.kind !== 'rename') return;
          if (!isValidStem(state.query)) throw new Error(text('errorStem'));
          return renamed(done(await host.applyDownloadRename({generation, capability: files.prepared.capability, stem: state.query}), 'errorFileAction'));
        });
      case 'aux-rename-suggest':
        return staying(async (context, isCurrent) => (files?.kind === 'rename' ? suggestName(files.prepared, context, isCurrent) : undefined));
      case 'aux-rename-drag':
        return staying(async ({generation}) => {
          if (files?.kind === 'rename') done(await host.dragRecentFile({generation, downloadId: files.prepared.downloadId}), 'errorFileAction');
        });
      case 'aux-rename-undo':
      case 'aux-receipt-undo':
        return staying(async ({generation}) => {
          const receiptId = item.kind === 'aux-receipt-undo' ? item.receiptId : files?.kind === 'done' ? files.receiptId : undefined;
          if (!receiptId) return;
          return renamed(done(await host.undoDownloadRename({generation, receiptId}), 'errorFileAction'));
        });
      case 'aux-playbook': {
        const missing = requiredMissingParams(item.playbook);
        if (missing.length > 0) {
          env.nextFrame(() => env.focusField('all'));
          return set({playbookRun: {playbook: item.playbook, phase: 'params'}, field: '', query: '', selected: 0, error: ''});
        }
        return staying(async () => {
          set({playbookRun: {playbook: item.playbook, phase: 'running'}, field: '', query: '', selected: 0, error: ''});
          const daemon = await env.loadDaemon();
          const {accountId} = await daemon.binding();
          const result = (await daemon.mutate('playbooks.run', {accountId, id: item.playbook.id})) as PlaybookRunResult;
          return {playbookRun: {playbook: item.playbook, phase: 'done', result, ...(result?.ok === false ? {error: result.error || text('errorNotCompleted')} : {})}, selected: 0};
        });
      }
      case 'aux-playbook-back':
        return set({playbookRun: undefined, field: '', query: '', selected: 0, error: ''});
      case 'aux-playbook-submit': {
        const activeRun = state.playbookRun;
        if (!activeRun) return;
        const missing = requiredMissingParams(activeRun.playbook);
        const parsed = parseInlineParamInput(state.query, missing);
        const stillMissing = missing.filter(param => parsed[param.name] === undefined || parsed[param.name] === '');
        if (stillMissing.length > 0) {
          return set({error: text('placeholderPlaybookParams', stillMissing.map(param => param.label).join(', '))});
        }
        return staying(async () => {
          set({playbookRun: {playbook: activeRun.playbook, phase: 'running', params: parsed}, field: '', query: '', selected: 0, error: ''});
          const daemon = await env.loadDaemon();
          const {accountId} = await daemon.binding();
          const result = (await daemon.mutate('playbooks.run', {accountId, id: activeRun.playbook.id, params: parsed})) as PlaybookRunResult;
          return {playbookRun: {playbook: activeRun.playbook, phase: 'done', params: parsed, result, ...(result?.ok === false ? {error: result.error || text('errorNotCompleted')} : {})}, selected: 0};
        });
      }
      case 'aux-playbook-rerun': {
        const activeRun = state.playbookRun;
        if (!activeRun) return;
        return staying(async () => {
          set({playbookRun: {playbook: activeRun.playbook, phase: 'running', params: activeRun.params}, field: '', query: '', selected: 0, error: ''});
          const daemon = await env.loadDaemon();
          const {accountId} = await daemon.binding();
          const result = (await daemon.mutate('playbooks.run', {accountId, id: activeRun.playbook.id, ...(activeRun.params ? {params: activeRun.params} : {})})) as PlaybookRunResult;
          return {playbookRun: {playbook: activeRun.playbook, phase: 'done', params: activeRun.params, result, ...(result?.ok === false ? {error: result.error || text('errorNotCompleted')} : {})}, selected: 0};
        });
      }
      case 'aux-playbook-open-url':
        return closing(async ({windowId, incognito}) => {
          await chrome.tabs.create({...(incognito ? {} : {windowId}), url: item.url, active: true});
        });
      case 'aux-playbook-copy':
        return closing(async () => {
          await env.copy(item.text);
        });
      case 'aux-playbook-view-settings':
        return closing(async ({windowId, incognito}) => {
          const daemon = await env.loadDaemon();
          const {accountId} = await daemon.binding();
          const url = chrome.runtime.getURL(auxAddress(`/u/${accountId}/settings/memory?playbook=${encodeURIComponent(item.playbookId)}`));
          await chrome.tabs.create({...(incognito ? {} : {windowId}), url, active: true});
        });
      case 'aux-teach-toggle':
        return closing(async () => {
          const runtime = chrome.runtime as {sendMessage?: (msg: object) => Promise<unknown>};
          const msgType = item.cancel ? 'aux-teach:cancel' : item.active ? 'aux-teach:stop' : 'aux-teach:start';
          if (typeof runtime.sendMessage === 'function') {
            try {
              await runtime.sendMessage({type: msgType});
              return;
            } catch {
              // Fall back directly to daemon mutation if worker listener is unavailable.
            }
          }
          const daemon = await env.loadDaemon();
          const {accountId} = await daemon.binding();
          const mutation = item.cancel ? 'playbooks.teachCancel' : item.active ? 'playbooks.teachStop' : 'playbooks.teachStart';
          await daemon.mutate(mutation, {accountId});
        });
      default: {
        const closingItem: ClosingItem = item;
        const {ghost, opensInGhost} = ghostOf(item, state.isAsking);
        const storage = opensInGhost || isPrefilled() ? undefined : rankingStorage();
        const {query, ranking} = state;
        const top = present().items[0];
        return closing(async context => {
          await commitClosing(closingItem, context, {chrome, text, copy: env.copy, loadDaemon: env.loadDaemon, now: env.now}, ghost);
          // Keyboard and pointer choices teach the same model. A failed action
          // teaches nothing, even if the palette reopened during the commit.
          if (!storage || !query.trim()) return;
          const preparedQuery = prepareQuery(query);
          const features = (entry: Item) => candidateFeatures({
            item: entry, preparedQuery, surface: 'cmd-t', ledger: ranking?.ledger, semanticScores: ranking?.semanticScores,
            intentProbs: ranking?.signals?.available ? ranking.signals.intentProbs : undefined, invokingApp: context.invokingApp, now: env.now(),
          });
          const comparison = top && top.id !== item.id ? {winner: features(item), displaced: features(top), surface: 'cmd-t' as const} : undefined;
          void recordCommit(storage, item.id, query, {spaceId: context.organization?.activeSpaceId}, comparison).catch(() => {});
        });
      }
    }
  }

  return {
    text,
    present,
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Listens to the host and loads the first opening; returns what undoes the listening. */
    start() {
      const storageChanged = (changes: Record<string, unknown>) => {
        if (SCHEME_KEY in changes) env.applyScheme(isIncognito());
        if (ledgerKey(rankingSpace()) in changes && state.context && !state.context.incognito) loadLedger(state.context);
      };
      host.onCommandInvocation.addListener(invoked);
      chrome.storage.local.onChanged.addListener(storageChanged);
      void fetchContext();
      refresh();
      return () => {
        opening++;
        host.onCommandInvocation.removeListener(invoked);
        chrome.storage.local.onChanged.removeListener(storageChanged);
        clearTimeout(searchTimer);
        clearTimeout(signalsTimer);
        signalsSearch?.abort();
      };
    },
    refresh,
    typed(value: string, isComposing: boolean) {
      hasTyped = true;
      if (isComposing) set({field: value});
      else setQuery(value);
    },
    compositionEnded: setQuery,
    /** Tab turns the bar to asking Aux and back, where it can ask. Says whether the key was the bar's. */
    askKey(press: {key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean}): boolean {
      if (press.key !== 'Tab' || press.metaKey || press.ctrlKey || press.altKey || press.isComposing || !asksIn(state.context) || state.files || state.playbookRun) return false;
      // A pending navigation must never turn into a prompt when Tab changes modes.
      submitsWhenListed = false;
      const overrideTo = state.isAsking ? 'to-search' : 'to-ask';
      set({isAsking: !state.isAsking, selected: 0, scope: undefined});
      const storage = rankingStorage();
      if (storage && state.query.trim()) void recordTabOverride(storage, overrideTo, 'cmd-t', {spaceId: rankingSpace()}).catch(() => {});
      return true;
    },
    /** Shift-Tab in the field reaches the Ghost toggle where it shows; Tab itself stays the ask key. Says whether the
     * key was the bar's: the page then moves the focus to the toggle. */
    ghostKey(press: {key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean}): boolean {
      return press.key === 'Tab' && press.shiftKey && !press.metaKey && !press.ctrlKey && !press.altKey && !press.isComposing && present().showsGhost;
    },
    switcherKey(press: Pick<KeyboardEvent, 'key' | 'isComposing' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat'>): boolean {
      if (press.key !== 'ArrowLeft' && press.key !== 'ArrowRight') return false;
      if (press.isComposing || press.metaKey || press.ctrlKey || press.altKey || press.shiftKey) return false;
      if (!isAccepted(state.context) || state.context.mode !== 'new-tab' || state.context.switcherAvailable === false || state.field !== '' || state.scope || state.isAsking || state.files || state.playbookRun) return false;
      const kind = press.key === 'ArrowLeft' ? 'switch-tabs-left' : 'switch-tabs-right';
      // The native host transfers focus to the strip. It leaves the field open when there is only one eligible tab.
      if (!press.repeat) void staying(async ({generation}) => { done(await host.commitCommand({kind, generation}), 'errorNotCompleted'); });
      return true;
    },
    /**
     * The site's completion (4.2b), with the caret at the end of what was typed: → or End takes it into the field, and
     * Backspace or Delete takes it away without a letter going with it. Says whether the key was the bar's.
     */
    completionKey(press: {key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean}, isCaretAtEnd: boolean): boolean {
      const {completion} = present();
      if (!completion || !isCaretAtEnd || press.isComposing || press.metaKey || press.ctrlKey || press.altKey || press.shiftKey) return false;
      if (press.key === 'ArrowRight' || press.key === 'End') {
        hasTyped = true;
        setQuery(completion);
        return true;
      }
      if (press.key !== 'Backspace' && press.key !== 'Delete') return false;
      set({completionPrevented: true, selected: 0});
      return true;
    },
    /** In navigate mode a field still holding the page's address is selected whole whenever it gains focus. */
    fieldFocused() {
      if (state.context?.mode === 'navigate' && state.field === state.context.activeUrl) env.focusField('all');
    },
    /** ⌘1 to ⌘5 choose a scope, again the same one widens the bar, and Backspace in an empty field leaves it. Says whether the key was the bar's. */
    scopeKey(press: {key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean}): boolean {
      if (state.files || state.playbookRun) return false;
      const scope = scopeForKey(press, isIncognito());
      if (scope) {
        chooseScope(scope === state.scope ? undefined : scope);
        return true;
      }
      if (press.key !== 'Backspace' || !state.scope || state.field !== '') return false;
      chooseScope(undefined);
      return true;
    },
    /** The panel under the field is `panelHeight` high: the host's shapes follow it (section 3). */
    layout: (panelHeight: number) => void host.commitCommand({kind: 'layout', panelHeight}),
    step(direction: 1 | -1) {
      const {items} = listOf();
      const selected = stepSelection(clampSelection(state.selected, items.length), items.length, direction);
      set({selected}, items[selected]?.id);
    },
    select(item: Item) {
      const {items, indexById} = listOf();
      const at = indexById.get(item.id);
      set({selected: at !== undefined && items[at] === item ? at : items.indexOf(item)}, item.id);
    },
    commit,
    /** Return, ⌘Return (another tool's session: the sheet on it), or Option-Shift-Return, which opens the selected row in a Ghost as Option-Shift-click opens a link in one. */
    commitSelected(asGhost = false, previews = false) {
      // On first paint the rows can be visible before the host accepts the
      // field. Reuse the pending search submission, cleared by edits and hide.
      if (!isAccepted(state.context)) {
        if (!asGhost && !previews && !state.error && !env.isHidden()) submitsWhenListed = true;
        return;
      }
      if (asGhost && ghostOf(undefined, state.isAsking).canGhost) set({ghost: true});
      // ⌘Return on another tool's session opens Continue in Aux on it instead of continuing it.
      const {selectedItem} = present();
      if (previews && selectedItem?.kind === 'native-session' && isAccepted(state.context)) return commit({...selectedItem, previews: true});
      return submitSelection();
    },
    /** The capsule's Ghost toggle. */
    toggleGhost() {
      if (ghostOf(undefined, state.isAsking).canGhost) set({ghost: !state.ghost});
    },
    openFeedback: () => closing(({windowId, incognito}) => chrome.tabs.create({...(incognito ? {} : {windowId}), url: chrome.runtime.getURL('aux-feedback.html')})),
    /** A recent-file row dragged out: the host starts the real file drag. */
    dragFile: (file: RecentFile) => staying(async ({generation}) => void done(await host.dragRecentFile({generation, downloadId: file.id}), 'errorFileAction')),
  };
}
