import type {ChatTab} from '../agent-tabs/agent-tabs.ts';
import type {Attachment} from '../messages.ts';
import type {Bridge} from '../../platform/bridge.ts';
import {currentChatSpace} from '../../platform/document-space.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {t} from '../../strings/t.ts';
import type {MentionedTab, MenuItem} from './menus.ts';
import {chatItems, type ListedChat} from './references.ts';

/** A tab as `Aux.listTabs` gives it. */
export type ListedTab = {
  targetId?: string;
  title?: string;
  url?: string;
  faviconUrl?: string;
  pane?: 'left' | 'right';
  ghost?: boolean;
  splitId?: string;
  partnerTargetId?: string;
};

export const MENTION_CACHE_MS = 5_000;
/** What a list shows: its items, or none and why; `addressOf`, where the source can read it, a listed tab's address now. */
export type MentionList = {items: readonly MenuItem[]; error?: string; addressOf?(targetId: string): Promise<string | undefined>};

export type SpaceSnapshot = {
  success?: boolean;
  error?: string;
  ownerGeneration?: string;
  revision?: string;
  spaces?: {id: string; title: string; order: string | number; unloaded: number}[];
  tabs?: {targetId: string; url: string; spaceId?: string; spaceLabel?: string; title?: string; faviconUrl?: string}[];
};
type SpaceCapture = {spaceId: string; ownerGeneration: string; revision: string; references: {targetId: string; url: string}[]};
export type SpacesApi = {
  getTabMentionSpaces(): Promise<SpaceSnapshot>;
  captureTabMentionSpace(request: SpaceCapture): Promise<{success?: boolean; error?: string; references?: {targetId: string; url: string; documentCapability: string}[]}>;
};

export const SPACE_ERRORS = {
  unavailable: t('Space context is unavailable.'),
  noOpenPages: t('This Space has no open pages. Open the tabs you want, then attach the Space again.'),
  tooMany: t('Choose individual tabs; a Space attachment can contain at most 500 open pages.'),
};
/** The most open pages one request may attach: a Space's, and the command bar's selected tabs (tab-search/context-ask.ts). */
export const MOST_ATTACHED_TABS = 500;

/** The browser's Space calls, where this page has them. */
export function browserSpaces(): SpacesApi | undefined {
  const api = (globalThis as {chrome?: {auxBrowserPreferences?: Partial<SpacesApi>}}).chrome?.auxBrowserPreferences;
  return typeof api?.getTabMentionSpaces === 'function' && typeof api.captureTabMentionSpace === 'function' ? (api as SpacesApi) : undefined;
}

export type Reference = {targetId: string; url: string; documentCapability: string};
export type ReferenceApi = {captureTabReferences?(request: {references: {targetId: string; url: string}[]}): Promise<{success?: boolean; references?: Reference[]}>};

const isWeb = (url: string) => /^https?:/i.test(url);

const pageReferences = (): ReferenceApi | undefined => (globalThis as {chrome?: {auxBrowserPreferences?: ReferenceApi}}).chrome?.auxBrowserPreferences;

export async function captureReference(targetId: string, url: string, api: ReferenceApi | undefined = pageReferences()): Promise<Reference | undefined> {
  const reply = await api?.captureTabReferences?.({references: [{targetId, url}]}).catch(() => undefined);
  const reference = reply?.success ? reply.references?.[0] : undefined;
  return reference?.targetId === targetId && reference.documentCapability ? reference : undefined;
}

const CAPTURE_TRIES = 6, CAPTURE_RETRY_MS = 200;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A mentioned tab's reference. The browser gives one only for the address the tab has now, with no load under way, so
 * a tab that moved on since it was listed (a page that changed its own address, a load still going) is asked again, with
 * its current address where `addressOf` reads it, for about a second. */
export async function captureMentionedTab(targetId: string, url: string, addressOf?: MentionList['addressOf'], api: ReferenceApi | undefined = pageReferences(), wait = pause): Promise<Reference | undefined> {
  let address = url;
  for (let attempt = 1; ; attempt++) {
    // Only a web page has one; a browser page (chrome://, aux://, about:blank) is asked again only if it may move on.
    const reference = isWeb(address) ? await captureReference(targetId, address, api) : undefined;
    if (reference || !api?.captureTabReferences || attempt === CAPTURE_TRIES || (!addressOf && !isWeb(address))) return reference;
    await wait(CAPTURE_RETRY_MS);
    address = (await addressOf?.(targetId).catch(() => undefined)) || address;
  }
}

/** A tab attachment the agent may work in only with its reference: one from the window, not the chat's own tab (which
 * the chat already holds) nor the panel's followed tab (attached only with one). */
const needsReference = (attachment: Attachment) => attachment.type === 'tab' && typeof attachment.targetId === 'string' && !attachment.documentCapability && attachment.isChatTab !== true;

/** A tab mentioned with `@` that the browser gave no reference for, as it is attached and sent: kept by its target, so it
 * is captured again at send, and marked so its chip says Aux can't open it. */
