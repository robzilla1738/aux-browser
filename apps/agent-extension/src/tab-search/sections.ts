import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {namedSite, oncePerPage} from '../newtab/omnibox/arrange.ts';
import type {Bookmark, ClosedSession, Extension, Tab, Visit} from '../platform/chrome.ts';
import {faviconOf, tabIconOf} from '../platform/favicon.ts';
import {AUX_PAGES, auxAddress} from '../platform/pages.ts';
import type {ChatPreview} from './chats.ts';
import type {ChatActionsReply} from '../chat/keys/remote.ts';
import {highlights, messageAddress, pastedAddress, type MessageHit, type Pasted} from './messages.ts';
import type {NativeSession} from '../continue/native-sessions.ts';
import {continueAddress, toolName} from '../continue/tools.ts';
import {candidateFeatures} from '../search/candidates.ts';
import {prepareQuery, prepareTarget, scoreLexical, scorePrepared} from '../search/lexical.ts';
import {scoreCandidate, decideAskRouting} from '../search/ranker.ts';
import type {QuerySignalsReply} from '../search/types.ts';
import {normalizeSignal, type RankingLedger} from '../search/ledger.ts';
import type {CommandContext} from './context.ts';
import type {Item, Section} from './items.ts';
import type {CompiledPlaybook, TeachStatus} from '../platform/playbooks.ts';
import {auxQuickAnswer} from './quick-answer.mjs';
import {SCOPE_TITLES, scopesFor, scopeShortcut, type Scope} from './scopes.ts';
import {pageKey, pageWorth, siteFor, type Page, type Site, type SiteIndex} from './sites.ts';
import type {StringName, Text} from './strings.ts';

dayjs.extend(relativeTime);

export type Sources = {
  context: CommandContext | undefined;
  /** The category chosen with ⌘1 to ⌘5, if any (section 4.6). */
  scope?: Scope;
  tabs: Tab[];
  closed: ClosedSession[];
  extensions: Extension[];
  /** The browser's matches for the current query, or in a scope its recent ones; empty while neither applies. */
  bookmarks: Bookmark[];
  history: Visit[];
  /** The daemon's chats for this profile's account: the recent ones, and those found for the current query. */
  chats: {accountId: number; recent: ChatPreview[]; found: ChatPreview[]} | undefined;
  /** What the chat in front (its tab's, else the window's panel's) can do now, as its page said (chat/keys/remote.ts). */
  chatActions?: ChatActionsReply | undefined;
  /** The messages found for the query in the account's chats. */
  messages?: {accountId: number; hits: MessageHit[]; isSearching?: boolean} | undefined;
  /** A chat or Project the typed text names by a pasted link or ID, as the daemon knows it. */
  pasted?: {accountId: number; pasted: Pasted} | undefined;
  /** Other tools' sessions (Continue in Aux) for this profile's account, newest first or found for the query: read only in
   * the Other tools scope. */
  sessions?: {accountId: number; found: NativeSession[]} | undefined;
  extensionId: string;
  now: number;
  /** The person's sites, from history, bookmarks and open tabs (sites.ts); the typed text's site leads Navigate. */
  sites?: SiteIndex;
  /** Backspace took the site's completion away: what was typed is searched first until more is typed. */
  completionPrevented?: boolean;
  /** Whether a model is connected; false makes the Ask rows say to connect one. Unknown while the daemon has not said. */
  hasModel?: boolean;
  /** Whether the account has a swarm; Swarm is offered only once one exists. */
  hasSwarms?: boolean;
  /** Compiled Fast Actions / Playbooks and active Teach recorder status. */
  playbooks?: CompiledPlaybook[];
  teach?: TeachStatus;
  ranking?: {
    ledger?: RankingLedger;
    signals?: QuerySignalsReply;
    semanticScores?: ReadonlyMap<string, number>;
    memories?: {id: string; title: string; subtitle: string; url: string; similarity?: number}[];
  };
};

const ASK_LIMIT = 32_768;
const SPACE_ROWS = 100;
type CatalogMetadata = {fields: readonly (string | undefined)[]; limit?: number};
const catalogMetadata = new WeakMap<Item, CatalogMetadata>();
export const catalogMetadataOf = (item: Item) => catalogMetadata.get(item);
const cataloged = <T extends Item>(item: T, fields: readonly (string | undefined)[], limit?: number): T => {
  catalogMetadata.set(item, {fields, limit});
  return item;
};
const SPLIT_TITLES: Record<number, StringName> = {34132: 'splitSideBySide', 34133: 'splitStacked'};
const SETTINGS: [name: StringName, path: string, terms: string][] = [
  ['settingsGeneral', 'general', 'updates language link routing tab cleanup'],
  ['settingsAppearance', 'appearance', 'theme tabs sidebar'],
  ['settingsShortcuts', 'shortcuts', 'keyboard keys hotkeys'],
  ['settingsPrivacy', 'privacy', 'security ad blocker history site settings'],
  ['settingsAgent', 'agents', 'permissions sandbox runtime'],
  ['settingsModels', 'model', 'providers api keys custom agents on this mac'],
];

export const isWebUrl = (url: string) => !url.startsWith('chrome://') && !url.startsWith('chrome-extension://');

/** An address is opened; anything else is searched for. */
export const opensAddress = (query: string) => !/\s/.test(query) && (/[.:/]/.test(query) || query === 'localhost');

