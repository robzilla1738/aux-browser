import {githubDraftText, type GitHubDraft} from '../code/github-task.ts';
import {chatStorageKey} from '../../platform/document-space.ts';
import type {Binding, BrowserBinding} from '../../platform/binding.ts';
import {DaemonError, isUnreachable, type Daemon} from '../../platform/daemon.ts';
import type {Subscribe} from '../../platform/event-bus.ts';
import {slice, type Slice} from '../../platform/slice.ts';
import {newChatAccess, newChatAccessFields, pageStorage, rememberAccess, remembersAccess, type Access, type AccessMode, type AccessStorage} from '../composer/access.ts';
import {restoredChoices, type DraftStore, type NewChatChoices, type Workspace} from '../composer/draft-store.ts';
import {isWorktreeFailure, startFields, startOf, type ProjectStart} from '../composer/workspace.ts';
import {createPromptStash, type PromptStash} from '../composer/prompt-stash.ts';
import {usageLimitOf, type UsageLimit} from '../error-kind.ts';
import {SUBSCRIPTION_PROVIDERS, type CliStatus, type ProviderInvocation, type CompactionSettings, type ContextWindow, type SubscriptionUsage} from '../composer/context-meter.ts';
import {CHAT_SETTINGS, compactionOf, defaultsOf, type NewChatDefaults} from '../composer/account-settings.ts';
import {chosenModel, hasModelId, modelAllowed, modelOf, projectModelChoice, projectModels, type AvailableModel, type ModelChoice, type ProjectModelPolicy} from '../composer/models.ts';
import {chosenAgent, commandRun, NO_AGENT_FILES, type AgentFiles, type CommandFile} from '../composer/agents.ts';
import {activatedSkills, commandAttachment, type ListedSkill} from '../composer/pills.ts';
import {indexOf, type MessageRow, type RowIndex, type RunRecord} from '../runs.ts';
import {answered, begun, IDLE, isStopping, released, STOP_RELEASE_MS, type Sender} from '../composer/phase.ts';
import {afterQueueChanged, doneEditing, editingQueued, moved, queuedEdit, type Input, type Queued} from '../composer/queue.ts';
import {hasNoModel} from '../composer/no-model.ts';
import {asksAboutQueue, canSend, delivery, entriesToSend, leftAfterSend, shellCommand, type ChatState as Running, type WhileRunning} from '../composer/send.ts';
import {goalCommand, goalOf, type Goal} from '../composer/goal.ts';
import {isPlanning} from '../composer/plan.ts';
import {chatReference, referenceOf, type PullRequestList} from '../composer/references.ts';
import {readyTabs} from '../composer/mentions.ts';
import {workspaceMentionItems} from '../composer/workspace-mentions.ts';
import {searchMessages, type MessageHit} from '../../tab-search/messages.ts';
import {messageKey, textOf, type Attachment, type Content, type Frame, type Message, type ToolResultMessage, type UserMessage} from '../messages.ts';
import {applyCommandOutput, hasForwardSeqGap, type CommandOutputFrame, type LiveCommandOutput, type LiveTelemetry, type LiveToolUpdate} from '../stream.ts';
import {advance, clearedError, openTranscript, RECONNECT_GRACE_MS, refreshed, reloaded, type Transcript} from '../transcript.ts';
import {failureText, whenReachable} from './reach.ts';
import type {ChatHandoff} from './handoff.ts';
import {appendedPage, cursorOf, prependedPages, refreshedPage, rowIndexOf, type Cursor, type Entry, type History, type Page} from './transcript-pages.ts';
import type {Command, ConnectionState, Stream} from './stream-client.ts';
import {t} from '../../strings/t.ts';
import {createSwarmClient, type SwarmClient} from '../../swarm/api.ts';
import {noteSwarmStarted} from '../../swarm/use-swarm.ts';

export type MacView = {app: string; title?: string | null; bundleId?: string; windowId?: number; live: boolean; needs?: string; at: number; image?: string; width?: number; height?: number; corner?: number};

export type QuestionEvidence = {id: string; type: 'file'; name: string; mimeType: string; path: string};
export type ProviderQuestionCard = {id: string; status: 'pending' | 'sending' | 'answered' | 'dismissed'; createdAt: number;
  questions: {header: string; question: string; options?: {label: string}[]}[]};
const NO_QUESTIONS: readonly ProviderQuestionCard[] = [];
export const providerQuestionsOf = (toolState: unknown): readonly ProviderQuestionCard[] =>
  (toolState as {providerQuestions?: ProviderQuestionCard[]} | null)?.providerQuestions ?? NO_QUESTIONS;

/** Messages the person pinned across compaction or left out of the model's context, by the daemon's key for each
 * (sessions.setMessageControl): pinning one includes it, and leaving one out unpins it. */
export type MessageControls = {pinned: string[]; excluded: string[]};
export type MessageControlChange = {messageKey?: string; timestamp?: number; pinned?: boolean; excluded?: boolean};
export function messageControlsOf(toolState: unknown): MessageControls {
  const held = (toolState as {messageControls?: Partial<MessageControls>} | null)?.messageControls;
  return {pinned: held?.pinned ?? [], excluded: held?.excluded ?? []};
}

/** The key a message is controlled by: its own key when it has one, else `role:timestamp`, else `ts:timestamp`. */
export function messageControlKey({key, role, timestamp}: {key?: string | undefined; role?: string | undefined; timestamp?: number | undefined}): string | undefined {
  if (key) return key;
  if (timestamp === undefined) return undefined;
  return role ? `${role}:${timestamp}` : `ts:${timestamp}`;
}

/** All daemon-matched candidate keys for a message: its own key, `ts:`, bare timestamp, and `role:time`. */
function messageControlKeys(message: {key?: string | undefined; role?: string | undefined; timestamp?: number | undefined}): Set<string> {
  const {timestamp, role} = message;
  return new Set([messageControlKey(message), ...(timestamp === undefined ? [] : [`ts:${timestamp}`, String(timestamp), ...(role ? [`${role}:${timestamp}`] : [])])].filter((k): k is string => Boolean(k)));
}

/** The exact stored key in `controls` matching this message (so turning off a pin/exclude made on iOS clears the stored key). */
export function matchedMessageControlKey(controls: MessageControls | undefined, message: {key?: string | undefined; role?: string | undefined; timestamp?: number | undefined}): string | undefined {
  if (!controls) return undefined;
  const keys = messageControlKeys(message);
  return controls.pinned.find(key => keys.has(key)) ?? controls.excluded.find(key => keys.has(key));
}

/** Whether a message is pinned or left out, matched as the daemon matches it: by its key, `ts:`, the bare time or `role:time`. */
export function messageControlStatus(controls: MessageControls | undefined, message: {key?: string | undefined; role?: string | undefined; timestamp?: number | undefined}): 'pinned' | 'excluded' | undefined {
  if (!controls) return undefined;
  const keys = messageControlKeys(message);
  if (controls.pinned.some(key => keys.has(key))) return 'pinned';
  if (controls.excluded.some(key => keys.has(key))) return 'excluded';
  return undefined;
}

export type Session = {
  id: string;
  title?: string;
  status: 'idle' | 'running' | 'suspended' | 'errored' | 'interrupted' | 'aborted';
  suspension?: {toolCallId: string; kind: string; request?: unknown; id?: string; suspensionId?: string} | null;
  queuedMessages?: Message[];
  model?: ModelChoice;
  permissionMode?: AccessMode;
  runtimeConfig?: {
    finalConfirm?: boolean;
    agent?: string | null;
    mcpOff?: string[] | null;
    serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | null;
    temperature?: number | null;
    reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | null;
    webSearch?: boolean | null;
  };
  incognito?: boolean;
  projectId?: string | null;
  pinnedAt?: string | null;
  /** A sub-agent's chat names the chat that started it. */
  parentId?: string;
  /** A fork names the chat it was forked from. */
  branchedFrom?: string | null;
  trigger?: {type?: string; source?: string; routineId?: string; compare?: {id: string; index: number}} | null;
  browserBinding?: {profileId?: string; windowId?: number; anchorTargetId?: string; browserMode?: string; spaceId?: string} | null;
  contextWindow?: ContextWindow;
  toolState?: unknown;
};

/** `uploading` holds the ids of attachments still on their way to the chat; Send waits for them (8.1). `reading` counts files still being read before they are attached. */
export type Composer = {
  input: Input;
  attachments: Attachment[];
  uploading: string[];
  uploadFailures: ReadonlyMap<string, string>;
  reading: number;
  readingFiles: {id: string; name: string}[];
  sender: Sender;
  isQueueActionInFlight: boolean;
  asksAboutQueue: boolean;
  notice: string;
  answering: boolean;
};

export type StoreOptions = {
  sessionId: string | undefined;
  /** Where a chat this page creates comes from, for `sessions.createAndPrompt`. */
  source: 'sidepanel' | 'tasks-page' | 'mini-popup';
  /** The Project a chat created here belongs to. */
  projectId?: string | null;
  githubTask?: GitHubDraft;
  initialDraft?: string;
  deskContext?: string;
  deskTabs?: Attachment[];
  watchDesk?(receive: (tabs: Attachment[]) => void): () => void;
  daemon: Daemon;
  pagedTranscript?: boolean;
  subscribe?: Subscribe;
  browserBinding?(binding: Binding): Promise<BrowserBinding | undefined>;
  /** The chat's stream, always for `accountId`, the account the chat was read from: never another one the profile moves to. */
  openStream(sessionId: string, handlers: {onFrames(frames: Frame[]): void; onCommandOutput?(frame: CommandOutputFrame): void; onConnection(state: ConnectionState): void; onError(message: string, commandId: string | undefined): void; onCliStatus?(status: unknown): void; onGone?(): void}, accountId: number): Stream;
  /** Initial delivery before the account settings have arrived. */
  whileRunning?: WhileRunning;
  now(): number;
  later(run: () => void, ms: number): unknown;
  /** A chat was created: the host shows it under its own address. `made` is the chat as the daemon made it and the message
   * it was made with (none for a goal's), which a host on another page hands to the chat's page (handoff.ts). */
  onCreated(sessionId: string, made?: MadeChat): void;
  /** A host that remembers a session must forget a deleted chat as well. */
  onDeleted?(): void;
  /** The destination page owns the chat and its socket. The outgoing page only owns the draft. */
  handoffOnCreate?: boolean;
  /** The first message went to several models at once (the model menu's Compare): the host shows the group's chats side
   * by side. Without it the menu does not offer Compare. `failed` are the models that could not start, and why. */
  onCompared?(groupId: string, failed: readonly ComparedFailure[]): void;
  drafts?: DraftStore;
  promptStash?: PromptStash;
  /** A new chat's scope. If it depends on the host account, its draft loads once that binding is known. */
  draftScope?: string | ((binding: Binding) => string);
  /** Where Settings → Agent keeps the default for actions and whether access is remembered: the page's local storage unless given. */
  preferences?: AccessStorage;
  /** The first message another page left for this chat, claimed; it is sent once the chat is connected. */
  claimFirstMessage?(sessionId: string): {message: unknown; release(): void} | undefined;
  /** The host's capture of the tab it follows, still on its way: a new chat's first send waits for it, so the tab the
   * composer shows is the tab the message carries (and the agent may use). */
  followed?(): Promise<unknown>;
  /** The chat as the page that made it handed it over (handoff.ts): drawn at once, then read again as usual. */
  seed?: ChatHandoff;
};

/** A model a compared message could not start, by its name, and the daemon's reason. */
export type ComparedFailure = {name: string; error: string};

/* See THIRD_PARTY.md for applicable source credits. */
export type Undone = {steps: number; turns: number; files: boolean; filesKept?: string};
/** What the chat is doing to itself right now: stepping back or forward a turn, forking (from a message), or exporting. */
export type Busy = {kind: 'undo' | 'redo' | 'fork' | 'export'; messageKey?: string};
/** What rewinding to a message of the person's would take back: its turns, and the files changed since its checkpoint
 * (`canRewindFiles`), each with its diff where the daemon gives it. `reason`: why the files can't go back with it; with no
 * `checkpointMissing`, a conflict (the agent works) that refuses the rewind itself. */
export type RewindPreview = {
  messageKey: string;
  messageId: string;
  turnsToRewind: number;
  isRepo: boolean;
  canRewindFiles: boolean;
  checkpointMissing?: boolean;
  reason?: string;
  files: {path: string; status: string; additions?: number; deletions?: number; patch?: string}[];
};
/** A chat as `sessions.list` gives it: enough to draw the forks around this one. */
export type ListedSession = {id: string; title?: string | null; projectId?: string | null; parentId?: string | null; branchedFrom?: string | null; updatedAt?: string | number | null; model?: unknown};
/** A chat as a file (chats.export). */
export type ChatFile = {fileName: string; mimeType: string; text: string};
type RewindView = {messageId: string; steps?: number; turns?: number; files?: boolean} | null;

