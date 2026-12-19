import type {CompiledPlaybook} from '../platform/playbooks.ts';
import type {Scope} from './scopes.ts';
import type {ChatActionId} from '../chat/keys/remote.ts';

export type RecentFile = {id: string; name: string; mime: string; sourceHost: string; available: boolean; source: string};

/** `hint` is a shortcut, shown at the row's end. */
type Shown = {
  id: string;
  title: string;
  subtitle?: string;
  timeLabel?: string;
  hint?: string;
  faviconUrl?: string;
  actionLabel?: string;
  /** How much the person uses the page (visits, typed visits, how lately), 0 to 1, for ranking (sites.ts). */
  worth?: number;
  /** The words found in the subtitle, as [start, end) ranges, lit where they stand (a message's passage). */
  marks?: readonly (readonly [number, number])[];
};

export type Item = Shown &
  (
    | {kind: 'aux-files-open' | 'aux-developer-tools' | 'aux-developer-extensions' | 'aux-pip' | 'aux-audio-brain-start' | 'aux-audio-brain-library' | 'aux-swarms' | 'aux-new-blank-tab'}
    | {kind: 'aux-answer'; text: string}
    | {kind: 'aux-command'; commandId: number}
    | {kind: 'aux-navigate'; text: string; opensAddress: boolean}
    // The site the typed text is heading for (section 4.2b): Return opens its front page.
    | {kind: 'aux-site'; url: string; host: string; completion: string}
    | {kind: 'aux-logical-tab'; logicalId: string; nativeTabId?: number; url?: string}
    | {kind: 'aux-space'; spaceId: string; emoji?: string; glyphUrl?: string}
    | {kind: 'extension'; extensionId: string; isApp: boolean}
    | {kind: 'open-tab'; tabId: number; url?: string}
    | {kind: 'recently-closed'; restoreSessionId: string}
    | {kind: 'chat'; url: string; isProject?: boolean}
    // A message found in a chat: its chat's page, opened at the message (a tab already showing the chat goes there).
    | {kind: 'aux-message'; url: string}
    // One of the chat in front's actions, or its chat menu's items, run on the page that shows it (chat/keys/remote.ts).
    | {kind: 'aux-chat-action'; pageId: string; chatId: string; action?: ChatActionId; menuKey?: string; chord?: string; isDestructive?: boolean}
    // Another tool's session (the Other tools scope, Continue in Aux): Return continues it in Aux and opens the chat
    // (`chatUrl` is the chat it is already in), ⌘Return opens the sheet on it (`previewUrl`). `tool` draws its mark.
    | {kind: 'native-session'; accountId: number; sessionKey: string; tool: string; held: boolean; chatUrl?: string; previewUrl: string; previews?: boolean}
    // Continue in Aux's sheet, over the Chats page.
    | {kind: 'aux-continue'; url: string}
    | {kind: 'bookmark' | 'history'; url: string}
    | {kind: 'memory'; url: string}
    | {kind: 'aux-ask-query'; text: string}
    | {kind: 'aux-context-action'; action: 'ask-page' | 'ask-selected-tabs' | 'summarize-page'; text: string}
    | {kind: 'aux-settings'; url: string}
    // Narrows the bar to one category (section 4.6).
    | {kind: 'aux-scope'; scope: Scope}
    // The recent-files views (section 7).
    | {kind: 'aux-files-back' | 'aux-files-list' | 'aux-rename-apply' | 'aux-rename-suggest' | 'aux-rename-drag' | 'aux-rename-undo'}
    | {kind: 'aux-file'; file: RecentFile}
    | {kind: 'aux-receipt-undo'; receiptId: string}
    // Compiled playbooks ($0 deterministic execution) and live Teach recorder.
    | {kind: 'aux-playbook'; playbook: CompiledPlaybook}
    | {kind: 'aux-playbook-submit' | 'aux-playbook-back' | 'aux-playbook-rerun'}
    | {kind: 'aux-playbook-open-url'; url: string}
    | {kind: 'aux-playbook-copy'; text: string}
    | {kind: 'aux-playbook-view-settings'; playbookId: string}
    | {kind: 'aux-teach-toggle'; active: boolean; stepCount: number; cancel?: boolean}
    // Says something; committing it does nothing.
    | {kind: 'note'}
  );

/** Kinds that change what the bar shows and leave it open; every other kind closes it once done. */
export type StayingKind =
  | 'aux-scope'
  | 'aux-files-open'
  | 'aux-files-back'
  | 'aux-files-list'
  | 'aux-rename-apply'
  | 'aux-rename-suggest'
  | 'aux-rename-drag'
  | 'aux-rename-undo'
  | 'aux-file'
  | 'aux-receipt-undo'
  | 'aux-playbook'
  | 'aux-playbook-submit'
  | 'aux-playbook-back'
  | 'aux-playbook-rerun'
  | 'aux-playbook-open-url'
  | 'aux-playbook-copy'
  | 'aux-playbook-view-settings'
  | 'aux-teach-toggle'
  | 'note';
export type ClosingItem = Exclude<Item, {kind: StayingKind}>;

/** A section with no title shows its rows alone. */
/** `isLoading`: the section's rows are still being found; it shows that it is looking, and lists nothing to choose yet. */
export type Section = {id: string; title?: string; items: Item[]; isLoading?: boolean};
