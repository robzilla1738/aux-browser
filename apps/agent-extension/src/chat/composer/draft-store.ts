import {chatStorageKey} from '../../platform/document-space.ts';
import type {AccessMode} from './access.ts';
import type {ModelChoice} from './models.ts';

export type StoredDraft = {version: 2; plainText: string; doc?: unknown; attachments?: readonly unknown[]};
/** A new chat's choices besides its text. */
export type NewChatChoices = {model: ModelChoice | null; permissionMode: AccessMode | null; finalConfirm: boolean | null; projectId: string | null; incognito?: boolean;
  agent?: string | null;
  /** The MCP servers the chat leaves out, its own choice over its Project's; absent or null follows the Project. */
  mcpOff?: readonly string[] | null;
  /** The models the first message is compared across, while the model menu's Compare is on; held by the page, not kept. */
  compare?: readonly ModelChoice[];
  /** Work in folder: the folder the chat works in, inside its Project, when it isn't the Project's own. */
  folder?: WorkingFolder | null;
  /** Local or New worktree; left out, the Project's default. */
  workspace?: Workspace | null;
  /** Optional provider tuning choices carried into the new chat's runtimeConfig. */
  serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | null;
  temperature?: number | null;
  reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | null;
  webSearch?: boolean | null};
/** Where a new chat starts: in its folder, or on a branch in a worktree of its own. */
export type Workspace = 'local' | 'worktree';
/** A chosen working folder: its real path, and its Project's name and folder, so the composer can say where the chat will work. */
export type WorkingFolder = {path: string; projectName: string; projectFolder: string; git: boolean};
export type PendingFirstMessage = {sessionId: string; message: unknown; mode: string; claimId?: string; claimedAt?: number};

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type DraftStorage = {session: Storage; local: Storage | undefined;
  /** A panel can be destroyed and opened again while its tab is still alive. */
  sessionFor?(scope: string): Storage | undefined;
};

const draftKey = (scope: string) => chatStorageKey(`aux.chat-draft.v3:${scope}`);
const olderDraftKey = (scope: string) => chatStorageKey(`aux.chat-draft-text.v1:${scope}`);
const choicesKey = (scope: string) => chatStorageKey(`aux.sidepanel-new-session-settings.v2:${scope}`);
const referencesKey = (sessionId: string) => chatStorageKey(`aux.chat-handed-references.v1:${sessionId}`);
export const PENDING_KEY = 'aux.chat-pending-new-session-message.v2';

const WRITE_AFTER_MS = 250;
const CLAIM_EXPIRES_MS = 15_000;
const ID = '(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|p_[A-Za-z0-9_-]+)';

/** Scopes that survive the window, so are written to local storage as well: a chat id (a host's scope always has a colon), and four host scopes. */
export const isDurableScope = (scope: string): boolean =>
  (scope !== 'new' && !scope.includes(':')) || new RegExp(`^(?:mini-popup-account:\\d+:(?:new|launcher)|(?:sidepanel|newtab)-page:${ID})$`).test(scope);

/** Storage that throws (a private window, blocked site data) reads as empty and keeps nothing. */
function attempt<Value>(read: () => Value, otherwise: Value): Value {
  try {
    return read();
  } catch {
    return otherwise;
  }
}
const parsed = <Value>(text: string | null | undefined): Value | undefined => attempt(() => (text ? (JSON.parse(text) as Value) : undefined), undefined);