export const unreachableTab = (attachment: Attachment): Attachment => ({...attachment, unreachable: true});

/** A message's tabs as they are sent: one without a reference is captured again now; one the browser still gives none
 * for goes as its title and address alone, marked, so the model reads it as context and is never handed a tab it cannot
 * take. */
export const readyTabs = (attachments: readonly Attachment[], capture: (targetId: string, url: string) => Promise<Reference | undefined> = captureMentionedTab): Promise<Attachment[]> =>
  Promise.all(attachments.map(async attachment => {
    if (!needsReference(attachment)) return attachment;
    const {targetId, unreachable: _, ...rest} = attachment;
    const reference = await capture(targetId as string, String(attachment.url ?? '')).catch(() => undefined);
    return reference ? {...rest, targetId, url: reference.url, documentCapability: reference.documentCapability} : {...rest, unreachable: true};
  }));

/** One row per Space, in its order: "Attach n open tab(s)", or "No web pages open" when none can be attached (a Space
 * whose only open tab is a New Tab or another browser page), then " · k unloaded" when some of its entries are not open. */
export function spaceItems(snapshot: SpaceSnapshot, capture: SpacesApi['captureTabMentionSpace']): MenuItem[] {
  const tabs = (snapshot.tabs ?? []).filter(tab => isWeb(tab.url));
  return [...(snapshot.spaces ?? [])]
    .sort((a, b) => Number(a.order) - Number(b.order))
    .map(space => {
      const own = tabs.filter(tab => tab.spaceId === space.id);
      const open = !own.length ? t('No web pages open') : own.length === 1 ? t('Attach {1} open tab', 1) : t('Attach {1} open tabs', own.length);
      return {
        id: `space:${space.id}`,
        name: space.title,
        group: t('Spaces'),
        detail: space.unloaded > 0 ? `${open} · ${t('{1} unloaded', space.unloaded)}` : open,
        keywords: own.map(tab => tab.title ?? '').join(' '),
        space: {attach: () => attachSpace(space.id, own, snapshot, capture)},
      };
    });
}

