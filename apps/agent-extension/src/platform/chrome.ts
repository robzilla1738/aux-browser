
import type {WorkspaceBrowserEvent} from '../app/WorkspaceBrowser.tsx';
import type {WorkspaceOmnibox} from '../app/workspace-search.ts';

type Listenable<Listener> = {addListener(listener: Listener): void; removeListener(listener: Listener): void};

export type Tab = {id?: number; windowId: number; openerTabId?: number; incognito?: boolean; title?: string; url?: string; pendingUrl?: string; favIconUrl?: string; sessionId?: string; active?: boolean; discarded?: boolean; index?: number; lastAccessed?: number};
export type ClosedSession = {lastModified: number; tab?: Tab; window?: {tabs?: Tab[]}};
export type Bookmark = {id: string; title: string; url?: string; dateAdded?: number};
export type Visit = {id: string; title?: string; url?: string; lastVisitTime?: number; visitCount?: number; typedCount?: number};
export type Extension = {
  id: string;
  name: string;
  shortName: string;
  description: string;
  enabled: boolean;
  mayDisable: boolean;
  type: string;
  icons?: {size: number; url: string}[];
};

/** Every reply of a host call that acts carries these; a call's own fields come beside them. */
export type HostReply = {success: boolean; error?: string};
type HostCall<Reply = HostReply> = (request: Record<string, unknown>) => Promise<Reply>;

export type CommandInvocation = {documentId: string; shown: boolean; inputPending?: boolean; generation?: string; switcherAvailable?: boolean};

export type AuxChrome = {
  auxOmnibox?: WorkspaceOmnibox;
  runtime: {id: string; getURL(path: string): string};
  extension: {inIncognitoContext: boolean};
  i18n: {getMessage(name: string): string};
  tabs: {
    query(filter: object): Promise<Tab[]>;
    create(tab: {url: string; active?: boolean; openerTabId?: number; windowId?: number; index?: number}): Promise<unknown>;
    update(tabId: number, change: {active: true} | {url: string}): Promise<unknown>;
    sendMessage(tabId: number, message: object, options: {documentId: string}): Promise<unknown>;
    getCurrent?(): Promise<Tab | undefined>;
    onCreated?: Listenable<() => void>;
    onAttached?: Listenable<() => void>;
    onDetached?: Listenable<() => void>;
    onRemoved?: Listenable<() => void>;
    onUpdated?: Listenable<(tabId: number, change: {url?: string; title?: string; discarded?: boolean}) => void>;
    onActivated?: Listenable<() => void>;
    onReplaced?: Listenable<() => void>;
  };
  windows: {update(windowId: number, change: {focused: true}): Promise<unknown>; getCurrent?(): Promise<{id?: number; type?: string}>};
  /** The page targets, for a new chat's browser binding (binding.ts). */
  debugger?: {getTargets(): Promise<{id: string; type: string; tabId?: number}[]>};
  sessions: {getRecentlyClosed(filter: {maxResults: number}): Promise<ClosedSession[]>; restore(sessionId: string): Promise<unknown>};
  bookmarks: {search(query: string): Promise<Bookmark[]>; getRecent(count: number): Promise<Bookmark[]>};
  history: {search(query: {text: string; maxResults: number; startTime: number}): Promise<Visit[]>};
  management: {
    getAll(): Promise<Extension[]>;
    launchApp(id: string): Promise<void>;
    /** Not in every Chromium; without it an extension opens by its popup page. */
    launchExtension?(id: string): Promise<void>;
  };
  storage: {
    session: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void>};
    local: {get(key: string | string[] | null): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string | string[]): Promise<void>; onChanged: Listenable<(changes: Record<string, unknown>) => void>};
  };
  auxAccount: {
    /** The browser profile this page runs in, or nothing when the profile has no context yet. */
    getProfileContext(): Promise<Record<string, unknown> | null | undefined>;
    signDaemonAuthChallenge(challenge: string): Promise<{signedChallenge: string}>;
    /** Whether `proof` is the installation key's signature of the proof prefix, `nonce` and `challenge` (each 32 bytes in
     * base64): only this installation's daemon can make one. Rejects when the browser cannot read the key. */
    verifyDaemonProof(input: {nonce: string; challenge: string; proof: string}): Promise<{verified: boolean}>;
    /** Present in every Aux build; a development page outside Aux has no profile and lacks it. */
    setProfileAccount?: unknown;
    onProfileContextChanged?: Listenable<() => void>;
  };
  auxBrowserPreferences: {
    onOrganizationSyncChanged?: Listenable<(change: Record<string, unknown>) => void>;
    onWorkspaceBrowserAction?: Listenable<(event: WorkspaceBrowserEvent) => void>;
    getCommandContext(inputAck?: {generation: string; inputRevision: string}): Promise<unknown>;
    commitCommand: HostCall<HostReply & Record<string, unknown>>;
    onCommandInvocation: Listenable<(invocation: CommandInvocation) => void>;
    getKeyboardShortcuts(): Promise<{commandId: number; serializedShortcut: string}[]>;
    getBrowserColorScheme(): Promise<string>;
    togglePictureInPicture: HostCall;
    openDeveloperTools: HostCall;
    openExtensionManager: HostCall;
    listRecentFiles: HostCall<HostReply & Record<string, unknown>>;
    revealRecentFile: HostCall;
    prepareDownloadRename: HostCall<HostReply & Record<string, unknown>>;
    applyDownloadRename: HostCall<HostReply & Record<string, unknown>>;
    undoDownloadRename: HostCall<HostReply & Record<string, unknown>>;
    dragRecentFile: HostCall;
    /** Absent before the build that has it. */
    takeDroppedSessions?(token: string): Promise<unknown>;
  };
};