const CODE_STATUS_KEPT_MS = 2_000;
/** A rewound message's content as a draft: its text parts, one per line. */
const draftOf = (content: Content | undefined): string => (content === undefined ? '' : typeof content === 'string' ? content : content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n'));

/** A failure as the composer says it: the daemon's own sentence, never a code's internals (a TypeError, a stack). */
const messageOf = failureText;
/** The chat could not be opened, and it was not the daemon being away: what was said, and asking again. */
export type OpenFailure = {text: string; retry?(): void};
const EMPTY: Composer = {input: {text: '', editing: undefined}, attachments: [], uploading: [], uploadFailures: new Map(), reading: 0, readingFiles: [], sender: IDLE, isQueueActionInFlight: false, asksAboutQueue: false, notice: '', answering: false};
const ANSWER_RELEASE_MS = 15_000;
export const FOLLOWED_TAB = 'followed-tab';
export const isFollowedSelection = (id: string): boolean => id.startsWith('selection:');

/** A queued message as the list shows it: the user message of what was sent, identified by its timestamp. */
export const queueOf = (session: Session | undefined, delivered: readonly Message[] = []): Queued[] => {
  const known = new Set(delivered.map(messageKey));
  return (session?.queuedMessages ?? []).filter((message): message is UserMessage => message.role === 'user' && !known.has(messageKey(message))).map(message => ({timestamp: message.timestamp, text: textOf(message.content)}));
};

export function createChat(options: StoreOptions) {
  const {daemon} = options;
  const transcript = slice<Transcript>(openTranscript([], {now: options.now()}));
  let transcriptReady = false;
  const session = slice<Session | undefined>(undefined);
  /** The accepted prompt, previewed until the run takes it or ends. If startup fails and the prompt
   * remains queued, the session's queue offers Send now and Remove again. */
  let opening: readonly Message[] | undefined;
  const isOpening = (message: Message) => opening?.some(first => messageKey(first) === messageKey(message));
  const setSession = (given: Session) => {
    if (given.status !== 'running' && given.status !== 'suspended') opening = undefined;
    const chat = opening && given.queuedMessages ? {...given, queuedMessages: given.queuedMessages.filter(message => !isOpening(message))} : given;
    session.set(chat.model && !hasModelId(chat.model) ? {...chat, model: undefined} : chat);
  };
  const composer = slice<Composer>(EMPTY);
  const connection = slice<ConnectionState>({status: 'connecting', since: options.now()});
  const models = slice<AvailableModel[] | undefined>(undefined);
  /** The account's defaults a new chat shows until something else is chosen: `defaultModel` and `defaultPermissionMode`. */
  const defaults = slice<NewChatDefaults>({});
  const followUpBehavior = slice<WhileRunning>(options.whileRunning ?? 'queue');
  const modelPolicy = slice<ProjectModelPolicy | undefined>(undefined);
  /** How the new chat's Project starts its chats (`projects.get` `newChat`): whether it is in git, Local or New worktree. */
  const projectStart = slice<ProjectStart | undefined>(undefined);
  /** The new chat's worktree couldn't be made: what the daemon said, shown with Retry (the draft stays). */
  const worktreeFailure = slice<string | undefined>(undefined);
  const rowIndex = slice<RowIndex | undefined>(undefined);
  const cliStatus = slice<CliStatus | null>(null);
  const compaction = slice<CompactionSettings | undefined>(undefined);
  const usage = slice<SubscriptionUsage | undefined>(undefined);
  const limit = slice<UsageLimit | null>(null);
  const plan = slice<boolean>(false);
  const agentFiles = slice<AgentFiles>(NO_AGENT_FILES);
  /** The skills on for the chat's Project (6.2d), read with them. */
  const skills = slice<readonly ListedSkill[]>([]);
  let sessionId = options.sessionId;
  const undone = slice<Undone | undefined>(undefined);
  const busy = slice<Busy | undefined>(undefined);
  /** Each staged step's composer text before it and the text it put there, so Redo gives back what was typed. */
  const redoDrafts: {typed: string; rewound: string; filesKept?: string}[] = [];
  const goal = slice<Goal | undefined>(undefined);
  const swarmStarted = slice<string | undefined>(undefined);
  /** Live command stdout/stderr buffers from CommandOutputHub & tool_execution_update, keyed by toolCallId. */
  const commandOutputs = slice<Readonly<Record<string, LiveCommandOutput>>>({});
  /** Live progress/partial updates for non-subagent tools, keyed by toolCallId. */
  const toolUpdates = slice<Readonly<Record<string, LiveToolUpdate>>>({});
  /** Live turn TTFT/tok/s/cost telemetry during streaming and on turn end. */
  const telemetry = slice<LiveTelemetry | undefined>(undefined);
  /** Active output subscriptions requested by expanded step cards, replayed when the socket connects. */
  const activeOutputSubs = new Map<string, number>();
  let startingSwarm = false;
  let runningMoa = false;
  let swarms: SwarmClient | undefined;
  const swarmClient = () => (swarms ??= createSwarmClient(daemon, options.subscribe));
  const followGoal = (chat: Session | undefined) => {
    const next = goalOf(chat?.toolState);
    if (JSON.stringify(next) !== JSON.stringify(goal.get())) goal.set(next);
  };
  session.subscribe(() => followGoal(session.get()));
  session.subscribe(() => {
    const chat = session.get();
    if (chat && isPlanning(chat.toolState) !== plan.get()) plan.set(isPlanning(chat.toolState));
  });
  const openFailure = slice<OpenFailure | undefined>(undefined);
  const NO_CHOICES: NewChatChoices = {model: null, permissionMode: null, finalConfirm: null, projectId: options.projectId ?? null};
  let boundDraftScope = typeof options.draftScope === 'string' ? options.draftScope : undefined;
  const isDraftBound = () => sessionId !== undefined || typeof options.draftScope !== 'function' || boundDraftScope !== undefined;
  const scopeOf = () => sessionId ?? boundDraftScope ?? 'new';
  if (isDraftBound()) options.drafts?.openScope(scopeOf());
  const savedChoices = sessionId === undefined && isDraftBound() ? options.drafts?.readChoices(scopeOf()) : undefined;
  const preferences = 'preferences' in options ? options.preferences : pageStorage();
  /** A new chat's model, access and Project, until it is created. While Settings remembers access, a restored draft's gives way to the default (13). */
  const choices = slice<NewChatChoices>(savedChoices ? {...restoredChoices(savedChoices, remembersAccess(preferences)), projectId: savedChoices.projectId ?? NO_CHOICES.projectId} : NO_CHOICES);
  /** A new chat's access as its composer shows it and as it is created: one resolution for every page (composer/access.ts). */
  const chosenAccess = () => ({mode: choices.get().permissionMode, finalConfirm: choices.get().finalConfirm});
  const choose = (change: Partial<NewChatChoices>) => {
    choices.set({...choices.get(), ...change});
    if (isDraftBound()) options.drafts?.writeChoices(scopeOf(), choices.get());
  };
  /** Nothing is kept for an incognito draft (13). */
  /** Nothing is kept for an incognito chat (13): a new one chosen so, or one whose record says it is. */
  const keepsDraft = () => isDraftBound() && !(sessionId === undefined ? choices.get().incognito : session.get()?.incognito);
  const stash = options.promptStash ?? (options.drafts && typeof indexedDB !== 'undefined' ? createPromptStash(indexedDB) : undefined);
  let firstMessage = options.sessionId === undefined ? undefined : options.claimFirstMessage?.(options.sessionId);
  /** Rewind runs once at a time per message. */
  const busyMessages = new Set<string>();
  const removedPages = new Set<string>();
  let followedTab: Attachment | undefined;
  const withFollowed = (attachments: readonly Attachment[]): Attachment[] => {
    const rest = attachments.filter(attachment => attachment.id !== FOLLOWED_TAB);
    return followedTab && !removedPages.has(String(followedTab.url)) ? [{...followedTab, id: FOLLOWED_TAB}, ...rest] : rest;
  };
  /** Page selections the person removed, by id (one per selection on the page), so they stay removed. */
  const removedSelections = new Set<string>();
  let codeStatus: {at: number; isRepository: Promise<boolean>} | undefined;

  let binding: Binding | undefined;
  let stopWatching: (() => void) | undefined;
  let liveApproval: Session | undefined;
  let closed = false;
  let inventoryRead = 0;
  let settingsRetryGen = 0;
  let modelsRetryGen = 0;
  // One read of the settings at a time: a call while one is on its way asks for one more after it, so a burst of
  // `settings:changed` costs two reads, and only the newest answer is shown.
  let readingSettings: Promise<void> | undefined, readSettingsAgain = false;
  const readSettings = (attempt = 0) => {
    if (!binding || closed) return;
    if (readingSettings) {
      readSettingsAgain = true;
      return;
    }
    const retryGen = ++settingsRetryGen;
    const {accountId} = binding;
    readingSettings = (async () => {
      let failed = false;
      do {
        readSettingsAgain = false;
        failed = false;
        let all: unknown;
        try {
          all = await daemon.query('settings.getAll', {accountId});
        } catch {
          failed = true;
          continue;
        }
        if (closed || readSettingsAgain || !all) continue;
        const behavior = (all as {followUpBehavior?: unknown}).followUpBehavior;
        if (behavior === 'queue' || behavior === 'steer') followUpBehavior.set(behavior);
        if (sessionId === undefined) defaults.set(defaultsOf(all));
        else compaction.set(compactionOf(all));
      } while (!closed && readSettingsAgain);
      readingSettings = undefined;
      if (failed && !closed && retryGen === settingsRetryGen && sessionId === undefined && !defaults.get().model && attempt < 4) {
        options.later(() => {
          if (!closed && retryGen === settingsRetryGen && !defaults.get().model) readSettings(attempt + 1);
        }, Math.min(4_000, 1_000 * 2 ** attempt));
      }
    })();
  };
  const refreshModels = (initial = false, attempt = 0) => {
    if (!binding || closed) return;
    const read = ++inventoryRead;
    const retryGen = ++modelsRetryGen;
    void daemon.query('models.listAvailable', {accountId: binding.accountId}).then(available => {
      if (read !== inventoryRead || closed) return;
      models.set(available as AvailableModel[]);
      // The daemon chooses a default model when the first provider is connected: a new chat left open takes it,
      // and an initial load whose parallel `settings.getAll` arrived early or failed picks it up too.
      if (sessionId === undefined && (!initial || !defaults.get().model)) readSettings();
    }, failure => {
      if (read !== inventoryRead || closed) return;
      if (initial && isUnreachable(failure) && attempt < 4) {
        options.later(() => {
          if (!closed && retryGen === modelsRetryGen && models.get() === undefined) refreshModels(true, attempt + 1);
        }, Math.min(4_000, 1_000 * 2 ** attempt));
        return;
      }
      if (initial) models.set([]);
    });
  };
  let stream: Stream | undefined;
  let runsSeen = 0;
  const history = slice<History>({hasOlder: false, loading: false});
  let loadedPage: Page | undefined;
  let pagedTranscript = options.pagedTranscript === true;
  let latestRequested = 0;
  let latestApplied = 0;

  // A page leaves finished turns' tool output out (`outputOmitted`) until the turn is opened (`loadToolOutput`). What a run
  // appended (`after`) is read whole: the client streamed it whole.
  const readPage = (input?: {cursor: Cursor} | {after: {id: string; generation: string}}) =>
    daemon.query('sessions.transcriptPage', scoped(input && 'after' in input ? input : {...input, withoutToolOutput: true})) as Promise<Page | {changed: true}>;
  // The tool output read for opened turns, by row id, put back into every page read in the same generation.
  let outputs = new Map<string, Message>();
  const filled = (page: Page): Page => {
    if (!outputs.size || !page.rows.some(row => row.msg.role === 'toolResult' && row.msg.outputOmitted && outputs.has(row.id))) return page;
    return {...page, rows: page.rows.map(row => (row.msg.role === 'toolResult' && row.msg.outputOmitted && outputs.get(row.id)) ? {id: row.id, msg: outputs.get(row.id)!} : row)};
  };
  const publishPage = (read: Page): Page => {
    if (loadedPage && loadedPage.generation !== read.generation) outputs = new Map();
    const page = filled(read);
    loadedPage = page;
    rowIndex.set(rowIndexOf(page));
    const before = history.get();
    const hasOlder = page.nextBefore !== undefined;
    if (hasOlder !== before.hasOlder) history.set({...before, hasOlder});
    return page;
  };

  /** `after`: the page holds the rows read after that row, to be added to the page already loaded. */
  type Snapshot = {request: number; page: Page; after?: string} | {messages: Message[]};
  async function snapshot(): Promise<Snapshot> {
    if (pagedTranscript) {
      const request = ++latestRequested;
      try {
        let page = await readPage();
        if ('changed' in page) page = await readPage();
        if ('changed' in page) throw new Error(t('The conversation changed. Try again.'));
        return {request, page};
      } catch (error) {
        if (!(error instanceof DaemonError && error.code === 'NOT_FOUND' && error.message.startsWith('No procedure found on path'))) throw error;
        pagedTranscript = false;
      }
    }
    return {messages: (await daemon.query('sessions.messages', scoped())) as Message[]};
  }

  function acceptSnapshot(answer: Snapshot): Message[] | undefined {
    if (closed) return;
    if ('messages' in answer) return answer.messages;
    if (answer.request < latestApplied) return;
    latestApplied = answer.request;
    const next = answer.after === undefined ? refreshedPage(loadedPage, answer.page) : appendedPage(loadedPage, answer.page, answer.after);
    // The page moved on under the read (another read replaced it): the whole page is read again.
    if (!next) return void refetchMessages().catch(failure => compose({notice: messageOf(failure)}));
    return publishPage(next).rows.map(row => row.msg);
  }

  /** What a run appended: the rows after the loaded page's last, added to it, rather than the whole page again. */
  async function appendedSnapshot(): Promise<Snapshot> {
    const last = loadedPage?.rows.at(-1);
    if (!pagedTranscript || !loadedPage || !last) return snapshot();
    const request = ++latestRequested;
    const page = await readPage({after: {id: last.id, generation: loadedPage.generation}});
    return 'changed' in page ? snapshot() : {request, page, after: last.id};
  }

  const reading = new Set<string>();
  /** Reads the tool output the page left out of finished turns: of `results` (a turn being opened), or of every turn read
   * (Find looks through it all). */
  async function loadToolOutput(results: readonly ToolResultMessage[] | 'all'): Promise<void> {
    const page = loadedPage;
    if (!page || closed) return;
    const wanted = results === 'all' ? undefined : new Set(results.map(messageKey));
    const ids = page.rows.filter(({id, msg}) => msg.role === 'toolResult' && msg.outputOmitted && !reading.has(id) && (!wanted || wanted.has(messageKey(msg)))).map(row => row.id);
    if (!ids.length) return;
    for (const id of ids) reading.add(id);
    try {
      const answer = await daemon.query('sessions.toolOutput', scoped({ids, generation: page.generation})) as {rows: Entry[]} | {changed: true};
      if (closed) return;
      if ('changed' in answer) return void await refetchMessages();
      if (loadedPage?.generation !== page.generation) return;
      for (const row of answer.rows) outputs.set(row.id, row.msg);
      publishPage(loadedPage);
      const whole = new Map(answer.rows.map(row => [messageKey(row.msg), row.msg]));
      const current = transcript.get();
      transcript.set(reloaded(current, current.stream.messages.map(message => (message.role === 'toolResult' && message.outputOmitted && whole.get(messageKey(message))) || message), drawOptions()));
    } catch (failure) {
      if (!closed) compose({notice: messageOf(failure)});
    } finally {
      for (const id of ids) reading.delete(id);
    }
  }

  async function loadEarlier(all = false): Promise<void> {
    if (!loadedPage || !cursorOf(loadedPage) || history.get().loading) return;
    const started = loadedPage;
    history.set({hasOlder: true, loading: true});
    try {
      const pages: Page[] = [];
      let cursor = cursorOf(started);
      while (!closed && cursor) {
        const next = await readPage({cursor});
        if ('changed' in next) {
          await refetchMessages();
          throw new Error(t('The conversation changed. Try again.'));
        }
        pages.push(next);
        cursor = all ? cursorOf(next) : undefined;
      }
      const before = loadedPage;
      if (closed || !before || before.generation !== started.generation || before.nextBefore !== started.nextBefore) return;
      const next = publishPage(prependedPages(before, pages));
      const current = transcript.get();
      const inserted = next.rows.slice(0, next.rows.length - before.rows.length).map(row => row.msg);
      transcript.set(reloaded(current, [...inserted, ...current.stream.messages], drawOptions()));
    } catch (error) {
      if (!closed) history.set({...history.get(), error: messageOf(error)});
    } finally {
      if (!closed) history.set({...history.get(), loading: false});
    }
  }


  const drawOptions = () => {
    const state = connection.get(), chat = session.get();
    return {now: options.now(), connection: {isReconnecting: state.status === 'reconnecting', since: state.since, ...(state.lastError ? {lastError: state.lastError} : {})}, waitingToolCallId: chat?.status === 'suspended' ? chat?.suspension?.toolCallId : undefined,
      cliRetry: cliStatus.get()?.retry, chatModel: hasModelId(chat?.model) ? {provider: chat.model.provider, modelId: chat.model.modelId} : undefined};
  };
  // A chat handed over by the page that made it is drawn from what that page knew: its record, its first message (not
  // shown as queued while the first run has yet to take it) and the models, until the reads below replace them.
  const seed = options.seed?.session.id === options.sessionId ? options.seed : undefined;
  function showOpening(chat: Session, messages: readonly Message[]) {
    opening = messages;
    setSession(chat);
    const initial = openTranscript(messages, drawOptions());
    transcript.set(chat.status === 'running' ? advance(initial, {op: 'ready', running: true}, drawOptions()) : initial);
  }
  if (seed) {
    if (seed.models) models.set(seed.models);
    showOpening(seed.session, seed.messages);
  }
  /** Only a persisted or delivered prompt (or the end of its run) settles the opening preview. */
  const withOpening = (messages: Message[]): Message[] => {
    if (!opening) return messages;
    const shown = new Set(messages.map(messageKey));
    const missing = opening.filter(message => !shown.has(messageKey(message)));
    if (!missing.length) opening = undefined;
    return missing.length ? [...messages, ...missing] : messages;
  };
  /** A local agent CLI's status: the context meter reads it, and its retry is the transcript's retrying row. */
  const takeCliStatus = (status: unknown) => {
    cliStatus.set((status ?? null) as CliStatus | null);
    transcript.set(refreshed(transcript.get(), drawOptions()));
  };
  const compose = (change: Partial<Composer>) => composer.set({...composer.get(), ...change});
  /** Keep manual attachments. The panel tab owns pending file bytes in memory
   * until the first message, never in the serialized draft. */
  const draftAttachments = (draft: Composer) => draft.attachments.filter(file => file.id !== FOLLOWED_TAB && !isFollowedSelection(file.id));
  const keptAttachments = (draft: Composer) => sessionId === undefined && scopeOf().startsWith('panel-tab:')
    ? draftAttachments(draft)
    : draftAttachments(draft).filter(file => draft.uploadFailures.has(file.id) || !(file.type === 'file' && typeof file.data === 'string'));
  /** Restored attachments the chat is still to confirm it holds, once it can ask. */
  let deskTabs = options.deskTabs ?? [];
  let restoredToCheck: Attachment[] = [];
  /** A saved draft's attachments, those that are attachments, after the ones already there; its files are checked. */
  const withSaved = (saved: readonly unknown[]): Attachment[] => {
    const present = composer.get().attachments, ids = new Set(present.map(each => each.id));
    const restored = saved.flatMap(each => {
      const attachment = each as Attachment | null;
      // Refresh a parked draft's own tabs without reattaching pages the person removed.
      if (options.deskContext && attachment?.type === 'tab' && typeof attachment.id === 'string' && attachment.id.startsWith('desk-tab:')) {
        return deskTabs.filter(tab => tab.id === attachment.id && !ids.has(tab.id));
      }
      return attachment && typeof attachment === 'object' && typeof attachment.id === 'string' && typeof attachment.type === 'string' && !ids.has(attachment.id) ? [attachment] : [];
    });
    restoredToCheck.push(...restored);
    return [...present, ...restored];
  };
  /** Something in the draft was changed here before its scope was known, so it is the draft (not the saved one). */
  let wasEdited = false;
  const kept = isDraftBound() ? options.drafts?.read(scopeOf()) : undefined;
  const initialText = kept?.text ?? options.initialDraft ?? (options.githubTask && githubDraftText(options.githubTask));
  if (initialText || kept?.attachments.length) compose({
    ...(initialText ? {input: {text: initialText, editing: undefined}} : {}),
    ...(kept?.attachments.length ? {attachments: withSaved(kept.attachments)} : {}),
    ...(kept?.uploadFailures ? {uploadFailures: kept.uploadFailures} : {}),
  });
  if (sessionId === undefined && !kept && deskTabs.length) compose({attachments: deskTabs});
  const stopDesk = options.watchDesk?.(next => {
    if (closed) return;
    const current = composer.get().attachments;
    const removed = deskTabs.filter(old => !next.some(tab => tab.id === old.id && tab.url === old.url && tab.targetId === old.targetId));
    const kept = current.filter(item => !removed.some(tab => tab.id === item.id));
    const added = next.filter(tab => !deskTabs.some(old => old.id === tab.id && !removed.includes(old))
      && !kept.some(item => item.id === tab.id || (item.targetId && item.targetId === tab.targetId)));
    deskTabs = next;
    if (kept.length !== current.length || added.length) compose({attachments: [...kept, ...added]});
  });
  /** What the store last holds of the draft; a change to either is written, at once or after the store's pause. */
  let written = {text: composer.get().input.text, attachments: keptAttachments(composer.get())};
  /** The text of a message on its way: it is no longer the draft, though it stays in the composer until it is taken. */
  let inFlight: {text: string; attachments: readonly Attachment[]} | undefined;
  let handoffDraft: (() => void) | undefined;
  /** The draft as it is kept: without a message on its way, so a reload or a closed panel before the daemon answers
   * doesn't offer it again; a refusal writes it back. */
  const writeDraft = () => {
    const draft = composer.get();
    written = {text: draft.input.text, attachments: keptAttachments(draft)};
    if (handoffDraft) return handoffDraft();
    if (!keepsDraft()) return;
    const sent = inFlight;
    const text = sent ? leftAfterSend(sent.text, written.text) : written.text;
    const files = sent ? written.attachments.filter(file => !sent.attachments.includes(file)) : written.attachments;
    options.drafts?.write(scopeOf(), text, files, false, draft.uploadFailures);
  };
  // The draft is written as it changes, whatever changed it (13). A queued message being edited is not the draft.
  composer.subscribe(() => {
    const draft = composer.get(), attachments = keptAttachments(draft);
    if (draft.input.editing || (draft.input.text === written.text && attachments.length === written.attachments.length && attachments.every((each, index) => each === written.attachments[index]))) return;
    wasEdited = true;
    writeDraft();
  });

  function restoreBoundDraft(binding: Binding) {
    if (isDraftBound() || typeof options.draftScope !== 'function' || !options.drafts) return;
    boundDraftScope = options.draftScope(binding);
    const scope = scopeOf();
    options.drafts.openScope(scope);
    if (choices.get() !== NO_CHOICES) options.drafts.writeChoices(scope, choices.get());
    else {
      const saved = options.drafts.readChoices(scope);
      if (saved) choices.set({...restoredChoices(saved, remembersAccess(preferences)), projectId: saved.projectId ?? NO_CHOICES.projectId});
    }
    if (!keepsDraft()) return;
    if (wasEdited) return writeDraft();
    const saved = options.drafts.read(scope);
    if (!saved) return;
    const restored = {...composer.get(), input: {text: saved.text, editing: undefined}, attachments: withSaved(saved.attachments)};
    written = {text: saved.text, attachments: keptAttachments(restored)};
    composer.set(restored);
  }
  // A fork brought back to this chat with Add to chat (6.2c) waits here as an attachment.
  const handed = sessionId === undefined ? [] : (options.drafts?.takeReferences(sessionId) ?? []).flatMap(each => (each && typeof each === 'object' && referenceOf(each as Attachment) ? [each as Attachment] : []));
  if (handed.length) compose({attachments: [...composer.get().attachments, ...handed]});
  const scoped = (more: object = {}) => ({accountId: binding!.accountId, sessionId, ...more});
  /** The files among these the chat no longer holds, by the daemon's NOT_FOUND; a file still held as bytes is not asked. */
  async function missingFiles(attachments: readonly Attachment[]): Promise<Set<Attachment>> {
    const gone = new Set<Attachment>();
    await Promise.all(attachments.map(async file => {
      if (file.type !== 'file' || typeof file.path !== 'string' || typeof file.data === 'string') return;
      try {
        await daemon.query('sessions.files.metadata', scoped({path: file.path}));
      } catch (error) {
        if (error instanceof DaemonError && error.code === 'NOT_FOUND') gone.add(file);
        else throw error;
      }
    }));
    return gone;
  }
  const missingNotice = (gone: ReadonlySet<Attachment>) => (gone.size ? t('Attach these files again before sending: {1}', [...gone].map(file => file.name ?? t('Attachment')).join(', ')) : '');
  /** A restored draft's files the chat no longer holds leave it, and the composer says which to attach again. */
  async function checkRestored() {
    const restored = restoredToCheck;
    restoredToCheck = [];
    const gone = await missingFiles(restored).catch(() => new Set<Attachment>());
    if (closed || !gone.size) return;
    compose({attachments: composer.get().attachments.filter(file => !gone.has(file)), notice: missingNotice(gone)});
  }
  // An incognito chat keeps no draft: one saved before its record said so is removed.
  let isIncognitoDraftRemoved = false;
  session.subscribe(() => {
    if (isIncognitoDraftRemoved || sessionId === undefined || !session.get()?.incognito) return;
    isIncognitoDraftRemoved = true;
    options.drafts?.write(sessionId, '', [], true);
  });

  const activeProject = () => sessionId === undefined ? choices.get().projectId : session.get()?.projectId;
  let policyRead = 0;
  async function readModelPolicy() {
    const request = ++policyRead, id = activeProject();
    if (!binding || !id) {
      modelPolicy.set(undefined);
      projectStart.set(undefined);
      return;
    }
    const reply = await daemon.query('projects.get', {accountId: binding.accountId, projectId: id}).catch(() => undefined) as {modelPolicy?: ProjectModelPolicy; newChat?: ProjectStart} | undefined;
    if (closed || request !== policyRead) return;
    modelPolicy.set(reply?.modelPolicy);
    projectStart.set(reply?.newChat);
    warmWorktree();
  }
  /** A new chat set to New worktree has its Project keep a worktree ready, so its start takes one rather than making it. */
  function warmWorktree() {
    const {projectId, folder} = choices.get();
    if (sessionId !== undefined || !binding || !projectId || startOf(choices.get(), projectStart.get()).workspace !== 'worktree') return;
    void daemon.mutate('projects.warmWorktree', {accountId: binding.accountId, id: projectId, ...(folder ? {folder: folder.path} : {})}).catch(() => {});
  }
  let shownProject = activeProject();
  const followProject = () => {
    const id = activeProject();
    if (id === shownProject) return;
    shownProject = id;
    modelPolicy.set(undefined);
    projectStart.set(undefined);
    void readModelPolicy();
  };
  choices.subscribe(followProject);
  session.subscribe(followProject);
  const offered = () => projectModels(models.get(), modelPolicy.get());
  const defaultForNew = () => projectModelChoice(models.get(), defaults.get().model, modelPolicy.get());

  const canUseStash = () => !!stash && keepsDraft() && (sessionId === undefined || (!!session.get() && !session.get()?.incognito))
    && !(globalThis as {chrome?: {extension?: {inIncognitoContext?: boolean}}}).chrome?.extension?.inIncognitoContext;
  const isStashReady = (draft: Composer) => !draft.input.editing && !draft.uploading.length && !draft.reading && draft.sender.phase === 'idle';
  const stashScope = () => {
    if (!binding || !canUseStash()) throw new Error(t('Saved prompts are unavailable in this chat.'));
    return JSON.stringify([binding.accountId, binding.browserProfile?.profileId ?? '', chatStorageKey(scopeOf(), binding.chatSpace), sessionId === undefined ? choices.get().projectId : null]);
  };
  const readyStashScope = async () => {
    binding ??= await daemon.binding();
    return stashScope();
  };

  let socketMessagesEpoch = 0;
  let reconnectedWithFrames = false;

  function applySession(fetched: Session) {
    setSession(fetched);
    // An edit of a queued message ends when that message has been delivered.
    compose({input: afterQueueChanged(composer.get().input, queueOf(fetched, transcript.get().stream.messages))});
    transcript.set(refreshed(transcript.get(), drawOptions()));
  }

  /** The chat was deleted (here, elsewhere, on another device): nothing more is asked about it, and the page says so. */
  function forget() {
    if (closed) return;
    closed = true;
    stopDesk?.();
    stopWatching?.();
    stream?.close();
    stream = undefined;
    connection.set({status: 'closed', since: options.now()});
    compose({notice: ''});
    openFailure.set({text: !session.get() && binding?.chatSpace ? t('This chat isn’t available in this Space.') : t('This chat was deleted.')});
    options.onDeleted?.();
  }
  /** The daemon answering that this chat is not there: not an account it can't find, nor a procedure it doesn't have. */
  const isChatGone = (failure: unknown) => failure instanceof DaemonError && failure.code === 'NOT_FOUND' && /^Session not found\b/.test(failure.message);

  let sessionRead = 0;
  async function refetchSession(): Promise<Session | undefined> {
    if (closed) return undefined;
    const before = liveApproval;
    const read = ++sessionRead;
    let fetched: Session;
    try {
      fetched = (await daemon.query('sessions.get', scoped())) as Session;
    } catch (failure) {
      if (!isChatGone(failure)) throw failure;
      return void forget();
    }
    if (closed || read !== sessionRead || before !== liveApproval) return;
    applySession(fetched);
    return fetched;
  }

  async function refetchMessages(read: () => Promise<Snapshot> = snapshot) {
    const before = transcript.get().stream.messages;
    const beforeEpoch = socketMessagesEpoch;
    let stored = acceptSnapshot(await read());
    if (closed || !stored) return;
    const current = transcript.get();
    // Keep only messages delivered over the socket after this refetch started; never re-append older pages prepended by loadEarlier.
    if (socketMessagesEpoch !== beforeEpoch && current.stream.messages !== before) {
      const seen = new Set([...before, ...stored].map(messageKey));
      const anchor = before.at(-1);
      const tailStart = anchor ? current.stream.messages.findLastIndex(message => messageKey(message) === messageKey(anchor)) + 1 : 0;
      const tail = tailStart > 0 ? current.stream.messages.slice(tailStart) : current.stream.messages;
      stored = [...stored, ...tail.filter(message => !seen.has(messageKey(message)))];
    }
    transcript.set(reloaded(current, withOpening(stored), drawOptions()));
  }

  function received(frames: Frame[]) {
    if (closed) return;
    const previous = transcript.get();
    const forwardGap = hasForwardSeqGap(previous.stream, frames);
    const repair = frames.some(frame => frame.op === 'resync');
    if (frames.some(frame => frame.op === 'event' || frame.op === 'snapshot')) reconnectedWithFrames = true;
    // A fast provider can finish between loading the transcript and attaching its socket. A paged transcript reads its
    // messages at the run's end below anyway.
    const finishedBeforeAttach = previous.stream.isStreaming && frames.some(frame => frame.op === 'ready' && !frame.running);
    let next = advance(previous, frames, drawOptions());
    // A reconnect checkpoint can precede a committed prompt just as the page's initial read can.
    if (opening && next.stream.runsEnded === runsSeen && frames.some(frame => frame.op === 'snapshot')) {
      const shown = withOpening([...next.stream.messages]);
      if (shown.length !== next.stream.messages.length) next = reloaded(next, shown, drawOptions());
    }
    if (next.stream.messages !== previous.stream.messages) socketMessagesEpoch++;
    if (opening && frames.some(frame => frame.op === 'event' && frame.event.type === 'message_end' && frame.event.message.role === 'user' && isOpening(frame.event.message))) opening = undefined;
    transcript.set(next);
    // Keep live tool updates, command outputs (from non-hub tool_execution_update), and telemetry slices in sync.
    if (next.stream.telemetry !== telemetry.get()) telemetry.set(next.stream.telemetry);
    if (next.stream.toolUpdates !== previous.stream.toolUpdates) toolUpdates.set(next.stream.toolUpdates ?? {});
    if (next.stream.commandOutputs !== previous.stream.commandOutputs) {
      const currentOutputs = commandOutputs.get();
      const streamOutputs = next.stream.commandOutputs ?? {};
      let merged: Record<string, LiveCommandOutput> | undefined;
      for (const [id, entry] of Object.entries(streamOutputs)) {
        if (currentOutputs[id] !== entry) (merged ??= {...currentOutputs})[id] = entry;
      }
      for (const frame of frames) {
        if (frame.op === 'event' && frame.event.type === 'message_end' && frame.event.message.role === 'toolResult') {
          const id = frame.event.message.toolCallId;
          if (id in (merged ?? currentOutputs)) {
            merged ??= {...currentOutputs};
            delete merged[id];
          }
        }
      }
      if (merged) commandOutputs.set(merged);
    }
    // Forward sequence gap detected: force resync/reconnect and re-read messages so UI never freezes.
    if (forwardGap) {
      stream?.resync?.();
      void refetchMessages().catch(failure => compose({notice: messageOf(failure)}));
    }
    // A replay gap or rewrite needs persisted rows/metadata (especially for truncated snapshots or older daemons).
    if (repair) void refetchMessages().catch(failure => compose({notice: messageOf(failure)}));
    if (next.stream.runsEnded === runsSeen) return;
    // A run ended: the chat's status, queue and suspension have moved on, and the composer is free again.
    runsSeen = next.stream.runsEnded;
    if (Object.keys(commandOutputs.get()).length) commandOutputs.set({});
    if (Object.keys(toolUpdates.get()).length) toolUpdates.set({});
    const needsMessages = pagedTranscript || !!opening || finishedBeforeAttach;
    opening = undefined;
    if (isStopping(composer.get().sender)) compose({sender: released(composer.get().sender, 'ended')});
    void refetchSession().catch(failure => compose({notice: messageOf(failure)}));
    // The run now has its row ids and, once memory is written, its memory update: read as what it appended.
    if (needsMessages) void refetchMessages(appendedSnapshot).catch(() => {});
    if (!pagedTranscript) void refetchRows().catch(() => {});
    void readLimit().catch(() => {});
  }

  /** The loss whose grace is being waited out. */
  let graceFor: number | undefined;
  /** Retry commands the daemon has not refused. */
  const retries = new Set<string>();

  function connect(id: string) {
    stream = options.openStream(id, {
      onFrames(frames) {
        if (frames.some(frame => frame.op === 'ready') && cliStatus.get() !== null) cliStatus.set(null);
        received(frames);
      },
      onCommandOutput(frame) {
        if (closed) return;
        const next = applyCommandOutput(commandOutputs.get(), frame);
        if (next !== commandOutputs.get()) commandOutputs.set(next);
      },
      onCliStatus: takeCliStatus,
      onGone: forget,
      onConnection(state) {
        const wasLost = connection.get().status === 'reconnecting';
        if (state.status === 'reconnecting') reconnectedWithFrames = false;
        connection.set(state);
        transcript.set(refreshed(transcript.get(), drawOptions()));
        // "Reconnecting…" shows once the grace has passed: the transcript is drawn again then, once for each loss.
        if (state.status === 'reconnecting' && state.since !== graceFor) {
          graceFor = state.since;
          options.later(() => {
            const now = connection.get();
            if (!closed && now.status === 'reconnecting' && now.since === state.since) transcript.set(refreshed(transcript.get(), drawOptions()));
          }, Math.max(0, state.since + RECONNECT_GRACE_MS - options.now()));
        }
        // Back after a gap: what was missed is read again rather than guessed.
        if (state.status === 'open' && firstMessage) {
          stream!.send({type: 'prompt', message: firstMessage.message as Message});
          firstMessage.release();
          firstMessage = undefined;
          if (session.get()) setSession({...session.get()!, status: 'running'});
        }
        // Clean replay keeps the socket's messages; an idle reconnect checks session timestamps/revision so
        // off-socket turns, edits, or rewinds are never missed while untouched chats avoid redundant transcript reads.
        if (wasLost && state.status === 'open') {
          const prior = session.get();
          void refetchSession().then(fetched => {
            if (closed || !fetched) return;
            const prev = prior as (Session & {updatedAt?: unknown; transcriptRevision?: unknown}) | undefined;
            const cur = fetched as Session & {updatedAt?: unknown; transcriptRevision?: unknown};
            const revisionChanged = prev?.transcriptRevision !== undefined && cur.transcriptRevision !== undefined && prev.transcriptRevision !== cur.transcriptRevision;
            const updatedChanged = prev?.updatedAt !== undefined && cur.updatedAt !== undefined && String(prev.updatedAt) !== String(cur.updatedAt);
            if (revisionChanged || (updatedChanged && !reconnectedWithFrames)) {
              return refetchMessages();
            }
          }).catch(failure => compose({notice: messageOf(failure)}));
        }
      },
      onError(message, commandId) {
        compose({notice: message});
        // A refused Retry undoes its "running" mark (9.5a).
        if (commandId !== undefined && retries.delete(commandId)) void refetchSession().catch(() => {});
      },
    }, binding!.accountId);
    for (const toolCallId of activeOutputSubs.keys()) stream.subscribeOutput?.(toolCallId);
  }

  const chatState = (): Running => {
    const status = session.get()?.status;
    if (sessionId === undefined) return 'new';
    if (transcript.get().stream.isStreaming || status === 'running') return 'running';
    return status === 'interrupted' ? 'interrupted' : 'idle';
  };

  const sendable = (draft = composer.get()) => {
    // An open chat sends over its stream, which it has once it has been read.
    if (sessionId !== undefined && !stream) return false;
    if (sessionId === undefined && options.githubTask?.pullRequest && !choices.get().projectId) return false;
    if (sessionId === undefined && choices.get().compare?.some(model => !modelAllowed(modelPolicy.get(), model))) return false;
    const {input, attachments} = draft;
    const chat = session.get();
    const available = offered();
    const selection = sessionId === undefined ? choices.get().model ?? defaultForNew() : chat?.model;
    if (selection && (!modelAllowed(modelPolicy.get(), selection) || (modelPolicy.get()?.preferred && available && !modelOf(available, selection)))) return false;
    return canSend({
      isDisabled: false,
      isUploading: draft.uploading.length > 0 || draft.uploadFailures.size > 0,
      isSending: draft.sender.phase === 'sending',
      text: input.text,
      attachments,
      // No provider or agent CLI is connected: the frame says so and offers Models, and nothing is sent (9.5b).
      hasNoModel: hasNoModel(available),
      chat: sessionId === undefined ? {kind: 'new'} : {kind: 'open', haveModelsLoaded: available !== undefined, hasChatModel: !chat?.model || modelOf(available, chat.model) !== undefined},
    });
  };

  // A chat launched from a recording may predate browser binding. The same
  // tab can also be moved between windows. Re-anchor only at a new turn,
  // never while steering a run or across profiles, window kinds or pinned Spaces.
  async function bindPanelTurn() {
    const current = session.get();
    if (!current || !options.browserBinding || !binding) return;
    if (current.browserBinding?.spaceId && current.browserBinding.spaceId !== binding.chatSpace?.spaceId) return;
    const next = await options.browserBinding(binding).catch(() => undefined);
    if (closed || !next || chatState() === 'running') return;
    const before = current.browserBinding;
    if (before && (before.profileId !== next.profileId || (before.browserMode ?? 'default') !== next.browserMode)) return;
    if (before?.anchorTargetId === next.anchorTargetId && before.windowId === next.windowId) return;
    const followed = composer.get().attachments.find(attachment => attachment.id === FOLLOWED_TAB)?.targetId;
    await daemon.mutate('sessions.update', scoped({browserBinding: next, ...(followed === next.anchorTargetId ? {activeTabTargetId: followed} : {})}));
    const latest = session.get();
    if (!closed && latest?.id === current.id) session.set({...latest, browserBinding: next});
  }

  /** A new chat's choices as `sessions.createAndPrompt` takes them; what was not chosen is left to the defaults. */
  const newChatFields = () => {
    const {projectId, incognito} = choices.get();
    const model = choices.get().model ?? defaultForNew();
    const followed = composer.get().attachments.find(attachment => attachment.id === FOLLOWED_TAB)?.targetId;
    const agent = choices.get().agent, mcpOff = choices.get().mcpOff;
    const {serviceTier, temperature, reasoningSummary, webSearch} = choices.get();
    return {...(typeof followed === 'string' ? {activeTabTargetId: followed} : {}), ...(incognito ? {incognito: true} : {}), ...(projectId ? {projectId} : {}), ...(model ? {model} : {}), ...(options.githubTask ? {githubTask: options.githubTask.url} : {}),
      ...startFields(choices.get(), projectStart.get()),
      ...newChatAccessFields(chosenAccess(), defaults.get().permissionMode, preferences, {
        ...(options.deskContext ? {deskContext: options.deskContext} : {}),
        ...(agent ? {agent} : {}),
        ...(Array.isArray(mcpOff) ? {mcpOff: [...mcpOff]} : {}),
        ...(serviceTier !== undefined && serviceTier !== null ? {serviceTier} : {}),
        ...(typeof temperature === 'number' ? {temperature} : {}),
        ...(reasoningSummary !== undefined && reasoningSummary !== null ? {reasoningSummary} : {}),
        ...(typeof webSearch === 'boolean' ? {webSearch} : {}),
      })};
  };

  let shell: ((command: string, options?: {attaches?: boolean}) => Promise<'run' | 'kept'>) | undefined;

  /** A compared send not yet answered: what was sent, so sending it again is the same request (`requestId`). */
  let pendingCompare: {sending: string; request: Record<string, unknown>} | undefined;
  let pendingGitHubTask: {sending: string; request: Record<string, unknown> & {message: readonly Message[]}} | undefined;

  // A panel can change tabs between reading a file and submitting the message.
  // Keep the same composer alive through that handoff, including a retry.
  let preparing = 0;
  const hasPendingWork = () => {
    const {sender, uploading, reading} = composer.get();
    return preparing > 0 || sender.phase === 'sending' || uploading.length > 0 || reading > 0;
  };
  async function preparingFiles<Result>(work: () => Promise<Result>) {
    preparing++;
    try {
      return await work();
    } finally {
      if (--preparing === 0) compose({});
    }
  }

  let readFailures = 0;
  let interruptedSend: {input: Input; resume(): Promise<boolean>} | undefined;
  const retryWillSend = () => interruptedSend?.input === composer.get().input && composer.get().uploadFailures.size === 1;
  // Wait for both reading AND any uploads triggered when whileReading finishes attaching files,
  // so pressing Enter right as a file finishes reading never aborts silently on !sendable().
  const attachmentsReady = () => new Promise<void>(resolve => {
    const check = () => {
      const current = composer.get();
      if (closed || (current.reading === 0 && current.uploading.length === 0)) {
        stop();
        resolve();
      }
    };
    const stop = composer.subscribe(check);
    check();
  });

  /** Sends what is in the composer, with the skills its text activates and what else it `activates` (a command of the
   * person's). The draft is cleared on success and kept, with the error shown, on failure. Returns true only when sent. */
  async function send(isCommandReturn: boolean, clearsQueue = false, activates: readonly Attachment[] = [], invocations: readonly ProviderInvocation[] = []): Promise<boolean> {
    if (!sendable()) return false;
    // Files still being read go with the message: a send asked for meanwhile waits for them (and their upload), once.
    if (composer.get().reading) {
      if (preparing) return false;
      const {input} = composer.get(), failures = readFailures;
      return preparingFiles(async () => {
        await attachmentsReady();
        if (closed || readFailures !== failures || composer.get().input !== input) return false;
        const resume = () => send(isCommandReturn, clearsQueue, activates, invocations);
        if (!composer.get().uploadFailures.size) return resume();
        interruptedSend = {input, resume};
        return false;
      });
    }
    interruptedSend = undefined;
    const command = shellCommand(composer.get().input.text, shell !== undefined);
    if (command !== undefined) {
      // Nothing goes to the agent: the draft empties if it ran, and stays if it could not.
      if ((await shell!(command)) === 'run') {
        compose({input: {text: '', editing: undefined}});
        return true;
      }
      return false;
    }
    const draft = composer.get();
    const {input, attachments: submitted} = draft;
    // Return chooses the follow-up behavior at submission. An outstanding read includes any changes already requested.
    const preference = readingSettings?.then(() => followUpBehavior.get()) ?? followUpBehavior.get();
    const confirmedQueue = clearsQueue || draft.asksAboutQueue;
    const sender = begun(draft.sender, 'send');
    compose({sender, asksAboutQueue: false, notice: ''});
    worktreeFailure.set(undefined);
    let finishCreation: (() => boolean) | undefined;
    const providerSkills = invocations.filter(input => input.prefix === '$').map(input => input.name);
    try {
      // Only the panel's page context is captured after Return. Text and other attachments belong to the submitted draft.
      let attachments = submitted;
      if (options.followed) {
        await options.followed();
        const beside = composer.get().attachments;
        attachments = [
          ...beside.filter(attachment => attachment.id === FOLLOWED_TAB),
          ...submitted.filter(attachment => attachment.id !== FOLLOWED_TAB && !isFollowedSelection(attachment.id)),
          ...beside.filter(attachment => isFollowedSelection(attachment.id)),
        ];
      }
      const ready = await readyTabs(attachments);
      const whileRunning = chatState() === 'running' ? await preference : followUpBehavior.get();
      if (closed) return false;
      const state = chatState();
      const queued = queueOf(session.get(), transcript.get().stream.messages);
      const how = delivery(state, whileRunning, isCommandReturn);
      const asks = asksAboutQueue(state, queued.length);
      if (invocations.length && (how !== 'prompt' || asks))
        throw new Error(t('Finish the current turn before sending a provider command.'));
      if (!sendable({...draft, attachments}) || (asks && !confirmedQueue)) {
        compose({sender: answered(composer.get().sender, sender.attempt, 'failed').sender, asksAboutQueue: asks && !confirmedQueue});
        return false;
      }
      let isRead = how === 'queue';
      const markSent = () => {
        inFlight = {text: input.text, attachments};
        writeDraft();
      };
      // A prompt and its acknowledgment can arrive in either order. Transfer it out of the composer once,
      // alongside its transcript row. Keep edits and files added since Return, including a queued edit's draft.
      let delivered = false;
      const remainingDraft = () => {
        const now = composer.get().input;
        return {input: now.editing ? {...now, editing: {...now.editing, draftSetAside: leftAfterSend(input.text, now.editing.draftSetAside)}}
          : {text: leftAfterSend(input.text, now.text), editing: undefined}, attachments: withFollowed(composer.get().attachments.filter(attachment => !attachments.includes(attachment)))};
      };
      if (how === 'create') {
        finishCreation = options.drafts?.beginCreation(scopeOf());
        markSent();
      }
      const entries = entriesToSend(input.text, [...ready, ...activatedSkills(input.text, skills.get().filter(skill => !providerSkills.includes(skill.name))), ...activates], options.now());
      const message = entries.length === 1 ? entries[0]! : entries;
      if (clearsQueue) for (const waiting of session.get()?.queuedMessages ?? []) await daemon.mutate('sessions.removeQueuedMessage', scoped({message: waiting}));
      const compared = how === 'create' && options.onCompared ? choices.get().compare : undefined;
      if (compared && compared.length > 1) {
        // Sending the same message to the same models again, after a send that failed or never answered, is the same
        // request: the daemon answers it with the group it made, if it made one, rather than a second.
        const sending = JSON.stringify([input.text, attachments.map(attachment => attachment.id), compared, newChatFields(), plan.get()]);
        if (pendingCompare?.sending !== sending) {
          binding ??= await daemon.binding();
          const browserBinding = await options.browserBinding?.(binding).catch(() => undefined);
          // Each chat runs on its own model; plan mode goes to each. In git each already gets a worktree of its own.
          const {model: _model, worktree: _worktree, ...fields} = newChatFields();
          pendingCompare = {sending, request: {accountId: binding.accountId, trigger: {type: 'user', source: options.source}, ...fields, ...(plan.get() ? {planMode: true} : {}),
            ...(browserBinding ? {browserBinding} : {}), models: compared, message: entries, requestId: crypto.randomUUID()}};
        }
        const sent = (await daemon.mutate('sessions.compare', pendingCompare.request)) as {id: string; chats: {model: ModelChoice; error?: string}[]};
        pendingCompare = undefined;
        if (finishCreation?.() !== false) options.drafts?.clearChoices(scopeOf());
        // The person left this chat while the group was being made: it is in the Library, and this page stays where it is.
        if (closed) return false;
        choose({compare: undefined});
        options.onCompared!(sent.id, sent.chats.flatMap(chat => (chat.error ? [{name: modelOf(models.get(), chat.model)?.name ?? chat.model.modelId, error: chat.error}] : [])));
      } else if (how === 'create') {
        binding ??= await daemon.binding();
        // Read at send, so it is the window and tab the person is in now; a page that cannot tell still sends.
        const browserBinding = await options.browserBinding?.(binding).catch(() => undefined);
        // Plan mode chosen before the first message holds from the first turn.
        const request = {...(browserBinding ? {browserBinding} : {}), message: entries};
        if (options.githubTask) {
          const sending = JSON.stringify([input.text, attachments.map(attachment => attachment.id), newChatFields(), plan.get()]);
          if (pendingGitHubTask?.sending !== sending) pendingGitHubTask = {sending, request: {...request, requestId: crypto.randomUUID()}};
        }
        // The reply is the chat as made: its record holds from the first run, so the header, the Project menu, the agent
        // tab card and the Mac view have it at once rather than when that run ends.
        const sent = pendingGitHubTask?.request ?? request;
        const created = (await daemon.mutate('sessions.createAndPrompt', {accountId: binding.accountId, trigger: {type: 'user', source: options.source},
          ...newChatFields(), ...(plan.get() ? {planMode: true} : {}), ...sent})) as Session;
        pendingGitHubTask = undefined;
        // The new chat's draft, kept under the page's scope until now, ends here: what is left is the chat's own.
        if (finishCreation?.() !== false) {
          options.drafts?.write(scopeOf(), '');
          options.drafts?.clearChoices(scopeOf());
        }
        if (closed || options.handoffOnCreate) {
          // Rendering this session here would put a second header and transcript into the outgoing browser
          // transition. Save any follow-up before the destination reads its draft, even on a same-tab hash change.
          handoffDraft = () => {
            if (created.incognito || !keepsDraft()) return;
            const rest = remainingDraft();
            options.drafts?.write(created.id, rest.input.text, keptAttachments({...composer.get(), ...rest}), true);
          };
          handoffDraft();
          // A chat left before creation completed stays in the Library with its follow-up draft.
          if (closed) return false;
          options.onCreated(created.id, {session: created, messages: sent.message});
          return true;
        }
        sessionId = created.id;
        showOpening(created, sent.message);
        if (created.status !== 'running') void refetchMessages().catch(failure => compose({notice: messageOf(failure)}));
        connect(created.id);
        options.onCreated(created.id, {session: created, messages: sent.message});
      } else {
        if (how === 'prompt' && options.source === 'sidepanel' && options.browserBinding) {
          await bindPanelTurn();
          if (closed) return false;
        }
        const command: Command = how === 'prompt' ? {type: 'prompt', message, ...(invocations.length ? {providerInvocations: invocations} : {})}
          : how === 'queue' ? {type: 'queue', message} : {type: 'steer', message, ...(how === 'steer-interrupting' ? {interrupt: true} : {})};
        const ends = transcript.get().stream.runsEnded;
        // The text stays in the composer until the daemon has taken the message: a refusal keeps it there (8.3 step 5).
        // While waiting for a socket the text is still the saved draft. Once written it belongs to the daemon.
        const prompt = entries.find(entry => entry.role === 'user')!;
        const watch = how === 'prompt' ? transcript.subscribe(() => {
          if (inFlight === undefined || delivered) return;
          const last = transcript.get().stream.messages.at(-1);
          if (last?.role !== 'user' || messageKey(last) !== messageKey(prompt) || textOf(last.content) !== textOf(prompt.content)) return;
          delivered = true;
          inFlight = undefined;
          compose(remainingDraft());
        }) : undefined;
        try {
          await stream!.sendConfirmed(command, markSent);
        } finally {
          watch?.();
        }
        // The chat reads as running once it is taken, without waiting for the stream to say so; a run that already ended
        // meanwhile (one that failed at once) is read instead.
        if (transcript.get().stream.runsEnded !== ends) isRead = true;
        else if (how !== 'queue' && session.get()) {
          const current = transcript.get();
          if (how === 'prompt' && !delivered && !current.stream.messages.some(message => messageKey(message) === messageKey(prompt))) {
            // The chat socket persists the attachments and prompt as a single user message.
            opening = [entries[0]?.role === 'user-message-metadata' ? {...prompt, attachments: entries[0].attachments} : prompt];
            transcript.set(reloaded(current, [...current.stream.messages, ...opening], drawOptions()));
          }
          setSession({...session.get()!, status: 'running'});
        }
      }
      inFlight = undefined;
      // Sending commits what Undo staged (the daemon cuts it as the turn starts), and then Redo has nothing to bring back;
      // a rewind staged while the message was on its way may still be, so the daemon says.
      if (undone.get()) await readUndone();
      if (!undone.get()) redoDrafts.length = 0;
      const result = answered(composer.get().sender, sender.attempt, 'sent');
      compose({sender: result.sender, ...(!delivered && remainingDraft())});
      if (isRead || result.refetches) await refetchSession();
      return true;
    } catch (failure) {
      if (closed && sessionId !== undefined) return false;
      inFlight = undefined;
      if (finishCreation?.() !== false) writeDraft();
      // A worktree that couldn't be made is said with Retry beside the workspace choice, rather than as a passing notice.
      if (isWorktreeFailure(failure)) worktreeFailure.set(messageOf(failure));
      compose({sender: answered(composer.get().sender, sender.attempt, 'failed').sender, notice: isWorktreeFailure(failure) ? '' : messageOf(failure)});
      if (sessionId !== undefined) void refetchSession().catch(() => {});
      return false;
    } finally {
      inFlight = undefined;
    }
  }

  /** Stop through the daemon's session procedure so a stalled chat socket cannot hold the request. */
  async function stop() {
    if (isStopping(composer.get().sender) || sessionId === undefined) return;
    const sender = begun(composer.get().sender, 'stop');
    compose({sender});
    options.later(() => {
      if (composer.get().sender.attempt !== sender.attempt || !isStopping(composer.get().sender)) return;
      const freed = released(composer.get().sender, 'timeout');
      compose({sender: freed});
      void refetchSession().then(() => {
        const status = session.get()?.status;
        if (composer.get().sender.attempt === freed.attempt && (status === 'interrupted' || status === 'aborted'))
          received([{op: 'ready', running: false}]);
      }).catch(() => {});
    }, STOP_RELEASE_MS);
    try {
      await daemon.mutate('sessions.interrupt', scoped());
      if (composer.get().sender.attempt !== sender.attempt) return;
      if (session.get()) setSession({...session.get()!, status: 'interrupted'});
      compose({sender: answered(composer.get().sender, sender.attempt, 'stopped').sender});
      // The run may already have ended while the interrupt was on its way.
      if (!transcript.get().stream.isStreaming && composer.get().sender.phase === 'ending') compose({sender: released(composer.get().sender, 'ended')});
    } catch (failure) {
      if (composer.get().sender.attempt !== sender.attempt) return;
      compose({sender: answered(composer.get().sender, sender.attempt, 'failed').sender, notice: messageOf(failure)});
    }
  }

  async function setPlan(on: boolean): Promise<boolean> {
    const wasPlan = plan.get();
    plan.set(on);
    if (sessionId === undefined) return true;
    const chat = session.get(), {plan: _plan, ...rest} = (chat?.toolState ?? {}) as Record<string, unknown>;
    if (chat) setSession({...chat, toolState: on ? {...rest, plan: true} : rest});
    try {
      await daemon.mutate('models.providerCliSetPlan', scoped({on}));
      return true;
    } catch (failure) {
      plan.set(wasPlan);
      const latest = session.get();
      if (latest) {
        // Revert only `plan` so concurrent toolState updates (subagents, goal, questions) are never clobbered.
        const {plan: _reverted, ...latestRest} = (latest.toolState ?? {}) as Record<string, unknown>;
        setSession({...latest, toolState: wasPlan ? {...latestRest, plan: true} : latestRest});
      }
      compose({notice: messageOf(failure)});
      return false;
    }
  }

  /** Pins a message across compaction or leaves it out of the context (sessions.setMessageControl). The chat holds the
   * controls the daemon answers with; a refusal is said over the composer and changes nothing. */
  async function setMessageControl(change: MessageControlChange): Promise<boolean> {
    if (sessionId === undefined) return false;
    try {
      binding ??= await daemon.binding();
      const reply = (await daemon.mutate('sessions.setMessageControl', scoped(change))) as {sessionId: string; controls?: MessageControls};
      const latest = session.get();
      if (reply.controls && latest && reply.sessionId === latest.id) setSession({...latest, toolState: {...(latest.toolState as object | null), messageControls: reply.controls}});
      return true;
    } catch (failure) {
      compose({notice: messageOf(failure)});
      return false;
    }
  }

  /** The daemon's `sessions.goal`; its reply is the chat with its goal. */
  async function controlGoal(command: Exclude<ReturnType<typeof goalCommand>, {action: 'show'}> & {message?: Message[]}) {
    setSession((await daemon.mutate('sessions.goal', scoped(command))) as Session);
  }

  /** A queue action: one at a time, and its reply is the refreshed chat. */
  async function onQueue(act: () => Promise<unknown>) {
    if (composer.get().isQueueActionInFlight) return;
    compose({isQueueActionInFlight: true});
    try {
      const reply = await act();
      if (reply && typeof reply === 'object' && 'id' in reply) setSession(reply as Session);
      else await refetchSession();
    } catch (failure) {
      compose({notice: messageOf(failure)});
    } finally {
      compose({isQueueActionInFlight: false, input: afterQueueChanged(composer.get().input, queueOf(session.get(), transcript.get().stream.messages))});
    }
  }
  const queuedMessage = (timestamp: number) => session.get()?.queuedMessages?.find(message => message.role === 'user' && message.timestamp === timestamp);

  const update = async (change: object) => {
    const previous = session.get();
    const isModelChange = 'model' in change;
    try {
      const updated = (await daemon.mutate('sessions.update', scoped(change))) as Session;
      // Invalidate any stale in-flight refetchSession() read (e.g. triggered right when a failed run ended)
      // so it cannot overwrite the user's freshly selected model.
      sessionRead++;
      setSession(updated);
      if (isModelChange) {
        const switched = previous?.model?.provider !== updated.model?.provider || previous?.model?.modelId !== updated.model?.modelId;
        if (switched) cliStatus.set(null);
        if (composer.get().notice) compose({notice: ''});
        transcript.set(clearedError(transcript.get(), drawOptions()));
        const provider = updated.model?.provider;
        if (switched && provider && binding && SUBSCRIPTION_PROVIDERS.includes(provider)) {
          void daemon.query('models.getSubscriptionUsage', {accountId: binding.accountId, providerId: provider}).then(reply => usage.set(reply as SubscriptionUsage), () => {});
        }
      }
    } catch (failure) {
      compose({notice: messageOf(failure)});
    }
  };
  /** In a new chat the choice is the draft's; in an open one it updates the chat. */
  const pickModel = (model: ModelChoice, historyTransferFrom?: string) => {
    if (!modelAllowed(modelPolicy.get(), model)) return compose({notice: t('Choose a provider allowed in this Project.')});
    return sessionId === undefined ? choose({model}) : update({model, ...(historyTransferFrom ? {historyTransferFrom} : {})});
  };
  /** A model a file of the person's names, chosen while the account has it, keeping the chat's thinking level where it can. */
  const pickNamedModel = async (named: {provider: string; modelId: string} | undefined) => {
    if (!named || !modelOf(models.get(), named)) return;
    const current = session.get()?.model ?? choices.get().model ?? defaultForNew();
    await pickModel(chosenModel(models.get() ?? [], current ?? undefined, named.provider, named.modelId));
  };
  const setAgent = async (id: string | null) => {
    await (sessionId === undefined ? choose({agent: id}) : update({runtimeConfig: {agent: id}}));
    if (id) await pickNamedModel(chosenAgent(agentFiles.get(), id)?.selection);
  };

  /** The daemon's word on the chat's usage limit, asked only when its last message ended on a local agent CLI's limit. */
  async function readLimit() {
    const last = transcript.get().stream.messages.at(-1);
    if (sessionId === undefined || !usageLimitOf(last?.role === 'assistant' ? last.failure : undefined)) return limit.set(null);
    const reply = (await daemon.query('chats.limit', scoped())) as UsageLimit | null;
    if (!closed) limit.set(reply);
  }

  async function refetchRows() {
    if (sessionId === undefined) return;
    if (pagedTranscript) {
      await refetchMessages();
      if (pagedTranscript) return;
    }
    const [rows, runs] = (await Promise.all([daemon.query('sessions.messageRows', scoped()), daemon.query('sessions.listRuns', scoped())])) as [MessageRow[], RunRecord[]];
    rowIndex.set(indexOf(rows, runs));
  }

  /** The daemon's id for a message: `sessions.messageRows` gives `{id, messageKey, role, timestamp}` for each. */
  async function messageIdOf(messageKey: string): Promise<string | undefined> {
    const known = rowIndex.get()?.ids[messageKey];
    if (known) return known;
    await refetchRows();
    return rowIndex.get()?.ids[messageKey];
  }

  /** Whether the chat's folder is a repository, so a rewind takes the files back too; asked again after two seconds. */
  function isRepository(): Promise<boolean> {
    if (codeStatus && options.now() - codeStatus.at < CODE_STATUS_KEPT_MS) return codeStatus.isRepository;
    const asked = daemon.query('code.status', scoped()).then(reply => (reply as {repo?: boolean}).repo === true, () => false);
    codeStatus = {at: options.now(), isRepository: asked};
    return asked;
  }

  const refetchAll = () => Promise.all([refetchSession(), refetchMessages()]).then(() => void (codeStatus = undefined));

  /** One action on a message at a time; a refusal is shown as the daemon gave it. */
  async function onMessage(messageKey: string, act: (messageId: string) => Promise<void>) {
    if (busyMessages.has(messageKey)) return;
    busyMessages.add(messageKey);
    try {
      const messageId = await messageIdOf(messageKey);
      if (messageId === undefined) throw new Error(t('That message isn’t one this chat can rewind to now.'));
      await act(messageId);
    } catch (failure) {
      compose({notice: messageOf(failure)});
    } finally {
      busyMessages.delete(messageKey);
    }
  }

  const undoneOf = (rewind: RewindView | undefined): Undone | undefined => {
    const filesKept = redoDrafts.at(-1)?.filesKept;
    return rewind ? {steps: rewind.steps ?? 1, turns: rewind.turns ?? 1, files: rewind.files === true, ...(filesKept && rewind.files !== true ? {filesKept} : {})} : undefined;
  };
  /** What is staged now, as the daemon keeps it (it outlives the page, not the daemon). */
  const readUndone = () => daemon.query('chats.rewindState', scoped()).then(reply => undone.set(undoneOf((reply as {rewind?: RewindView} | undefined)?.rewind)), () => {});

  /** Takes the chat back to before a message of the person's (Rewind, Undo): its turn and every later one are hidden,
   * its text comes back to the composer, and the folder goes back with it where it can; where it can't (no repository,
   * no checkpoint for the turn) the conversation alone, and the pill says so. A conflict (the agent works, another chat
   * worked in the folder since) is refused with the daemon's words. Staged until the next message. */
  const stepBack = (messageKey: string, opts?: {files?: boolean}) =>
    onMessage(messageKey, async messageId => {
      let files = false, filesKept: string | undefined;
      if (opts?.files === false) filesKept = t('Only the conversation went back, as asked: its files stay as they are.');
      else if (await isRepository()) {
        const plan = (await daemon.query('code.rewindPlan', scoped({messageId}))) as {available: boolean; reason?: string | null; checkpoint?: boolean};
        if (plan.available) files = true;
        else if (plan.checkpoint === false) filesKept = t('This turn has no checkpoint, so its files stay as they are.');
        else throw new Error(plan.reason || t('This message has no checkpoint to rewind to.'));
      } else filesKept = t('This folder isn’t a git repository, so its files stay as they are.');
      const {draft, rewind} = ((await daemon.mutate('chats.rewind', scoped({messageId, ...(files ? {files} : {})}))) ?? {}) as {draft?: Content; rewind?: RewindView};
      if (files) {
        try {
          await daemon.mutate('code.rewind', scoped({messageId, commandId: crypto.randomUUID()}));
        } catch (failure) {
          await daemon.mutate('chats.undoRewind', scoped()).catch(() => {});
          await refetchAll();
          throw failure;
        }
      }
      // The message takes the composer's place; Redo gives back what was typed, unless it was changed since.
      const shown = composer.get().input.text, typed = inFlight === undefined ? shown : leftAfterSend(inFlight.text, shown), rewound = draftOf(draft);
      redoDrafts.push({typed, rewound, ...(filesKept ? {filesKept} : {})});
      compose({input: {text: rewound, editing: undefined}});
      undone.set(undoneOf(rewind ?? {messageId, steps: redoDrafts.length, files}));
      await refetchAll();
    });
  /** Rewind to a message; `{files: false}` takes the conversation back alone, leaving the folder as it is. */
  const rewind = (messageKey: string, opts?: {files?: boolean}) => stepBack(messageKey, opts);

  /** What a rewind to this message would take back (the dialog before it): its turns, and the files changed since, with
   * their diffs (`code.diff`) where the daemon gives them; the plan's files alone where it doesn't. */
  async function previewRewind(key: string): Promise<RewindPreview> {
    const messageId = await messageIdOf(key);
    if (messageId === undefined) throw new Error(t('That message isn’t one this chat can rewind to now.'));
    const messages = transcript.get().stream.messages, at = messages.findIndex(message => messageKey(message) === key);
    const turnsToRewind = at < 0 ? 1 : messages.slice(at).filter(message => message.role === 'user' && !message.metadata?.steer).length;
    const base = {messageKey: key, messageId, turnsToRewind};
    if (!(await isRepository())) return {...base, isRepo: false, canRewindFiles: false, files: []};
    const plan = (await daemon.query('code.rewindPlan', scoped({messageId}))) as {available: boolean; reason?: string | null; checkpoint?: boolean; files?: {path: string; status: string}[]};
    if (!plan.available) {
      const checkpointMissing = plan.checkpoint === false;
      return {...base, isRepo: true, canRewindFiles: false, ...(checkpointMissing ? {checkpointMissing} : {}), reason: plan.reason || (checkpointMissing ? t('This turn has no checkpoint, so its files stay as they are.') : t('This message has no checkpoint to rewind to.')), files: []};
    }
    const planned = plan.files ?? [];
    if (!planned.length) return {...base, isRepo: true, canRewindFiles: true, files: []};
    type Changed = {path: string; status: string; additions?: number; deletions?: number; patch?: string};
    const diff = (await daemon.query('code.diff', scoped({from: messageId})).catch(() => undefined)) as {files?: Changed[]} | undefined;
    const changed = new Map((diff?.files ?? []).map(each => [each.path, each]));
    return {
      ...base, isRepo: true, canRewindFiles: true,
      files: planned.map(({path, status}) => {
        const found = changed.get(path);
        return {path, status, ...(found?.additions !== undefined ? {additions: found.additions} : {}), ...(found?.deletions !== undefined ? {deletions: found.deletions} : {}), ...(found?.patch ? {patch: found.patch} : {})};
      }),
    };
  }

  /** The person's latest message the transcript shows, and whether the model has said or done anything after it. */
  function latestSent(): {key: string; isAnswered: boolean} | undefined {
    const {messages, live} = transcript.get().stream;
    const index = messages.findLastIndex(message => message.role === 'user' && !message.metadata?.steer);
    if (index < 0) return undefined;
    const answers = (message: Message | undefined) => message?.role === 'assistant' && message.content.some(block => (block.type === 'text' && block.text.trim() !== '') || block.type === 'toolCall');
    return {key: messageKey(messages[index]!), isAnswered: messages.slice(index + 1).some(answers) || answers(live)};
  }
  /** The latest message one can fork from: the latest reply, or the person's latest message. */
  const latestForkable = () => transcript.get().stream.messages.findLast(message => message.role === 'assistant' || (message.role === 'user' && !message.metadata?.steer));

  /** Undo: the latest turn back, a turn more each time. */
  async function undo() {
    const latest = latestSent();
    if (!latest) return void compose({notice: t('Nothing to undo yet.')});
    if (busy.get()) return;
    busy.set({kind: 'undo'});
    try {
      await stepBack(latest.key);
    } finally {
      busy.set(undefined);
    }
  }

  /** Redo: the turn Undo took back last returns, files and all, until a message is sent. */
  async function redo() {
    const state = undone.get();
    if (!state) return void compose({notice: t('Nothing to redo.')});
    if (busy.get()) return;
    busy.set({kind: 'redo'});
    try {
      // Files a restart left out of reach come back as the conversation alone, with the daemon's words for why.
      const files = state.files ? (await daemon.mutate('code.undoRewind', scoped({commandId: crypto.randomUUID()}))) as {undone?: boolean; reason?: string} | null : null;
      const reply = (await daemon.mutate('chats.undoRewind', scoped())) as {rewind?: RewindView} | null;
      const step = redoDrafts.pop();
      if (step && composer.get().input.text === step.rewound) compose({input: {text: step.typed, editing: undefined}});
      if (files?.undone === false && files.reason) compose({notice: files.reason});
      undone.set(undoneOf(reply?.rewind ?? null));
    } catch (failure) {
      compose({notice: messageOf(failure)});
    } finally {
      busy.set(undefined);
    }
    await refetchAll().catch(() => {});
  }

  /* See THIRD_PARTY.md for applicable source credits. */
  async function takeBack(): Promise<boolean> {
    const queued = queueOf(session.get(), transcript.get().stream.messages).at(-1), message = queued && queuedMessage(queued.timestamp);
    if (queued && message) {
      await onQueue(() => daemon.mutate('sessions.removeQueuedMessage', scoped({message})));
      compose({input: {text: queued.text, editing: undefined}});
      return true;
    }
    const latest = latestSent();
    if (!latest || latest.isAnswered || busy.get()) return false;
    busy.set({kind: 'undo'});
    try {
      if (session.get()?.status === 'running') {
        await stop();
        await settled();
      }
      await stepBack(latest.key);
    } finally {
      busy.set(undefined);
    }
    return true;
  }
  /** Until the chat's run has ended (after a Stop), or the Stop gave up waiting. */
  const settled = () => new Promise<void>(resolve => {
    const ended = () => session.get()?.status !== 'running' || !isStopping(composer.get().sender);
    if (ended()) return resolve();
    const stops = [session.subscribe(check), composer.subscribe(check)];
    function check() {
      if (!ended()) return;
      stops.forEach(stopWatching => stopWatching());
      resolve();
    }
  });

  /** Fork: a new chat from a message, the latest when none is named. From a reply it has the chat up to
   * it; from the person's message, the chat before it, with that message in its composer (edit from here). Gives the new
   * chat's id; a failure is said in the composer. */
  async function fork(key?: string): Promise<string | undefined> {
    const at = key ?? (() => {
      const latest = latestForkable();
      return latest && messageKey(latest);
    })();
    if (!at) return void compose({notice: t('Nothing to fork yet.')});
    if (busy.get()) return;
    busy.set({kind: 'fork', messageKey: at});
    try {
      const messageId = await messageIdOf(at);
      if (messageId === undefined) throw new Error(t('That message isn’t one this chat can fork from now.'));
      const {session: made, draft} = (await daemon.mutate('chats.fork', scoped({messageId}))) as {session: {id: string}; draft?: Content | null};
      const text = draftOf(draft ?? undefined);
      if (text) options.drafts?.write(made.id, text, [], true);
      return made.id;
    } catch (failure) {
      compose({notice: t('Couldn’t fork this chat. {1}', messageOf(failure))});
      return undefined;
    } finally {
      busy.set(undefined);
    }
  }

  /** The chat as a file (chats.export): what the transcript shows, its tool calls with it. */
  async function exportChat(format: 'markdown' | 'json'): Promise<ChatFile> {
    busy.set({kind: 'export'});
    try {
      return (await daemon.query('chats.export', scoped({format}))) as ChatFile;
    } finally {
      busy.set(undefined);
    }
  }

  /** Reads the chat and connects to its stream. A new chat has nothing to read until its first message. */
  async function load() {
    binding = await daemon.binding();
    if (closed) return;
    restoreBoundDraft(binding);
    void checkRestored();
    stopWatching?.();
    let sessionStarted = false;
    let justReconnected = false;
    stopWatching = options.subscribe?.(['models:inventory-changed', 'project:updated', 'session:deleted', 'session:updated', 'settings:changed'], ({name, data}) => {
      if (closed) return;
      if (name === 'models:inventory-changed') return refreshModels();
      if (name === 'session:deleted') return sessionId && data.sessionId === sessionId && data.accountId === binding?.accountId ? forget() : undefined;
      if (name === 'settings:changed' && data.accountId === binding?.accountId) return CHAT_SETTINGS.has(data.key as string) ? readSettings() : undefined;
      if (name === 'project:updated' && data.accountId === binding?.accountId && data.projectId === activeProject()) return void readModelPolicy();
      const updated = data.session as Session | undefined;
      if (name !== 'session:updated' || !sessionId || data.accountId !== binding?.accountId || updated?.id !== sessionId) return;
      const current = session.get();
      // A chat whose record has not been read yet takes the update as its record.
      if (!current) {
        // Newer than a read of the chat still on its way, which then gives way to it.
        liveApproval = updated;
        return applySession(updated);
      }
      // Apply title and tool changes together. Otherwise a title or model update can
      // restore a stale 'checking' phase after the verdict has arrived.
      const goalChanged = JSON.stringify(goalOf(updated.toolState)) !== JSON.stringify(goal.get());
      const questions = providerQuestionsOf(updated.toolState), beforeQuestions = providerQuestionsOf(current.toolState);
      const questionsChanged = questions.length !== beforeQuestions.length || questions.some((question, index) =>
        question.id !== beforeQuestions[index]?.id || question.status !== beforeQuestions[index]?.status);
      const subagentChanged = JSON.stringify((updated.toolState as {subagent?: unknown} | null)?.subagent ?? null)
        !== JSON.stringify((current.toolState as {subagent?: unknown} | null)?.subagent ?? null);
      // An update that does not carry the message controls keeps those the chat holds (a reply to setMessageControl).
      const updatedState = updated.toolState as {messageControls?: MessageControls} | null | undefined;
      const heldControls = (current.toolState as {messageControls?: MessageControls} | null | undefined)?.messageControls;
      const nextToolState = updatedState?.messageControls || !heldControls ? updated.toolState : {...updatedState, messageControls: heldControls};
      const controlsChanged = JSON.stringify(messageControlsOf(nextToolState)) !== JSON.stringify(messageControlsOf(current.toolState));
      const toolsChanged = goalChanged || questionsChanged || subagentChanged || controlsChanged || isPlanning(updated.toolState) !== isPlanning(current.toolState);
      if (questionsChanged || goalChanged) liveApproval = updated;
      if (updated.title !== current.title || toolsChanged) {
        setSession({...current, title: updated.title, ...(toolsChanged ? {toolState: nextToolState} : {})});
      }
      const modelSwitched = current.model?.provider !== updated.model?.provider || current.model?.modelId !== updated.model?.modelId;
      const modelChanged = modelSwitched || current.model?.thinkingLevel !== updated.model?.thinkingLevel || current.model?.fastMode !== updated.model?.fastMode;
      const recoveredFromError = current.status === 'errored' && updated.status === 'idle';
      const prevQueue = current.queuedMessages ?? [], nextQueue = updated.queuedMessages ?? [];
      const queueChanged = prevQueue.length !== nextQueue.length
        || prevQueue.some((msg, index) => messageKey(msg) !== messageKey(nextQueue[index]!) || textOf(msg.role === 'user' ? msg.content : '') !== textOf(nextQueue[index]!.role === 'user' ? nextQueue[index]!.content : ''));
      const contextChanged = current.contextWindow?.usedTokens !== updated.contextWindow?.usedTokens
        || current.contextWindow?.totalTokens !== updated.contextWindow?.totalTokens
        || current.contextWindow?.estimated !== updated.contextWindow?.estimated;
      const runtimeConfigChanged = JSON.stringify(current.runtimeConfig ?? null) !== JSON.stringify(updated.runtimeConfig ?? null);
      if (modelChanged || recoveredFromError || queueChanged || contextChanged || runtimeConfigChanged) {
        const latest = session.get()!;
        setSession({
          ...latest,
          ...(modelChanged ? {model: updated.model} : {}),
          ...(modelSwitched || contextChanged ? {contextWindow: updated.contextWindow} : {}),
          ...(queueChanged ? {queuedMessages: updated.queuedMessages} : {}),
          ...(runtimeConfigChanged ? {runtimeConfig: updated.runtimeConfig} : {}),
          ...(recoveredFromError ? {status: updated.status} : {}),
        });
        if (queueChanged) {
          const nextInput = afterQueueChanged(composer.get().input, queueOf(session.get(), transcript.get().stream.messages));
          if (nextInput !== composer.get().input) compose({input: nextInput});
        }
        if (modelSwitched) {
          cliStatus.set(null);
          transcript.set(clearedError(transcript.get(), drawOptions()));
        }
      }
      // A run given up before anything streamed here (Build plan's start failing) ends only in the record, with no
      // agent_end: the settled status is shown, so the chat no longer reads as running.
      const givenUp = current.status === 'running' && updated.status !== 'running' && updated.status !== 'suspended' && !transcript.get().stream.isStreaming;
      // Token and queue updates are already applied to the session slice above without re-rendering the transcript.
      if (!givenUp && updated.status !== 'suspended' && current.status !== 'suspended') return;
      if (current.status === updated.status && current.suspension?.id === updated.suspension?.id &&
          current.suspension?.toolCallId === updated.suspension?.toolCallId) return;
      liveApproval = updated;
      applySession(updated);
    }, () => {
      justReconnected = true;
      refreshModels();
      readSettings();
      if (activeProject()) void readModelPolicy();
      if (sessionStarted || session.get()) void refetchSession().catch(() => {});
      queueMicrotask(() => { justReconnected = false; });
    }, () => {
      if (justReconnected) {
        justReconnected = false;
        return;
      }
      if (sessionStarted && sessionId !== undefined) void refetchSession().catch(() => {});
    });
    refreshModels(true);
    readSettings();
    if (sessionId === undefined) {
      if (activeProject()) await readModelPolicy();
      return;
    }
    sessionStarted = true;
    const before = liveApproval;
    const initialRead = ++sessionRead;
    const [chat, answer] = await Promise.all([daemon.query('sessions.get', scoped()), snapshot()]);
    if (closed) return;
    // A newer request may still be pending or have lost its connection.
    // Keep a usable initial record until a newer result actually arrives.
    if (before === liveApproval && (initialRead === sessionRead || !session.get())) setSession(chat as Session);
    void readUndone();
    // The CLI's context meter status comes on the stream when the socket attaches.
    const provider = (chat as Session).model?.provider;
    if (provider && SUBSCRIPTION_PROVIDERS.includes(provider)) void daemon.query('models.getSubscriptionUsage', {accountId: binding.accountId, providerId: provider}).then(reply => usage.set(reply as SubscriptionUsage), () => {});
    const stored = acceptSnapshot(answer);
    if (!stored) return;
    const messages = withOpening(stored);
    const initial = openTranscript(messages, drawOptions());
    transcriptReady = true;
    transcript.set(session.get()?.status === 'running' ? advance(initial, {op: 'ready', running: true}, drawOptions()) : initial);
    stream?.close();
    connect(sessionId);
    if (!pagedTranscript) void refetchRows().catch(() => {});
    // An armed continuation is the daemon's, so it is read back, never remembered here.
    void readLimit().catch(() => {});
  }

  /** Opens the chat: asked again every 2 s while the daemon does not answer (not up yet, restarting), so the page needs no
   * reload; any other failure (a changed or revoked account, a chat that is gone) is kept with its Retry. */
  let loading: Promise<void> = Promise.resolve();
  async function open() {
    openFailure.set(undefined);
    try {
      await (loading = whenReachable(() => (closed ? Promise.resolve() : load()), (run, ms) => void options.later(run, ms)));
    } catch (failure) {
      if (isChatGone(failure)) forget();
      else if (!closed) openFailure.set({text: failureText(failure), retry: () => void open()});
    }
  }

  /** A file added to an open chat is uploaded at once; in a new chat it is held with its bytes and goes with the first message (5).
   * One with the id of one attached takes its place (a picture marked up). */
  async function attach(attachment: Attachment) {
    interruptedSend = undefined;
    const present = composer.get().attachments, previous = present.find(each => each.id === attachment.id);
    compose({attachments: previous ? present.map(each => (each.id === attachment.id ? attachment : each)) : [...present, attachment]});
    if (sessionId === undefined || attachment.type !== 'file' || typeof attachment.data !== 'string') return;
    await upload(attachment);
  }

  function withoutFailure(id: string) {
    const failures = new Map(composer.get().uploadFailures);
    failures.delete(id);
    return failures;
  }

  async function upload(attachment: Attachment) {
    const {id} = attachment;
    compose({uploading: [...composer.get().uploading, id], uploadFailures: withoutFailure(id)});
    const uploading = () => composer.get().uploading.filter(current => current !== id);
    try {
      const uploaded = (await daemon.mutate('sessions.files.uploadAttachment', scoped({attachment}))) as Attachment;
      if (!composer.get().attachments.includes(attachment)) return;
      compose({attachments: composer.get().attachments.map(each => each === attachment ? {...uploaded, id} : each), uploading: uploading()});
    } catch (failure) {
      if (!composer.get().attachments.includes(attachment)) return;
      compose({uploadFailures: new Map(composer.get().uploadFailures).set(id, messageOf(failure)), uploading: uploading()});
    }
  }

  /** The person's agents, commands and skills for the chat's Project, or a new chat's chosen one. A daemon without
   * them, or one that cannot read them now, offers none. */
  async function readAgentFiles() {
    const read = async (path: string, into: (listed: unknown) => void) => {
      try {
        binding ??= await daemon.binding();
        const projectId = sessionId === undefined ? choices.get().projectId : (session.get()?.projectId ?? null);
        const listed = await daemon.query(path, {accountId: binding.accountId, projectId});
        if (!closed && listed) into(listed);
      } catch {
        // Offers none.
      }
    };
    await Promise.all([read('projects.listAgentFiles', listed => agentFiles.set(listed as AgentFiles)), read('projects.listSkills', listed => skills.set(listed as ListedSkill[]))]);
  }

  function addDraft(text: string) {
    const input = composer.get().input;
    if (closed || input.editing) throw new Error(t('Finish editing before adding to the draft.'));
    compose({input: {...input, text: input.text ? `${input.text}\n\n${text}` : text}});
    return {};
  }

  return {
    transcript: transcript as Slice<Transcript>,
    get transcriptReady() { return transcriptReady; },
    openedExisting: options.sessionId !== undefined,
    history: history as Slice<History>,
    loadEarlier,
    loadToolOutput,
    session: session as Slice<Session | undefined>,
    composer: composer as Slice<Composer>,
    connection: connection as Slice<ConnectionState>,
    models: models as Slice<AvailableModel[] | undefined>,
    defaults: defaults as Slice<NewChatDefaults>,
    followUpBehavior: followUpBehavior as Slice<WhileRunning>,
    modelPolicy: modelPolicy as Slice<ProjectModelPolicy | undefined>,
    rowIndex: rowIndex as Slice<RowIndex | undefined>,
    cliStatus: cliStatus as Slice<CliStatus | null>,
    compaction: compaction as Slice<CompactionSettings | undefined>,
    usage: usage as Slice<SubscriptionUsage | undefined>,
    limit: limit as Slice<UsageLimit | null>,
    plan: plan as Slice<boolean>,
    agentFiles: agentFiles as Slice<AgentFiles>,
    skills: skills as Slice<readonly ListedSkill[]>,
    goal: goal as Slice<Goal | undefined>,
    commandOutputs: commandOutputs as Slice<Readonly<Record<string, LiveCommandOutput>>>,
    toolUpdates: toolUpdates as Slice<Readonly<Record<string, LiveToolUpdate>>>,
    telemetry: telemetry as Slice<LiveTelemetry | undefined>,
    subscribeOutput(toolCallId: string) {
      if (closed || !toolCallId) return;
      const count = activeOutputSubs.get(toolCallId) ?? 0;
      activeOutputSubs.set(toolCallId, count + 1);
      if (count === 0) stream?.subscribeOutput?.(toolCallId);
    },
    unsubscribeOutput(toolCallId?: string) {
      if (closed) return;
      if (!toolCallId) {
        if (!activeOutputSubs.size) return;
        activeOutputSubs.clear();
        stream?.unsubscribeOutput?.();
        return;
      }
      const count = activeOutputSubs.get(toolCallId) ?? 0;
      if (count <= 0) return;
      if (count > 1) {
        activeOutputSubs.set(toolCallId, count - 1);
        return;
      }
      activeOutputSubs.delete(toolCallId);
      stream?.unsubscribeOutput?.(toolCallId);
    },
    rewind,
    previewRewind,
    /** The account's chats (`sessions.list`), to draw this chat's forks; none from a daemon that can't list them. */
    async listChats(): Promise<ListedSession[]> {
      binding ??= await daemon.binding();
      const listed = await daemon.query('sessions.list', {accountId: binding.accountId, archived: 'exclude', limit: 200}).catch(() => []);
      return Array.isArray(listed) ? (listed as ListedSession[]) : [];
    },
    /** The messages of this chat that have a file checkpoint (`code.checkpoints`); none where the daemon keeps none. */
    async checkpoints(): Promise<{messageId: string; messageKey?: string; at?: string | number; commit?: string}[]> {
      if (!sessionId) return [];
      binding ??= await daemon.binding();
      const reply = (await daemon.query('code.checkpoints', scoped()).catch(() => undefined)) as {checkpoints?: {messageId: string; at?: string | number; commit?: string}[]} | undefined;
      const checkpoints = reply?.checkpoints ?? [];
      const keysOf = () => new Map(Object.entries(rowIndex.get()?.ids ?? {}).map(([key, id]) => [id, key]));
      let keys = keysOf();
      if (checkpoints.some(each => !keys.has(each.messageId))) {
        await refetchRows().catch(() => {});
        keys = keysOf();
      }
      return checkpoints.map(each => {
        const key = keys.get(each.messageId);
        return key ? {...each, messageKey: key} : each;
      });
    },
    /** Every chat's messages of the person's that hold the words (`chats.search`), for ⌃R. */
    async searchSentMessages(query: string, signal: AbortSignal): Promise<MessageHit[]> {
      binding ??= await daemon.binding();
      return (await searchMessages(daemon, binding.accountId, query, 30, signal)).filter(hit => hit.role === 'user');
    },
    /** Turns undone and staged, for the pill with Redo. */
    undone: undone as Slice<Undone | undefined>,
    busy: busy as Slice<Busy | undefined>,
    undo,
    redo,
    takeBack,
    fork,
    exportChat,
    /** Whether Esc has a message to take back: one queued, or the latest sent with nothing answering it yet. */
    canTakeBack: () => queueOf(session.get(), transcript.get().stream.messages).length > 0 || latestSent()?.isAnswered === false,
    /** Whether Undo has a turn to take back, and Fork a message to fork from. */
    canUndo: () => latestSent() !== undefined,
    canFork: () => latestForkable() !== undefined,
    chatState,
    canSend: sendable,
    hasPendingWork,

    open,
    async workspacePaths(query: string) {
      binding ??= await daemon.binding();
      const projectId = activeProject();
      const scope = sessionId ? {kind: 'session' as const, id: sessionId} : projectId ? {kind: 'project' as const, id: projectId} : undefined;
      return scope ? workspaceMentionItems(daemon, binding.accountId, scope, query) : [];
    },
    async pullRequests(query: string): Promise<PullRequestList> {
      binding ??= await daemon.binding();
      const projectId = activeProject();
      if (!sessionId && !projectId) return {pullRequests: [], reason: 'no-repository'};
      return await daemon.query('code.pullRequests', {accountId: binding.accountId, ...(sessionId ? {sessionId} : {projectId}), query}) as PullRequestList;
    },
    openFailure: openFailure as Slice<OpenFailure | undefined>,
    close() {
      closed = true;
      stopDesk?.();
      activeOutputSubs.clear();
      stopWatching?.();
      stream?.close();
    },
    /** Reads the chat again: after the page around it changed it (a rename, a move). */
    refresh: () => refetchSession().catch(failure => compose({notice: messageOf(failure)})),

    canUseStash,
    hasStashableDraft: () => !!(composer.get().input.text.trim() || draftAttachments(composer.get()).length),
    canChangeStash: () => canUseStash() && isStashReady(composer.get()),
    /** A saved prompt's whole text, without restoring it. */
    async stashedPromptText(id: string): Promise<string | undefined> {
      const scope = await readyStashScope();
      return (await stash!.read(scope, id))?.text;
    },
    async listStashedPrompts() {
      const scope = await readyStashScope();
      return stash!.list(scope);
    },
    async savePromptText(text: string) {
      if (!text.trim()) return;
      const scope = await readyStashScope();
      await stash!.save(scope, {id: crypto.randomUUID(), savedAt: options.now(), text, attachments: []});
    },
    async stashPrompt() {
      const draft = composer.get(), files = draftAttachments(draft);
      if (!isStashReady(draft) || (!draft.input.text.trim() && !files.length)) return;
      const scope = await readyStashScope();
      await stash!.save(scope, {id: crypto.randomUUID(), savedAt: options.now(), text: draft.input.text, attachments: files});
      if (!canUseStash() || stashScope() !== scope || !isStashReady(composer.get())) return;
      const current = composer.get(), currentFiles = draftAttachments(current);
      if (current.input.text !== draft.input.text || currentFiles.length !== files.length || currentFiles.some((file, index) => file !== files[index])) {
        compose({notice: t('Prompt saved. Your newer edits are still here.')});
        return;
      }
      compose({input: {text: '', editing: undefined}, attachments: current.attachments.filter(file => !files.includes(file)), uploadFailures: new Map(), notice: t('Prompt saved.')});
    },
    async restoreStashedPrompt(id: string) {
      const canRestore = () => isStashReady(composer.get()) && !composer.get().input.text.trim() && !draftAttachments(composer.get()).length;
      if (!canRestore()) throw new Error(t('Save or clear the current prompt before restoring another.'));
      const scope = await readyStashScope();
      const prompt = await stash!.read(scope, id);
      if (!prompt) throw new Error(t('This saved prompt no longer exists.'));
      const gone = await missingFiles(prompt.attachments);
      if (!canUseStash() || stashScope() !== scope || !canRestore()) throw new Error(t('Save or clear the current prompt before restoring another.'));
      compose({input: {text: prompt.text, editing: undefined}, attachments: [...composer.get().attachments, ...prompt.attachments.filter(file => !gone.has(file))], notice: missingNotice(gone)});
    },
    async removeStashedPrompt(id: string) {
      const scope = await readyStashScope();
      await stash!.remove(scope, id);
    },

    typed: (text: string) => compose({input: {...composer.get().input, text}}),
    addDraft,
    choices: choices as Slice<NewChatChoices>,
    async whileReading<Read extends {attached: readonly Attachment[]; notice?: string}>(work: Promise<Read>, files: readonly {name: string}[] = []): Promise<Read> {
      const pending: Composer['readingFiles'] = files.map(({name}) => ({id: crypto.randomUUID(), name}));
      compose({reading: composer.get().reading + 1, readingFiles: [...composer.get().readingFiles, ...pending]});
      try {
        const read = await work;
        if (read.notice) readFailures++;
        for (const attachment of read.attached) void attach(attachment);
        return read;
      } catch (failure) {
        readFailures++;
        throw failure;
      } finally {
        compose({reading: composer.get().reading - 1, readingFiles: composer.get().readingFiles.filter(file => !pending.includes(file))});
      }
    },
    attach,
    retryWillSend,
    async retryUpload(id: string) {
      const {attachments, uploadFailures} = composer.get();
      const file = attachments.find(each => each.id === id);
      if (closed || !file || !uploadFailures.has(id)) return;
      return preparingFiles(async () => {
        await upload(file);
        const current = composer.get();
        if (!closed && !current.uploading.length && !current.uploadFailures.size && interruptedSend?.input === current.input) {
          const request = interruptedSend;
          interruptedSend = undefined;
          await request.resume();
        }
      });
    },
    detach(id: string) {
      // A removed page stays removed for that page.
      const removed = composer.get().attachments.find(attachment => attachment.id === id);
      if (id === FOLLOWED_TAB && typeof removed?.url === 'string') removedPages.add(removed.url);
      if (isFollowedSelection(id)) removedSelections.add(id);
      interruptedSend = undefined;
      compose({attachments: composer.get().attachments.filter(attachment => attachment.id !== id),
        uploading: composer.get().uploading.filter(each => each !== id), uploadFailures: withoutFailure(id)});
    },
    /** The panel's tab follows navigation and tab switches, in a new chat and an open one alike, and goes with every message. */
    followTab(tab: Attachment | undefined) {
      followedTab = tab;
      compose({attachments: withFollowed(composer.get().attachments)});
    },
    followSelection(selection: Attachment | undefined) {
      if (sessionId !== undefined) return;
      const rest = composer.get().attachments.filter(attachment => !isFollowedSelection(attachment.id));
      compose({attachments: selection && !removedSelections.has(selection.id) ? [...rest, selection] : rest});
    },
    dismissNotice: () => compose({notice: ''}),
    /** Add to chat (6.2c): this chat, as a chip in another chat's composer, waiting for the page that opens it. */
    handTo(otherId: string) {
      const own = session.get();
      if (own && !own.incognito) options.drafts?.handReference(otherId, chatReference(own.id, own.title ?? ''));
    },
    async uploadQuestionEvidence(waiting: NonNullable<Session['suspension']>, attachment: Attachment): Promise<QuestionEvidence> {
      const current = session.get(), suspension = current?.suspension;
      const suspensionId = waiting.suspensionId ?? waiting.id;
      const blocking = suspension?.kind === 'ask-user-question' && suspension.toolCallId === waiting.toolCallId && (suspension.suspensionId ?? suspension.id) === suspensionId;
      const independent = waiting.toolCallId === suspensionId && providerQuestionsOf(current?.toolState).some(card => card.id === suspensionId && card.status === 'pending');
      if (!suspensionId || (!blocking && !independent)) throw new Error(t('This question is no longer waiting for an answer.'));
      return await daemon.mutate('sessions.uploadQuestionEvidence', scoped({toolCallId: waiting.toolCallId, suspensionId, attachment})) as QuestionEvidence;
    },
    async respondToProviderQuestion(id: string, response?: unknown) {
      const answering = response !== undefined;
      try {
        await daemon.mutate(answering ? 'sessions.resolveSuspension' : 'sessions.rejectSuspension',
          scoped({toolCallId: id, suspensionId: id, ...(answering ? {response} : {error: 'Dismissed by the user.'})}));
      } finally {
        await refetchSession().catch(() => {});
      }
    },
    /** Answers what the chat is waiting on, once: a second answer while one is on its way does nothing; one not settled in fifteen seconds frees the card and the chat is read again (12). */
    async answer(response: unknown, expected?: NonNullable<Session['suspension']>): Promise<boolean> {
      const waiting = session.get()?.suspension;
      if (!waiting || composer.get().answering) return false;
      if (expected && (waiting.toolCallId !== expected.toolCallId || (waiting.suspensionId ?? waiting.id) !== (expected.suspensionId ?? expected.id))) return false;
      compose({answering: true, notice: ''});
      let isSettled = false;
      const release = (notice = '') => {
        if (isSettled) return;
        isSettled = true;
        compose({answering: false, ...(notice ? {notice} : {})});
      };
      options.later(() => (isSettled ? undefined : (release(t('No answer came back. Try again.')), void refetchSession().catch(() => {}))), ANSWER_RELEASE_MS);
      try {
        const suspensionId = waiting.suspensionId ?? waiting.id;
        await daemon.mutate('sessions.resolveSuspension', scoped({toolCallId: waiting.toolCallId, ...(suspensionId ? {suspensionId} : {}), response}));
        release();
        await refetchSession();
        return true;
      } catch (failure) {
        release(messageOf(failure));
        await refetchSession().catch(() => {});
        return false;
      }
    },
    mcpApp: {
      open: (toolCallId: string) => daemon.query('mcp.app.open', scoped({toolCallId})),
      read: (toolCallId: string, uri: string) => daemon.query('mcp.app.read', scoped({toolCallId, uri})),
      prepare: (toolCallId: string, name: string, args: Record<string, unknown>) => daemon.mutate('mcp.app.prepare', scoped({toolCallId, name, arguments: args})),
      decide: (ticket: string, allow: boolean) => daemon.mutate('mcp.app.decide', scoped({ticket, allow})),
      addDraft,
    },
    /** A message from the page around the chat, shown where the composer shows its own. */
    notify: (notice: string) => compose({notice}),
    setProject: (projectId: string | null) => (sessionId === undefined ? choose({projectId: choices.get().projectId === projectId ? null : projectId, folder: null, workspace: null}) : undefined),
    /** How the new chat's Project starts chats, and the worktree that couldn't be made, if one couldn't. */
    projectStart: projectStart as Slice<ProjectStart | undefined>,
    worktreeFailure: worktreeFailure as Slice<string | undefined>,
    /** Work in folder: the new chat works in `folder`, in the Project it belongs to, made without asking when
     * there is none. A folder that can't be used is said in the composer. */
    async workIn(folder: string) {
      if (sessionId !== undefined) return;
      try {
        binding ??= await daemon.binding();
        const found = await daemon.mutate('projects.forFolder', {accountId: binding.accountId, folder}) as {project: {id: string; name: string; workspacePath: string}; folder: string; git: boolean};
        if (closed || sessionId !== undefined) return;
        worktreeFailure.set(undefined);
        choose({projectId: found.project.id, incognito: false, folder: {path: found.folder, projectName: found.project.name, projectFolder: found.project.workspacePath, git: found.git},
          ...(choices.get().projectId === found.project.id ? {} : {workspace: null})});
        warmWorktree();
      } catch (failure) {
        compose({notice: messageOf(failure) || t('That folder can’t be used.')});
      }
    },
    /** Local or New worktree for this new chat. */
    setWorkspace(workspace: Workspace) {
      if (sessionId !== undefined) return;
      worktreeFailure.set(undefined);
      choose({workspace});
      warmWorktree();
    },
    dismissWorktreeFailure: () => worktreeFailure.set(undefined),
    /** A new chat's MCP servers, made with it; null follows its Project. An open chat's are `sessions.update`'s. */
    chooseMcpOff: (mcpOff: readonly string[] | null) => (sessionId === undefined ? choose({mcpOff}) : undefined),
    async sendProviderInput(isCommandReturn: boolean, invocations: readonly ProviderInvocation[]): Promise<boolean> {
      const model = session.get()?.model, runtime = cliStatus.get()?.runtime;
      if (!runtime || runtime.provider !== model?.provider || runtime.modelId !== model.modelId ||
        invocations.some(input => input.generation !== runtime.generation || !runtime.commands.some(command => command.prefix === input.prefix && command.name === input.name))) {
        compose({notice: t('This provider session changed. Choose the command again.')});
        return false;
      }
      return send(isCommandReturn, false, [], invocations);
    },
    async setProviderThreadOption(generation: string, optionId: string, value: string) {
      try {
        await daemon.mutate('models.providerCliSetThreadOption', scoped({generation, optionId, value}));
      } catch (failure) {
        compose({notice: messageOf(failure)});
      }
    },
    send,
    /** The page's shell for `!` messages, or none. */
    offerShell: (runner: typeof shell) => void (shell = runner),
    /** Runs a button's own command in the chat's terminal, opening it, as a `!` message does but with nothing attached to
     * the chat (a CLI's sign-in or install on an SSH host, which the person follows in the terminal); `none` on a page
     * with no terminal. */
    runInTerminal: (command: string): Promise<'run' | 'kept' | 'none'> => shell ? shell(command, {attaches: false}) : Promise.resolve('none'),
    /** The answer to "Send message?" in an interrupted chat with messages queued. Cancel keeps the draft. */
    answerQueueQuestion: (answer: 'clear' | 'send' | 'cancel') => (answer === 'cancel' ? compose({asksAboutQueue: false}) : send(false, answer === 'clear')),
    stop,

    removeQueued(timestamp: number) {
      const message = queuedMessage(timestamp);
      if (!message) return;
      return onQueue(() => daemon.mutate('sessions.removeQueuedMessage', scoped({message})));
    },
    moveQueued(timestamp: number, target: number) {
      const queue = queueOf(session.get(), transcript.get().stream.messages);
      const from = queue.findIndex(message => message.timestamp === timestamp);
      const to = queue.findIndex(message => message.timestamp === target);
      if (from < 0 || to < 0 || from === to) return;
      const message = queuedMessage(timestamp);
      if (!message) return;
      const {beforeTimestamp} = moved(queue, from, to);
      return onQueue(() => daemon.mutate('sessions.moveQueuedMessage', scoped({message, beforeTimestamp})));
    },
    /** Send now: steers with that message instead of leaving it to wait. */
    sendQueuedNow(timestamp: number) {
      const message = queuedMessage(timestamp);
      if (!message) return;
      return onQueue(() => stream!.sendConfirmed({type: 'steer', message, fromQueue: true}));
    },
    resumeQueue: () => onQueue(() => stream!.sendConfirmed({type: 'continue'})),
    macView: (since: number, expanded = false) => (sessionId === undefined || !binding ? Promise.resolve(null) : (daemon.query('chats.macView', scoped({since, ...(expanded && {expanded})})) as Promise<MacView | null>)),
    watchMacView: (changed: () => void) => options.subscribe?.(['session:mac-view'], ({data}) => {
      if (data.sessionId === sessionId) changed();
    }, changed),
    macShow: () => (sessionId === undefined || !binding ? Promise.resolve() : daemon.mutate('chats.macShow', scoped()).then(() => {})),
    macAllow: () => (binding ? daemon.mutate('chats.macAllow', {accountId: binding.accountId}).then(() => {}) : Promise.resolve()),
    /** Reads the available models again: after an auth error, the account's model data may have changed (9.5b rule 5). */
    refreshModels: () => refreshModels(),
    /** Runs the agent again on the transcript as it stands (9.5a): the stream's `continue`; the chat reads as running at once, and is read again if the send fails or the daemon refuses it. */
    retry() {
      if (sessionId === undefined || transcript.get().stream.isStreaming) return;
      const current = session.get();
      if (current && current.status !== 'running' && current.status !== 'suspended') setSession({...current, status: 'running'});
      try {
        retries.add(stream!.send({type: 'continue'}));
      } catch (failure) {
        compose({notice: messageOf(failure)});
        void refetchSession().catch(() => {});
      }
    },
    /** The chat continues by itself when its usage limit resets (9.5); asking again is the daemon's no-op. */
    async resumeAtReset() {
      try {
        limit.set((await daemon.mutate('chats.resumeAtReset', scoped())) as UsageLimit);
      } catch (failure) {
        compose({notice: messageOf(failure)});
      }
    },
    async cancelResume() {
      try {
        await daemon.mutate('chats.cancelResume', scoped());
        await readLimit();
      } catch (failure) {
        compose({notice: messageOf(failure)});
      }
    },
    editQueued: (message: Queued) => compose({input: editingQueued(composer.get().input, message)}),
    cancelQueuedEdit: () => compose({input: doneEditing(composer.get().input)}),
    saveQueuedEdit() {
      const edit = queuedEdit(composer.get().input);
      if (!edit) return;
      const message = queuedMessage(edit.timestamp);
      if (!message) return compose({input: doneEditing(composer.get().input)});
      return onQueue(async () => {
        const reply = await daemon.mutate('sessions.updateQueuedMessage', scoped({message, text: edit.text}));
        compose({input: doneEditing(composer.get().input)});
        return reply;
      });
    },

    /** Replaces a sent message; everything after it is gone from the chat, by the daemon's decision. Throws the daemon's refusal, so the editor can stay open with its text. */
    async editMessage(messageKey: string, content: string) {
      const messageId = await messageIdOf(messageKey);
      if (messageId === undefined) throw new Error(t('Failed to edit the message.'));
      const reply = (await daemon.mutate('sessions.editUserMessage', scoped({messageId, content}))) as {session: Session};
      setSession(reply.session);
      await refetchMessages();
    },
    /** `/clear` and `/compact`; the text after `/compact` is its instructions. */
    async runCommand(command: 'clear' | 'compact', rest: string) {
      try {
        if (command === 'clear') await daemon.mutate('sessions.clearMessages', scoped());
        else await daemon.mutate('sessions.compact', scoped(rest ? {instructions: rest} : {}));
        compose({input: {text: '', editing: undefined}});
        await refetchMessages();
      } catch (failure) {
        const refused = failure instanceof DaemonError ? ({NOTHING_TO_COMPACT: t('There’s nothing to compact yet.'), ALREADY_COMPACTED: t('This chat is already compacted.')} as Record<string, string>)[failure.appCode ?? ''] : undefined;
        compose({notice: refused ?? messageOf(failure)});
      }
    },
    async runGoal(rest: string) {
      // The draft's scope as it is now: a new chat's, which the chat made for the goal leaves behind.
      const command = goalCommand(rest), current = goal.get(), drafted = scopeOf();
      if (command.action === 'set' && composer.get().uploadFailures.size) return;
      if (command.action === 'show') return compose({notice: current ? t('Goal: {1}', current.objective) : t('No goal is set. Type /goal and what done means.'), input: {text: '', editing: undefined}});
      try {
        if (sessionId === undefined) {
          if (command.action !== 'set') return compose({notice: t('No goal is set. Type /goal and what done means.')});
          binding ??= await daemon.binding();
          const browserBinding = await options.browserBinding?.(binding).catch(() => undefined);
          plan.set(false);
          const created = (await daemon.mutate('sessions.create', {accountId: binding.accountId, trigger: {type: 'user', source: options.source}, ...newChatFields(), ...(browserBinding ? {browserBinding} : {})})) as Session;
          options.drafts?.clearChoices(scopeOf());
          sessionId = created.id;
          // A chat left while it was being made still gets its goal, but this page neither follows nor shows it.
          if (!closed) {
            setSession(created);
            connect(created.id);
            options.onCreated(created.id, {session: created, messages: []});
          }
        }
        // The draft's attachments go with the goal, as its first message carries them (the daemon's `message`).
        const attachments = command.action === 'set' ? composer.get().attachments : [];
        const ready = await readyTabs(attachments);
        await controlGoal(ready.length && command.action === 'set' ? {...command, message: entriesToSend(command.objective, ready, options.now())} : command);
        compose({input: {text: '', editing: undefined}, attachments: withFollowed(composer.get().attachments.filter(attachment => !attachments.includes(attachment)))});
        options.drafts?.write(drafted, '');
      } catch (failure) {
        compose({notice: messageOf(failure)});
      }
    },
    /** The goal line's Pause, Resume and Clear. */
    controlGoal: (action: 'pause' | 'resume' | 'clear') => controlGoal({action}).catch(failure => compose({notice: messageOf(failure)})),
    /** `/moa <prompt>`: fans out to multiple configured models in parallel and synthesizes one unified answer. */
    async runMoa(rest: string) {
      if (composer.get().uploadFailures.size) return;
      const prompt = rest.trim();
      if (!prompt) return compose({notice: '', input: {text: '/moa ', editing: undefined}});
      if (runningMoa) return;
      runningMoa = true;
      const drafted = scopeOf(), {input, attachments} = composer.get();
      // Keep the user's draft intact until MoA succeeds so a failure never deletes their prompt.
      compose({notice: t('Synthesizing across models…')});
      try {
        binding ??= await daemon.binding();
        let targetSessionId = sessionId;
        let handedOff = false;
        if (targetSessionId === undefined) {
          const browserBinding = await options.browserBinding?.(binding).catch(() => undefined);
          const created = (await daemon.mutate('sessions.create', {accountId: binding.accountId, trigger: {type: 'user', source: options.source}, ...newChatFields(), ...(browserBinding ? {browserBinding} : {})})) as Session;
          options.drafts?.clearChoices(scopeOf());
          targetSessionId = created.id;
          if (closed || options.handoffOnCreate) {
            handedOff = true;
            if (!closed) options.onCreated(created.id, {session: created, messages: []});
          } else {
            sessionId = created.id;
            setSession(created);
            connect(created.id);
            options.onCreated(created.id, {session: created, messages: []});
          }
        }
        const ready = await readyTabs(attachments);
        await daemon.mutate('sessions.runMoa', {
          accountId: binding.accountId,
          sessionId: targetSessionId,
          prompt,
          ...(ready.length ? {message: entriesToSend(prompt, ready, options.now())} : {}),
        });
        if (!closed && !handedOff) {
          const current = composer.get();
          compose({
            notice: '',
            ...(current.input === input ? {input: {text: '', editing: undefined}} : {}),
            attachments: withFollowed(current.attachments.filter(attachment => !attachments.includes(attachment))),
          });
          if (current.input === input || drafted !== scopeOf()) options.drafts?.write(drafted, '');
          await refetchMessages();
        } else if (handedOff) {
          options.drafts?.write(drafted, '');
          if (!closed) compose({notice: '', input: {text: '', editing: undefined}});
        }
      } catch (failure) {
        if (!closed) compose({notice: messageOf(failure)});
      } finally {
        runningMoa = false;
      }
    },
    async runSwarm(rest: string) {
      if (composer.get().uploadFailures.size) return;
      const prompt = rest.trim();
      if (!prompt) return compose({notice: '', input: {text: '/swarm ', editing: undefined}});
      if (startingSwarm) return;
      startingSwarm = true;
      const drafted = scopeOf(), {input, attachments} = composer.get();
      // The task stays in the composer until the swarm has started, so a refusal (the chat still working, the daemon away)
      // leaves it there to send again.
      compose({notice: t('Starting a swarm…')});
      try {
        if (sessionId === undefined) {
          binding ??= await daemon.binding();
          const browserBinding = await options.browserBinding?.(binding).catch(() => undefined);
          const created = (await daemon.mutate('sessions.create', {accountId: binding.accountId, trigger: {type: 'user', source: options.source}, ...newChatFields(), ...(browserBinding ? {browserBinding} : {})})) as Session;
          options.drafts?.clearChoices(scopeOf());
          sessionId = created.id;
          if (!closed) {
            setSession(created);
            connect(created.id);
            options.onCreated(created.id, {session: created, messages: []});
          }
        }
        // The draft's attachments (tabs, files, selections) go with the task, as any first message carries them.
        const ready = await readyTabs(attachments);
        const started = await swarmClient().start(prompt, sessionId, ready.length ? entriesToSend(prompt, ready, options.now()) : undefined);
        swarmStarted.set(started.swarmId);
        noteSwarmStarted(started.sessionId, started.swarmId, !started.created);
        const current = composer.get();
        // Preserve a follow-up written while the daemon was creating the team.
        compose({notice: '', ...(current.input === input ? {input: {text: '', editing: undefined}} : {}),
          attachments: withFollowed(current.attachments.filter(attachment => !attachments.includes(attachment)))});
        if (current.input === input || drafted !== scopeOf()) options.drafts?.write(drafted, '');
        await refetchMessages();
      } catch (failure) {
        compose({notice: messageOf(failure)});
      } finally {
        startingSwarm = false;
      }
    },
    /** The swarm's procedures for this chat's account, for the strip over the composer and the side panel's Swarm tab. */
    swarm: () => swarmClient(),
    /** The swarm this page just started from this chat, before the daemon's first `swarm:updated` says so. */
    swarmStarted: swarmStarted as Slice<string | undefined>,
    /** A new chat's incognito mode; the saved draft is deleted before it turns on. */
    setIncognito(isOn: boolean) {
      if (sessionId !== undefined) return;
      if (isOn && isDraftBound()) options.drafts?.write(scopeOf(), '', [], true);
      choose({incognito: isOn});
      if (!isOn) writeDraft();
    },
    setModel: pickModel,
    /** Updates optional runtime provider options (`serviceTier`, `temperature`, `reasoningSummary`, `webSearch`) on a new or open chat. */
    async setRuntimeOptions(patch: {
      serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | null;
      temperature?: number | null;
      reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | null;
      webSearch?: boolean | null;
    }) {
      if (sessionId === undefined) {
        choose(patch);
        return;
      }
      await update({runtimeConfig: patch});
    },
    /** Speech hints belong to the chat’s current Project and are read before recording starts. */
    async readDictationVocabulary(): Promise<readonly string[] | undefined> {
      const projectId = sessionId === undefined ? choices.get().projectId : session.get()?.projectId;
      if (!projectId) return undefined;
      try {
        binding ??= await daemon.binding();
        const reply = await daemon.query('projects.get', {accountId: binding.accountId, projectId}) as {dictationVocabulary?: string[]};
        return reply?.dictationVocabulary;
      } catch { return undefined; }
    },
    readAgentFiles,
    /** Use this composer's choices for a separate Live chat without sending or clearing its draft. */
    async createLiveSession(current: Binding, browserBinding: BrowserBinding | undefined, incognito: boolean) {
      await loading;
      await readingSettings;
      if (closed || binding?.accountId !== current.accountId) throw new Error('Account changed');
      return await daemon.mutate('sessions.create', {
        accountId: current.accountId, trigger: {type: 'user', source: 'slipstream'}, ...newChatFields(),
        ...(plan.get() ? {planMode: true} : {}), ...(incognito ? {incognito: true} : {}), ...(browserBinding ? {browserBinding} : {}),
      }) as Session;
    },
    /** What `send` asks `sessions.createAndPrompt` for when `text` is this new chat's first message, for a page that sends
     * it beside the composer's own draft (Mini's launcher): the chat's choices, plan mode and the skills the text activates. */
    async newChatRequest(text: string) {
      await loading.catch(() => {});
      await Promise.all([readingSettings, readAgentFiles()]);
      return {...newChatFields(), ...(plan.get() ? {planMode: true} : {}), message: entriesToSend(text, activatedSkills(text, skills.get()), options.now())};
    },
    setAgent,
    async runFeedback(rest: string) {
      compose({input: {...composer.get().input, text: rest.trim() ? t('Send this feedback about Aux to the Aux team: {1}', rest.trim()) : t('I want to send feedback about Aux to the Aux team.')}});
      await send(false, false, [commandAttachment('feedback')]);
    },
    async runCustomCommand(command: CommandFile, rest: string) {
      const model = session.get()?.model ?? choices.get().model ?? defaultForNew() ?? undefined;
      const run = commandRun(command, rest, agentFiles.get(), {agent: sessionId === undefined ? choices.get().agent : session.get()?.runtimeConfig?.agent, model}, named => !!modelOf(models.get(), named));
      if ('refusal' in run) return compose({notice: run.refusal});
      compose({input: {...composer.get().input, text: run.text}});
      await send(false, false, [commandAttachment(command.name)]);
    },
    /** Whether a new chat's first message can go to several models at once: the page shows the group it makes. */
    offersCompare: () => sessionId === undefined && options.onCompared !== undefined,
    /** The models a new chat's first message is compared across, or none to send it to one; the first is the chat's model. */
    setCompare(chosen: readonly ModelChoice[] | undefined) {
      if (sessionId !== undefined) return;
      choose({compare: chosen, ...(chosen?.[0] ? {model: chosen[0]} : {})});
    },
    /** A new chat's access until its composer chooses one: the account's default and the saved default for actions. */
    newAccess: (): Access => newChatAccess(chosenAccess(), defaults.get().permissionMode, preferences),
    /** Plan mode: a new chat's goes with its first message; an open chat's is shown at once and taken back if the daemon
     * refuses it. */
    setPlan,
    setMessageControl,
    /** Admit the go-ahead and change Plan Mode for the exact reply the person approved. */
    async buildPlan() {
      const answer = transcript.get().stream.messages.findLast(message => message.role === 'assistant');
      if (!stream || !answer) return;
      try {
        await daemon.mutate('models.providerCliSetPlan', scoped({on: false, build: {
          id: crypto.randomUUID(), replyAt: answer.timestamp, prompt: t('Go ahead with the plan.'),
        }}));
        await refetchSession();
      } catch (failure) {
        compose({notice: messageOf(failure)});
      }
    },
    /** `isPicked`: the person chose it in the chat's menu, so it is remembered for new chats while Settings says to; an access a side chat takes from its parent is not. */
    async setAccess(permissionMode: AccessMode, finalConfirm: boolean, isPicked = true) {
      await (sessionId === undefined ? choose({permissionMode, finalConfirm}) : update({permissionMode, runtimeConfig: {finalConfirm}}));
      if (!isPicked) return;
      const saveMode = async (mode: AccessMode) => daemon.mutate('settings.set', {accountId: (binding ??= await daemon.binding()).accountId, key: 'defaultPermissionMode', value: mode});
      await rememberAccess({mode: permissionMode, finalConfirm}, preferences, saveMode).then(isRemembered => (isRemembered ? defaults.set({...defaults.get(), permissionMode}) : undefined), failure => compose({notice: messageOf(failure)}));
    },
  };
}

export type Chat = ReturnType<typeof createChat>;
/** A chat just made, as its first frame draws it. */
export type MadeChat = {session: Session; messages: readonly Message[]};
