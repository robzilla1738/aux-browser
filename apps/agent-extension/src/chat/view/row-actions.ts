// What the rows can do through the page that shows them (edit, rewind, open), apart from the rows so
// a run and a message can both read it.
import {createContext} from 'react';
import type {Slice} from '../../platform/slice.ts';
import type {Busy, Chat} from '../session/store.ts';
import type {UsageLimit} from '../error-kind.ts';
import type {AvailableModel} from '../composer/models.ts';
import type {RowIndex} from '../runs.ts';
import type {ToolResultMessage} from '../messages.ts';

export type RowActions = {
  editMessage(messageKey: string, content: string): Promise<void>;
  rewind(messageKey: string): Promise<void>;
  /** Fork from here: a new chat from this message opens, where the frame can open chats. */
  fork?: (messageKey: string) => void;
  /** The chat's plan panel, where the frame can show it: beside the full page, or the page from the panel. */
  openPlan?: () => void;
  /** What the chat is doing to itself, for a button's pending state (a fork on its way). */
  busy?: Slice<Busy | undefined>;
  openChat?: (sessionId: string) => void;
  addToChat?: (sessionId: string) => void;
  /** Opens a Settings page by its path (`memories/files?path=…`), where the page can. */
  openSettings?: (path: string) => void;
  /** Each message's row id and the chat's runs, once read. */
  rowIndex?: RowIndex | undefined;
  /** Reads the tool output a finished turn's page left out (`outputOmitted`): of a turn's results, or all of it for Find. */
  loadToolOutput?: (results: readonly ToolResultMessage[] | 'all') => void;
};
export const RowActionsContext = createContext<RowActions | undefined>(undefined);

/** What a stopped run's error box can do (9.5a, 9.5b). Every live transcript provides it, whether or not it shows the rows' actions; a read-only one does not. */
export type ErrorActions = {
  /** Runs the agent again on the transcript as it stands. */
  retry(): void;
  /** The account's Settings › Models, where the page knows the account: Reconnect and Open Models. */
  models?: {href?: string; open(): void};
  /** An auth error showed: the account's model data is read again. */
  onAuthShown?(): void;
  /** A usage-limited chat's continuation at the reset (9.5): the daemon's word on it, and arming or cancelling it. */
  resume?: {limit: Slice<UsageLimit | null>; arm(): Promise<void>; cancel(): Promise<void>};
  /** The account's models, whose rows carry the names the person gave the providers they added: an error names one so. */
  available?: Slice<AvailableModel[] | undefined>;
};
export const ErrorActionsContext = createContext<ErrorActions | undefined>(undefined);

/** A chat's error actions; Open Models where the page can open Settings (`openSettings`, `settingsHref`). */
export const errorActionsOf = (chat: Chat, page: {openSettings?: (path: string) => void; settingsHref?: (path: string) => string}): ErrorActions => ({
  retry: chat.retry,
  onAuthShown: chat.refreshModels,
  resume: {limit: chat.limit, arm: chat.resumeAtReset, cancel: chat.cancelResume},
  available: chat.models,
  ...(page.openSettings ? {models: {open: () => page.openSettings!('model'), ...(page.settingsHref ? {href: page.settingsHref('model')} : {})}} : {}),
});
