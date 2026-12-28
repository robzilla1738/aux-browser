import type {Binding} from '../../platform/binding.ts';
import type {AuxChrome} from '../../platform/chrome.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {panelTabKey, TASK_TABS_KEY, type TaskTabs} from '../../platform/panel-state.ts';
import type {DraftStorage} from '../composer/draft-store.ts';

export type Destination = {sessionId: string} | {groupId: string} | {newChat: true};
type PanelTabState = {owner: string; scope: string; chosen?: Destination; items: Record<string, string>};
export type Conversation = {
  tabId: number;
  saved: PanelTabState;
  select(destination: Destination): void;
};
type Session = AuxChrome['storage']['session'];

/** The selection and unsent new composer live exactly as long as the tab. The
 * existing draft store still owns serialization, attachment filtering and timing.
 * Existing conversations retain their shared chat draft on every surface. */
export function panelConversations(session: Session, isPrivate: boolean) {
  // An acknowledgment may still touch the old draft after its tab closed.
  // A fresh sink prevents a late write from retaining that tab's file bytes.
  const closed = () => ({getItem: () => null, setItem() {}, removeItem() {}});
  const tabs = new Map<number, Conversation>();
  const failedDrafts = new Set<Conversation>();
  const stores = new Map<string, DraftStorage['session']>();
  const forget = (tabId: number) => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    failedDrafts.delete(tab);
    stores.delete(tab.saved.scope);
    tabs.delete(tabId);
  };
  return {
    sessionFor: (scope: string) => scope.startsWith('panel-tab:') ? (stores.get(scope) ?? closed()) : undefined,
    forget,
    hasUnsavedDraft: () => failedDrafts.size > 0,
    replace(added: number, removed: number) {
      const tab = tabs.get(removed);
      if (!tab) return;
      tabs.delete(removed);
      tab.tabId = added;
      tabs.set(added, tab);
    },
    async get(tabId: number, {accountId, browserProfile, chatSpace}: Binding, current = () => true): Promise<Conversation | undefined> {
      const owner = JSON.stringify([accountId, browserProfile?.profileId, browserProfile?.boundUserId, isPrivate, ...(chatSpace ? [chatSpace.spaceId] : [])]);
      const known = tabs.get(tabId);
      if (known?.saved.owner === owner) return known;
      const key = panelTabKey(tabId);
      const previous = !isPrivate ? await session.get(key).then(row => row[key] as PanelTabState | undefined, () => undefined) : undefined;
      if (!current()) return;
      const saved: PanelTabState = previous?.owner === owner ? previous : {owner, scope: 'panel-tab:' + crypto.randomUUID(), items: {}};
      let revision = 0;
      const persist = () => {
        // Private windows share extension storage with regular windows. A private
        // selection stays in this document. A quota failure keeps the live draft.
        if (isPrivate || tabs.get(tab.tabId) !== tab) return;
        const key = panelTabKey(tab.tabId);
        // Chrome snapshots the value on submission. Never discard the last
        // recoverable copy because a newer draft exceeded the session quota.
        const writing = ++revision;
        const current = () => writing === revision && tabs.get(tab.tabId) === tab;
        void session.set({[key]: saved}).then(() => {
          if (current()) failedDrafts.delete(tab);
        }, () => {
          if (current() && Object.keys(saved.items).some(item => item.startsWith('aux.chat-draft.'))) failedDrafts.add(tab);
        });
      };
      const tab: Conversation = {tabId, saved, select(destination) {
        saved.chosen = destination;
        persist();
      }};
      forget(tabId);
      tabs.set(tabId, tab);
      stores.set(saved.scope, {
        getItem: key => saved.items[key] ?? null,
        setItem(key, value) {
          if (saved.items[key] === value && !failedDrafts.has(tab)) return;
          saved.items[key] = value;
          persist();
        },
        removeItem(key) {
          if (!(key in saved.items)) return;
          delete saved.items[key];
          persist();
        },
      });
      return tab;
    },
  };
}

type Lineage = {
  targets: Record<string, {sessionId: string; owned?: boolean}>;
  sessions: {id: string; parentId?: string | null}[];
};

/** A link opened by its reader and a tab lent to the agent are both ordinary
 * tabs. Only the agent's own targets follow its workflow, up through subagents. */
export async function workflowChat(browser: Pick<AuxChrome, 'storage' | 'debugger' | 'extension'>, daemon: Pick<Daemon, 'query'>, accountId: number, tabId: number, previous?: string) {
  if (browser.extension.inIncognitoContext) return;
  const targets = await browser.debugger?.getTargets();
  const targetId = targets?.find(target => target.tabId === tabId && target.type === 'page')?.id;
  if (!targetId) return;
  const result = await daemon.query('sessions.tabs.lineage', {accountId, targetIds: [targetId]}) as Lineage | null;
  const owner = result?.targets[targetId];
  if (owner && result) {
    if (!owner.owned) return;
    const chain = result.sessions;
    return chain.find(session => session.id === previous)?.id ?? chain.find(session => !session.parentId)?.id ?? owner.sessionId;
  }
  // The worker knows about new tabs before the daemon inserts their rows.
  // Check both ids so a replaced target cannot inherit a task's ownership.
  const records = (await browser.storage.session.get(TASK_TABS_KEY))[TASK_TABS_KEY] as TaskTabs | undefined;
  const prefix = accountId + ':';
  const match = Object.entries(records ?? {}).find(([id, targets]) => id.startsWith(prefix) && targets[targetId] === tabId);
  if (!match) return;
  const sessionId = match[0].slice(prefix.length);
  const chat = await daemon.query('sessions.get', {accountId, sessionId}) as {id: string; parentId?: string} | null;
  if (chat?.id === sessionId) return chat.id === previous ? chat.id : chat.parentId ?? chat.id;
}
