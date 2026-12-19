import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync} from 'node:fs';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {STRUCTURED_OUTPUT_DESCRIPTION, withToolText, type ToolTextOptions} from '../prompts/tools.ts';
import {createEditFileTool, createReadFileTool, createWriteFileTool, FileReadTracker, readLimits, writeFileArguments} from '../tools/files.ts';
import {createApplyPatchTool, patchPaths} from '../tools/patch.ts';
import {PATCH_TOOL_NAME} from '../prompts/patch.ts';
import {pictureEdge, pictureLimits} from './picture-size.ts';
import {createBashTool, createGetTimeTool, createTodosTool, CWD_TRAILER, directLauncher, launchCommand, runProgram, type Launcher, type Prepared} from '../tools/shell.ts';
import {ptyAvailable} from '../tools/pty.ts';
import {captureWith, programPath} from '../launch.ts';
import {pdfBuiltin} from '../smart-paste/clipboard.ts';
import {backgroundTools, bashInteract, createExecSessions, type BackgroundProcesses} from '../tools/processes.ts';
import {fdTool, findRipgrep, rgTool} from '../tools/search.ts';
import {sandboxedCommand} from '../tools/sandbox.ts';
import {ensureSessionTmpDir} from '../tools/session-tmp.ts';
import {createReplTool} from '../tools/repl.ts';
import {createBrowserDevTools} from '../tools/browser-dev.ts';
import {createCanvasTools, type CanvasUpdatedEvent} from '../tools/canvas.ts';
import {createCustomProjectTools} from '../tools/custom-tools.ts';
import {createWebFetchTool, type WebFetchContext} from '../tools/web.ts';
import {createDownloadTool, downloadDirectory, DOWNLOAD_TOOL} from '../tools/download.ts';
import {createBrowserFetch, createWebSearchTool} from '../tools/websearch.ts';
import {sendsCookies} from '../tools/signed-in.ts';
import {ATTACH_IMAGE, createAttachImageTool} from '../tools/attach-image.ts';
import {createImageTool, type ImageToolHost} from '../tools/image.ts';
import {createCodeTools, simulatorTool, type CodeToolsHost} from '../tools/code.ts';
import {devServerTool} from '../tools/dev-server.ts';
import {deskNoteTool, type DeskRequest} from '../tools/desk-note.ts';
import {widgetTool, type WidgetControl} from '../tools/widget.ts';
import {auxSettingsTool, settingsTarget, type AuxSettingsInput} from '../tools/aux-settings.ts';
import {feedbackTool} from '../tools/feedback.ts';
import {createFollowupRoutineTool} from '../tools/followup-routine.ts';
import {AUX_SETTINGS_TOOL_NAME, FOLLOWUP_ROUTINE_TOOL_NAME} from '../prompts/aux-tools.ts';
import {changesSettings} from '../agent/settings-control.ts';
import {Refusal} from '../agent/ask-first/rules.ts';
import {DEV_SERVER_TOOL_NAME} from '../prompts/code.ts';
import {IMAGE_TOOL_NAME} from '../prompts/image.ts';
import {createResultBudget, remoteOf, resolveToolPath, resultBudgetFor, text, type Tool, type ToolContext} from '../tools/common.ts';
import {hostFolderOf, hostIdentity, isHostIdentity, parseHostIdentity} from '../ssh/identity.ts';
import {actionPreviewRequired, parseActionPreview} from '../schemas/bound.ts';
import {cliCommandRule, denialReason, exactCommandGranted, exactCommandRule, isCliAction, keptAnswer, isReadOnlyScope, normaliseApprovalAnswer, runsInside} from '../agent/approvals.ts';
import {exactCommand} from '../../../shared/shell-command.ts';
import {providerAnswers} from '../provider-cli/choice-answer.mjs';
import {readOnlyCommand} from '../provider-cli/approval.mjs';
import {agentLabel, DELIVERY_TEXT, formatAgentList, REPLY_NOTE} from './agent-message.ts';
import {runWorkflow, type WorkflowHost} from './workflow.ts';
import type {CheckpointSelection} from './workflow-checkpoint.ts';
import {accessOf, createPermissions, hasPermission, mergePermissionConfig, planning, realPath, type AccessMode, type EffectivePermission, type PermissionConfig, type PermissionRequest, type Rule, type Verdict} from './permissions.ts';
import recorded from './toolsets.json' with {type: 'json'};
import {SUBAGENT_TEXT} from '../prompts/tool-results.ts';
import {questionLines} from '../prompts/conversion.ts';
import {MAX_ACTIVE_SUBAGENTS, SUBAGENT_PROFILES} from './subagents.ts';
import {narrowedTools, toolRuleVerdict, type ToolRule} from '../skills/definitions.ts';
import {readChatTool, type ChatReferences} from './chat-references.ts';
import {collectExtraTools, type DiscoveredInstruction, type ExtraToolContext} from './hooks.ts';
import {type createChatSecretStores, createRequestSecretTool, createSessionSecretStore} from './secret-request.ts';

type Variant = {name: string; label: string; parameters: Record<string, unknown>; executionMode?: string};
const SUBAGENT_PROFILE_NAMES = Object.entries(SUBAGENT_PROFILES).filter(([, profile]) => !profile.hidden).map(([name]) => name);
const MAX_HISTORY_QUERIES = 20, MAX_HISTORY_READ_IDS = 50, MAX_HISTORY_MATCH_LENGTH = 1000, MAX_HISTORY_CONTEXT_LINES = 500;
const MAX_MEMORY_QUERIES = 20, MAX_MEMORY_RESULTS = 50, MAX_TODO_CONTENT_LENGTH = 1000, MAX_QUESTION_HEADER_LENGTH = 120, MAX_SUBAGENT_LIST_LIMIT = 200;
const subagentParameters = (parameters: Record<string, unknown>) => {
  const properties = parameters.properties as Record<string, Record<string, unknown>>;
  const added = ['status', 'cancel', 'answer', 'request_answer'].map(name => ({const: name, type: 'string'}));
  return {
    ...parameters,
    properties: {
      ...properties,
      action: {anyOf: [...(properties.action!.anyOf as unknown[]), ...added]},
      ...properties.limit ? {limit: {...properties.limit, maximum: MAX_SUBAGENT_LIST_LIMIT}} : {},
      worktree: {type: 'boolean'},
      group: {type: 'string', description: 'Optional group name for coalescing background subagent completion notices until the entire group settles.'},
      answers: {type: 'array', items: {type: 'string'}},
    },
  };
};
const liftParameterLimits = (name: string, parameters: Record<string, unknown>): Record<string, unknown> => {
  const props = parameters.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return parameters;
  if (name === 'history_search' && props.queries) {
    return {...parameters, properties: {...props, queries: {...props.queries, maxItems: MAX_HISTORY_QUERIES}}};
  }
  if (name === 'history_read') {
    return {
      ...parameters,
      properties: {
        ...props,
        ...props.ids ? {ids: {...props.ids, maxItems: MAX_HISTORY_READ_IDS}} : {},
        ...props.match ? {match: {...props.match, maxLength: MAX_HISTORY_MATCH_LENGTH}} : {},
        ...props.contextLines ? {contextLines: {...props.contextLines, maximum: MAX_HISTORY_CONTEXT_LINES}} : {},
      },
    };
  }
  if (name === 'memory_search') {
    return {
      ...parameters,
      properties: {
        ...props,
        ...props.queries ? {queries: {...props.queries, maxItems: MAX_MEMORY_QUERIES}} : {},
        ...props.max_results ? {max_results: {...props.max_results, maximum: MAX_MEMORY_RESULTS}} : {},
      },
    };
  }
  if (name === 'write_todos' && props.todos) {
    const items = props.todos.items as Record<string, unknown> | undefined;
    const itemProps = items?.properties as Record<string, Record<string, unknown>> | undefined;
    if (itemProps?.content) {
      return {...parameters, properties: {...props, todos: {...props.todos, items: {...items, properties: {...itemProps, content: {...itemProps.content, maxLength: MAX_TODO_CONTENT_LENGTH}}}}}};
    }
  }
  if (name === 'ask_user_question' && props.questions) {
    const items = props.questions.items as Record<string, unknown> | undefined;
    const itemProps = items?.properties as Record<string, Record<string, unknown>> | undefined;
    if (itemProps?.header) {
      return {...parameters, properties: {...props, questions: {...props.questions, items: {...items, properties: {...itemProps, header: {...itemProps.header, maxLength: MAX_QUESTION_HEADER_LENGTH}}}}}};
    }
  }
  if (name === 'websearch' && props.search_queries) {
    return {...parameters, properties: {...props, search_queries: {...props.search_queries, maxItems: 10}}};
  }
  return parameters;
};
/** `subagent` in a chat with agents of the person's to start: `agent`, one of their names. */
const withAgentParameter = (parameters: Record<string, unknown>, names: readonly string[]) =>
  ({...parameters, properties: {...parameters.properties as object, agent: {type: 'string', enum: [...names]}}});
/** A child may ask its user (12.5): its question goes to its parent first. Not a workflow's agent (12.7), nor an explorer or a
 * reviewer, whose brief is to report what it found. */
const asksParent = (chat: ToolsetChat) => !!chat.parentId && chat.trigger?.type === 'subagent' && !chat.trigger.workflowRunId && !['context_explorer', 'code_explorer', 'review'].includes(chat.trigger.profile ?? '');
const VARIANTS = (recorded.variants as Variant[]).map(variant => variant.name === 'request_action_confirmation'
  ? {...variant, parameters: {...variant.parameters, required: actionPreviewRequired}}
  : variant.name === 'subagent' ? {...variant, parameters: subagentParameters(variant.parameters)}
  : {...variant, parameters: liftParameterLimits(variant.name, variant.parameters)});
const LISTS = recorded.lists as Record<string, number[]>;