export function createDraftStore(storage: DraftStorage, timers: {later(run: () => void, ms: number): unknown; cancel(handle: unknown): void}) {
  const sessionFor = (scope: string) => storage.sessionFor?.(scope) ?? storage.session;
  const places = (scope: string) => [sessionFor(scope), ...(storage.local && isDurableScope(scope) ? [storage.local] : [])];
  const pending = new Map<string, {handle: unknown; write(): boolean}>();
  const creating = new Map<string, symbol>();
  /** Set while a write failed: the host asks the browser to confirm leaving until a later write succeeds. */
  let hasUnsavedDraft = false;

  const readFrom = (scope: string, key: string) => attempt(() => sessionFor(scope).getItem(key) ?? storage.local?.getItem(key) ?? null, null);
  const writeNow = (scope: string, text: string, attachments: readonly unknown[]): boolean =>
    attempt(() => {
      for (const place of places(scope)) {
        place.removeItem(olderDraftKey(scope));
        if (!text && !attachments.length) place.removeItem(draftKey(scope));
        else place.setItem(draftKey(scope), JSON.stringify({version: 2, plainText: text, ...(attachments.length ? {attachments} : {})} satisfies StoredDraft));
      }
      return true;
    }, false);

  const flush = (scope: string) => {
    const waiting = pending.get(scope);
    if (!waiting) return;
    timers.cancel(waiting.handle);
    pending.delete(scope);
    hasUnsavedDraft = !waiting.write();
  };

  return {
    /** A new composer takes this scope, including edits still inside the write delay. A request
     * from a previous composer may finish later, but no longer owns the source draft. */
    openScope(scope: string) {
      creating.delete(scope);
      flush(scope);
    },
    beginCreation(scope: string) {
      const token = Symbol();
      creating.set(scope, token);
      return () => creating.get(scope) === token && creating.delete(scope);
    },
    /** The saved draft for a scope; an older text-only draft is read when there is no newer one. */
    read(scope: string): {text: string; attachments: readonly unknown[]} | undefined {
      const saved = parsed<StoredDraft>(readFrom(scope, draftKey(scope)));
      if (saved) return {text: saved.plainText, attachments: saved.attachments ?? []};
      const older = readFrom(scope, olderDraftKey(scope));
      return older ? {text: older, attachments: []} : undefined;
    },
    /** Held 250 ms after the last change; an emptied draft, or a forced write, goes at once. */
    write(scope: string, text: string, attachments: readonly unknown[] = [], isForced = false) {
      const waiting = pending.get(scope);
      if (waiting) timers.cancel(waiting.handle);
      const write = () => writeNow(scope, text, attachments);
      if (isForced || (!text && !attachments.length)) {
        pending.delete(scope);
        hasUnsavedDraft = !write();
        return;
      }
      pending.set(scope, {handle: timers.later(() => flush(scope), WRITE_AFTER_MS), write});
    },
    /** When the page is hidden or leaves. */
    flushAll: () => [...pending.keys()].forEach(flush),
    hasUnsavedDraft: () => hasUnsavedDraft,

    readChoices(scope: string): NewChatChoices | undefined {
      const saved = parsed<{version: 1; draftModelOverride: ModelChoice | null; draftPermissionMode: AccessMode | null; draftRuntimeConfig?: {finalConfirm?: boolean} | null; draftMode?: string | null; draftProjectId?: string | null;
        draftFolder?: WorkingFolder | null; draftWorkspace?: Workspace | null}>(attempt(() => sessionFor(scope).getItem(choicesKey(scope)), null));
      return saved && {model: saved.draftModelOverride ?? null, permissionMode: saved.draftPermissionMode ?? null, finalConfirm: saved.draftRuntimeConfig?.finalConfirm ?? null, projectId: saved.draftProjectId ?? null, ...(saved.draftMode === 'incognito' ? {incognito: true} : {}),
        ...(saved.draftFolder && saved.draftProjectId ? {folder: saved.draftFolder} : {}), ...(saved.draftWorkspace === 'local' || saved.draftWorkspace === 'worktree' ? {workspace: saved.draftWorkspace} : {})};
    },
    writeChoices(scope: string, choices: NewChatChoices) {
      attempt(() => sessionFor(scope).setItem(choicesKey(scope), JSON.stringify({version: 1, draftModelOverride: choices.model, draftPermissionMode: choices.permissionMode, draftRuntimeConfig: choices.finalConfirm === null ? null : {finalConfirm: choices.finalConfirm}, draftMode: choices.incognito ? 'incognito' : null, draftProjectId: choices.projectId,
        draftFolder: choices.folder ?? null, draftWorkspace: choices.workspace ?? null})), undefined);
    },
    clearChoices: (scope: string) => attempt(() => sessionFor(scope).removeItem(choicesKey(scope)), undefined),

    handReference(sessionId: string, reference: {id: string}) {
      const kept = parsed<{id: string}[]>(attempt(() => (storage.local ?? storage.session).getItem(referencesKey(sessionId)), null)) ?? [];
      if (!kept.some(each => each.id === reference.id)) attempt(() => (storage.local ?? storage.session).setItem(referencesKey(sessionId), JSON.stringify([...kept, reference])), undefined);
    },
    /** What was handed to the chat's composer, taken: the page that opens it attaches them. */
    takeReferences(sessionId: string): unknown[] {
      const place = storage.local ?? storage.session, kept = parsed<unknown[]>(attempt(() => place.getItem(referencesKey(sessionId)), null));
      if (kept) attempt(() => place.removeItem(referencesKey(sessionId)), undefined);
      return Array.isArray(kept) ? kept : [];
    },
  };
}

export type DraftStore = ReturnType<typeof createDraftStore>;

/** A saved new chat's choices as they come back: the model and access give way to the current defaults, except access while Settings is not remembering it (13). */
export const restoredChoices = (saved: NewChatChoices, remembersAccess: boolean): NewChatChoices => ({...saved, model: null, ...(remembersAccess ? {permissionMode: null, finalConfirm: null} : {})});

/** The page that made a chat leaves its first message for the page that opens it. */
export const handFirstMessage = (session: Storage, sessionId: string, message: unknown): void =>
  attempt(() => session.setItem(chatStorageKey(PENDING_KEY), JSON.stringify({sessionId, message, mode: 'client-send'} satisfies PendingFirstMessage)), undefined);

/** The opening page claims the first message of its chat: a fresh claim, or one older than fifteen seconds. Sending it is the caller's; then `release` removes it. */
export function claimFirstMessage(session: Storage, sessionId: string, now: number, claimId: string): {message: unknown; release(): void} | undefined {
  const waiting = parsed<PendingFirstMessage>(attempt(() => session.getItem(chatStorageKey(PENDING_KEY)), null));
  if (!waiting || waiting.sessionId !== sessionId || waiting.mode !== 'client-send') return undefined;
  if (waiting.claimedAt !== undefined && now - waiting.claimedAt < CLAIM_EXPIRES_MS) return undefined;
  attempt(() => session.setItem(chatStorageKey(PENDING_KEY), JSON.stringify({...waiting, claimId, claimedAt: now})), undefined);
  return {message: waiting.message, release: () => attempt(() => session.removeItem(chatStorageKey(PENDING_KEY)), undefined)};
}