export function addressAsRead(url: string, extensionId: string): string {
  if (url.startsWith(`chrome-extension://${extensionId}/`)) return 'Aux';
  if (/^chrome:\/\/(newtab|new-tab-page)\b/.test(url)) return 'New Tab';
  return url.replace(/^chrome:\/\//, 'aux://');
}

export function siteOf(url: string, extensionId: string): string {
  const parsed = URL.parse(url);
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed.hostname.replace(/^www\./, '') : addressAsRead(url, extensionId);
}

const withoutScheme = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

/** New Tab and the address command choose a familiar site by the same rule as New Tab's search field. */
function promoteNamedSite(query: string, sections: Section[]): Section[] {
  const ordered = ['aux-logical-tabs', 'open-tabs', 'bookmarks', 'history'];
  const matches = ordered.flatMap(id => (sections.find(section => section.id === id)?.items ?? []).flatMap(item => {
    if (item.kind !== 'aux-logical-tab' && item.kind !== 'open-tab' && item.kind !== 'bookmark' && item.kind !== 'history') return [];
    const type = item.kind === 'bookmark' ? 'bookmark-title' : item.kind === 'history' ? 'history-url' : 'open-tab';
    const destinationUrl = item.url;
    return destinationUrl ? [{item, type, destinationUrl}] : [];
  }));
  const match = matches.find(({type, item}) =>
    type === 'open-tab' && item.title.toLocaleLowerCase() === query.toLocaleLowerCase()
  ) ?? namedSite(query, oncePerPage(matches));
  if (!match) return sections;
  return sections.map(section => ({...section, items: section.id === 'aux-navigation' ? [match.item, ...section.items] : section.items.filter(item => item.id !== match.item.id)})).filter(section => section.items.length);
}

/** What the Ask rows become while no model is connected: a way to connect one (Settings › Models). */
export const connectModelRow = (text: Text): Item => ({
  id: 'aux-connect-model',
  kind: 'aux-settings',
  url: auxAddress('/settings/model'),
  title: text('connectModel'),
  subtitle: text('connectModelSubtitle'),
  actionLabel: text('actionConnect'),
});

/** The site's row first in Navigate, and Navigate first; after the search instead once Backspace took the completion. */
function leadWithSite(site: Site, sections: Section[], isPrevented: boolean, text: Text, favicon: (url: string) => string | undefined): Section[] {
  const navigation = sections.find(section => section.id === 'aux-navigation');
  if (!navigation) return sections;
  const row: Item = {
    id: `aux-site:${site.host}`,
    kind: 'aux-site',
    url: site.url,
    host: site.host,
    completion: site.completion,
    title: site.title ?? site.host,
    subtitle: site.title ? site.host : undefined,
    faviconUrl: favicon(site.url),
    actionLabel: text('actionOpen'),
  };
  return [{...navigation, items: isPrevented ? [...navigation.items, row] : [row, ...navigation.items]}, ...sections.filter(section => section !== navigation)];
}

export function buildSections(rawQuery: string, sources: Sources, text: Text, options?: {uncapped?: boolean}): Section[] {
  const {context, scope, extensionId, now} = sources;
  const cap = <T>(rows: T[], count: number) => options?.uncapped ? rows : rows.slice(0, count);
  const catalogItem = <T extends Item>(item: T, fields: readonly (string | undefined)[], limit?: number): T => {
    if (options?.uncapped) cataloged(item, fields, limit);
    return item;
  };
  const mode = context?.mode;
  const incognito = context?.incognito === true;
  const query = rawQuery.trim();
  const needle = query.toLocaleLowerCase();
  const isSearching = query !== '';
  const preparedQuery = prepareQuery(query);
  const lexicalTierOf = (...fields: (string | undefined)[]) => Math.max(0, ...fields.filter(field => field !== undefined).map(field => scoreLexical(query, {title: field!}).tier));
  const found = (...fields: (string | undefined)[]) =>
    !isSearching ||
    fields.join(' ').toLocaleLowerCase().includes(needle) ||
    scorePrepared(preparedQuery, prepareTarget({title: fields[0] ?? '', subtitle: fields.slice(1).filter(Boolean).join(' ')})).tier >= 4;
  const semanticMatch = (id: string) => !scope && (sources.ranking?.semanticScores?.get(id) ?? 0) >= 0.45;
  const asked = (phrase: string) => !isSearching || phrase.includes(needle) || lexicalTierOf(phrase) >= 4;
  const titled = (title: string | undefined, fallback: string | undefined) => title?.trim() || fallback || text('untitled');
  const favicon = (url: string) => faviconOf(url, 32, `chrome-extension://${extensionId}/_favicon/`);
  const ago = (time: number | undefined) => (time !== undefined && dayjs(time).isValid() ? dayjs(time).from(now) : undefined);
  // A scope lists the whole of its category; otherwise every category but the actions shows only when no scope does.
  const lists = (category: Scope) => scope === category || scope === undefined;
  const isActions = scope === 'actions' || (scope === undefined && mode === 'commands');
  const browserRows = isSearching || scope ? 50 : 2;
  const organization = !incognito && context?.organization?.ownerGeneration && context.organization.revision ? context.organization : undefined;
  const canAsk = context?.commands.some(command => command.id === 'ask-aux' && command.enabled) ?? false;
  // The site the text is heading for leads Navigate in a new tab and the address (4.2b), with the pages found for it.
  const site =
    isSearching && !scope && (mode === 'new-tab' || mode === 'navigate') && sources.sites
      ? siteFor(rawQuery, sources.sites, now, [
          ...(incognito ? [] : sources.history.flatMap((visit): Page[] => (visit.url ? [{url: visit.url, title: visit.title, visits: visit.visitCount, typed: visit.typedCount, lastVisit: visit.lastVisitTime}] : []))),
          ...sources.bookmarks.flatMap((bookmark): Page[] => (bookmark.url ? [{url: bookmark.url, title: bookmark.title, isBookmarked: true}] : [])),
        ])
      : undefined;

  const sections: Section[] = [];
  const add = (id: string, title: string | undefined, items: Item[]) => {
    if (items.length) sections.push({id, title, items});
  };
  const newBlankTab: Item = {id: 'aux-new-blank-tab', kind: 'aux-new-blank-tab', title: text('newBlankTab'), actionLabel: text('actionOpen')};

  if (!isSearching && !scope && (mode === 'new-tab' || mode === 'navigate')) {
    const scopes: Item[] = scopesFor(incognito).map(each => ({id: `aux-scope:${each}`, kind: 'aux-scope', scope: each, title: text(SCOPE_TITLES[each]), hint: scopeShortcut(each, incognito)}));
    add('aux-scopes', undefined, mode === 'new-tab' ? [newBlankTab, ...scopes] : scopes);
    return sections;
  }

  // A pasted link or chat ID goes to what it names, first.
  if (!incognito && sources.pasted && !scope) {
    const {accountId, pasted} = sources.pasted;
    add('aux-pasted', undefined, [{id: `aux-pasted:${pasted.kind}:${pasted.id}`, kind: 'chat', url: pastedAddress(extensionId, accountId, pasted), ...(pasted.kind === 'project' ? {isProject: true} : {}), title: titled(pasted.title, undefined), subtitle: text(pasted.kind === 'chat' ? 'goToChat' : 'goToProject'), actionLabel: text('actionOpen')}]);
  }

  // The chat in front's own actions and its menu's items: leading the commands, and found by
  // name anywhere else. Each shows its keys there.
  if (!incognito && sources.chatActions && (isActions || (isSearching && !scope))) {
    const {pageId, chatId, actions, menu} = sources.chatActions;
    const rows: Item[] = [
      ...actions.map((action): Item => ({id: `aux-chat-action:${action.id}`, kind: 'aux-chat-action', pageId, chatId, action: action.id, title: action.title, ...(action.chord ? {chord: action.chord} : {}), actionLabel: text('actionRun')})),
      ...menu.map((entry): Item => ({id: `aux-chat-menu:${entry.key}`, kind: 'aux-chat-action', pageId, chatId, menuKey: entry.key, title: entry.label, isDestructive: entry.isDestructive, actionLabel: text('actionRun')})),
    ];
    add('aux-chat-actions', text('sectionThisChat'), rows.filter(row => found(row.title)));
  }

  // 1
  if (isActions && !incognito && asked('recent files downloads'))
    add('aux-file-entry', text('sectionFiles'), [{id: 'aux-files-open', kind: 'aux-files-open', title: text('recentFiles'), subtitle: text('recentFilesSubtitle'), actionLabel: text('actionOpen')}]);

  // 2
  if (isActions && context?.developer?.success) {
    const {devToolsAvailable, developerMode} = context.developer;
    const tools: (Item | false)[] = [
      devToolsAvailable && {id: 'aux-developer-tools', kind: 'aux-developer-tools', title: text('developerTools'), subtitle: text('developerToolsSubtitle')},
      !incognito && {id: 'aux-developer-extensions', kind: 'aux-developer-extensions', title: text('manageExtensions'), subtitle: text(developerMode ? 'extensionsDeveloperMode' : 'extensionsForSpace')},
    ];
    add('aux-developer', text('sectionPageTools'), tools.filter(tool => tool !== false).filter(tool => found(tool.title, tool.subtitle)));
  }

  // 3
  if (isActions && context?.pictureInPicture?.available && (!isSearching || ['picture', 'video', 'pip'].some(word => needle.includes(word))))
    add('aux-media', text('sectionMedia'), [
      {id: 'aux-pip', kind: 'aux-pip', title: text(context.pictureInPicture.active ? 'returnVideoToTab' : 'pictureInPicture'), actionLabel: text('actionRun')},
    ]);

  // 3b. Silent Audio Brain ("Transcribe & Record") actions
  if (!incognito && (isActions || (!scope && isSearching && ['transcribe', 'record', 'audio', 'meeting', 'transcript', 'brain'].some(word => needle.includes(word))))) {
    const audioItems: Item[] = [];
    if (found(text('transcribeAndRecord'), text('transcribeAndRecordSubtitle'), 'audio brain meeting transcript')) {
      audioItems.push({
        id: 'aux-audio-brain-start',
        kind: 'aux-audio-brain-start',
        title: text('transcribeAndRecord'),
        subtitle: text('transcribeAndRecordSubtitle'),
        actionLabel: text('actionRun'),
      });
    }
    if (found(text('audioRecordings'), text('audioRecordingsSubtitle'), 'audio brain transcripts library meetings')) {
      audioItems.push({
        id: 'aux-audio-brain-library',
        kind: 'aux-audio-brain-library',
        title: text('audioRecordings'),
        subtitle: text('audioRecordingsSubtitle'),
        actionLabel: text('actionOpen'),
      });
    }
    add('aux-audio-brain', text('transcribeAndRecord'), audioItems);
  }

  if (sources.hasSwarms && !incognito && !scope && isSearching && ['swarm', 'agents', 'team'].some(word => needle.includes(word)) && found(text('swarms'), text('swarmsSubtitle'), 'swarm agents team board'))
    add('aux-swarms', undefined, [{id: 'aux-swarms', kind: 'aux-swarms', title: text('swarms'), subtitle: text('swarmsSubtitle'), actionLabel: text('actionOpen')}]);

  // 4
  const answer = scope ? undefined : auxQuickAnswer(query);
  if (answer) add('aux-answer', text('sectionAnswer'), [{id: 'aux-answer', kind: 'aux-answer', text: answer.text, title: answer.title, subtitle: answer.subtitle, actionLabel: text('actionCopy')}]);

  // 4b. Compiled Fast Actions ($0 deterministic macros) & live Teach recorder.
  const wantsRecord = isSearching && ['teach', 'record', 'recording'].some(word => needle.includes(word));
  const wantsFastAction = isSearching && ['fast', 'playbook', 'macro'].some(word => needle.includes(word));
  if (!incognito && (sources.playbooks?.length || sources.teach !== undefined) && (isActions || (!scope && isSearching))) {
    const fastItems: Item[] = [];
    if (sources.teach?.active) {
      if (isActions || found(text('stopTeaching'), 'stop teaching teach record save macro playbook fast action')) {
        fastItems.push({
          id: 'aux-teach-toggle',
          kind: 'aux-teach-toggle',
          active: true,
          stepCount: sources.teach.stepCount,
          title: text('stopTeaching'),
          subtitle: sources.teach.stepCount === 1 ? text('stopTeachingSubtitleOne') : text('stopTeachingSubtitle', String(sources.teach.stepCount)),
          actionLabel: text('actionStopSave'),
        });
      }
      if (isActions || found(text('cancelTeaching'), 'cancel stop teach record discard fast action')) {
        fastItems.push({
          id: 'aux-teach-cancel',
          kind: 'aux-teach-toggle',
          active: true,
          cancel: true,
          stepCount: sources.teach.stepCount,
          title: text('cancelTeaching'),
          subtitle: text('cancelTeachingSubtitle'),
          actionLabel: text('actionCancel'),
        });
      }
    }
    const fastActionTerms = 'fast action fast actions playbook playbooks macro macros';
    const matchingPlaybooks = (sources.playbooks ?? [])
      .filter(playbook => found(playbook.name, playbook.slug, playbook.target, playbook.description, fastActionTerms))
      .slice(0, isSearching || scope ? 20 : 6);
    for (const playbook of matchingPlaybooks) {
      const steps = playbook.steps.length;
      const subtitleParts = [
        text('fastActionLabel'),
        playbook.target,
        steps ? (steps === 1 ? text('stepCountOne') : text('stepCount', String(steps))) : undefined,
        '$0',
      ].filter(Boolean);
      fastItems.push(
        catalogItem(
          {
            id: `aux-playbook:${playbook.id}`,
            kind: 'aux-playbook',
            playbook,
            title: playbook.name,
            subtitle: subtitleParts.join(' · '),
            actionLabel: text('actionRun'),
          },
          [playbook.name, playbook.slug, playbook.target, playbook.description, fastActionTerms],
        ),
      );
    }
    if (
      sources.teach &&
      !sources.teach.active &&
      ((isActions && found(text('teachFastAction'), text('teachFastActionSubtitle'), 'teach record new macro playbook fast action')) ||
        (!scope && isSearching && (wantsRecord || wantsFastAction)))
    ) {
      fastItems.push({
        id: 'aux-teach-toggle',
        kind: 'aux-teach-toggle',
        active: false,
        stepCount: 0,
        title: text('teachFastAction'),
        subtitle: text('teachFastActionSubtitle'),
        actionLabel: text('actionTeach'),
      });
    }
    add('aux-fast-actions', text('sectionFastActions'), fastItems);
  }

  // 5
  if (context && (isActions || (!scope && mode === 'new-tab' && isSearching)))
    add(
      'aux-commands',
      text('sectionCommands'),
      context.commands
        .filter(command => command.enabled && (found(command.title, command.id) || semanticMatch('aux-command:' + command.id)))
        .map(command => {
          const split = SPLIT_TITLES[command.commandId];
          return catalogItem({
            id: `aux-command:${command.id}`,
            kind: 'aux-command',
            commandId: command.commandId,
            title: split ? text(split) : command.title,
            hint: command.shortcut,
            actionLabel: text('actionRun'),
          }, [command.title, command.id]);
        }),
    );

  // 6
  if (context && !scope && isSearching && mode !== 'tabs') {
    const isAddress = opensAddress(query);
    const subtitle: StringName = !isAddress ? 'searchTheWeb' : mode === 'navigate' ? 'openInCurrentTab' : 'openInNewTab';
    add('aux-navigation', text('sectionNavigate'), [
      {id: 'aux-navigate', kind: 'aux-navigate', text: query, opensAddress: isAddress, title: query, subtitle: text(subtitle), actionLabel: text(isAddress ? 'actionOpen' : 'actionSearch')},
    ]);
  }

  // 7
  if (!scope && (mode === 'new-tab' || mode === 'commands') && asked('new blank tab')) add('aux-new-blank-tab', text('sectionNewTab'), [newBlankTab]);

  // The pages open in this window (and the one it is on): a row elsewhere for the same page says it twice.
  const inWindow = context?.windowTabIds && new Set(context.windowTabIds);
  const matchingTabs = sources.tabs.filter(tab => Boolean(tab.incognito) === incognito);
  const openKeys = new Set<string>([
    ...(context?.activeUrl ? [pageKey(context.activeUrl)] : []),
    ...matchingTabs.filter(tab => tab.id !== undefined && (!inWindow || inWindow.has(tab.id))).map(tab => pageKey(tab.url || tab.pendingUrl || '')),
    ...(organization?.tabs.filter(tab => !tab.spaceId || tab.spaceId === organization.activeSpaceId).map(tab => pageKey(tab.url)) ?? []),
  ]);

  if (organization && lists('tabs')) {
    // 8
    add(
      'aux-logical-tabs',
      text('sectionLogicalTabs'),
      // The model lists every Space's tabs; a row here switches to its tab, and one from another Space would
      // switch Space with it (a global pin, with no Space, is in every one).
      cap(organization.tabs.filter(tab => (!tab.spaceId || tab.spaceId === organization.activeSpaceId) && tab.nativeTabId !== context?.activeTabId && found(tab.title, tab.url)), SPACE_ROWS)
        .map(tab => catalogItem({
          id: `aux-logical-tab:${tab.id}`,
          kind: 'aux-logical-tab',
          logicalId: tab.id,
          nativeTabId: tab.nativeTabId,
          url: tab.url,
          title: tab.title && tab.title !== tab.url ? tab.title : addressAsRead(tab.url, extensionId),
          subtitle: siteOf(tab.url, extensionId),
          faviconUrl: isWebUrl(tab.url) ? favicon(tab.url) : undefined,
          actionLabel: text('actionSwitch'),
        }, [tab.title, tab.url], SPACE_ROWS)),
    );
    // 9
    if (mode !== 'navigate') {
      const counts = new Map<string, number>();
      const ordinals = new Map<string, number>();
      for (const {title} of organization.spaces) counts.set(title, (counts.get(title) ?? 0) + 1);
      add(
        'aux-spaces',
        text('sectionSpaces'),
        cap(
          organization.spaces
            .toSorted((a, b) => BigInt(a.order) === BigInt(b.order) ? a.id.localeCompare(b.id) : BigInt(a.order) < BigInt(b.order) ? -1 : 1)
            .map(space => {
              if (counts.get(space.title) === 1) return {...space, label: space.title};
              const ordinal = (ordinals.get(space.title) ?? 0) + 1;
              ordinals.set(space.title, ordinal);
              return {...space, label: `${space.title} (${ordinal})`};
            })
            .filter(space => space.id !== organization.activeSpaceId && found(space.label)),
          SPACE_ROWS,
        ).map(space => catalogItem({id: `aux-space:${space.id}`, kind: 'aux-space', spaceId: space.id, emoji: space.icon, glyphUrl: space.glyphUrl, title: space.label, actionLabel: text('actionSwitch')}, [space.label], SPACE_ROWS)),
      );
    }
  }

  // 10
  if (!scope && isSearching)
    add(
      'extensions',
      text('sectionExtensions'),
      sources.extensions
        .filter(extension => extension.enabled && extension.mayDisable && !['theme', 'login_screen_extension'].includes(extension.type) && extension.id !== extensionId)
        .filter(extension => found(extension.name, extension.shortName, extension.description))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, browserRows)
        .map(extension => ({
          id: `extension:${extension.id}`,
          kind: 'extension',
          extensionId: extension.id,
          isApp: extension.type.endsWith('_app'),
          title: extension.name,
          faviconUrl: extension.icons?.toSorted((a, b) => b.size - a.size)[0]?.url,
          actionLabel: text('actionOpen'),
        })),
    );

  if (lists('tabs')) {
    // 11
    const namedBySpace = new Set(organization?.tabs.map(tab => tab.nativeTabId));
    add(
      'open-tabs',
      text('sectionOpenTabs'),
      cap(
        matchingTabs
          .flatMap(tab => {
            const url = tab.url || tab.pendingUrl || '';
            const isListed = isWebUrl(url) || ['main.html', ...AUX_PAGES].some(page => url.startsWith(`chrome-extension://${extensionId}/${page}`));
            return tab.id !== undefined && isListed && found(tab.title, url) ? [{...tab, id: tab.id, url}] : [];
          })
          .filter(tab => (!inWindow || inWindow.has(tab.id)) && !namedBySpace.has(tab.id)),
        browserRows,
      ).map(tab => catalogItem({
        id: `open-tab:${tab.id}`,
        kind: 'open-tab',
        tabId: tab.id,
        url: tab.url,
        title: titled(tab.title, tab.url),
        subtitle: siteOf(tab.url, extensionId),
        // The tab's own icon only when it is bytes or a browser file: a site's address is never drawn (platform/favicon.ts).
        faviconUrl: tabIconOf({url: tab.url, faviconUrl: tab.favIconUrl}, 32, `chrome-extension://${extensionId}/_favicon/`),
        actionLabel: text('actionSwitchToTab'),
      }, [tab.title, tab.url], browserRows)),
    );

    // 12: a closed page that is open again is a tab, not something to reopen.
    if (!incognito) {
      const closedUrls = new Set<string>();
      add(
        'recently-closed',
        text('sectionRecentlyClosed'),
        sources.closed
          .flatMap(session => {
            const tab = session.tab ?? session.window?.tabs?.find(candidate => candidate.url && isWebUrl(candidate.url));
            if (!tab?.url || !tab.sessionId || !isWebUrl(tab.url) || !found(tab.title, tab.url) || closedUrls.has(tab.url) || openKeys.has(pageKey(tab.url))) return [];
            closedUrls.add(tab.url);
            return [{url: tab.url, title: tab.title, sessionId: tab.sessionId, closedAt: session.lastModified * 1000}];
          })
          .slice(0, browserRows)
          .map(tab => ({
            id: `recently-closed:${tab.sessionId}`,
            kind: 'recently-closed',
            restoreSessionId: tab.sessionId,
            title: titled(tab.title, tab.url),
            subtitle: siteOf(tab.url, extensionId),
            timeLabel: ago(tab.closedAt),
            faviconUrl: favicon(tab.url),
            actionLabel: text('actionReopen'),
          })),
      );
    }
  }

  // 13
  if (!incognito && sources.chats && lists('chats')) {
    const {accountId, recent, found: matched} = sources.chats;
    add(
      'chat',
      text(isSearching ? 'sectionChat' : 'sectionRecentChat'),
      (isSearching ? matched : recent).slice(0, browserRows).map(chat => ({
        id: `chat:${chat.id}`,
        kind: 'chat',
        url: `chrome-extension://${extensionId}/${auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(chat.id)}`)}`,
        title: titled(chat.title, undefined),
        timeLabel: ago(chat.updatedAt),
      })),
    );
  }

  // 13b. The messages that hold the words, each with its passage and the words lit.
  if (!incognito && sources.messages && lists('chats') && isSearching) {
    const {accountId, hits, isSearching: isLooking} = sources.messages;
    // Until the first answer, the section holds its place with rows that are not there yet, so nothing below it jumps.
    if (isLooking && !hits.length) sections.push({id: 'aux-messages', title: text('sectionInMessages'), items: [], isLoading: true});
    add('aux-messages', text('sectionInMessages'), hits.slice(0, scope ? 50 : 5).map(hit => ({
      id: `message:${hit.chatId}:${hit.turnId}`,
      kind: 'aux-message',
      url: messageAddress(extensionId, accountId, hit, query),
      title: titled(hit.title, undefined),
      subtitle: hit.snippet,
      marks: highlights(hit.snippet, query),
      timeLabel: ago(hit.updatedAt),
      actionLabel: text('actionOpen'),
    })));
  }

  // 13c. Continue in Aux: the sheet, in the Actions, in the Other tools scope and once "continue" is typed (plan 1.2), then
  // in that scope every session found, newest first. Return continues one in Aux and opens it; ⌘Return opens the sheet on it.
  if (!incognito && sources.chats) {
    const {accountId} = sources.chats;
    const sheet: Item = {id: 'aux-continue', kind: 'aux-continue', url: `chrome-extension://${extensionId}/${continueAddress(accountId)}`, title: text('continueFromOtherTool'), subtitle: text('continueFromOtherToolSubtitle'), actionLabel: text('actionOpen')};
    const offersSheet = scope === 'sessions' ? !isSearching : isActions ? asked('continue from another tool claude code codex sessions') : !scope && needle.length >= 4 && ('continue'.startsWith(needle) || needle.startsWith('continue'));
    const sessions = scope === 'sessions' ? sources.sessions?.found ?? [] : [];
    // One of the commands: with them where they are listed, else in a Commands section of its own (untitled atop its scope).
    const commands = sections.find(section => section.id === 'aux-commands');
    if (offersSheet && commands && scope !== 'sessions') commands.items.push(sheet);
    else add('aux-continue', scope === 'sessions' ? undefined : text('sectionCommands'), offersSheet ? [sheet] : []);
    add(
      'native-sessions',
      text('sectionOtherTools'),
      sessions.map(session => ({
        id: `native-session:${session.key}`,
        kind: 'native-session',
        accountId,
        sessionKey: session.key,
        tool: session.tool,
        held: session.state === 'running' || session.state === 'openElsewhere',
        ...(session.chatId ? {chatUrl: `chrome-extension://${extensionId}/${auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(session.chatId)}`)}`} : {}),
        previewUrl: `chrome-extension://${extensionId}/${continueAddress(accountId, {folder: session.folderKey, session: session.key})}`,
        title: titled(session.title || session.firstPrompt, undefined),
        subtitle: [toolName(session.tool), session.cwd.split('/').filter(Boolean).at(-1), session.branch].filter(Boolean).join(' · '),
        timeLabel: session.state === 'inAux' ? text('sessionInAux') : session.state === 'running' ? text('sessionRunning') : session.state === 'openElsewhere' ? text('sessionOpenIn', session.holder || toolName(session.tool)) : ago(session.lastActive),
        actionLabel: session.state === 'inAux' ? text('actionOpen') : text('actionContinue'),
      })),
    );
  }

  // 14, 15. Outside a scope a page is listed once: as its open tab, else its bookmark, else its history entry. History
  // found for a query leads with the sites the text begins, then the pages the person uses most (sites.ts).
  if (isSearching || scope) {
    const listedKeys = new Set(scope ? [] : [...openKeys, ...(site ? [pageKey(site.url)] : [])]);
    const pages = (kind: 'bookmark' | 'history', entries: {id: string; title?: string; url?: string; time?: number; worth?: number}[]): Item[] =>
      entries
        .flatMap(entry => (entry.url && isWebUrl(entry.url) && !listedKeys.has(pageKey(entry.url)) ? [{...entry, url: entry.url}] : []))
        .slice(0, browserRows)
        .map(entry => ({id: `${kind}:${entry.id}`, kind, url: entry.url, title: titled(entry.title, entry.url), subtitle: withoutScheme(entry.url), timeLabel: ago(entry.time), faviconUrl: favicon(entry.url), worth: entry.worth}));
    if (lists('bookmarks')) add('bookmarks', text('sectionBookmarks'), pages('bookmark', sources.bookmarks.map(bookmark => ({...bookmark, time: bookmark.dateAdded}))));
    if (!scope) for (const bookmark of sources.bookmarks) if (bookmark.url) listedKeys.add(pageKey(bookmark.url));
    const host = needle.replace(/^(?:https?:\/\/)?(?:www\.)?/, '');
    const startsHost = (url: string | undefined) => !!url && (URL.parse(url)?.hostname.replace(/^www\./, '').startsWith(host) ?? false);
    const visits = sources.history.map(visit => ({...visit, time: visit.lastVisitTime, worth: pageWorth({visits: visit.visitCount, typed: visit.typedCount, lastVisit: visit.lastVisitTime}, now)}));
    if (lists('history') && !incognito)
      add('history', text('sectionHistory'), pages('history', scope || !isSearching ? visits : visits.toSorted((a, b) => Number(startsHost(b.url)) - Number(startsHost(a.url)) || b.worth - a.worth)));
  }

  // 16. With no model connected nothing can answer: the row says so and opens Models instead.
  if (!scope && (mode === 'commands' || mode === 'new-tab' || mode === 'navigate') && isSearching && rawQuery.length <= ASK_LIMIT && canAsk)
    add('aux-ask-query', text('ask'), [
      sources.hasModel === false ? connectModelRow(text) : {id: 'aux-ask-query', kind: 'aux-ask-query', text: rawQuery, title: text('askYourAgent'), subtitle: rawQuery, actionLabel: text('actionSend')},
    ]);

  // 17: an empty new tab stays clean; once something is typed its page actions are offered, as anywhere else.
  if (context?.contextActions && sources.hasModel !== false && ((scope === undefined && (mode !== 'new-tab' || isSearching)) || scope === 'actions') && (mode === 'commands' || mode === 'new-tab' || mode === 'navigate') && canAsk && query.length <= ASK_LIMIT) {
    const {pageAvailable, selectedAvailable, selectedCount} = context.contextActions;
    const actions: (Item | false)[] = [
      isSearching && pageAvailable && {id: 'aux-context:ask-page', kind: 'aux-context-action', action: 'ask-page', text: query, title: text('askCurrentPage'), subtitle: query, actionLabel: text('ask')},
      isSearching && selectedAvailable && selectedCount > 0 && {id: 'aux-context:ask-selected-tabs', kind: 'aux-context-action', action: 'ask-selected-tabs', text: query, title: text('askSelectedTabs', String(selectedCount)), subtitle: query, actionLabel: text('ask')},
      pageAvailable && (!isSearching || ['summarise', 'summarize', 'page'].some(word => needle.includes(word))) && {id: 'aux-context:summarize-page', kind: 'aux-context-action', action: 'summarize-page', text: query, title: text('summarizePage'), subtitle: text('summarizePageSubtitle'), actionLabel: text('actionSummarize')},
    ];
    add('aux-context-actions', text('sectionPageContext'), actions.filter(action => action !== false));
  }

  // 18
  if (isActions) {
    const opens = text('opensInNewTab');
    const rows: (Item & {terms: string})[] = SETTINGS.map(([name, path, terms]) => ({
      id: `aux-settings:${path}`,
      kind: 'aux-settings',
      url: auxAddress(`/settings/${path}`),
      title: text('settingsPage', text(name)),
      subtitle: opens,
      actionLabel: text('actionOpen'),
      terms,
    }));
    rows.push({id: 'aux-settings:import', kind: 'aux-settings', url: auxAddress('/onboarding/import-browser'), title: text('importFromBrowser'), subtitle: text('bookmarksAndHistory'), actionLabel: text('actionOpen'), terms: 'arc chrome safari'});
    add('aux-settings', text('sectionSettings'), rows.filter(row => found(row.title, row.subtitle, row.terms)).map(({terms, ...item}) => catalogItem(item, [item.title, item.subtitle, terms])));
  }

  // On-device recall intent adds matching memory rows without disturbing the local browser sections.
  if (!incognito && !scope && isSearching && sources.ranking?.signals?.available && sources.ranking.signals.intentProbs[5] >= 0.45 && sources.ranking.memories?.length) {
    add('memory', text('sectionMemory'), sources.ranking.memories.filter(memory => (memory.similarity ?? 1) >= 0.62).slice(0, 5).map(memory => ({
      id: memory.id,
      kind: 'memory',
      url: memory.url,
      title: memory.title,
      subtitle: memory.subtitle,
      actionLabel: text('actionOpen'),
    })));
  }

  // Explicit addresses are navigation even when they also match catalog entries.
  if (mode === 'new-tab' && !scope) {
    const command = sections.find(section => section.id === 'aux-commands');
    if (command && !command.items.some(item => item.title.toLocaleLowerCase() === needle)) {
      sections.splice(sections.indexOf(command), 1);
      sections.push(command);
    }
    // A pasted Aux link names a chat or Project the daemon knows: going there leads, ahead of opening the link as an address.
    if (opensAddress(query) && !site && !sources.pasted) {
      const navigation = sections.find(section => section.id === 'aux-navigation');
      if (navigation) return [navigation, ...sections.filter(section => section !== navigation)];
    }
  }
  let ordered = site
    ? leadWithSite(site, sections, sources.completionPrevented === true, text, favicon)
    : isSearching && !scope && (mode === 'new-tab' || mode === 'navigate') && !opensAddress(query)
      ? promoteNamedSite(query, sections)
      : sections;

  if (sources.ranking) {
    const semanticScores = sources.ranking.semanticScores;
    const ledger = sources.ranking.ledger;
    const signals = sources.ranking.signals;
    // Navigate's order is its rule's (the site, an address, then the search), not a score's: the search row's title is
    // the typed text itself, so a score would always put it first.
    const fastActionPriority = (item: Item): number => {
      if (item.kind === 'aux-teach-toggle') {
        if (item.active) return item.cancel ? 3 : 4;
        return wantsRecord ? 2 : 1;
      }
      return item.kind === 'aux-playbook' ? 2 : 0;
    };
    let topLocalLexicalTier = 0;
    let learned: Item | undefined;
    let bestAffinity = normalizeSignal(1);
    ordered = ordered.map(section => section.id === 'aux-navigation' ? section : ({
      ...section,
      items: section.items.map(item => {
        const lexical = scorePrepared(preparedQuery, prepareTarget({title: item.title, subtitle: item.subtitle, url: 'url' in item ? item.url : undefined}));
        if (!item.kind.startsWith('aux-ask') && item.kind !== 'aux-context-action')
          topLocalLexicalTier = Math.max(topLocalLexicalTier, lexical.tier);
        const features = candidateFeatures({item, preparedQuery, lexical, surface: 'cmd-t', ledger, semanticScores, intentProbs: signals?.available ? signals.intentProbs : undefined, invokingApp: context?.invokingApp, now});
        // A repeated choice of a real destination can become the default for
        // this prefix. Never promote a command, or a merely semantic match.
        if (lexical.tier >= 3 && Number(features.prefixAffinity) > bestAffinity &&
            ['open-tab', 'aux-logical-tab', 'bookmark', 'history', 'chat'].includes(item.kind)) {
          bestAffinity = Number(features.prefixAffinity);
          learned = item;
        }
        return {item, score: scoreCandidate(features, 'cmd-t', ledger?.deltaWeights)};
      }).sort((a, b) => (section.id === 'aux-fast-actions' ? fastActionPriority(b.item) - fastActionPriority(a.item) : 0) || b.score - a.score).map(({item}) => item),
    }));

    const promoted = ordered.find(section => section.id === 'aux-navigation')?.items[0];
    if (promoted && promoted.kind !== 'aux-navigate')
      topLocalLexicalTier = Math.max(topLocalLexicalTier, scoreLexical(query, {title: promoted.title, url: 'url' in promoted ? promoted.url : undefined}).tier);
    const answer = ordered.some(section => section.id === 'aux-answer');
    const route = decideAskRouting({
      surface: 'cmd-t',
      intentProbs: signals?.available ? signals.intentProbs : undefined,
      pageAvailable: context?.contextActions?.pageAvailable ?? false,
      topLocalLexicalTier,
      hasQuickAnswer: answer,
      opensAddress: opensAddress(query),
      askBias: ledger?.askBias['cmd-t'],
      isScoped: !!scope,
    });
    if (!site && !scope && (mode === 'new-tab' || mode === 'navigate') && isSearching && !opensAddress(query) && !answer) {
      const moveBefore = (firstId: string) => {
        const items = ordered.flatMap(section => section.items);
        const first = items.find(item => item.id === firstId);
        const second = items.find(item => item.id === 'aux-navigate');
        if (!first || !second) return;
        ordered = ordered.flatMap(section => {
          const remaining = section.items.filter(item => item !== first && item !== second);
          return remaining.length ? [{...section, items: remaining}] : [];
        });
        ordered.unshift({id: 'aux-routing', items: [first, second]});
      };
      if (learned && !incognito && !sources.pasted && !sources.completionPrevented &&
          ordered[0]?.items[0]?.kind === 'aux-navigate') moveBefore(learned.id);
      else if (route === 'ask-page') moveBefore('aux-context:ask-page');
      else if (route === 'ask-aux') moveBefore('aux-ask-query');
    }
  }
  return ordered;
}