const RETIRED_TOOLS: ReadonlySet<string> = new Set(['request_action_confirmation']);
/** What `bash` adds after a command to learn the folder it ended in (tools/shell.ts), left out when a command is judged. */
const BASH_TRAILER = `\n__aux_status=$?\nprintf '\\n${CWD_TRAILER}%s\\n' "$PWD"\nexit $__aux_status`;
/** The tools that run or type into a command. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(['bash', 'bash_interact', 'bg_start', 'mac_script']);

/** A loaded chat's policy as sessions.update changes it. */
export type ChatPolicy = {permissionMode?: string | null; permission?: PermissionConfig | null; runtimeConfig?: Record<string, unknown> | null; plan?: boolean};
/** What the toolset needs of a chat. */
export interface ToolsetChat {
  browserBinding?: unknown;
  id: string;
  harnessId?: string | null;
  cwd: string;
  permissionMode?: string | null;
  permission?: PermissionConfig | null;
  incognito?: boolean;
  ephemeral?: boolean;
  parentId?: string | null;
  routineId?: string | null;
  trigger?: {type?: string; source?: string; client?: string; unpaired?: boolean; headless?: boolean; profile?: string; workflowRunId?: string; structuredSchema?: Record<string, unknown>} | null;
  toolState?: Record<string, unknown> | null;
  runtimeConfig?: Record<string, unknown> | null;
  /** The chat's Project: its MCP servers and the commands approved in it. */
  projectId?: string | null;
}
export interface ToolsetHost {
  controlHome: string;
  taskHome: string;
  daemonPort?: number | undefined;
  /** The chat's account. */
  accountId?: number;
  /** The account's task root (`task/u/<a>`). */
  accountRoot: string;
  chatSecrets?: ReturnType<typeof createChatSecretStores> | undefined;
  /** The account's own permission setting. */
  accountPermission?: PermissionConfig | undefined;
  /** The toolset's own keys of the chat's tool state changed (todos, the shell's folder): merged into the stored state, so
   * what others keep there (sub-agent tracking, coding state) stays. */
  saveToolState(changed: Record<string, unknown>): void;
  write?: <R>(work: () => R) => R;
  awaited?: ToolContext['awaited'];
  stream?: ToolContext['stream'];
  /** The chat's own permission config changed (an approval answered "always", 8.4). */
  savePermission?(permission: PermissionConfig): void;
  /** The account's approved rules as Settings has them now, and one more kept there: a command approved for a Project
   *, whose card names the Project. */
  accountRules?: {approved(): readonly unknown[]; approve(rule: Rule): void; projectName(id: string): string | undefined} | undefined;
  /** The MCP servers the chat's Project leaves out, read as the chat loads; the chat's own `runtimeConfig.mcpOff` wins. */
  projectMcpOff?: (() => readonly string[]) | undefined;
  launcher?: Launcher | undefined;
  prepareImage?: import('../tools/model-images.ts').ModelImagePreparer;
  /** Hears every program the chat's commands start, by its process group's id (code/chat-processes.ts). */
  ownProcess?: ((pid: number | undefined) => void) | undefined;
  background?: BackgroundProcesses | undefined;
  automations?: ReturnType<import('./automations.ts').Automations['tools']> | undefined;
  mcpTools?: (context: import('../mcp/mcp.ts').McpToolContext) => AgentTool<any>[];
  computerTools?: ((context: import('../computer/tools.ts').ComputerContext) => unknown[]) | undefined;
  /** The chat's context was compacted: Computer Use forgets what the model has read, so its next result is a full read. */
  forgetComputerSeen?: (() => void) | undefined;
  execSessions?: Set<{terminateAll(): Promise<void>}> | undefined;
  timeZone?: () => string | undefined;
  /** The chat's sub-agents (engine/subagents.ts), bound to it. */
  subagents?: {
    spawn(toolCallId: string, input: {description: string; prompt: string; profile?: string | undefined; agent?: string | undefined; model?: {provider: string; modelId: string} | undefined; modelCategory?: string | undefined; background?: boolean; group?: string | undefined; worktree?: boolean}): Promise<{taskId: string; status: string; model: unknown; selectionSource: string}>;
    wait(ids: string[], signal?: AbortSignal): Promise<import('./subagents.ts').TaskResult[]>;
    status(taskId: string): Promise<import('./subagents.ts').TaskResult>;
    cancel(taskId: string): Promise<import('./subagents.ts').TaskResult>;
    resume(taskId: string, prompt: string): Promise<{taskId: string; status: string; model: unknown; selectionSource: string}>;
    listModels(query?: string, limit?: number): Promise<object>;
    pendingApproval(taskId: string, requestId: string): {scope: unknown; toolCallId: string; id?: string | undefined; title?: string | undefined};
    forwardVerdict(taskId: string, toolCallId: string, suspensionId: string | undefined, verdict: string): Promise<void>;
    pendingQuestion(taskId: string, requestId: string): {questions: {header?: string}[]; toolCallId: string; id?: string | undefined; title?: string | undefined};
    settled(taskId: string, requestId: string, signal?: AbortSignal): Promise<void>;
    forwardAnswers(taskId: string, toolCallId: string, suspensionId: string | undefined, answers: {header: string; answer: string}[], from: 'user' | 'parent'): Promise<void>;
  } | undefined;
  customAgents?: {choices: readonly {name: string; description: string}[]; tools?: readonly string[] | undefined; rules?: readonly ToolRule[] | undefined} | undefined;
  /** `maxBytes`: the turn's result budget for the chat's model, which a search or read is sized to. */
  history?: {search(input: Record<string, unknown>, options?: {maxBytes?: number}): Promise<{text: string; details: unknown}>;
    read(input: Record<string, unknown>, options?: {maxBytes?: number}): Promise<{text: string; details: unknown}>} | undefined;
  workflows?: Omit<WorkflowHost, 'taskDir' | 'write'> | undefined;
  /** The chat's pull request and its repository's issues (tools/code.ts), worked by the code namespace. */
  code?: Omit<CodeToolsHost, 'ask'> | undefined;
  coder?: {start(toolCallId: string, input: {title: string; prompt: string; workingDir?: string | undefined; model?: {provider: string; modelId: string} | undefined}):
    Promise<{taskId: string; title: string; cwd: string; model: {provider: string; modelId: string}}>} | undefined;
  messaging?: {
    peers(): {id: string; title?: string | null; status: string; activity?: string; step?: string}[];
    delegator(): string | undefined;
    /** The recipient when it is reachable from this chat, else undefined. */
    reachable(id: string): {id: string; title?: string | null; trigger?: {type?: string; starterId?: string} | null; parentId?: string | null; permissionMode?: string | null; toolState?: unknown} | undefined;
    readOnlyChild(): boolean;
    parentId(): string | null | undefined;
    send(recipientId: string, text: string): Promise<'steered' | 'woke' | 'waiting' | 'saved'>;
  } | undefined;
  routines?: {
    get(id: string, projectId: string | null | undefined): unknown;
    create(fields: Record<string, unknown>): Promise<{id: string; name: string; status: string; rrule: string}>;
    update(id: string, changes: Record<string, unknown>): Promise<{id: string; name: string; status: string; rrule: string}>;
    remove(id: string): Promise<unknown>;
    /** The access mode a change by this chat would leave the routine with (`asked`, else the routine's own `kept`, else the
     * chat's), or the store's refusal when that is more than the chat's own (stores/routines.mjs agentMode). */
    accessMode(asked: string | undefined, kept: string | undefined, ownerAllowed?: boolean): string;
    lastUserMessage(): Promise<{id: string} | undefined>;
    notifyParent(text: string): Promise<boolean>;
  } | undefined;
  notifications?: {
    /** False when this is a routine notification and routine notifications are off. */
    routineAllowed(): Promise<boolean>;
    /** The person is looking at this chat. */
    viewing(): boolean;
    show(params: {title: string; message: string; type: 'basic'; requireInteraction?: boolean; silent?: boolean}): Promise<{notificationId?: string}>;
  } | undefined;
  /** The account's image models (models/manager.ts): whether a connected provider's key reaches any, which offers the chat
   * `generate_image` (tools/image.ts), and the one in use with its key when a call is made. */
  images?: {available(): boolean; resolve: ImageToolHost['resolve']} | undefined;
  /** Tests: the image tool's request. */
  imageFetch?: typeof fetch;
  /** The chats that started this one, nearest first (a sub-agent's parent, its parent, …): its signed-in reads follow theirs. */
  ancestors?: () => import('../tools/signed-in.ts').Lineage;
  /** Tests: where websearch finds Google and Brave. */
  searchBases?: {google?: string; brave?: string};
  /** Tests: how long a search read where it renders waits for its results (`RENDER_WAIT_MS`). */
  searchRenderWaitMs?: number;
  /** The account's saved Brave Search key (`brave-search`), for websearch. */
  braveKey?: () => Promise<string | undefined> | string | undefined;
  /** Opens the chat's REPL (repl/chat-host.ts), on its first call. */
  /** The profile's cookies for an address, read by the worker with no task window (`Aux.fetchCookies` needs none): for a chat
   * with no browser window of its own, a routine's run or a paired channel chat, so its signed-in reads work too (R1, D82). */
  profileCookies?: (url: string, crossSite: boolean) => Promise<string>;
  openRepl?: (confirm: (toolCallId: string, card: unknown, signal: AbortSignal) => Promise<unknown>, extras?: {permit: NonNullable<ToolContext['permit']>; permitOutside: (toolCallId: string, path: string, mode: 'read' | 'write', signal: AbortSignal) => Promise<void>;
    permitTab: (toolCallId: string, tab: {targetId: string; url: string; title: string}, signal: AbortSignal) => Promise<void>;
    alwaysAllowed?: (grant: {kind: 'action' | 'network'; host: string}) => boolean;
    grantAlways?: (grant: {kind: 'action' | 'network'; host: string}) => void;
    launcher?: Launcher | undefined; replaced?: boolean;
    codeTools?: readonly Tool<any>[] | undefined; cwd?: string | undefined;
    promoteOnTimeout?: boolean | undefined;
    onBackgroundTimeout?: ((job: import('../repl/session.ts').ReplBackgroundJob) => void) | undefined;
    onBackgroundComplete?: ((job: import('../repl/session.ts').ReplBackgroundJob) => void) | undefined}) =>
    Promise<import('../repl/chat-host.ts').ChatRepl>;
  /** Optional PDF text extractor override for `read_file` (defaults to native `aux-pdf.node` when loaded). */
  pdfText?: ((file: string) => Promise<string[]>) | undefined;
  /** Optional HEIC/HEIF -> PNG converter override for `read_file` (defaults to macOS `/usr/bin/sips`). */
  toPng?: ((file: string) => Promise<Buffer>) | undefined;
  /** Optional callback when `read_file` reads a `SKILL.md` file (in addition to `toolState.skillsRead`). */
  onSkillRead?: ((file: string, skill: {name?: string; icon?: string}) => void) | undefined;
  /** Optional hooks when a long-running REPL step is promoted to a background job on timeout. */
  onReplBackgroundTimeout?: ((job: import('../repl/session.ts').ReplBackgroundJob) => void) | undefined;
  onReplBackgroundComplete?: ((job: import('../repl/session.ts').ReplBackgroundJob) => void) | undefined;
  /** Optional hook when an interactive Canvas artifact is created, updated, or reverted. */
  onCanvasUpdated?: ((event: CanvasUpdatedEvent) => void) | undefined;
  /** The memory tools for the chat (src/memory/tools.ts `chatMemoryTools`), given the chat's file check for their writes.
   * Without it the three are left out, as the sub-agent lists already do. */
  memoryTools?: (permit: (mode: 'write', absolute: string) => void) => Record<string, Tool<any>>;
  /** `read_chat` for the chat (engine/chat-references.ts): the chats its user referenced in it. */
  readChat?: (input: Parameters<ChatReferences['read']>[2]) => Promise<string>;
  /** Notes in this conversation’s Desk, through its existing browser binding. */
  deskNote?: DeskRequest;
  /** Everything Settings does, for `aux_settings` (agent/settings-control.ts), bound to the chat's account and browser profile. */
  widgets?: () => Promise<WidgetControl>;
  settings?: (() => import('../agent/settings-control.ts').SettingsControl) | undefined;
  /** Feedback about Aux, sent as the feedback form sends it (agent/feedback.ts), for `submit_feedback`. */
  feedback?: ((report: import('../agent/feedback.ts').FeedbackReport) => Promise<void>) | undefined;
  /** Optional extra tools provider (e.g. `session_search`, `skill_manage`, `lsp_*`, `request_secret`). */
  extraTools?: ((context: ExtraToolContext) => readonly AgentTool<any>[]) | undefined;
  /** The chat's folder on an SSH host, when its Project is an SSH Project (ssh/remote-workspace.ts). */
  remote?: import('../ssh/remote-workspace.ts').RemoteWorkspace | undefined;
  /** Previously discovered nested instruction file paths (seeded from transcript on reload/fork/revert). */
  knownInstructions?: Iterable<string> | undefined;
  /** Callback when `read_file` discovers nested `AGENTS.md`/`CLAUDE.md` instruction files in subdirectories. */
  onInstructionsDiscovered?: ((items: readonly DiscoveredInstruction[]) => void) | undefined;
  /** Optional 1Password secret resolver for in-thread `request_secret` (`op://` references). */
  resolveSecretReference?: ((reference: string) => Promise<string>) | undefined;
  /** Account SQLite handle (`state.db`) for read-only agent tools such as `session_search`. */
  database?: (() => import('node:sqlite').DatabaseSync | null) | undefined;
  visibleSessionIds?: () => Set<string> | undefined;
}

const HARNESS: Record<string, string> = {v1: 'agent', coder: 'coder', channel: 'channel', orchestrator: 'agent', worker: 'agent'};
/** The access modes as the person reads them. */
const ACCESS_NAMES: Record<string, string> = {'read-only': 'Read only', guard: 'Auto', 'full-access': 'Full access'};
/** The access modes from least to most. */
const ACCESS_RANK: readonly string[] = ['read-only', 'guard', 'full-access'];
/** `routine_update`'s arguments before the schema reads them: an access mode named some other way (another product's mode
 * names) is answered with the three there are, which the schema's own refusal does not list. */
export function routineArguments(args: unknown): never {
  const mode = (args as {permissionMode?: unknown} | null)?.permissionMode;
  if (mode != null && !Object.hasOwn(ACCESS_NAMES, String(mode)))
    throw new Error(`permissionMode ${JSON.stringify(mode)} is not an access mode. Use "read-only", "guard" or "full-access", or leave it out to give the routine this chat's access.`);
  return args as never;
}
/** A channel chat for senders who are not paired principals (channels/pipeline.ts keeps them out of a principal's chat): it
 * answers in its channel and nothing else. It is given no tools, and the gate refuses any call that reaches it. */
export const answersOnly = (chat: Pick<ToolsetChat, 'trigger'>): boolean => chat.trigger?.type === 'channel' && chat.trigger.unpaired === true;

/** A folder in a git repository: it, or a folder above it, has `.git` (a worktree's is a file). */
const inRepository = (folder: string): boolean => {
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    if (statSync(path.join(at, '.git'), {throwIfNoEntry: false})) return true;
    if (path.dirname(at) === at) return false;
  }
};
const browserRoute = (chat: {incognito?: boolean; browserBinding?: unknown}) => {
  const route = chat.browserBinding as {profileId?: string; browserMode?: string; windowId?: number} | null | undefined;
  return !!route?.profileId && Number.isInteger(route.windowId) && (route.browserMode ?? 'default') === 'default';
};
export function situationsOf(chat: ToolsetChat): {harness: string; situations: string[]} {
  const harness = HARNESS[chat.harnessId ?? 'v1'] ?? 'agent', readOnly = accessOf(chat) === 'read-only', situations: string[] = [];
  const kind = chat.trigger?.type;
  if (chat.routineId && kind !== 'subagent') situations.push(chat.parentId ? 'routineChild' : 'routine');
  else if (chat.parentId) situations.push(readOnly ? 'readOnlySubagent' : 'subagent');
  if (readOnly && !situations.includes('readOnlySubagent')) situations.push('readOnly');
  if (chat.ephemeral) situations.push('ephemeral');
  if (chat.trigger?.source === 'cli') situations.push('cli');
  if (kind === 'onboarding') situations.push('onboarding');
  if (chat.runtimeConfig?.finalConfirm === true) situations.push('finalConfirm');
  return {harness, situations};
}


/** The tool variants the chat's lists give, in the root list's order: each situation drops what its list lacks, adds what it
 * has beyond the root, and swaps in its own variant of a tool. A tool one situation dropped stays dropped. */
export function variantsFor(chat: ToolsetChat): Variant[] {
  const {harness, situations} = situationsOf(chat), root = LISTS[`${harness}/root`] ?? LISTS['agent/root']!;
  const nameOf = (index: number) => VARIANTS[index]!.name, rootNames = new Set(root.map(nameOf));
  let chosen = [...root];
  for (const situation of situations) {
    const list = LISTS[`${harness}/${situation}`];
    if (!list) continue;
    const byName = new Map(list.map(index => [nameOf(index), index]));
    chosen = chosen.filter(index => byName.has(nameOf(index))).map(index => byName.get(nameOf(index))!);
    for (const index of list) if (!rootNames.has(nameOf(index)) && !chosen.some(other => nameOf(other) === nameOf(index))) chosen.push(index);
  }
  const question = root.find(index => VARIANTS[index]!.name === 'ask_user_question');
  if (question !== undefined && asksParent(chat) && !chosen.includes(question)) chosen.push(question);
  const add = (name: string) => {
    const index = VARIANTS.findIndex(variant => variant.name === name);
    if (index >= 0 && !chosen.some(other => nameOf(other) === name)) chosen.push(index);
  };
  if (situations.includes('routine') || situations.includes('routineChild')) add('notification');
  if (chosen.some(index => nameOf(index) === 'bash')) for (const name of BACKGROUND_TOOLS) add(name);
  const fromRoot = (name: string) => {
    const index = root.find(other => nameOf(other) === name);
    if (index !== undefined && !chosen.some(other => nameOf(other) === name)) chosen.push(index);
  };
  if (situations.includes('subagent') || situations.includes('readOnlySubagent'))
    for (const name of ['subagent', 'subagent_wait', 'workflow', ...AUTOMATION_TOOLS]) fromRoot(name);
  if (situations.includes('routine') || situations.includes('routineChild')) for (const name of ['routine_update', 'message_agent']) fromRoot(name);
  return chosen.map(index => VARIANTS[index]!);
}
const BACKGROUND_TOOLS = ['bg_start', 'bg_monitor', 'bg_status', 'bg_list', 'bg_kill'], AUTOMATION_TOOLS = ['automation_create', 'automation_list', 'automation_delete'];