/** Every open tab of the Space, captured by the browser against the snapshot it was listed from, or why not. */
async function attachSpace(spaceId: string, own: NonNullable<SpaceSnapshot['tabs']>, snapshot: SpaceSnapshot, capture: SpacesApi['captureTabMentionSpace']): Promise<{tabs: MentionedTab[]} | {error: string}> {
  if (!own.length) return {error: SPACE_ERRORS.noOpenPages};
  if (own.length > MOST_ATTACHED_TABS) return {error: SPACE_ERRORS.tooMany};
  const reply = await capture({spaceId, ownerGeneration: snapshot.ownerGeneration ?? '', revision: snapshot.revision ?? '', references: own.map(({targetId, url}) => ({targetId, url}))}).catch((failure: unknown) => ({success: false, error: failure instanceof Error ? failure.message : SPACE_ERRORS.unavailable}));
  if (!reply.success || !('references' in reply) || !reply.references) return {error: reply.error || SPACE_ERRORS.unavailable};
  const listed = new Map(own.map(tab => [tab.targetId, tab]));
  return {tabs: reply.references.map(({targetId, url, documentCapability}) => {
    const tab = listed.get(targetId);
    return {targetId, url, documentCapability, name: tab?.title || url, ...(tab?.faviconUrl ? {faviconUrl: tab.faviconUrl} : {})};
  })};
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

export function mentionItems(open: readonly ListedTab[], own: readonly ListedTab[], snapshot?: SpaceSnapshot, spaces: readonly MenuItem[] = []): MenuItem[] {
  const listed = snapshot?.tabs ?? [];
  const placeOf = (tab: ListedTab) => listed.findIndex(each => each.targetId === tab.targetId && each.url === tab.url);
  const seen = new Set<string>();
  const unique = [...open, ...own].filter(tab => {
    if (tab.url?.startsWith('chrome-extension://') && currentChatSpace() && listed[placeOf(tab)]?.spaceId !== currentChatSpace()?.spaceId) return false;
    const key = tab.targetId || tab.url;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // The chat's own tabs are already the agent's: they need no reference from the browser.
  const chatTabs = new Set(own.flatMap(tab => (tab.targetId ? [tab.targetId] : [])));
  const itemOf = (tab: ListedTab): MenuItem => {
    const url = tab.url ?? 'about:blank';
    const label = listed[placeOf(tab)]?.spaceLabel;
    const paneBadge = tab.pane === 'left'
      ? (tab.ghost ? t('Left pane · Ghost') : t('Left pane'))
      : tab.pane === 'right'
        ? (tab.ghost ? t('Right pane · Ghost') : t('Right pane'))
        : tab.ghost
          ? t('Ghost')
          : undefined;
    const detailParts = [paneBadge, label, hostOf(url)].filter(Boolean);
    return {
      id: `tab:${tab.targetId || tab.url}`,
      name: tab.title || tab.url || 'about:blank',
      group: t('Open Tabs'),
      detail: detailParts.join(' · '),
      ...(tab.targetId ? {
        tab: {
          targetId: tab.targetId,
          url,
          ...(tab.faviconUrl ? {faviconUrl: tab.faviconUrl} : {}),
          ...(chatTabs.has(tab.targetId) ? {isChatTab: true} : {}),
          ...(tab.pane ? {pane: tab.pane} : {}),
          ...(tab.ghost !== undefined ? {ghost: tab.ghost} : {}),
          ...(tab.splitId ? {splitId: tab.splitId} : {}),
          ...(tab.partnerTargetId ? {partnerTargetId: tab.partnerTargetId} : {}),
        },
      } : {}),
    };
  };
  const inSnapshot = unique.filter(tab => placeOf(tab) >= 0).sort((a, b) => placeOf(a) - placeOf(b));
  return [...unique.filter(tab => placeOf(tab) < 0).map(itemOf), ...spaces, ...inSnapshot.map(itemOf)];
}

/** A source of mentions that asks again at most every 5 seconds for the same chat (`key`); a failed ask is no tabs. */
export function cachedMentions(load: () => Promise<MentionList>, key: () => string = () => '', now: () => number = Date.now): () => Promise<MentionList> {
  let kept: {at: number; key: string; list: Promise<MentionList>} | undefined;
  return () => {
    if (kept && kept.key === key() && now() - kept.at < MENTION_CACHE_MS) return kept.list;
    kept = {at: now(), key: key(), list: load().catch(() => ({items: []}))};
    return kept.list;
  };
}

const listedOf = (tab: ChatTab): ListedTab => ({
  ...(tab.targetId ? {targetId: tab.targetId} : {}),
  ...(tab.url ? {url: tab.url} : {}),
  ...(typeof tab.data?.title === 'string' ? {title: tab.data.title} : {}),
  ...(typeof tab.data?.faviconUrl === 'string' ? {faviconUrl: tab.data.faviconUrl} : {}),
});

/** The recent chats of the Space a chat (or a new chat of this page's profile) is in, which `@` offers (6.2c); none when they can't be read. */
async function recentChats(daemon: Pick<Daemon, 'binding' | 'query'>, sessionId: string | undefined): Promise<MenuItem[]> {
  const {accountId, browserProfile} = await daemon.binding();
  const listed = await daemon.query('sessions.references', {accountId, ...(sessionId ? {sessionId} : browserProfile?.profileId ? {profileId: browserProfile.profileId} : {})});
  return chatItems((listed ?? []) as ListedChat[]);
}

/** A page's `@` source: the profile's Spaces (where the browser has them), this window's tabs over the bridge (none without one), the open chat's own tabs, and the recent chats of its Space. */
export function pageMentions(bridge: Bridge | undefined, daemon: Pick<Daemon, 'binding' | 'query'>, sessionOf: () => string | undefined, spaces: SpacesApi | undefined = browserSpaces()): () => Promise<MentionList> {
  const openTabs = async (): Promise<ListedTab[]> => bridge ? bridge('Aux.listTabs', {}).then(reply => (reply as {items?: ListedTab[]} | undefined)?.items ?? [], (failure: unknown) => (console.warn('Mentions: the open tabs could not be read:', failure), [])) : [];
  const ownTabs = async (sessionId: string | undefined): Promise<ListedTab[]> => sessionId ? daemon.binding().then(({accountId}) => daemon.query('sessions.tabs.list', {accountId, sessionId})).then(list => ((list ?? []) as ChatTab[]).map(listedOf), () => []) : [];
  // Read again, not from the list: a tab chosen from it may have moved on since.
  const addressOf = async (targetId: string) => (await Promise.all([openTabs(), ownTabs(sessionOf())])).flat().find(tab => tab.targetId === targetId)?.url;
  return cachedMentions(async () => {
    const sessionId = sessionOf();
    const [snapshot, open, own, chats] = await Promise.all([
      spaces?.getTabMentionSpaces().catch((failure: unknown): SpaceSnapshot => ({success: false, error: failure instanceof Error ? failure.message : SPACE_ERRORS.unavailable})),
      openTabs(),
      ownTabs(sessionId),
      recentChats(daemon, sessionId).catch((failure: unknown) => (console.warn('Mentions: the recent chats could not be read:', failure), [])),
    ]);
    // Spaces that cannot be read keep open tabs, the chat's own tabs, and recent chats alongside the error.
    if (snapshot && !snapshot.success) return {items: [...mentionItems(open, own), ...chats], error: snapshot.error || SPACE_ERRORS.unavailable, addressOf};
    return {items: [...mentionItems(open, own, snapshot, snapshot && spaces ? spaceItems(snapshot, request => spaces.captureTabMentionSpace(request)) : []), ...chats], addressOf};
  }, () => sessionOf() ?? '');
}