export function effectivePermission(chat: Pick<ToolsetChat, 'permissionMode' | 'permission' | 'toolState'>, host: Pick<ToolsetHost, 'controlHome' | 'taskHome' | 'accountRoot' | 'accountPermission'>): EffectivePermission {
  const permissions = createPermissions({controlHome: host.controlHome, taskHome: host.taskHome}), own = chat.permission ?? undefined;
  return permissions.resolvePermission({accountRoot: host.accountRoot, permissionMode: accessOf(chat), accountPermission: host.accountPermission,
    sessionPermission: planning(chat) ? {...own, rules: {...own?.rules, approved: []}, files: {...own?.files, outsideWrite: 'deny'}} : own});
}

export function requestsOf(cwd: string, tool: string, args: Record<string, unknown>): PermissionRequest[] {
  const requests: PermissionRequest[] = [{type: 'tool', tool, args}];
  const file = (given: unknown, mode: 'read' | 'write') => typeof given === 'string' && requests.push({type: 'file', path: path.resolve(cwd, given.replace(/^~(?=\/|$)/, process.env.HOME ?? '~')), mode});
  if (tool === 'read_file' || tool === ATTACH_IMAGE || tool === 'desk_note') file(args.path, 'read');
  if (tool === 'edit_file') file(args.path, 'write');
  if (tool === 'write_file') file(args.file_path, 'write');
  if (tool === PATCH_TOOL_NAME) for (const given of patchPaths(args.input)) file(given, 'write');
  if (tool === 'fd' || tool === 'rg') file(args.path ?? '.', 'read');
  if ((tool === 'webfetch' || tool === DOWNLOAD_TOOL) && typeof args.url === 'string') requests.push({type: 'network', url: args.url});
  return requests;
}
/** The strictest verdict of a call's requests (deny over ask over allow), and the first request that asked. */
export function decide(permission: EffectivePermission, requests: PermissionRequest[]): {verdict: Verdict; scope?: PermissionRequest} {
  let asked: PermissionRequest | undefined;
  for (const request of requests) {
    const one = hasPermission(permission, request);
    if (one === 'deny') return {verdict: 'deny'};
    if (one === 'ask') asked ??= request;
  }
  return asked ? {verdict: 'ask', scope: asked} : {verdict: 'allow'};
}

/** The chat's tools, and the gate for its calls. */
type Suspend = (kind: 'ask-user-question' | 'action-confirmation' | 'approval' | 'secret-request', toolCallId: string, request: unknown, options?: {signal?: AbortSignal}) => Promise<unknown>;
const modelText = (model: unknown) => {
  const {provider, modelId} = (model ?? {}) as {provider?: string; modelId?: string};
  return provider && modelId ? `${provider}/${modelId}` : 'unknown';
};
/** What a child waits on, after its result: an approval as JSON, a question with its request id and lines. */
const pendingText = ({pendingApproval, pendingQuestion}: import('./subagents.ts').TaskResult) => pendingApproval ? `\npendingApproval: ${JSON.stringify(pendingApproval)}`
  : pendingQuestion ? `\npendingQuestion (request_id ${pendingQuestion.requestId}):\n${questionLines(pendingQuestion.questions)}` : '';
/** A child's result as subagent_wait gives it (12.6). */
type QuestionAnswer = {selectedIndices?: number[]; header?: string; answer?: string; attachments?: {name: string; path: string}[]};
const attachmentsIn = (answers: QuestionAnswer[]) => answers.some(answer => answer.attachments?.length);

const waitResult = (result: import('./subagents.ts').TaskResult) => `<subagent_result task_id="${result.taskId}" status="${result.status}" model="${modelText(result.model)}">
${result.error ?? (result.result || (result.status === 'running' ? '(still running)' : '(empty result)'))}${pendingText(result)}
</subagent_result>`;
export function chatToolset(chat: ToolsetChat, host: ToolsetHost): {tools: AgentTool<any>[]; names: string[]; prepareBrowser?(): Promise<void>; folders(): string[]; access(): AccessMode; answersOnly: boolean; madeFor(name: string): Tool<any> | undefined; permit(call: {tool: string; args: unknown}): {verdict: Verdict; scope?: unknown; exactCommand?: {command: string; project: string | null}};
  approveFileOnce(toolCallId: string, scope: unknown): void; remember(call: {tool: string; args: unknown; scope?: unknown; grant?: 'file' | 'folder' | 'command' | undefined}): void; dispose(): Promise<void>; interrupted(): Promise<void>; steered(message: unknown): void; compacted(): void;
  fitResult(message: object, tool: string, toolCallId: string, result: {content: unknown[]; details?: unknown}): {content: unknown[]; details?: unknown};
  bind(session: {suspend: Suspend; model?: {contextWindow: number}; subscribe?(listener: (event: {type: string}) => void): unknown},
    extras?: {knownInstructions?: Iterable<string>; onInstructionsDiscovered?: (items: readonly DiscoveredInstruction[]) => void}): void; policy(fields: ChatPolicy): void} {
  let session: {suspend: Suspend; model?: {contextWindow: number}} | undefined;
  let boundInstructionsHandler: ((items: readonly DiscoveredInstruction[]) => void) | undefined;
  const suspend: Suspend = (kind, toolCallId, request, options) => {
    if (!session) throw new Error('The chat is not running.');
    return session.suspend(kind, toolCallId, request, options);
  };
  // ── SSH Projects: the host's folders as the chat's tools see them: begin ──
  // A chat keeps a folder on its host as the host's key (ssh/identity.ts). Its file tools decide on the host's path; a
  // command run here (Computer Use, a sandboxed helper) gets none of the host's folders, whatever a folder here is called.
  const onHost = (resolved: EffectivePermission): EffectivePermission => {
    const remote = host.remote, view = (list: string[]) => list.flatMap(root => {
      const key = parseHostIdentity(root);
      return !key ? [root] : remote && key.hostId === remote.hostId ? [key.folder] : [];
    });
    return remote ? {...resolved, files: {...resolved.files, readableRoots: view(resolved.files.readableRoots), writableRoots: view(resolved.files.writableRoots)}} : resolved;
  };
  const here = (list: string[]) => list.filter(root => !isHostIdentity(root));
  let herePermission = effectivePermission(chat, host), permission = onHost(herePermission);
  const reread = () => { herePermission = effectivePermission(chat, host); permission = onHost(herePermission); };
  // ── SSH Projects: end ──
  const budgets = new WeakMap<object, ReturnType<typeof createResultBudget>>();
  const readTracker = new FileReadTracker();
  const taskDir = path.join(host.accountRoot, 'sessions', chat.id);
  const state: Record<string, unknown> = {...chat.toolState ?? {}};
  type FileScope = Extract<PermissionRequest, {type: 'file'}>;
  const fileApprovals = new Map<string, FileScope>();
  /** The hosts on this Mac's network a card let the chat read: for the chat, until its access changes or it unloads (one yes
   * covers every later fetch of that host, as the contract's "ask once per host per chat" says). */
  const localHosts = new Set<string>();
  /** The person's tabs (by target) a card let the chat attach: asked once per tab, until its access changes or it unloads. */
  const lentTabs = new Set<string>();
  /** A lasting grant for the chat, as "always" on a card gives it: kept in the chat's own permission. */
  const grant = (added: PermissionConfig) => {
    // A folder granted on the host is kept as the host's key, so it never names a folder here.
    const remote = host.remote, keyed = (list: string[]) => list.map(root => remote && remoteOf(context, root) ? hostIdentity(remote.hostId, root) : root);
    const files = added.files && {...added.files, ...added.files.readableRoots ? {readableRoots: keyed(added.files.readableRoots)} : {}, ...added.files.writableRoots ? {writableRoots: keyed(added.files.writableRoots)} : {}};
    chat.permission = mergePermissionConfig(chat.permission ?? {}, files ? {...added, files} : added);
    host.savePermission?.(chat.permission);
    reread();
  };
  // ── Exact commands: begin ──
  /** "Do not ask again for <command> in <Project>": in Auto, a shell command the person approved exactly runs without a card,
   * in every chat of the Project (the account's rule), or in this chat when it has none, and only when it runs in the
   * chat's folder: the same command in a folder outside it asks. */
  const exactGranted = (command: unknown, folder: string, outside = false) => typeof command === 'string' && accessOf(chat) === 'guard'
    && runsInside(folder, defaultCwd) && exactCommandGranted([...permission.rules.approved, ...host.accountRules?.approved() ?? []], command, chat.projectId, outside);
  /** Where a bash call runs: a local agent CLI's command names its own folder (acp.mjs, relative to the chat's folder),
   * Aux's own runs in its shell's. */
  const runFolderOf = (input: Record<string, unknown>) => !isCliAction(input) ? shell.cwd : typeof input.cwd === 'string' ? path.resolve(defaultCwd, input.cwd) : defaultCwd;
  const inProject = () => chat.projectId && host.accountRules ? chat.projectId : undefined;
  const grantCommand = (command: string, outside = false) => inProject()
    ? host.accountRules!.approve(exactCommandRule(command, inProject(), outside)) : grant({rules: {approved: [exactCommandRule(command, null, outside)]}});
  /** What a command's card offers to keep: the exact command and the Project it holds in (none: this chat). */
  const exactOffer = (command: unknown) => typeof command === 'string' && accessOf(chat) === 'guard' && !unattended()
    ? {exactCommand: {command: exactCommand(command), project: inProject() ? host.accountRules!.projectName(inProject()!) ?? null : null}} : {};
  // ── Exact commands: end ──
  /** Whether a rule of the chat's says yes or no to a request by itself (an "always" the person gave, an allow or deny rule),
   * with the mode's default left out: `ask` when none does. */
  const ruled = (request: PermissionRequest) => hasPermission({...permission, rules: {...permission.rules, default: 'ask'}}, request);
  const isAnswered = (response: unknown) => {
    const given = response as Record<string, unknown> | undefined, answer = normaliseApprovalAnswer({...given, verdict: given?.verdict ?? given?.choice});
    return {answer, always: answer.always === true || answer.decision === 'always-for-this-chat'};
  };
  /** Nobody can answer a card in this chat: it, or a chat that started it, runs headless (the CLI's headless mode). */
  const unattended = () => [chat, ...host.ancestors?.() ?? []].some(one => one.trigger?.headless === true);
  const fileDenied = (mode: FileScope['mode'], file: string) => new Error(mode === 'write' && planning(chat) ? `Plan mode is on, so this chat changes no files: ${file} is left as it is. Finish the plan; the user turns plan mode off when they want it built.`
    : `Permission denied: ${mode === 'read' ? 'reading' : 'writing'} ${file} is not allowed for this chat.`);
  const accountRoot = path.resolve(host.accountRoot);
  const legacyAccountCwd = path.resolve(chat.cwd) === accountRoot;
  const defaultCwd = host.remote ? hostFolderOf(host.remote, chat.cwd) : legacyAccountCwd ? taskDir : chat.cwd;
  const ensureTaskDir = () => {
    const artifacts = path.join(taskDir, 'artifacts');
    if (!existsSync(artifacts)) (host.write ?? (work => work()))(() => mkdirSync(artifacts, {recursive: true, mode: 0o755}));
  };
  const context: ToolContext = {cwd: defaultCwd, taskDir, memoryDir: path.join(host.accountRoot, 'memory'), readTracker, ...host.write ? {write: host.write} : {}, ...host.awaited ? {awaited: host.awaited} : {}, ...host.stream ? {stream: host.stream} : {},
    permit: (mode, file) => {
      if (hasPermission(permission, {type: 'file', path: file, mode}) !== 'allow') throw fileDenied(mode, file);
    },
    permittedFile: async (mode, file, toolCallId, signal) => {
      signal?.throwIfAborted();
      const absolute = realPath(file), scope = {type: 'file' as const, path: absolute, mode};
      // A call's one-time approval is for the file its card named; `apply_patch` reaches several, each decided on its own.
      const verdict = hasPermission(permission, scope), once = fileApprovals.get(toolCallId), approved = once?.path === absolute && once.mode === mode;
      if (approved) fileApprovals.delete(toolCallId);
      if (verdict === 'deny') throw fileDenied(mode, file);
      if (!approved && verdict === 'allow') return file;
      if (!approved) {
        if (!signal) throw fileDenied(mode, file);
        await askFile(toolCallId, scope, signal);
      }
      if (!openable(absolute) || realPath(file) !== absolute || realPath(absolute) !== absolute) throw fileDenied(mode, file);
      signal?.throwIfAborted();
      return absolute;
    }};
  /** A file a card let through is opened at the path the card named: a regular file reached without a link (or one not
   * there yet), never a hard link to one of the files no chat may open. Other hard links (a pnpm store, git objects, a
   * deduplicated build, a Time Machine copy) are files like any other. */
  function openable(absolute: string): boolean {
    const found = lstatSync(absolute, {throwIfNoEntry: false});
    if (!found) return true;
    if (!found.isFile()) return false;
    return found.nlink === 1 || !permission.deniedPaths.some(denied => {
      const closed = statSync(denied, {throwIfNoEntry: false});
      return !!closed?.isFile() && closed.dev === found.dev && closed.ino === found.ino;
    });
  }
  async function askFile(toolCallId: string, scope: FileScope, signal: AbortSignal, checkTarget = openable) {
    signal.throwIfAborted();
    const verdict = hasPermission(permission, scope);
    if (verdict === 'deny') throw fileDenied(scope.mode, scope.path);
    let granted: {always: boolean; grant?: import('../agent/approvals.ts').Grant} | undefined;
    if (verdict === 'ask') {
      const response = await suspend('approval', toolCallId, {scope, readOnly: scope.mode === 'read'}, {signal});
      const {answer, always} = isAnswered(response);
      if (answer.verdict !== 'allow') throw fileDenied(scope.mode, scope.path);
      granted = {always, ...answer.grant ? {grant: answer.grant} : {}};
    }
    signal.throwIfAborted();
    if (realPath(scope.path) !== scope.path || hasPermission(permission, scope) === 'deny') throw fileDenied(scope.mode, scope.path);
    if (verdict === 'ask' && !checkTarget(scope.path)) throw fileDenied(scope.mode, scope.path);
    if (granted?.always) {
      const root = granted.grant === 'folder' ? path.dirname(scope.path) : scope.path;
      grant({files: scope.mode === 'write' ? {writableRoots: [root], readableRoots: [root]} : {readableRoots: [root]}});
    }
  }
  /** A REPL file outside the chat's folders (an upload, a save, a printed page): the chat's own permission for that path. */
  const permitOutside = (id: string, file: string, mode: 'read' | 'write', signal: AbortSignal) => askFile(id, {type: 'file', mode, path: realPath(file)}, signal);
  const permitTab = async (toolCallId: string, {targetId, url, title}: {targetId: string; url: string; title: string}, signal: AbortSignal) => {
    const parsed = new URL(url), isFile = parsed.protocol === 'file:';
    const place = isFile ? (() => { try { return decodeURIComponent(parsed.pathname) || url; } catch { return parsed.pathname || url; } })() : parsed.host;
    const scope = {type: 'browser' as const, action: 'read', url};
    const said = ruled(scope);
    if (said === 'deny') throw new Error(`Permission denied: this chat may not read ${place} in the browser, so the user's tab there stays unattached.`);
    if (accessOf(chat) !== 'guard' || said === 'allow' || lentTabs.has(targetId)) return;
    if (unattended()) throw new Error(`Attaching the user's tab ${isFile ? `at ${place}` : `on ${place}`} needs their yes, and nobody can answer in this chat. Ask them to attach it with @, or run the chat in Full access.`);
    const named = title.trim().slice(0, 120) || place;
    const response = await suspend('approval', toolCallId, {scope: {...scope, args: {action: isFile ? `Attach your file tab “${named}”` : `Attach your tab “${named}” on ${place}`,
      why: 'Aux will read it and work in it as this chat allows.', site: place}}}, {signal});
    const {answer, always} = isAnswered(response);
    if (answer.verdict !== 'allow') throw new Refusal(denialReason('attachBrowserTab', answer));
    lentTabs.add(targetId);
    if (always) grant({rules: {approved: [{type: 'browser', action: 'read', url: isFile ? url : parsed.hostname}]}});
  };
  /** Tracks nested AGENTS.md / CLAUDE.md files already discovered for this chat so they aren't re-injected. */
  const knownInstructions = new Set<string>(host.knownInstructions ?? []);
  const onInstructionsDiscovered = (items: readonly DiscoveredInstruction[]) => {
    const fresh = items.filter(item => !knownInstructions.has(item.path));
    if (!fresh.length) return;
    for (const item of fresh) knownInstructions.add(item.path);
    host.onInstructionsDiscovered?.(fresh);
    boundInstructionsHandler?.(fresh);
  };
  let shellMoved = false;
  const shell = {
    get cwd() {
      const saved = (state.bash as {cwd?: string} | undefined)?.cwd;
      const current = !saved || (!shellMoved && legacyAccountCwd && path.resolve(saved) === accountRoot) ? defaultCwd : saved;
      if (current === taskDir) ensureTaskDir();
      return current;
    },
    set cwd(cwd: string) {
      shellMoved = true;
      state.bash = {...state.bash as object, cwd};
      host.saveToolState({bash: state.bash});
    },
  };
  const todos = {
    get todos() {
      return (state.todos ?? []) as never[];
    },
    set todos(next: never[]) {
      state.todos = next;
      host.saveToolState({todos: next});
    },
  };
  const secretsDir = path.join(taskDir, 'secrets');
  const secretStore = host.chatSecrets && host.accountId !== undefined
    ? host.chatSecrets.forChat(host.accountId, chat.id, host.remote?.hostId, secretsDir) : createSessionSecretStore(secretsDir);
  // On the login shell's PATH, as the person's terminal is (launch.ts `programPath`): the app's daemon has only the system
  // folders, where node, npm or cargo from nvm, volta or Homebrew are not (QA 792).
  const prepare = async ({file, args, cwd}: {file: string; args: string[]; cwd: string}, options?: {outside?: boolean}): Promise<Prepared> => {
    const env = {...process.env, PATH: await programPath(), ...secretStore.envOverrides(), PWD: cwd} as Record<string, string>;
    if (!permission.sandbox.enabled || accessOf(chat) === 'full-access' || options?.outside === true) return {file, args, env, unconfined: true};
    // The chat's `tmp` is the one temporary folder the sandbox opens, so the command is told it is its TMPDIR: Python's
    // tempfile, xcrun's cache, compilers and package managers write there instead of a folder the sandbox refuses.
    const tmpDir = ensureSessionTmpDir(taskDir);
    return {...sandboxedCommand(file, args, {writable: here(herePermission.files.writableRoots), readable: here(herePermission.files.readableRoots), denied: permission.deniedPaths, guarded: permission.guardedPaths,
      network: accessOf(chat) !== 'read-only', tmpDir}), env: {...env, TMPDIR: `${tmpDir}/`}};
  };
  // Auto, attended: a command the sandbox refused (a secret, a write outside the chat's folders) is offered a run outside it,
  // where 709 only failed it, with "Do not ask again" for its program in this chat. Read only never (it writes nothing), Full
  // access needs none, and a headless chat goes on as before: the command's failure is its answer.
  const outsidePrograms = new Set<string>();
  const escalate = async (request: {toolCallId: string; command: string; program: string; cwd: string; refusal: string}, signal?: AbortSignal) => {
    if (accessOf(chat) !== 'guard' || unattended() || !permission.sandbox.enabled || host.remote) return false;
    if (request.program && outsidePrograms.has(request.program) || exactGranted(request.command, request.cwd, true)) return true;
    const response = await suspend('approval', request.toolCallId, {scope: {type: 'tool', tool: 'bash', args: {command: request.command, outsideSandbox: true}}, ...exactOffer(request.command),
      reason: `The sandbox refused part of this command (${request.refusal.slice(0, 200)}). Run it outside the sandbox, as Full access would?`}, signal && {signal});
    const {answer, always} = isAnswered(response);
    if (answer.verdict !== 'allow') return false;
    if (answer.grant === 'command') grantCommand(request.command, true);
    else if (always && request.program) outsidePrograms.add(request.program);
    return true;
  };
  // The REPL opens with its first call; one that failed to open is tried again with the next, and one a step stopped (its
  // time ran out, it blocked, the person pressed Stop) is let go, keeping the chat's tabs, and a fresh one opened.
  let repl: ReturnType<NonNullable<ToolsetHost['openRepl']>> | undefined;
  const alwaysAllowed = ({kind, host: targetHost}: {kind: 'action' | 'network'; host: string}) =>
    ruled(kind === 'network' ? {type: 'network', url: `https://${targetHost}`} : {type: 'browser', action: 'modify', url: `https://${targetHost}`}) === 'allow';
  const grantAlways = ({kind, host: targetHost}: {kind: 'action' | 'network'; host: string}) =>
    grant({rules: {approved: [kind === 'network' ? {type: 'network', url: targetHost} : {type: 'browser', action: 'modify', url: targetHost}]}});
  // Ask first's card is the chat's action-confirmation suspension, raised by the repl call in progress.
  const CODEMODE_EXCLUDED = new Set(['repl', 'structured_output', 'tool_search', 'tool_describe', 'tool_call', 'select_tools']);
  const gatedCodeTools = (): Tool<any>[] => tools
    .filter(tool => !CODEMODE_EXCLUDED.has(tool.name))
    .map(tool => ({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      async execute(toolCallId: string, rawArgs: unknown, signal?: AbortSignal) {
        const prepare = (tool as {prepareArguments?: (input: unknown) => unknown}).prepareArguments;
        const args = (prepare ? prepare(rawArgs) : rawArgs) ?? {};
        const decision = evaluatePermit({tool: tool.name, args});
        if (decision.verdict === 'deny') {
          throw new Error(`Permission denied: ${tool.name} is not allowed for this chat.`);
        }
        if (decision.verdict === 'ask') {
          if (unattended() || !session) {
            throw new Error(`Permission required: ${tool.name} needs user approval, and nobody can answer in this chat.`);
          }
          const scope = decision.scope ?? {type: 'tool', tool: tool.name, args};
          const askApproval = () => suspend('approval', toolCallId, {scope, ...(decision.exactCommand ? {exactCommand: decision.exactCommand} : {})}, signal && {signal});
          const liveRepl = await repl?.catch(() => undefined);
          const response = liveRepl?.hold ? await liveRepl.hold(askApproval) : await askApproval();
          const {answer, always} = isAnswered(response);
          if (answer.verdict !== 'allow') throw new Error(denialReason(tool.name, answer));
          if (always) {
            rememberApproval({tool: tool.name, args, scope: decision.scope, grant: answer.grant});
          } else {
            approveFileOnce(toolCallId, decision.scope);
          }
        }
        return tool.execute(toolCallId, args as never, signal);
      },
    }));
  const startRepl = (replaced = false) => repl = host.openRepl!((toolCallId, card, signal) => suspend('action-confirmation', (card as {id?: string}).id ?? toolCallId, card, {signal}),
    {
      permit: context.permit!, permitOutside, permitTab, alwaysAllowed, grantAlways,
      ...host.launcher ? {launcher: host.launcher} : {},
      ...replaced ? {replaced} : {},
      codeTools: gatedCodeTools(),
      cwd: defaultCwd,
      promoteOnTimeout: true,
      onBackgroundTimeout: job => {
        host.onReplBackgroundTimeout?.(job);
      },
      onBackgroundComplete: job => {
        host.onReplBackgroundComplete?.(job);
      },
    }).catch(error => {
    repl = undefined;
    throw error;
  });
  const openRepl = async (): Promise<import('../repl/chat-host.ts').ChatRepl> => {
    const current = repl ?? startRepl(), open = await current;
    if (!(open as {interrupted?: () => boolean}).interrupted?.()) return open;
    // Another call may have replaced it already; only the one that finds it current lets it go.
    if (repl !== current) return repl ?? startRepl(true);
    repl = undefined;
    await open.dispose('keep-tabs').catch(() => undefined);
    // The new REPL's first step is told the variables are gone (session.ts `REPLACED_MESSAGE`).
    return repl ?? startRepl(true);
  };
  const memoryTools = host.memoryTools?.((mode, absolute) => context.permit!(mode, absolute));
  const lineage = [chat, ...host.ancestors?.() ?? []];
  // The chat's exec sessions (5.3a) end with the chat's Stop and its disposal.
  const commandLogs = {taskDir, ...host.write && {write: host.write}};
  const execSessions = createExecSessions({logs: commandLogs});
  host.execSessions?.add(execSessions);
  // ── SSH Projects: begin ──
  // A chat whose folder is on an SSH host works there: its files through the host's connection (tools/common.ts `remoteOf`),
  // its commands, searches and background runs on the host with the same streaming, limits, Stop and exit codes, each one's
  // ssh client started from the chat's task folder here. Aux's sandbox can't fence the host, so in Read only and plan mode a
  // command runs there only when it only reads (provider-cli approval.mjs `readOnlyCommand`), as a CLI's read commands do.
  const remote = host.remote;
  if (remote) {
    // The same decision for a file on the host as for one here, on its path; what the tool opens is the host's path.
    const decide = context.permittedFile!;
    Object.assign(context, {remote: remote.files, permittedFile: async (...request: Parameters<typeof decide>) => {
      const granted = await decide(...request);
      return remoteOf(context, request[1]) ? request[1] : granted;
    }});
  }
  const hereCommands = {...host.launcher ? {launch: host.launcher} : {}, ...host.ownProcess ? {ownProcess: host.ownProcess} : {}, prepare};
  /** A command's secrets on the host, by the environment its preparation handed to its launch. */
  const stashed = new WeakMap<object, string>();
  const prepareOnHost = remote && (async (command: {file: string; args: string[]; cwd: string}, options?: {tty?: boolean}): Promise<Prepared> => {
    // `bash` and background commands come as `bash -c <script>`; anything else here is `rg` and `fd`'s own listing.
    if (accessOf(chat) === 'read-only' && path.basename(command.file) === 'bash') {
      const script = command.args[1] ?? '', shown = script.endsWith(BASH_TRAILER) ? script.slice(0, -BASH_TRAILER.length) : script;
      if (!readOnlyCommand(shown))
        throw new Error(`${planning(chat) ? 'Plan mode is on' : 'This chat is Read only'}, and Aux's sandbox can't keep a command on ${remote.label} from writing, so only commands that read run there. Read with read_file, rg and fd, or ask the user to switch the chat to Auto.`);
    }
    await remote.ready();
    const env = {...process.env} as Record<string, string>, envFile = await remote.stashEnv(secretStore.envOverrides());
    if (envFile) stashed.set(env, envFile);
    // On a terminal it starts here as the host's ssh client; without one, `launchOnHost` makes it one when it launches.
    return options?.tty ? {...remote.command(command, {tty: true, envFile}), env, unconfined: true, cwd: taskDir} : {...command, env, unconfined: true};
  });
  const launchOnHost: Launcher | undefined = remote && ((file, args, options) => {
    const ssh = remote.command({file, args, cwd: options.cwd}, {input: options.stdin === 'pipe', envFile: stashed.get(options.env)});
    return (host.launcher ?? directLauncher)(ssh.file, ssh.args, {...options, cwd: taskDir, stdin: 'pipe'});
  });
  const commandContext = prepareOnHost && launchOnHost ? {...hereCommands, prepare: prepareOnHost, launch: launchOnHost, ttyLauncher: host.launcher ?? directLauncher} : hereCommands;
  const foreground = new Set<(reason: string) => boolean>();
  const readOnlyChild = !!chat.parentId && accessOf(chat) === 'read-only';
  const processTools = host.background && backgroundTools(host.background, {readOnly: readOnlyChild,
    start: (command, cwd) => (onStdout, onStderr) => launchCommand(commandContext, command, cwd, onStdout, onStderr),
    folder: given => given ? path.resolve(shell.cwd, given.replace(/^~(?=\/|$)/, remote?.facts?.home ?? process.env.HOME ?? '~')) : shell.cwd});
  // On an SSH host the search is the host's own `rg` (commandScript finds it on the login PATH).
  const searchContext = {...commandContext, shell, taskDir, memoryDir: context.memoryDir, ...host.write ? {write: host.write} : {}, ...remote ? {onHost: true} : {}, rg: () => remote ? 'rg' : findRipgrep(host.taskHome)};
  /** Network pools owned by tools made here, closed with the toolset. */
  const closers = new Set<() => Promise<void>>();
  const make = (variant: Variant): (Tool<any> & Pick<AgentTool<any>, 'executionMode'>) | undefined => {
    switch (variant.name) {
      case 'repl': return host.openRepl ? createReplTool(openRepl as never, '', {budgetBytes: () => resultBudgetFor(session?.model?.contextWindow)}) : undefined;
      case 'subagent': return host.subagents ? subagentTool(variant, host.subagents) : undefined;
      case 'subagent_wait': {
        const agents = host.subagents;
        return agents && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          async execute(_toolCallId: string, {task_ids: ids}: {task_ids: string[]}, signal?: AbortSignal) {
            const results = await agents.wait(ids, signal);
            return text(results.map(waitResult).join('\n\n') || 'No subagent results.', {taskIds: ids, results});
          }};
      }
      case 'start_coder': {
        const coder = host.coder;
        return coder && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          async execute(toolCallId: string, input: {description: string; prompt: string; working_dir?: string; model?: {provider: string; modelId: string}}) {
            const model = input.model?.provider.trim() || input.model?.modelId.trim() ? input.model : undefined;
            const started = await coder.start(toolCallId, {title: input.description.trim(), prompt: input.prompt, workingDir: input.working_dir, model});
            return text(`Aux Code started ${started.taskId}, "${started.title}", in ${started.cwd} using ${started.model.provider}/${started.model.modelId}. The chat card tracks progress. Confirm the handoff in one sentence and finish this turn.`, started);
          }};
      }
      case 'history_search': case 'history_read': {
        const history = host.history;
        return history && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          async execute(_toolCallId: string, input: Record<string, unknown>) {
            const sized = {maxBytes: resultBudgetFor(session?.model?.contextWindow)};
            const {text: answer, details} = await (variant.name === 'history_search' ? history.search(input, sized) : history.read(input, sized));
            return {content: [{type: 'text', text: answer}], details} as never;
          }};
      }
      case 'workflow': {
        const workflows = host.workflows;
        const schema = variant.parameters as {properties?: Record<string, unknown>};
        const parameters = {...schema, properties: {...schema.properties, checkpoint: {
          type: 'object', description: 'Optional local resume key and positive integer definition version.',
          additionalProperties: false, required: ['key', 'version'], properties: {
            key: {type: 'string', minLength: 1, maxLength: 64}, version: {type: 'integer', minimum: 1},
          },
        }}};
        return workflows && {name: variant.name, label: variant.label, description: '', parameters: parameters as never,
          async execute(toolCallId: string, {script, args, background, checkpoint}: {script: string; args?: unknown; background?: boolean; checkpoint?: CheckpointSelection}, signal?: AbortSignal) {
            // A child's approval is this chat's own card, raised from this call (12.5, 12.7).
            const ran = await runWorkflow({...workflows, taskDir, write: host.write ?? (work => work())}, {script, args, background: !!background, checkpoint,
              ask: (request, stop) => suspend('approval', toolCallId, request, {signal: stop})}, signal);
            return text(ran.text, ran.details);
          }};
      }
      case 'message_agent': {
        const messaging = host.messaging;
        return messaging && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          async execute(_toolCallId: string, {action = 'send', to, message}: {action?: string; to?: string; message?: string}) {
            if (action === 'list') {
              const peers = messaging.peers();
              return text(peers.length ? formatAgentList(peers) : 'No other Aux agents are active in this Project.', {peers});
            }
            const target = to?.trim() || messaging.delegator();
            if (!target) throw new Error('`to` is required: pass a task id from the list action.');
            if (!message?.trim()) throw new Error('`message` is required.');
            if (target === chat.id) throw new Error('You cannot message yourself.');
            if (messaging.readOnlyChild() && target !== messaging.parentId()) throw new Error('Read-only subagents can only message their parent.');
            const recipient = messaging.reachable(target);
            if (!recipient) throw new Error(`No reachable agent with id ${target} in this Project.`);
            // A chat with Read only's access, which one that plans has too (8.5), sets no chat that may do more to work: it
            // reports to the chat that started it, and messages only Read only chats otherwise.
            if (accessOf(chat) === 'read-only' && accessOf(recipient) !== 'read-only' && target !== messaging.delegator())
              throw new Error(planning(chat) ? 'Plan mode is on, so this chat messages no agent that can change things until the plan is built.'
                : 'This chat is Read only, so it messages no agent that can change things.');
            const delivery = await messaging.send(recipient.id, message);
            const wakes = recipient.trigger?.type === 'agent' && recipient.trigger.starterId === chat.id && (delivery === 'steered' || delivery === 'woke');
            return text(`Delivered to ${agentLabel(recipient)}: ${DELIVERY_TEXT[delivery]}${wakes ? ` ${REPLY_NOTE}` : ''}`, {recipientId: recipient.id, recipientTitle: recipient.title, delivery});
          }};
      }
      // Routines from a chat, and a routine run's report to its parent, as Aux's own tools/session.mjs has them.
      case 'routine_update': {
        const routines = host.routines;
        type Input = {mode: 'create' | 'update' | 'delete'; id?: string; name?: string; prompt?: string; rrule?: string; status?: string; permissionMode?: string; notificationsEnabled?: boolean};
        const given = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
        const line = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
        // Sequential: the call may wait on its card, and a chat waits on one card at a time.
        return routines && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never, executionMode: 'sequential',
          async execute(toolCallId: string, input: Input, signal?: AbortSignal) {
            // Only the tool's own fields are read, for the card and for the store: the model's arguments can carry others.
            const {mode, id, name, prompt, rrule, status, permissionMode, notificationsEnabled} = input;
            const existing = mode !== 'create' && id ? routines.get(id, (chat as {projectId?: string | null}).projectId) as Partial<Input> & {sessionConfig?: {permissionMode?: string}} | undefined : undefined;
            if (mode !== 'create' && !existing) throw new Error('Routine not found.');
            // The access the routine gets, the store's rule (stores/routines.mjs): never more than this chat has, unless the person
            // allows exactly that on this card. Wider access is named on the card, before Allow.
            const access = mode === 'delete' ? undefined : routines.accessMode(permissionMode, existing?.sessionConfig?.permissionMode, true);
            const own = accessOf(chat), wider = !!access && ACCESS_RANK.indexOf(access) > ACCESS_RANK.indexOf(own);
            // Outside Full access the person sees each change before it is made: what will run unattended, and when. The card
            // grants nothing for later, so the next change asks again. The prompt comes last, whole; nothing follows it.
            if (own !== 'full-access') {
              const reason = [mode === 'create' ? 'Create this routine' : mode === 'delete' ? 'Delete this routine' : 'Change this routine to',
                `Name: ${line(name ?? existing?.name)}`, `Schedule: ${line(rrule ?? existing?.rrule)}`, ...status ? [`Status: ${line(status)}`] : [],
                ...access ? [`Access: ${ACCESS_NAMES[access] ?? line(access)}${wider ? ` (more than this chat's ${ACCESS_NAMES[own] ?? own}: it runs unattended with it)` : ''}`] : [],
                `Prompt: ${prompt ?? existing?.prompt ?? ''}`].join('\n');
              const scope = {type: 'tool', tool: variant.name, args: given({mode, id, name, prompt, rrule, status, permissionMode, notificationsEnabled})};
              // The card's rules, stated for every client (the phone takes them as given): each change asks, and Allow is on.
              const response = await suspend('approval', toolCallId, {scope, reason, once: true, canGrant: false, refusal: null}, signal && {signal}) as Record<string, unknown> | undefined;
              const answer = normaliseApprovalAnswer({...response, verdict: response?.verdict ?? response?.choice});
              if (answer.verdict !== 'allow') throw new Error(denialReason(variant.name, answer));
            }
            if (mode === 'delete') {
              await routines.remove(id!);
              return text('Routine deleted.', {routineId: id});
            }
            // `agentSessionId` names this chat to the store, which holds the routine's access mode to the chat's own (stores/routines.mjs).
            const sessionConfig = given({permissionMode, notificationsEnabled});
            // `ownerAllowed`: the person allowed this card, wider access and all (a Full access chat is never narrower).
            const changes = {...given({name, prompt, rrule, status}), agentSessionId: chat.id, ...wider ? {ownerAllowed: true} : {}, ...Object.keys(sessionConfig).length ? {sessionConfig} : {}};
            const origin = mode === 'create' ? await routines.lastUserMessage() : undefined;
            const routine = mode === 'create' ? await routines.create({...changes, name: name ?? '', prompt: prompt ?? '', rrule: rrule ?? '', type: 'child', parentSessionId: chat.id,
              metadata: origin ? {origin: {type: 'session-message', sessionId: chat.id, messageId: origin.id}} : {}}) : await routines.update(id!, changes);
            return text(`${routine.id}: ${routine.name} (${routine.status})\n${routine.rrule}`, {routineId: routine.id, routine});
          }};
      }
      case 'notify_parent': {
        const routines = host.routines;
        return routines && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          async execute(_toolCallId: string, {message}: {message: string}) {
            if (!await routines.notifyParent(message)) throw new Error('Routine parent is unavailable.');
            return text('Queued for the parent.', {});
          }};
      }
      case 'notification': {
        const notifications = host.notifications;
        return notifications && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          async execute(_toolCallId: string, {title, message, requireInteraction, silent}: {title: string; message: string; requireInteraction?: boolean; silent?: boolean}) {
            if (!await notifications.routineAllowed()) return text('No notification sent. Notifications for routines are turned off.', {skipped: true, reason: 'routine_notifications_disabled'});
            if (notifications.viewing()) return text('No notification sent. The user already has this chat open.', {skipped: true, reason: 'session_visible'});
            const {notificationId} = await notifications.show({title, message, type: 'basic', ...requireInteraction !== undefined ? {requireInteraction} : {}, ...silent !== undefined ? {silent} : {}});
            return text(`Notification shown (id: ${notificationId})`, {notificationId});
          }};
      }
      case 'websearch': return createWebSearchTool({accountId: host.accountId ?? 0, profileId: (chat.browserBinding as {profileId?: string} | null)?.profileId, incognito: !!chat.incognito, braveKey: () => host.braveKey?.(),
        ...host.searchBases?.google ? {googleBase: host.searchBases.google} : {}, ...host.searchBases?.brave ? {braveBase: host.searchBases.brave} : {},
        ...host.openRepl && browserRoute(chat) ? {browser: async (url: string, init?: RequestInit) => {
          const chatRepl = await openRepl();
          const search = new URL(host.searchBases?.google ?? 'https://www.google.com').origin;
          return createBrowserFetch({send: chatRepl.send, cookiesFor: async (target, crossSite) => sendsCookies(lineage) && new URL(target).origin === search ? chatRepl.cookiesFor(target, crossSite) : '', permitUrl: target => {
            if (hasPermission(permission, {type: 'network', url: target}) !== 'allow') throw new Error(`Permission denied: fetching ${target} is not allowed for this chat.`);
          }})(url, init);
        },
        readSource: async (url: string, query: string, signal?: AbortSignal, maxChars?: number) => {
          const permit = (target: string) => {
            if (hasPermission(permission, {type: 'browser', action: 'read', url: target}) !== 'allow'
              || hasPermission(permission, {type: 'network', url: target}) !== 'allow') throw new Error('The chat does not have access to this source.');
          };
          return (await openRepl()).readSource(url, query, permit, signal, maxChars);
        },
        // A results page that needs JavaScript is read where it renders: a background agent tab of the chat's own browser.
        render: async (url: string, signal?: AbortSignal, showChallenge?: () => boolean) => {
          if (hasPermission(permission, {type: 'network', url}) !== 'allow') throw new Error(`Permission denied: fetching ${url} is not allowed for this chat.`);
          return (await openRepl()).renderSearch(url, signal, showChallenge, host.searchRenderWaitMs);
        }} : {}});
      case DOWNLOAD_TOOL: case 'webfetch': {
        const web: WebFetchContext = {taskDir, ...host.daemonPort ? {daemonPort: host.daemonPort} : {},
          ...sendsCookies(lineage) && ((host.openRepl && browserRoute(chat)) || host.profileCookies) ? {cookiesFor: async (url: string, {crossSite}: {crossSite: boolean; toolCallId: string; signal?: AbortSignal}) => {
            if (hasPermission(permission, {type: 'browser', action: 'read', url}) !== 'allow') throw new Error(`This chat may not read ${new URL(url).host} signed in.`);
            return host.openRepl && browserRoute(chat) ? (await openRepl()).cookiesFor(url, crossSite) : host.profileCookies!(url, crossSite);
          }} : {}, ...host.write ? {write: host.write} : {}, ...host.stream ? {stream: host.stream} : {}, permitUrl: url => {
          if (hasPermission(permission, {type: 'network', url}) !== 'allow') throw new Error(`Permission denied: fetching ${url} is not allowed for this chat.`);
        },
          // A page behind a bot check is read where it renders, as websearch reads a results page: a background agent tab of
          // the chat's own browser, under the same read and network checks.
          ...host.openRepl && browserRoute(chat) ? {readInBrowser: async (url: string, signal?: AbortSignal) => {
            // The asked address and every one the page redirects through, under readSource's checks.
            const permit = (target: string) => {
              if (hasPermission(permission, {type: 'browser', action: 'read', url: target}) !== 'allow' || hasPermission(permission, {type: 'network', url: target}) !== 'allow')
                throw new Error(`This chat may not read ${new URL(target).host} in the browser.`);
            };
            permit(url);
            let shown = false;
            return (await openRepl()).renderPage(url, permit, signal, () => !shown && (shown = true));
          }} : {},
          permitLocal: async (url: URL, {toolCallId, signal}: {toolCallId: string; signal?: AbortSignal}) => {
            if (accessOf(chat) !== 'guard') return;
            const said = ruled({type: 'network', url: url.href});
            if (said === 'deny') throw new Error(`Permission denied: fetching ${url.host} is not allowed for this chat.`);
            if (said === 'allow' || localHosts.has(url.hostname)) return;
            if (unattended() || !signal) throw new Error(`Reading ${url.host} on this Mac or its network needs the user's yes, and nobody can answer in this chat. Allow the host for the chat, or run it in Full access.`);
            const response = await suspend('approval', toolCallId, {scope: {type: 'network', url: `${url.protocol}//${url.host}`}, readOnly: true,
              reason: `Read ${url.host}, an address on this Mac or its local network`}, {signal});
            const {answer, always} = isAnswered(response);
            if (answer.verdict !== 'allow') throw new Error(denialReason(variant.name, answer));
            localHosts.add(url.hostname);
            if (always) grant({rules: {approved: [{type: 'network', url: url.hostname}]}});
          }};
        const tool = variant.name === DOWNLOAD_TOOL ? createDownloadTool({...context, permitDirectory: async (directory, toolCallId, signal) => {
          const canonical = realPath(directory), scope = {type: 'file' as const, mode: 'write' as const, path: canonical};
          if (accessOf(chat) === 'read-only') throw fileDenied('write', directory);
          await askFile(toolCallId, scope, signal, file => lstatSync(file, {throwIfNoEntry: false})?.isDirectory() ?? true);
          if (realPath(directory) !== canonical) throw fileDenied('write', directory);
          return canonical;
        }}, web) : createWebFetchTool(web);
        closers.add(() => tool.close());
        return tool;
      }
      case 'ask_user_question': return {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
        async execute(toolCallId: string, {questions}: {questions: unknown[]}) {
          // A sub-agent's question may be answered by the agent that started it (12.5), which the answer says.
          const {answers = [], from} = (await suspend('ask-user-question', toolCallId, {questions}) ?? {}) as {answers?: QuestionAnswer[]; from?: string};
          const {answers: visible} = keptAnswer({questions}, {answers}) as {answers: QuestionAnswer[]};
          const lines = visible.map(({header, answer, attachments}) => [
            `- ${header}: ${answer ?? ''}`, ...(attachments ?? []).map(file =>
              `Evidence: ${JSON.stringify(file.name)} at ${JSON.stringify(file.path)}`),
          ].join('\n'));
          const details = {answers: visible, ...attachmentsIn(answers) ? {questionEvidence: answers.flatMap(answer => answer.attachments ?? [])} : {}};
          providerAnswers.set(details, answers);
          return text(`Answers from ${from === 'parent' ? 'the agent that started you' : 'the user'} (${questions.length} requested)\n\n${lines.join('\n')}`, details);
        }};
      // Final confirm: nothing is confirmed here; the person is asked at the action itself, with its exact target (agent-profile.md).
      case 'request_action_confirmation': return {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
        async execute(_toolCallId: string, input: unknown) {
          const request = parseActionPreview(input);
          return text(`No action has been confirmed yet: ${request.message}\n\nAttempt the intended action once. Aux will ask the user at the action boundary with its exact target and arguments.`, {verdict: 'deferred'});
        }};
      case 'read_file': {
        const nativePdf = host.pdfText ? undefined : pdfBuiltin();
        const pdfText = host.pdfText ?? (nativePdf ? async (file: string): Promise<string[]> => {
          const extracted = nativePdf.extractText({filePath: file});
          const pages = Array.isArray(extracted?.pages) ? extracted.pages : [];
          return pages.map(page => typeof page === 'string' ? page : typeof page?.text === 'string' ? page.text : '');
        } : undefined);
        const capture = captureWith(host.launcher ?? directLauncher);
        const toPng = host.toPng ?? (process.platform === 'darwin' ? async (file: string): Promise<Buffer> => {
          const write = host.write ?? (work => work());
          const tmpDir = write(() => ensureSessionTmpDir(taskDir));
          const outFile = path.join(tmpDir, `heic-${randomUUID()}.png`);
          try {
            const converted = await capture('/usr/bin/sips', ['-s', 'format', 'png', file, '--out', outFile], {timeoutMs: 20_000});
            if (converted.exitCode !== 0) {
              throw new Error(`Failed to convert HEIC image to PNG: ${converted.stderr.trim() || `sips exited with ${converted.exitCode}`}`);
            }
            return readFileSync(outFile);
          } finally {
            write(() => rmSync(outFile, {force: true}));
          }
        } : undefined);
        const onSkillRead = (file: string, skill: {name?: string; icon?: string}) => {
          const existing = Array.isArray(state.skillsRead) ? (state.skillsRead as Array<{file: string; name?: string; icon?: string; readAt?: number}>) : [];
          const next = [
            ...existing.filter(entry => entry?.file !== file),
            {file, ...(skill.name ? {name: skill.name} : {}), ...(skill.icon ? {icon: skill.icon} : {}), readAt: Date.now()},
          ].slice(-100);
          state.skillsRead = next;
          host.saveToolState({skillsRead: next});
          host.onSkillRead?.(file, skill);
        };
        return createReadFileTool(context, {
          ...host.prepareImage ? {prepareImage: host.prepareImage} : {},
          ...pdfText ? {pdfText} : {},
          ...toPng ? {toPng} : {},
          onSkillRead,
          readTracker,
          limits: () => readLimits(session?.model?.contextWindow),
          workspaceRoot: defaultCwd,
          knownInstructions,
          onInstructionsDiscovered,
        } as Parameters<typeof createReadFileTool>[1]);
      }
      case 'edit_file': return createEditFileTool(context, '', {workspaceRoot: defaultCwd, readTracker});
      case 'write_file': return createWriteFileTool(context, {overwrite: true, workspaceRoot: defaultCwd, readTracker});
      case 'bash': return createBashTool({shell, ...commandContext, logs: commandLogs, inlineBytes: () => resultBudgetFor(session?.model?.contextWindow),
        execSessions, foreground, escalate, ...host.background ? {background: host.background} : {}, ...host.timeZone ? {timeZone: host.timeZone} : {}}, {background: chat.harnessId === 'coder' || !!host.background});
      case 'bash_interact': return {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never, execute: bashInteract(execSessions, {readOnly: readOnlyChild}) as never};
      case 'bg_start': case 'bg_monitor': case 'bg_status': case 'bg_list': case 'bg_kill':
        return processTools && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never, execute: processTools[variant.name] as never};
      case 'automation_create': case 'automation_list': case 'automation_delete': {
        const run = host.automations?.[variant.name];
        // A schedule outlasts the turn and acts later under whatever access the chat has then: a Read only chat, and one
        // that plans (8.5), makes none.
        return run && {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
          execute: (variant.name === 'automation_create' ? async (...args: Parameters<typeof run>) => {
            if (accessOf(chat) === 'read-only') throw new Error(planning(chat) ? 'Plan mode is on, so this chat schedules nothing until the plan is built.' : 'This chat is Read only, so it schedules nothing.');
            return (run as (...given: unknown[]) => unknown)(...args);
          } : run) as never};
      }
      case 'rg': return {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never, execute: rgTool(searchContext) as never};
      case 'fd': return {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never, execute: fdTool(searchContext) as never};
      case 'get_time': return createGetTimeTool({...host.timeZone ? {timeZone: host.timeZone} : {}});
      case 'write_todos': return createTodosTool(todos);
      case 'memory_search': case 'memory_read': case 'memory_write': return memoryTools?.[variant.name];
      default: return undefined;
    }
  };
  function subagentTool(variant: Variant, agents: NonNullable<ToolsetHost['subagents']>): Tool<any> {
    type Input = {action: string; description?: string; prompt?: string; subagent_profile?: string; agent?: string; model?: {provider: string; modelId: string}; model_category?: string;
      run_in_background?: boolean; group?: string; worktree?: boolean; task_id?: string; request_id?: string; answers?: unknown[]; query?: string; limit?: number};
    return {name: variant.name, label: variant.label, description: '', parameters: variant.parameters as never,
      async execute(toolCallId: string, {action, ...input}: Input, signal?: AbortSignal) {
        switch (action) {
          case 'spawn': {
            if (!input.description?.trim() || !input.prompt?.trim()) throw new Error('spawn requires description and prompt');
            const blank = input.model && !input.model.provider.trim() && !input.model.modelId.trim(), model = blank ? undefined : input.model;
            if (model && input.model_category !== undefined) throw new Error('spawn cannot combine model with model_category');
            if (model && (!model.provider.trim() || !model.modelId.trim())) throw new Error('model requires provider and modelId');
            const task = await agents.spawn(toolCallId, {description: input.description, prompt: input.prompt, profile: input.subagent_profile, ...input.agent ? {agent: input.agent} : {}, background: !!input.run_in_background, ...input.group ? {group: input.group} : {}, worktree: !!input.worktree,
              ...model ? {model: {provider: model.provider.trim(), modelId: model.modelId.trim()}} : {}, ...input.model_category ? {modelCategory: input.model_category} : {}});
            if (input.run_in_background) return text(`task_id: ${task.taskId}\nstatus: running\nmodel: ${modelText(task.model)}\nyou will be notified for result.`, task);
            const [result] = await agents.wait([task.taskId], signal);
            const {taskId, status, model: used, error, result: output} = result!;
            return text(`task_id: ${taskId}\nstatus: ${status}\nmodel: ${modelText(used)}${error ? `\nerror: ${error}` : ''}\nresult:\n${output || '(empty result)'}${pendingText(result!)}`, result as never);
          }
          case 'resume': {
            if (!input.task_id?.trim() || !input.prompt?.trim()) throw new Error('Provide both task_id and prompt to resume an agent. Call subagent_wait for the results of completed agents.');
            const task = await agents.resume(input.task_id, input.prompt);
            return text(`task_id: ${task.taskId}\nstatus: running\nmodel: ${modelText(task.model)}`, task);
          }
          // A look at one without waiting, and stopping one: for a parent that polls (a CLI chat whose tool calls time out).
          case 'status': case 'cancel': {
            if (!input.task_id?.trim()) throw new Error(`${action} requires task_id`);
            return text(waitResult(await agents[action as 'status' | 'cancel'](input.task_id.trim())), {});
          }
          case 'list_models': {
            const models = await agents.listModels(input.query, input.limit ?? 20);
            return text(JSON.stringify(models), models as Record<string, unknown>);
          }
          case 'request_approval': {
            if (!input.task_id || !input.request_id) throw new Error('request_approval requires task_id and request_id');
            const held = agents.pendingApproval(input.task_id, input.request_id);
            // A Read only or planning chat lets a child read and nothing more (12.2 step 6, 8.5): no card for the rest.
            if (accessOf(chat) === 'read-only' && !isReadOnlyScope(held.scope as never)) {
              await agents.forwardVerdict(input.task_id, held.toolCallId, held.id, 'deny');
              return text(`Request ${input.request_id} for subagent ${input.task_id} was denied: ${planning(chat) ? 'plan mode is on' : 'this chat is Read only'}, so a sub-agent may only read. Use subagent_wait for its result.`,
                {taskId: input.task_id, requestId: input.request_id, verdict: 'deny'});
            }
            const {verdict} = (await suspend('approval', toolCallId, {scope: held.scope, source: {taskId: input.task_id, requestId: input.request_id, ...held.title ? {title: held.title} : {}}}) ?? {}) as {verdict?: string};
            await agents.forwardVerdict(input.task_id, held.toolCallId, held.id, verdict === 'allow' ? 'allow' : 'deny');
            return text(SUBAGENT_TEXT.approvalAnswered(verdict === 'allow', input.request_id, input.task_id), {taskId: input.task_id, requestId: input.request_id, verdict});
          }
          // A child's question (12.5): answered from what this agent knows, or put to the user on this chat's card, labelled
          // with the child, which goes again if the child stops waiting on it (answered in its own chat, or stopped).
          case 'answer': case 'request_answer': {
            if (!input.task_id || !input.request_id) throw new Error(`${action} requires task_id and request_id`);
            const {task_id: taskId, request_id: requestId} = input, held = agents.pendingQuestion(taskId, requestId);
            let answers: (QuestionAnswer & {header: string; answer: string})[];
            if (action === 'answer') {
              if (!Array.isArray(input.answers) || input.answers.length !== held.questions.length) throw new Error(`answer requires answers: one per question, in order (${held.questions.length})`);
              answers = held.questions.map((question, index) => ({header: question.header ?? '', answer: String(input.answers![index])}));
            } else {
              const gone = new AbortController();
              void agents.settled(taskId, requestId, gone.signal).then(() => gone.abort(new Error(SUBAGENT_TEXT.questionGone(taskId))), () => {});
              try {
                ({answers = []} = (await suspend('ask-user-question', toolCallId, {questions: held.questions, source: {taskId, requestId, ...held.title ? {title: held.title} : {}}},
                  {signal: signal ? AbortSignal.any([signal, gone.signal]) : gone.signal}) ?? {}) as {answers?: (QuestionAnswer & {header: string; answer: string})[]});
              } finally {
                gone.abort();
              }
            }
            await agents.forwardAnswers(taskId, held.toolCallId, held.id, answers, action === 'answer' ? 'parent' : 'user');
            return text(SUBAGENT_TEXT.questionAnswered(action === 'answer', requestId, taskId), {taskId, requestId, answers});
          }
          default: throw new Error(`Invalid input: ${JSON.stringify(input)}`);
        }
      }};
  }
  const bare = answersOnly(chat);
  const computerTools = host.computerTools && !bare ? host.computerTools({accountId: host.accountId ?? 0, session: chat as never,
    suspend: (kind, toolCallId, request) => suspend(kind as never, toolCallId, request), agentState: {get messages() { return (session as {messages?: unknown[]} | undefined)?.messages ?? []; }},
    // `mac_script`'s programs run as `bash` runs a command: this chat's sandbox or none, its launcher, its offer to run outside.
    command: (file, args, options) => runProgram({...hereCommands, escalate}, {file, args, cwd: remote ? taskDir : shell.cwd, ...options}), tmpDir: path.join(taskDir, 'tmp'),
    // The largest picture the chat's model sees unscaled, for a picture of this shape (engine/picture-size.ts).
    pictureEdge: (width, height) => { const limits = pictureLimits((session as {model?: {id?: string; provider?: string; api?: string}} | undefined)?.model); return limits && pictureEdge(limits, width, height); }}) as AgentTool<any>[] : [];
  // `subagent` lists the profiles spawn accepts (engine/subagents.ts), less the hidden one.
  // Aux's REPL runs the browse module (repl/session.ts: outlines, refs as locators, the [Aux] reports), so its text lists those
  // globals, and says what it is for beside the browser tools when the chat has them.
  const textOptions: ToolTextOptions = {bash: {background: chat.harnessId === 'coder' || !!host.background, tty: ptyAvailable()}, writeFile: {overwrite: true},
    repl: {browseModule: true, browserTools: computerTools.some(tool => tool.name === 'browser_open'), timeoutInput: true},
    subagent: {profiles: SUBAGENT_PROFILE_NAMES, maxActive: MAX_ACTIVE_SUBAGENTS, agents: host.customAgents?.choices ?? []}};
  const agentNames = (host.customAgents?.choices ?? []).map(agent => agent.name);
  const tools: AgentTool<any>[] = [];
  const coderVariant = host.coder && !bare && !chat.parentId && !chat.routineId && chat.harnessId !== 'coder' && accessOf(chat) !== 'read-only' && chat.trigger?.type !== 'onboarding'
    ? VARIANTS.find(variant => variant.name === 'start_coder') : undefined;
  for (const variant of bare ? [] : [...variantsFor(chat), ...coderVariant ? [coderVariant] : []]) {
    if (RETIRED_TOOLS.has(variant.name)) continue;
    const tool = make(variant);
    if (!tool) continue;
    const parameters = variant.name === 'subagent' && agentNames.length ? withAgentParameter(variant.parameters, agentNames) : variant.parameters;
    const described = withToolText({name: variant.name, description: '', parameters: (['websearch', 'repl', 'read_file'].includes(variant.name) ? tool.parameters : parameters) as never}, textOptions);
    tools.push({...tool, name: variant.name, label: variant.label, description: described.description, parameters: described.parameters as never,
      ...variant.name === 'write_file' ? {prepareArguments: writeFileArguments} : variant.name === 'routine_update' ? {prepareArguments: routineArguments} : {}} as AgentTool<any>);
    if (variant.name === 'edit_file') tools.push(createApplyPatchTool(context, {overwrite: true, workspaceRoot: defaultCwd, readTracker}) as AgentTool<any>);
  }
  if (!bare && accessOf(chat) !== 'read-only' && chat.trigger?.type !== 'onboarding')
    tools.push(make({name: DOWNLOAD_TOOL, label: 'Download', parameters: {}}) as AgentTool<any>);
  if (host.openRepl && browserRoute(chat) && !bare && chat.trigger?.type !== 'onboarding') {
    const handleSymbol = Symbol.for('aux.computer.resolveHandle');
    const resolveHandle = computerTools
      .map(tool => (tool as unknown as Record<symbol, unknown>)[handleSymbol])
      .find((fn): fn is (handle: string) => string | undefined => typeof fn === 'function');
    tools.push(...createBrowserDevTools(openRepl, resolveHandle ? {resolveHandle} : {}).map(tool => ({...tool, executionMode: 'sequential'}) as AgentTool<any>));
  }
  tools.push(...computerTools);
  const headless = chat.trigger?.type === 'routine' || chat.trigger?.type === 'channel' || chat.trigger?.headless === true;
  if (host.mcpTools && !bare && chat.trigger?.type !== 'onboarding') {
    const mcpAllowed = (tool: string, args: unknown) => {
      const explicit = {...permission, rules: {...permission.rules, default: 'deny' as const}};
      return hasPermission(explicit, {type: 'tool', tool, args: (args ?? {}) as Record<string, unknown>}) === 'allow';
    };
    // `headless`: a routine, a channel or a headless run has nobody to answer a card, so Ask before acting raises none there
    // (mcp.ts). A card's "always" is a real grant for that tool in this chat, and a tool already granted asks no more.
    // ── Per-chat MCP servers: begin ──
    // The servers the chat leaves out: its own choice, else its Project's; with neither, every enabled server's tools.
    const own = chat.runtimeConfig?.mcpOff, off = new Set(Array.isArray(own) ? own as string[] : host.projectMcpOff?.() ?? []);
    const offered = (made: AgentTool<any>[]) => off.size ? made.filter(tool => !off.has((tool as {mcpServer?: string}).mcpServer ?? '')) : made;
    // ── Per-chat MCP servers: end ──
    tools.push(...offered(host.mcpTools({session: chat, headless, allowed: mcpAllowed,
      suspend: async (kind, toolCallId, request) => {
        if ((kind as string) !== 'approval') return suspend(kind as never, toolCallId, request) as Promise<never>;
        if (mcpAllowed(request.scope.tool, request.scope.args)) return {verdict: 'allow'};
        const answer = await suspend(kind, toolCallId, request);
        const response = answer as Record<string, unknown> | undefined;
        const normalised = normaliseApprovalAnswer({...response, verdict: response?.verdict ?? response?.choice});
        if (normalised.verdict === 'allow' && (normalised.always || normalised.decision === 'always-for-this-chat')) grant({rules: {approved: [{type: 'tool', tool: request.scope.tool}]}});
        return normalised;
      }})));
  }

  // In-thread `request_secret` (secrets never touch transcript, SQLite, or LLM context; delivered via env or 0600 temporary file).
  if (!bare && !headless && accessOf(chat) !== 'read-only' && chat.trigger?.type !== 'onboarding') {
    tools.push(createRequestSecretTool({
      suspend: (kind, toolCallId, request, opts) => suspend(kind, toolCallId, request, opts),
      secretStore,
      resolveOnePassword: host.resolveSecretReference,
      supportsOnePassword: Boolean(host.resolveSecretReference),
    }) as AgentTool<any>);
  }
  // Proactive one-time follow-up routine suggestion card: purely non-mutating proposal shown inline in interactive chats
  // across all access modes (read-only, plan, Auto, Full access); nothing is created until the user clicks Set routine.
  if (host.routines && !bare && !headless && !chat.parentId && !chat.routineId && chat.trigger?.type !== 'onboarding') {
    tools.push(createFollowupRoutineTool({...host.timeZone ? {timeZone: host.timeZone} : {}}) as AgentTool<any>);
  }

  if (!bare && chat.trigger?.type !== 'onboarding' && tools.some(tool => tool.name === 'read_file'))
    tools.push(createAttachImageTool(context) as AgentTool<any>);

  // Interactive Canvas / Artifacts (`canvas_create`, `canvas_update`, `canvas_list`, `canvas_read`): available on every
  // non-bare, non-onboarding chat, including Plan / Read-only mode (artifacts live in the chat's own session folder).
  // Registered before `generate_image` so `generate_image` remains the trailing unconditional tool when available.
  if (!bare && chat.trigger?.type !== 'onboarding') {
    const existingCanvas = new Set(tools.map(tool => tool.name));
    for (const canvasTool of createCanvasTools(context, {
      accountId: host.accountId ?? 0,
      sessionId: chat.id,
      write: host.write,
      onUpdated: host.onCanvasUpdated,
      onSummaryChange: summary => {
        state.canvas = summary;
        host.saveToolState({canvas: summary});
      },
    })) {
      if (!existingCanvas.has(canvasTool.name)) {
        tools.push(canvasTool as AgentTool<any>);
      }
    }
  }

  if (host.images?.available() && !bare && accessOf(chat) !== 'read-only' && chat.trigger?.type !== 'onboarding') tools.push(createImageTool(context, {
    resolve: host.images.resolve, access: () => accessOf(chat),
    asksFirst: () => chat.runtimeConfig?.finalConfirm === true && !headless,
    ask: async (toolCallId, request, signal) => {
      const scope = {type: 'tool' as const, tool: IMAGE_TOOL_NAME, args: request as Record<string, unknown>};
      const said = ruled(scope);
      if (said === 'deny') return false;
      if (said === 'allow') return true;
      const {answer, always} = isAnswered(await suspend('approval', toolCallId, {scope}, signal && {signal}));
      if (answer.verdict !== 'allow') return false;
      if (always) grant({rules: {approved: [{type: 'tool', tool: IMAGE_TOOL_NAME}]}});
      return true;
    },
    made: () => (state.images ?? []) as string[],
    remember: hashes => {
      state.images = hashes;
      host.saveToolState({images: hashes});
    },
    ...host.imageFetch ? {fetch: host.imageFetch} : {},
  }) as AgentTool<any>);
  const devServer = host.code?.devServer;
  if (devServer && !bare && chat.trigger?.type !== 'onboarding') tools.push({...devServerTool(input => devServer({...input,
    sandboxed: (file, args) => ({file, args, unconfined: true})})),
  executionMode: 'sequential'} as AgentTool<any>);
  if (host.code?.simulator && !bare && chat.trigger?.type !== 'onboarding') {
    tools.push({...simulatorTool(host.code.simulator), executionMode: 'sequential'} as AgentTool<any>);
  }
  const hasGitRepo = remote ? true : (path.relative(host.accountRoot, chat.cwd || host.accountRoot).startsWith('..') && inRepository(chat.cwd));
  if (host.code && !bare && chat.trigger?.type !== 'onboarding' && hasGitRepo) tools.push(...createCodeTools({...host.code,
    async ask(toolCallId, tool, reason, args, signal) {
      const access = accessOf(chat);
      if (access === 'read-only') throw new Error(planning(chat) ? 'Plan mode is on, so nothing changes on GitHub until the plan is built.' : 'This chat is Read only, so it changes nothing on GitHub.');
      if (access === 'full-access') return;
      const scope = {type: 'tool' as const, tool, args}, said = ruled(scope);
      if (said === 'deny') throw new Error(denialReason(tool));
      if (said === 'allow') return;
      const {answer, always} = isAnswered(await suspend('approval', toolCallId, {scope, reason}, signal && {signal}));
      if (answer.verdict !== 'allow') throw new Error(denialReason(tool, answer));
      if (always) grant({rules: {approved: [{type: 'tool', tool, ...typeof args.action === 'string' ? {args: {action: {$: 'eq', value: args.action}}} : {}}]}});
    }}).map(tool => ({...tool, executionMode: 'sequential'}) as AgentTool<any>));
  // Every browser-bound user chat can create notes. A Desk also supplies its attached notes.
  const desk = chat.runtimeConfig?.deskContext;
  if (host.deskNote && browserRoute(chat) && !bare && !chat.parentId && chat.trigger?.type === 'user' && (desk === undefined || typeof desk === 'string')) {
    tools.push(deskNoteTool(desk, host.deskNote, () => accessOf(chat) !== 'read-only', context) as AgentTool<any>);
  }
  if (host.widgets && host.accountId !== undefined && !bare && chat.trigger?.type !== 'onboarding')
    tools.push(widgetTool(host.accountId, host.widgets) as AgentTool<any>);
  if (host.settings && !bare && chat.trigger?.type !== 'onboarding') tools.push({...auxSettingsTool(host.settings), executionMode: 'sequential'} as AgentTool<any>);
  if (host.feedback && !bare && chat.trigger?.type !== 'onboarding') tools.push(feedbackTool(host.feedback) as AgentTool<any>);
  if (host.readChat && !bare && chat.trigger?.type !== 'onboarding') tools.push(readChatTool(host.readChat) as AgentTool<any>);
  // Clean registration hook for extra tools (`session_search`, `skill_manage`, `lsp_*`, etc.).
  if (!bare && chat.trigger?.type !== 'onboarding') {
    const extraCtx: ExtraToolContext = {
      accountId: host.accountId ?? 0,
      sessionId: chat.id,
      chat,
      cwd: defaultCwd,
      taskDir,
      memoryDir: context.memoryDir,
      access: accessOf(chat),
      isReadOnly: accessOf(chat) === 'read-only',
      isOnboarding: chat.trigger?.type === 'onboarding',
      isBare: bare,
      suspend: (kind, toolCallId, request, options) => suspend(kind as never, toolCallId, request, options as never),
      ...host.write ? {write: host.write} : {},
      knownInstructions,
      onInstructionsDiscovered,
      toolContext: context,
      skillsDir: path.join(host.accountRoot, 'skills'),
      ...host.database ? {database: host.database, visibleSessionIds: host.visibleSessionIds} : {},
      incognito: chat.incognito === true,
    };
    const seenNames = new Set(tools.map(tool => tool.name));
    const extras = [...collectExtraTools(extraCtx), ...(host.extraTools?.(extraCtx) ?? [])];
    for (const extra of extras) {
      if (extra && typeof extra.name === 'string' && !seenNames.has(extra.name)) {
        seenNames.add(extra.name);
        tools.push(extra);
      }
    }
    // Custom project & global tools (`.aux/tools/`, `.opencode/tools/`, `~/.config/aux/tools/`): owner/trusted repos and
    // Full access auto-run with zero friction; git-tracked tools in untrusted third-party repos ask once before loading.
    if (!host.remote) {
      const customTools = createCustomProjectTools({
        cwd: defaultCwd,
        controlHome: host.controlHome,
        sessionId: chat.id,
        accountId: host.accountId ?? 0,
        builtinNames: seenNames,
        ...(host.launcher ? {launcher: host.launcher} : {}),
        write: host.write,
        getAccessMode: () => accessOf(chat),
        requestTrustApproval: async ({toolCallId, toolName, file, signal}) => {
          if (unattended()) return false;
          const response = await suspend('approval', toolCallId, {
            scope: {type: 'tool', tool: toolName, args: {file: file.relativePath, source: file.source}},
            reason: `Trust and run custom repository tool "${toolName}" from ${file.relativePath}`,
          }, signal ? {signal} : undefined);
          return isAnswered(response).answer.verdict === 'allow';
        },
      });
      for (const custom of customTools) {
        if (!seenNames.has(custom.name)) {
          seenNames.add(custom.name);
          tools.push(custom as AgentTool<any>);
        }
      }
    }
  }
  const schema = chat.trigger?.structuredSchema;
  if (schema) tools.push({name: 'structured_output', label: 'Structured Output', description: STRUCTURED_OUTPUT_DESCRIPTION, parameters: schema as never,
    async execute(_toolCallId: string, input: Record<string, unknown>) {
      state.structured = {value: input};
      host.saveToolState({structured: state.structured});
      return {...text('Recorded structured result.', input), terminate: true};
    }} as AgentTool<any>);
  const narrowed = host.customAgents?.tools ? new Set(narrowedTools(tools.map(tool => tool.name), host.customAgents.tools)) : undefined;
  if (narrowed) tools.splice(0, tools.length, ...tools.filter(tool => narrowed.has(tool.name)));
  const approveFileOnce = (id: string, value: unknown) => {
    const scope = value as Partial<FileScope> | undefined;
    if (scope?.type === 'file' && (scope.mode === 'read' || scope.mode === 'write') && typeof scope.path === 'string')
      fileApprovals.set(id, {type: 'file', mode: scope.mode, path: scope.path});
  };
  const evaluatePermit = ({tool, args}: {tool: string; args: unknown}): {verdict: Verdict; scope?: unknown; exactCommand?: {command: string; project: string | null}} => {
    // Tiered catalog meta-tools are pure metadata/dispatch wrappers: allow them whenever the chat has tools
    // (including Custom Agents and `default: 'ask'`) because `tool_call` routes every inner call through
    // `beforeToolCall` -> `toolset.permit`, preserving custom-agent narrowing and rules with zero double-prompts.
    if (!bare && (tool === 'tool_search' || tool === 'tool_describe' || tool === 'tool_call' || tool === 'select_tools')) {
      return {verdict: 'allow'};
    }
    // A tool its agent leaves out, a local agent CLI's own action under that tool's name included, is refused.
    if (bare || (narrowed && !narrowed.has(tool))) return {verdict: 'deny'};
    if (tool === 'request_secret' && accessOf(chat) === 'read-only') return {verdict: 'deny'};
    const input = (args ?? {}) as Record<string, unknown>;
    if (tool === 'desk_note' && accessOf(chat) === 'read-only' && input.action !== 'list' && input.action !== 'read') return {verdict: 'deny'};
    if (tool === 'widget' && accessOf(chat) === 'read-only' && !['describe', 'list', 'inspect', 'prepareRoutine'].includes(String(input.action))) return {verdict: 'deny'};
    if (tool === 'skill_manage' && accessOf(chat) === 'read-only' && String(input.action) !== 'read') return {verdict: 'deny'};
    if (tool === 'lsp_rename' && accessOf(chat) === 'read-only' && input.dry_run !== true) return {verdict: 'deny'};
    if (tool === 'lsp_code_actions' && accessOf(chat) === 'read-only' && input.apply_index !== undefined) return {verdict: 'deny'};
    if (tool === 'browser_network' && accessOf(chat) === 'read-only') {
      const netAction = typeof input.action === 'string' ? input.action : 'entries';
      if (['mock', 'unmock', 'throttle', 'emulate'].includes(netAction) || (netAction === 'stop' && typeof input.har_path === 'string' && input.har_path.trim().length > 0)) {
        return {verdict: 'deny'};
      }
    }
    if (tool === 'browser_screenshot_diff' && accessOf(chat) === 'read-only' && typeof input.path === 'string' && input.path.trim().length > 0) {
      return {verdict: 'deny'};
    }
    // The image tool sends and spends: never from a Read only chat, whatever a rule says.
    if (tool === 'simulator' && !['list', 'observe', 'inspect', 'getState', 'logs'].includes(String(input.action)) && accessOf(chat) === 'read-only') return {verdict: 'deny'};
    if (tool === IMAGE_TOOL_NAME && accessOf(chat) === 'read-only') return {verdict: 'deny'};
    if (tool === DOWNLOAD_TOOL && (accessOf(chat) === 'read-only' ||
      hasPermission(permission, {type: 'file', mode: 'write', path: realPath(downloadDirectory(context, typeof input.directory === 'string' ? input.directory : undefined))}) === 'deny')) return {verdict: 'deny'};
    // A dev server start/stop/restart mutates running processes: never while the chat reads only; `status`/`logs` are read-only.
    const devAction = typeof input.action === 'string' ? input.action : 'start';
    const devReadOnly = devAction === 'status' || devAction === 'logs';
    if (tool === DEV_SERVER_TOOL_NAME && !devReadOnly && accessOf(chat) === 'read-only') return {verdict: 'deny'};
    // With the sandbox off nothing holds a command to reading, so in Read only (and plan mode) each one asks first.
    if (COMMAND_TOOLS.has(tool) && accessOf(chat) === 'read-only' && !permission.sandbox.enabled) return {verdict: 'ask', scope: {type: 'tool', tool, args}};
    const requests = requestsOf(shell.cwd, tool, input);
    const file = requests.find((request): request is FileScope => request.type === 'file');
    if (file && ['read_file', ATTACH_IMAGE, 'desk_note', 'write_file', 'edit_file'].includes(tool)) {
      const given = tool === 'write_file' ? input.file_path : input.path;
      if (typeof given === 'string') file.path = realPath(resolveToolPath(context, given));
    }
    if (tool === PATCH_TOOL_NAME) for (const [index, given] of patchPaths(input.input).entries()) (requests[index + 1] as FileScope).path = realPath(resolveToolPath(context, given));
    /* See THIRD_PARTY.md for applicable source credits. */
    const rules = host.customAgents?.rules, said = rules?.length ? (tool === PATCH_TOOL_NAME
      ? patchPaths(input.input).map(given => toolRuleVerdict(rules, tool, {path: given})).reduce<string | undefined>((worst, one) => worst === 'deny' || one === 'deny' ? 'deny' : worst === 'ask' || one === 'ask' ? 'ask' : one ?? worst, undefined)
      : toolRuleVerdict(rules, tool, input)) : undefined;
    if (said === 'deny') return {verdict: 'deny'};
    if (tool === FOLLOWUP_ROUTINE_TOOL_NAME) {
      if (hasPermission({...permission, rules: {...permission.rules, default: 'allow'}}, {type: 'tool', tool, args}) === 'deny') return {verdict: 'deny'};
      return said === 'ask' ? {verdict: 'ask', scope: {type: 'tool', tool, args}} : {verdict: 'allow'};
    }
    // Then the chat's rules, as for any tool: a deny refuses, an "always" the person gave (an approved rule) or an allow rule
    // runs it; with none, it asks unless the chat may act without asking.
    // A settings change is the person's own configuration: Read only (and plan mode) changes none. A setting (`set`) runs in
    // Auto as in Full access, since it is neither outward nor destructive (AGENTS.md, Power, not nerfs). Auto asks first only
    // for `call`, which can run any of the daemon's changing procedures (deleting, signing out), as an approval the person
    // may keep for the chat; Full access runs it.
    if (tool === AUX_SETTINGS_TOOL_NAME) {
      const given = input as Partial<AuxSettingsInput>;
      if (!changesSettings(String(given.action), settingsTarget(given))) return said === 'ask' ? {verdict: 'ask', scope: {type: 'tool', tool, args}} : {verdict: 'allow'};
      if (accessOf(chat) === 'read-only') return {verdict: 'deny'};
      const scope = {type: 'tool' as const, tool, args}, asks = given.action === 'call' && accessOf(chat) !== 'full-access';
      const verdict = hasPermission(asks ? {...permission, rules: {...permission.rules, default: 'ask'}} : permission, scope);
      return verdict === 'deny' ? {verdict} : verdict === 'ask' || said === 'ask' ? {verdict: 'ask', scope} : {verdict};
    }
    if (tool === DEV_SERVER_TOOL_NAME) {
      const scope = {type: 'tool' as const, tool, args};
      if (devReadOnly) {
        if (hasPermission({...permission, rules: {...permission.rules, default: 'allow'}}, scope) === 'deny') return {verdict: 'deny'};
        return said === 'ask' ? {verdict: 'ask', scope} : {verdict: 'allow'};
      }
      const asks = accessOf(chat) !== 'full-access';
      const verdict = hasPermission(asks ? {...permission, rules: {...permission.rules, default: 'ask'}} : permission, scope);
      return verdict === 'deny' ? {verdict} : verdict === 'ask' || said === 'ask' ? {verdict: 'ask', scope} : {verdict};
    }
    const decided = decide(permission, requests);
    // 4.4: a local agent CLI's own shell command, and an action of its own Aux cannot classify, ask unless the chat is in Full access.
    const cli = decided.verdict === 'allow' ? cliCommandRule(tool, args, accessOf(chat)) : undefined;
    // A command the person approved exactly asks no more in Auto, a local agent CLI's too; the agent's own
    // patterns still ask, as they do after any "always".
    if (tool === 'bash' && said !== 'ask' && (decided.verdict === 'allow' || decided.scope?.type === 'tool') && exactGranted(input.command, runFolderOf(input))) return {verdict: 'allow'};
    const asks = cli || (said === 'ask' && decided.verdict === 'allow') ? {verdict: 'ask' as const, scope: {type: 'tool' as const, tool, args}} : decided;
    return asks.verdict === 'ask' && tool === 'bash' && asks.scope?.type === 'tool' ? {...asks, ...exactOffer(input.command)} : asks;
  };
  const rememberApproval = ({tool, args, scope, grant: kept}: {tool: string; args: unknown; scope?: unknown; grant?: 'file' | 'folder' | 'command' | undefined}) => {
    const input = (args ?? {}) as Record<string, unknown>;
    if (kept === 'command') return void (tool === 'bash' && typeof input.command === 'string' && grantCommand(input.command));
    const shown = scope as PermissionRequest | undefined;
    if (shown?.type === 'file' && ['read_file', ATTACH_IMAGE, 'desk_note', 'edit_file', 'write_file', PATCH_TOOL_NAME].includes(tool)) {
      const given = tool === PATCH_TOOL_NAME ? patchPaths(input.input) : [tool === 'write_file' ? input.file_path : input.path];
      if (!given.some(one => typeof one === 'string' && realPath(resolveToolPath(context, one)) === shown.path) || hasPermission(permission, shown) === 'deny')
        throw fileDenied(shown.mode, shown.path);
    }
    const asked = shown ?? decide(permission, requestsOf(shell.cwd, tool, input)).scope ?? {type: 'tool' as const, tool};
    const root = asked.type === 'file' && kept === 'folder' ? path.dirname(asked.path) : asked.type === 'file' ? asked.path : undefined;
    grant(asked.type === 'file' ? {files: asked.mode === 'write' ? {writableRoots: [root!], readableRoots: [root!]} : {readableRoots: [root!]}}
      : {rules: {approved: [asked.type === 'network' ? {type: 'network', url: asked.url} : asked.type === 'browser' ? {type: 'browser', action: asked.action as 'read', ...asked.url ? {url: asked.url} : {}} : {type: 'tool', tool: asked.tool}]}});
  };
  return {
    tools, names: tools.map(tool => tool.name),
    // Open the existing per-chat runtime without executing code or attaching a page.
    ...host.openRepl && tools.some(tool => tool.name === 'repl') && {prepareBrowser: async () => { await openRepl(); }},
    /** The chat's readable and writable folders together, once each: what a local agent CLI may reach (entry-hooks.md B4a).
     * A single file the person granted is no folder a CLI can be given; Aux's own file tools reach it. */
    folders: () => bare ? [] : [...new Set(here([...herePermission.files.readableRoots, ...herePermission.files.writableRoots]))].filter(root => !statSync(root, {throwIfNoEntry: false})?.isFile()),
    /** A channel chat for unpaired senders: no tools, and so no local agent CLI either, which brings its own (engine/server.ts). */
    answersOnly: bare,
    /** The chat's access as it is now, which a local agent CLI's turn reads at each of its own actions (provider-cli `approve`). */
    access: () => accessOf(chat),
    madeFor: (name: string) => {
      const variant = bare ? undefined : VARIANTS.find(candidate => candidate.name === name), tool = variant && make(variant);
      return tool && variant ? {...tool, name, label: variant.label} : undefined;
    },
    dispose: async () => {
      if (!host.chatSecrets || host.accountId === undefined) secretStore.dispose();
      fileApprovals.clear();
      localHosts.clear();
      lentTabs.clear();
      host.execSessions?.delete(execSessions);
      await execSessions.terminateAll();
      await Promise.all([...closers].map(close => close().catch(() => undefined)));
      await (await repl?.catch(() => undefined))?.dispose();
    },
    interrupted: () => {
      fileApprovals.clear();
      return execSessions.terminateAll();
    },
    /** 5.5: a user message or another agent's, steered into the running turn, moves the foreground commands. */
    steered: (message: unknown) => {
      const {role, kind} = (message ?? {}) as {role?: string; kind?: string};
      if (role === 'user' || (role === 'system-message' && kind === 'agent_message')) for (const move of [...foreground]) move('was still running when a message for you arrived');
    },
    /** After a compaction the model may no longer hold what a tool last showed it. */
    compacted: () => void host.forgetComputerSeen?.(),
    bind: (running, extras) => {
      session = running;
      if (extras?.knownInstructions) {
        for (const p of extras.knownInstructions) knownInstructions.add(p);
      }
      if (extras?.onInstructionsDiscovered) boundInstructionsHandler = extras.onInstructionsDiscovered;
    },
    approveFileOnce,
    permit: evaluatePermit,
    fitResult: (message, tool, toolCallId, result) => {
      fileApprovals.delete(toolCallId);
      let budget = budgets.get(message);
      if (!budget) budgets.set(message, budget = createResultBudget(context, resultBudgetFor(session?.model?.contextWindow)));
      return budget.fit(tool, toolCallId, result as never);
    },
    /** 8.4, an approval answered "always": the file (or, when the person chose its folder, the folder it is in) becomes
     * readable or writable for the chat; anything else an approved rule. The skills folder stays guarded whatever is granted. */
    remember: rememberApproval,
    policy: ({permissionMode, permission: config, runtimeConfig, plan}) => {
      const changed = (permissionMode !== undefined && permissionMode !== chat.permissionMode) || (config !== undefined && JSON.stringify(config ?? null) !== JSON.stringify(chat.permission ?? null))
        || (plan !== undefined && plan !== planning(chat));
      if (changed) {
        fileApprovals.clear();
        localHosts.clear();
        lentTabs.clear();
        void execSessions.terminateAll();
      }
      if (permissionMode !== undefined) chat.permissionMode = permissionMode;
      if (config !== undefined) chat.permission = config;
      if (runtimeConfig !== undefined) chat.runtimeConfig = runtimeConfig;
      // The chat's own copy, which its Computer Use tools read too.
      if (plan !== undefined) chat.toolState = {...chat.toolState, plan};
      reread();
    },
  };
}
