import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isReadOnlyScope} from '../agent/approvals.ts';
import {subagentApprovalNotice, subagentDoneNotice, subagentQuestionNotice} from '../prompts/conversion.ts';
import {neutralise} from './agent-message.ts';
import {fitThinkingLevel} from '../../../shared/thinking-level.ts';
import {SUBAGENT_TEXT} from '../prompts/tool-results.ts';
import {accessOf, createPermissions, mergePermissionConfig, planning, type PermissionConfig} from './permissions.ts';
import type {AgentDefinition, ToolRule} from '../skills/definitions.ts';

/** Sub-agents running at once for one chat; another is refused until one finishes. */
export const MAX_ACTIVE_SUBAGENTS = 64;
/** How long a finished child's notice waits for others finishing with it, so they wake the parent once (12.6). */
const NOTICE_BATCH_MS = 1_000;
type Selection = {provider: string; modelId: string; thinkingLevel?: string; fastMode?: boolean};
export type SelectionSource = 'explicit' | 'category' | 'profile' | 'inherit';
/* See THIRD_PARTY.md for applicable source credits. */
export const SUBAGENT_PROFILES: Readonly<Record<string, {category?: string; readOnly?: boolean; hidden?: boolean; fork?: boolean}>> = {
  default: {}, custom: {hidden: true}, context_explorer: {category: 'fast'}, code_explorer: {category: 'fast', readOnly: true}, fork_self: {fork: true}, review: {readOnly: true},
};
export type ChildAgent = {name: string; prompt: string; source?: string; tools?: string[]; rules?: ToolRule[]};

interface Chat {
  id: string;
  title?: string;
  status?: string;
  parentId?: string | null;
  projectId?: string | null;
  cwd: string;
  incognito?: boolean;
  permissionMode?: string;
  permission?: PermissionConfig | null;
  model: Selection;
  harnessId?: string;
  browserBinding?: unknown;
  runtimeConfig?: (Record<string, unknown> & {workingDirs?: string[]}) | null;
  trigger?: {type?: string; toolCallId?: string; profile?: string; readOnly?: boolean; modelSelectionSource?: SelectionSource; workflowRunId?: string; structuredSchema?: Record<string, unknown>; agent?: ChildAgent} | null;
  toolState?: Record<string, unknown> | null;
  suspension?: Held | null;
}
/** What a child waits on: an approval (`request.scope`) or a question card (`request.questions`). */
type Held = {id?: string; kind?: string; toolCallId?: string; request?: {scope?: unknown; questions?: unknown[]; source?: {taskId?: string; requestId?: string}}; response?: unknown; error?: unknown};
type Message = {role: string; content?: unknown; stopReason?: string; [field: string]: unknown};
export interface SubagentDeps {
  store: {
    get(accountId: number, id: string): Chat | undefined;
    insert(accountId: number, options: Record<string, unknown>): Chat;
    update(accountId: number, id: string, fields: Record<string, unknown>): unknown;
    remove(accountId: number, id: string): unknown;
    listAllMessageRows(accountId: number, id: string): Promise<{id: string; msg: Message}[]>;
    getLatestTurn?(accountId: number, id: string): {finalAssistantMessage?: Message[] | null} | undefined;
    appendMessage(accountId: number, id: string, message: unknown): unknown;
  };
  /** The agent server's: start a turn with a message, resolved once it has begun; steer one in (or start a turn); a loaded
   * chat's session. */
  run(accountId: number, id: string, message: Message): Promise<void>;
  steerOrQueue(accountId: number, id: string, message: Message): Promise<void>;
  /** Stops a chat's run, as its Stop does (a chat with none is stopped in its record). */
  abort(accountId: number, id: string): Promise<void>;
  /** Moves a chat not yet run onto a new branch in its own worktree of its repository (the code namespace's New branch). */
  worktree(accountId: number, id: string): Promise<unknown>;
  loaded(accountId: number, id: string): Promise<{resolveSuspension(toolCallId: string, response: unknown, suspensionId?: string): void; rejectSuspension(toolCallId: string, error: string, suspensionId?: string): void} | undefined>;
  /** Resolves a selection exactly (an alias that redirects is not exact), with what the model supports. */
  resolve(accountId: number, selection: Selection): Promise<{thinkingLevels: readonly string[]; supportsFastMode?: boolean} | undefined>;
  category(accountId: number, name: string): Selection | undefined;
  allowed?(accountId: number, parent: Chat, selection: Selection): boolean;
  listModels(accountId: number, parent: Chat): Promise<{provider: string; id: string; name?: string; input?: string[]}[]>;
  /** The person's agents a chat may start as sub-agents (skills/definitions.ts `subagentChoices`). */
  agents(accountId: number, parent: Chat): AgentDefinition[];
  places: {controlHome: string; taskHome: string; accountRoot(accountId: number): string};
  /** Told of every chat change (the bus's `session:updated`); answers its unsubscribe. */
  onChatChange(listener: (accountId: number, id: string) => void): () => void;
  /** Tests shorten the wait for children finishing together (NOTICE_BATCH_MS). */
  noticeBatchMs?: number | undefined;
  /** Live child tool-activity relay into a running parent's stream (`tool_execution_update`, cliAgent shape). */
  isParentRunning?(accountId: number, parentId: string): boolean;
  emitParentEvent?(accountId: number, parentId: string, event: Record<string, unknown>): void;
  /** Where a notice that could not be delivered outside a caller's own call is recorded. */
  warn?(message: string, details: Record<string, unknown>): void;
}
export interface TaskResult {
  taskId: string;
  status: string;
  model: Selection;
  selectionSource: SelectionSource;
  result: string;
  error?: string;
  pendingApproval?: {requestId: string; toolCallId: string; scope: unknown};
  pendingQuestion?: {requestId: string; questions: unknown[]};
}

const ACTIVE = new Set(['running', 'suspended']);
const textOf = (message: Message | undefined) => Array.isArray(message?.content) ? (message.content as {type?: string; text?: string}[]).filter(part => part.type === 'text').map(part => part.text).join('') : typeof message?.content === 'string' ? message.content : '';

const requestIdOf = (held: Held) => (held.id ?? held.toolCallId)!;
/** A child's open request to its user: an approval or a question it waits on, unanswered. */
const openRequest = (chat: Chat | undefined) => chat?.status === 'suspended' && (chat.suspension?.kind === 'approval' || chat.suspension?.kind === 'ask-user-question')
  && chat.suspension.response === undefined && chat.suspension.error === undefined ? chat.suspension : undefined;
const openApproval = (chat: Chat | undefined) => { const held = openRequest(chat); return held?.kind === 'approval' ? held : undefined; };
/** A parent with Read only's access, which one that plans has too (8.5), makes no child act beyond it (12.2 step 6): it
 * resumes none that may do more, and lets one do nothing but read. */
const holdsBack = (parent: Chat | undefined) => !parent || accessOf(parent) === 'read-only';
const heldBack = (parent: Chat | undefined, taskId: string) => planning(parent ?? {})
  ? `Plan mode is on, and sub-agent ${taskId} can change things, so it is not resumed until the plan is built. Start a read-only sub-agent to look into it.`
  : `This chat is Read only now, and sub-agent ${taskId} can change things, so it is not resumed. Start a read-only sub-agent to look into it.`;
/** A child's questions as its parent agent reads them: the model's words, so look-alike markup is made inert (12.8). */
const askedOf = (held: Held) => ((held.request?.questions ?? []) as {header?: string; question?: string; options?: {label?: string; description?: string}[]; multiple?: boolean}[])
  .map(({header = '', question = '', options = [], multiple}) => ({header: neutralise(header), question: neutralise(question), ...multiple ? {multiple} : {},
    options: options.map(({label = '', description}) => ({label: neutralise(label), ...description ? {description: neutralise(description)} : {}}))}));
/** 12.5: what a parent is told when a child waits on an approval or a question (kind `subagent_approval` or
 * `subagent_question`, mode `wakeup`). A question's own words are its metadata, which the conversion gives the model as an
 * agent message after Aux's notice (engine/convert.ts). */
const requestNotice = (child: Chat, held: Held): Message => {
  const requestId = requestIdOf(held), named = {taskId: child.id, ...child.title ? {title: child.title} : {}, requestId}, asks = held.kind === 'ask-user-question';
  return {role: 'system-message', kind: asks ? 'subagent_question' : 'subagent_approval', timestamp: Date.now(), content: asks ? subagentQuestionNotice(named) : subagentApprovalNotice(named),
    metadata: {taskId: child.id, ...child.title ? {title: child.title} : {}, requestId, toolCallId: held.toolCallId, ...asks ? {questions: askedOf(held)} : {scope: held.request?.scope}, mode: 'wakeup'}};
};

export function createSubagents(deps: SubagentDeps) {
  const {store} = deps, permissions = createPermissions({controlHome: deps.places.controlHome, taskHome: deps.places.taskHome});
  const children = (accountId: number, parent: Chat) => Object.values(((parent.toolState?.subagent as {subagents?: Record<string, {sessionId: string}>} | undefined)?.subagents) ?? {})
    .map(entry => store.get(accountId, entry.sessionId)).filter((chat): chat is Chat => !!chat);

  /** The model a child runs on (12.2 step 2). */
  async function modelFor(accountId: number, parent: Chat, profile: string, input: {model?: Selection | undefined; modelCategory?: string | undefined}, agent?: AgentDefinition): Promise<{model: Selection; source: SelectionSource}> {
    // An agent's own model, when the call names none: its exact model while the account has it, else its category.
    const allowed = (selection: Selection) => deps.allowed?.(accountId, parent, selection) ?? true;
    const own = agent?.model;
    if (!input.model && !input.modelCategory && own && 'provider' in own && allowed(own) && await deps.resolve(accountId, own)) input = {model: own};
    if (!input.model && !input.modelCategory && own && 'category' in own) input = {modelCategory: own.category};
    if (input.model) {
      if (!allowed(input.model)) throw Error('Choose a provider allowed in this Project.');
      const found = await deps.resolve(accountId, input.model);
      if (!found) throw new Error(`Model not found: ${input.model.provider}/${input.model.modelId}`);
      return {model: {provider: input.model.provider, modelId: input.model.modelId, thinkingLevel: fitThinkingLevel(found.thinkingLevels, parent.model.thinkingLevel), fastMode: !!parent.model.fastMode && !!found.supportsFastMode}, source: 'explicit'};
    }
    const named = input.modelCategory && input.modelCategory !== 'inherit' ? input.modelCategory : undefined, category = named ?? SUBAGENT_PROFILES[profile]?.category;
    const chosen = category ? deps.category(accountId, category) : undefined;
    if (chosen && allowed(chosen)) return {model: chosen, source: named ? 'category' : 'profile'};
    return {model: parent.model, source: 'inherit'};
  }

  /** The child's result (12.4): the text of its last reply once it is idle, and the approval or question it waits on.
   * Uses `getLatestTurn()` to avoid loading the child's entire transcript when available. */
  async function resultOf(accountId: number, id: string): Promise<TaskResult> {
    const chat = store.get(accountId, id);
    if (!chat) throw new Error(`Unknown task_id: ${id}`);
    let last: Message | undefined;
    const latestTurn = !ACTIVE.has(chat.status ?? '') ? store.getLatestTurn?.(accountId, id) : undefined;
    if (latestTurn?.finalAssistantMessage?.length) {
      last = latestTurn.finalAssistantMessage.findLast(message => message.role === 'assistant');
    }
    if (!last && !ACTIVE.has(chat.status ?? '')) {
      const rows = await store.listAllMessageRows(accountId, id);
      last = rows.map(row => row.msg).findLast(message => message.role === 'assistant');
    }
    const pending = openRequest(chat);
    return {taskId: id, status: chat.status ?? 'idle', model: chat.model, selectionSource: chat.trigger?.modelSelectionSource ?? 'inherit',
      result: ACTIVE.has(chat.status ?? '') ? '' : textOf(last), ...last?.stopReason === 'error' && typeof last.errorMessage === 'string' ? {error: last.errorMessage} : {},
      ...pending?.kind === 'approval' ? {pendingApproval: {requestId: requestIdOf(pending), toolCallId: pending.toolCallId!, scope: pending.request?.scope}} : {},
      ...pending?.kind === 'ask-user-question' ? {pendingQuestion: {requestId: requestIdOf(pending), questions: askedOf(pending)}} : {}};
  }
  /** The parent's record of a child (12.2 step 9). `reported`: the parent has the result of the child's last run, from a
   * wait, a look or a stop, or was told it finished, so no notice is due. */
  type TrackedChild = {sessionId?: string; description?: string; profile?: string; group?: string; isRunning?: boolean; isBackground?: boolean; told?: string; reported?: boolean};
  const trackedMapOf = (parent: Chat | undefined) => (parent?.toolState?.subagent as {subagents?: Record<string, TrackedChild>} | undefined)?.subagents;
  const trackedOf = (parent: Chat | undefined, childId: string) => trackedMapOf(parent)?.[childId];
  /** Changes the parent's record of each named child it tracks. */
  const retrack = (accountId: number, parentId: string, ids: readonly string[], fields: Record<string, unknown>) => {
    const parent = store.get(accountId, parentId), tracked = (parent?.toolState?.subagent as {subagents?: Record<string, Record<string, unknown>>} | undefined)?.subagents;
    const known = ids.filter(id => tracked?.[id]);
    if (!parent || !known.length) return;
    store.update(accountId, parentId, {toolState: {...parent.toolState, subagent: {...parent.toolState?.subagent as object, subagents: {...tracked, ...Object.fromEntries(known.map(id => [id, {...tracked![id], ...fields}]))}}}});
  };
  /** Results the parent was given: those of children that have ended are reported. */
  const reported = (accountId: number, parentId: string, results: readonly TaskResult[]) => retrack(accountId, parentId, results.filter(result => !ACTIVE.has(result.status)).map(result => result.taskId), {reported: true});
  /** Live tool-step tracking for native subagents so Desktop & iOS render progress like CLI subagents. */
  type LiveWorkEntry = {name: string; arguments?: Record<string, unknown>};
  type LiveActivity = {startedAt: number; steps: number; latestAction: string; work: LiveWorkEntry[]; lastPersistAt: number};
  const liveActivity = new Map<string, LiveActivity>();
  const childKey = (accountId: number, childId: string) => `${accountId}:${childId}`;
  const summarizeAction = (toolName: string, args: unknown): string => {
    const obj = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
    const hint = obj?.path ?? obj?.file_path ?? obj?.command ?? obj?.cmd ?? obj?.query ?? obj?.url ?? obj?.pattern ?? obj?.action;
    if (typeof hint === 'string' && hint.trim()) {
      const compact = hint.replace(/\s+/g, ' ').trim();
      return `${toolName}: ${compact.length > 96 ? `${compact.slice(0, 93)}...` : compact}`;
    }
    return toolName;
  };
  const compactArgs = (args: unknown): Record<string, unknown> | undefined => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args as Record<string, unknown>).slice(0, 6)) {
      if (typeof v === 'string') out[k] = v.length > 160 ? `${v.slice(0, 157)}...` : v;
      else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    return Object.keys(out).length ? out : undefined;
  };
  const emitChildProgress = (accountId: number, child: Chat, activity: LiveActivity, endedAt?: number) => {
    const parentId = child.parentId, toolCallId = child.trigger?.toolCallId;
    if (!parentId || !toolCallId || !deps.emitParentEvent || !deps.isParentRunning?.(accountId, parentId)) return;
    const agentName = child.trigger?.agent?.name ?? child.trigger?.profile;
    deps.emitParentEvent(accountId, parentId, {
      type: 'tool_execution_update',
      toolCallId,
      toolName: 'subagent',
      args: {
        action: 'spawn',
        description: child.title ?? '',
        ...(child.trigger?.profile ? {subagent_profile: child.trigger.profile} : {}),
      },
      partialResult: {
        content: [],
        details: {
          taskId: child.id,
          cliAgent: {
            provider: child.model.provider,
            modelId: child.model.modelId,
            ...(agentName ? {agent: agentName} : {}),
            startedAt: activity.startedAt,
            ...(endedAt !== undefined ? {endedAt} : {}),
            steps: activity.steps,
            latestAction: activity.latestAction,
            work: activity.work,
          },
        },
      },
    });
  };
  /** The children each parent waits on now (`parent` key: account and chat), by how many waits name them: a child that
   * ends during a wait is reported by it, so it is owed no notice. */
  const awaited = new Map<string, Map<string, number>>();
  const parentKey = (accountId: number, parentId: string) => `${accountId}:${parentId}`;
  const isAwaited = (accountId: number, parentId: string, childId: string) => !!awaited.get(parentKey(accountId, parentId))?.get(childId);
  /** Children whose notices wait for others finishing with them, by parent. */
  const finishing = new Map<string, Set<string>>();
  /** In-flight explicit `group` notice flushes, preventing duplicate notices when siblings end concurrently. */
  const flushingGroups = new Set<string>();
  /** Marks a child's open request as told to its parent (12.5), by a notice it was given or a wait's result. */
  const tell = (accountId: number, parentId: string, childId: string, requestId: string) => retrack(accountId, parentId, [childId], {told: requestId});
  const own = (accountId: number, parentId: string, taskId: string) => {
    if (store.get(accountId, taskId)?.parentId !== parentId) throw new Error(`Invalid task_id: ${taskId}`);
  };
  /** 12.6: children of one parent finished; once the batch window has passed, the parent is told in one notice of those
   * whose results it still lacks (none waited on, none reported meanwhile), steered into its running turn or waking it.
   * Background children spawned with an explicit `group` coalesce until every member of that group has settled. */
  async function noticeOfEnd(accountId: number, parentId: string, childId: string) {
    const parentNow = store.get(accountId, parentId);
    const childGroup = trackedOf(parentNow, childId)?.group;
    if (childGroup) {
      const groupKey = `${accountId}:${parentId}:${childGroup}`;
      if (flushingGroups.has(groupKey)) return;
      const trackedAll = trackedMapOf(parentNow) ?? {};
      const peers = Object.entries(trackedAll).filter(([, entry]) => entry.group === childGroup && !entry.reported);
      const stillActive = peers.some(([id]) => ACTIVE.has(store.get(accountId, id)?.status ?? 'idle'));
      if (stillActive) return;
      // Entire group settled: lock synchronously and mark `reported: true` before awaiting to eliminate duplicate notices.
      const due = peers
        .map(([id]) => id)
        .filter(id => !isAwaited(accountId, parentId, id) && !ACTIVE.has(store.get(accountId, id)?.status ?? 'idle'));
      if (!parentNow || !due.length) return;
      flushingGroups.add(groupKey);
      retrack(accountId, parentId, due, {reported: true});
      try {
        const results = await Promise.all(due.map(id => resultOf(accountId, id)));
        const all = Object.keys(trackedAll);
        const tasks = results.map(({taskId, status, model, selectionSource, error}) => {
          const title = store.get(accountId, taskId)?.title;
          return {taskId, ...title ? {title} : {}, status, model, selectionSource, ...error ? {error} : {}};
        });
        await deps.steerOrQueue(accountId, parentId, {role: 'system-message', kind: 'subagent_done', timestamp: Date.now(), content: subagentDoneNotice(tasks),
          metadata: {group: childGroup, tasks, doneCount: all.filter(id => !ACTIVE.has(store.get(accountId, id)?.status ?? 'idle')).length, allCount: all.length}});
      } catch (error) {
        retrack(accountId, parentId, due, {reported: false});
        throw error;
      } finally {
        flushingGroups.delete(groupKey);
      }
      return;
    }

    const key = parentKey(accountId, parentId), batch = finishing.get(key);
    if (batch) return void batch.add(childId);
    const ids = new Set([childId]);
    finishing.set(key, ids);
    await delay(deps.noticeBatchMs ?? NOTICE_BATCH_MS, undefined, {ref: false});
    finishing.delete(key);
    const parent = store.get(accountId, parentId);
    const due = [...ids].filter(id => !trackedOf(parent, id)?.reported && !isAwaited(accountId, parentId, id) && !ACTIVE.has(store.get(accountId, id)?.status ?? 'idle'));
    if (!parent || !due.length) return;
    // Mark `reported: true` synchronously before awaiting I/O so concurrent waits/ends cannot double-deliver notices.
    retrack(accountId, parentId, due, {reported: true});
    try {
      const results = await Promise.all(due.map(id => resultOf(accountId, id)));
      const latestParent = store.get(accountId, parentId) ?? parent;
      const all = Object.keys((latestParent.toolState?.subagent as {subagents?: Record<string, unknown>} | undefined)?.subagents ?? {});
      const tasks = results.map(({taskId, status, model, selectionSource, error}) => {
        const title = store.get(accountId, taskId)?.title;
        return {taskId, ...title ? {title} : {}, status, model, selectionSource, ...error ? {error} : {}};
      });
      await deps.steerOrQueue(accountId, parentId, {role: 'system-message', kind: 'subagent_done', timestamp: Date.now(), content: subagentDoneNotice(tasks),
        metadata: {tasks, doneCount: all.filter(id => !ACTIVE.has(store.get(accountId, id)?.status ?? 'idle')).length, allCount: all.length}});
    } catch (error) {
      retrack(accountId, parentId, due, {reported: false});
      throw error;
    }
  }

  /** Resolves when every child has finished, or one waits on an approval or a question; `stop` ends it early (an agent message arrived). */
  const waitFor = (accountId: number, ids: string[], signal?: AbortSignal) => until(accountId, ids,
    () => ids.every(id => !ACTIVE.has(store.get(accountId, id)?.status ?? 'idle')) || ids.some(id => store.get(accountId, id)?.status === 'suspended'), signal);
  /** Resolves once `settled` holds, looked at again whenever one of the chats changes. */
  function until(accountId: number, ids: string[], settled: () => boolean, signal?: AbortSignal): Promise<void> {
    if (settled()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        off();
        signal?.removeEventListener('abort', aborted);
      };
      const off = deps.onChatChange((account, id) => {
        if (account === accountId && ids.includes(id) && settled()) {
          done();
          resolve();
        }
      });
      const aborted = () => {
        done();
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', aborted, {once: true});
    });
  }

  return {
    resultOf,
    /** 12.2: the child is made and its first turn started; answers its task with the model it runs on. */
    async spawn(accountId: number, parentId: string, toolCallId: string, input: {description: string; prompt: string; profile?: string | undefined; model?: Selection | undefined; modelCategory?: string | undefined; background?: boolean;
      /** Explicit coalescing group name: background children in the same group deliver one combined completion notice. */
      group?: string | undefined;
      agent?: string | undefined;
      childAgent?: ChildAgent | undefined;
      /** With `workflowRunId`: the child is made but not started, so its caller can record it before its first turn. */
      defer?: boolean | undefined;
      /** Its own new branch and worktree of the parent's repository, so its changes stay apart from the parent's. */
      worktree?: boolean;
      /** The folder it works in, made for it (a swarm worker's own copy, swarm/workspaces.ts): its access is that folder's. */
      cwd?: string | undefined;
      /** A workflow's agent call (12.7): its run counts its own children, so it is neither tracked nor reported here. */
      workflowRunId?: string;
      /** Reserved in the durable checkpoint before the daemon starts this child. */
      workflowTaskId?: string;
      /** A workflow agent call's `schema` (12.7): the child answers through `structured_output` with these parameters. */
      structuredSchema?: Record<string, unknown> | undefined}) {
      const parent = store.get(accountId, parentId);
      if (!parent) throw new Error('The parent chat is gone.');
      const profile = input.profile ?? 'default', known = SUBAGENT_PROFILES[profile];
      if (!known) throw new Error(`Unknown subagent_profile: ${profile}. Available profiles: ${Object.keys(SUBAGENT_PROFILES).join(', ')}`);
      if (input.agent && input.profile && input.profile !== 'default') throw new Error('Give agent or subagent_profile, not both.');
      if (input.childAgent && input.agent) throw new Error('Give agent or childAgent, not both.');
      const choices = input.agent ? deps.agents(accountId, parent) : [], agent = input.agent ? choices.find(each => each.name === input.agent) : undefined;
      if (input.agent && !agent) throw new Error(`Unknown agent: ${input.agent}. ${choices.length ? `Available agents: ${choices.map(each => each.name).join(', ')}` : 'The user has no agents for this chat.'}`);
      if (!input.workflowRunId && children(accountId, parent).filter(child => ACTIVE.has(child.status ?? '')).length >= MAX_ACTIVE_SUBAGENTS)
        throw new Error(`At most ${MAX_ACTIVE_SUBAGENTS} subagents can be active at once. Wait for one to finish (subagent_wait) before starting another.`);
      const {model, source} = await modelFor(accountId, parent, profile, input, agent);
      // A parent that plans (8.5) has Read only's access, and so has every child it starts.
      const readOnly = !!known.readOnly || accessOf(parent) === 'read-only', mode = readOnly ? 'read-only' : accessOf(parent);
      if (input.worktree && readOnly) throw new Error('A read-only sub-agent changes no files, so it gets no worktree.');
      const accountRoot = deps.places.accountRoot(accountId), parentDir = path.join(accountRoot, 'sessions', parent.id);
      const childCwd = input.cwd ?? (!parent.cwd || path.resolve(parent.cwd) === path.resolve(accountRoot) ? parentDir : parent.cwd);
      // The parent's own agent stays with the parent: a child is itself, or the agent it was started as.
      const {agent: _parentAgent, ...runtimeConfig} = parent.runtimeConfig ?? {};
      const chat = store.insert(accountId, {...input.workflowRunId && input.workflowTaskId ? {id: input.workflowTaskId} : {}, parentId, title: input.description, cwd: childCwd, model, permissionMode: mode, incognito: !!parent.incognito,
        harnessId: parent.harnessId === 'coder' ? 'coder' : 'v1', ...parent.browserBinding ? {browserBinding: parent.browserBinding} : {}, runtimeConfig,
        trigger: {type: 'subagent', toolCallId, label: input.description, profile, readOnly, modelSelectionSource: source, ...input.workflowRunId ? {workflowRunId: input.workflowRunId} : {},
          ...input.structuredSchema ? {structuredSchema: input.structuredSchema} : {}, ...agent ? {agent: {name: agent.name, prompt: agent.prompt, ...agent.source ? {source: agent.source} : {}, ...agent.tools ? {tools: agent.tools} : {}, ...agent.rules ? {rules: agent.rules} : {}}}
            : input.childAgent ? {agent: input.childAgent} : {}}});
      // 12.2 step 6: the coding harness's child takes its parent's permission with its own folder; any other its own, with the
      // parent's task folder readable and writable. Never wider than the parent's.
      const ownDir = path.join(accountRoot, 'sessions', chat.id);
      const permission = parent.harnessId === 'coder' && parent.permission ? mergePermissionConfig(parent.permission, {files: {readableRoots: [ownDir], writableRoots: readOnly ? [] : [ownDir]}})
        : mergePermissionConfig(permissions.permissionForMode(mode, childCwd, ownDir, accountId, runtimeConfig.workingDirs), {
          rules: {approved: readOnly ? [] : parent.permission?.rules?.approved ?? []},
          files: {readableRoots: [parentDir, ...parent.permission?.files?.readableRoots ?? []], writableRoots: readOnly ? [] : [parentDir, ...parent.permission?.files?.writableRoots ?? []]}});
      store.update(accountId, chat.id, {permission});
      // A worktree it can't have leaves no child behind. Moving there gives it that folder's permission, as a chat started there.
      if (input.worktree) await deps.worktree(accountId, chat.id).catch(error => {
        store.remove(accountId, chat.id);
        throw error;
      });
      if (input.workflowRunId) {
        if (input.defer) return {taskId: chat.id, status: 'idle', model, selectionSource: source};
        await deps.run(accountId, chat.id, {role: 'user', content: [{type: 'text', text: input.prompt}], timestamp: Date.now()});
        return {taskId: chat.id, status: 'running', model, selectionSource: source};
      }
      // Re-read the latest parent row right before writing toolState so concurrent spawns/updates are never lost.
      const latestParent = store.get(accountId, parentId) ?? parent;
      const tracking = {...(latestParent.toolState?.subagent as {subagents?: Record<string, unknown>} | undefined)?.subagents};
      const group = input.group?.trim() || undefined;
      const startedAt = Date.now();
      tracking[chat.id] = {sessionId: chat.id, description: input.description, profile, ...agent ? {agent: agent.name} : {}, ...group ? {group} : {}, isRunning: true, isBackground: !!input.background, unawaited: !!input.background, model, selectionSource: source, startedAt};
      store.update(accountId, parentId, {toolState: {...latestParent.toolState, subagent: {...latestParent.toolState?.subagent as object, subagents: tracking}}});
      liveActivity.set(childKey(accountId, chat.id), {startedAt, steps: 0, latestAction: '', work: [], lastPersistAt: 0});
      await deps.run(accountId, chat.id, {role: 'user', content: [{type: 'text', text: input.prompt}], timestamp: Date.now()});
      return {taskId: chat.id, status: 'running', model, selectionSource: source};
    },
    /** 12.6: the named children's results once all are done or one needs an approval or an answer; a request a result
     * carries is the parent's to answer, so it is not told of it again (12.5). */
    async wait(accountId: number, parentId: string, ids: string[], signal?: AbortSignal) {
      for (const id of ids) own(accountId, parentId, id);
      const key = parentKey(accountId, parentId), counts = awaited.get(key) ?? new Map<string, number>();
      awaited.set(key, counts);
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
      try {
        await waitFor(accountId, ids, signal);
        const results = await Promise.all(ids.map(id => resultOf(accountId, id)));
        reported(accountId, parentId, results);
        for (const {taskId, pendingApproval, pendingQuestion} of results) {
          const requestId = (pendingApproval ?? pendingQuestion)?.requestId;
          if (requestId) tell(accountId, parentId, taskId, requestId);
        }
        return results;
      } finally {
        for (const id of ids) counts.get(id) === 1 ? counts.delete(id) : counts.set(id, counts.get(id)! - 1);
        if (!counts.size) awaited.delete(key);
        // A wait that ended without its results (stopped) leaves a child that finished meanwhile owed its notice.
        const parent = store.get(accountId, parentId);
        for (const id of ids) if (!isAwaited(accountId, parentId, id) && !trackedOf(parent, id)?.reported && !ACTIVE.has(store.get(accountId, id)?.status ?? 'idle')) void noticeOfEnd(accountId, parentId, id).catch(error => deps.warn?.('[Subagents] The parent could not be told', {error}));
      }
    },
    /** A child as it is now, without waiting: its result once idle. */
    async status(accountId: number, parentId: string, taskId: string) {
      own(accountId, parentId, taskId);
      const result = await resultOf(accountId, taskId);
      reported(accountId, parentId, [result]);
      return result;
    },
    /** Stops a child's run; what it said so far stays in its chat, and its parent is told it ended (12.6). */
    async cancel(accountId: number, parentId: string, taskId: string) {
      own(accountId, parentId, taskId);
      if (ACTIVE.has(store.get(accountId, taskId)?.status ?? '')) await deps.abort(accountId, taskId);
      const result = await resultOf(accountId, taskId);
      reported(accountId, parentId, [result]);
      return result;
    },
    /** A workflow's child once it has finished or waits on an approval (12.7). */
    async settle(accountId: number, id: string, signal?: AbortSignal) {
      await waitFor(accountId, [id], signal);
      return resultOf(accountId, id);
    },
    /** 12.4 `resume`: a follow-up to an idle child. */
    async resume(accountId: number, parentId: string, taskId: string, prompt: string) {
      const child = store.get(accountId, taskId);
      if (!child || child.parentId !== parentId) throw new Error(`Invalid task_id: ${taskId}`);
      if (child.status === 'running') throw new Error(`Subagent ${taskId} is still running. Use subagent_wait for its result.`);
      if (child.status === 'suspended') throw new Error(child.suspension?.kind === 'ask-user-question' ? `Subagent ${taskId} is waiting for an answer to its question. Use answer or request_answer.`
        : `Subagent ${taskId} is waiting for an approval. Use request_approval.`);
      const parent = store.get(accountId, parentId);
      if (holdsBack(parent) && accessOf(child) !== 'read-only') throw new Error(heldBack(parent, taskId));
      retrack(accountId, parentId, [taskId], {isRunning: true, reported: false});
      await deps.run(accountId, taskId, {role: 'user', content: [{type: 'text', text: prompt}], timestamp: Date.now()});
      return {taskId, status: 'running', model: child.model, selectionSource: child.trigger?.modelSelectionSource ?? 'inherit'};
    },
    /** The approval a child waits on, for the parent's card (12.5). */
    pendingApproval(accountId: number, parentId: string, taskId: string, requestId: string) {
      const child = store.get(accountId, taskId), held = child?.suspension;
      if (!child || child.parentId !== parentId || child.status !== 'suspended' || held?.kind !== 'approval' || (held.id ?? held.toolCallId) !== requestId)
        throw new Error('No matching active suspension for this subagent approval');
      return {scope: held.request?.scope, toolCallId: held.toolCallId!, id: held.id, title: child.title};
    },
    /** The question a child waits on, for the parent to answer or put to the person (12.5). */
    pendingQuestion(accountId: number, parentId: string, taskId: string, requestId: string) {
      const child = store.get(accountId, taskId), held = openRequest(child);
      if (!child || child.parentId !== parentId || held?.kind !== 'ask-user-question' || requestIdOf(held) !== requestId) throw new Error('No matching open question from this subagent');
      return {questions: (held.request?.questions ?? []) as {header?: string}[], toolCallId: held.toolCallId!, id: held.id, title: child.title};
    },
    /** Resolves once the child no longer waits on `requestId`: it was answered, here or in the child's own chat, or it stopped. */
    async settled(accountId: number, taskId: string, requestId: string, signal?: AbortSignal) {
      await until(accountId, [taskId], () => { const open = openRequest(store.get(accountId, taskId)); return !open || requestIdOf(open) !== requestId; }, signal);
    },
    /** 12.5 for a workflow's child (12.7): the person's verdict on the child's own request, asked through the chat that
     * runs the workflow, goes down to the child; resolves once the child no longer waits on it. `ask` raises that chat's
     * card from its `workflow` call; a background run has none, so its chat is told as of any background child and asks
     * with `request_approval`. A chat that is gone or stopped refuses, and so does one that is Read only now for anything
     * but a read: a child's access is never wider than its parent's (12.2 step 6). */
    async relayApproval(accountId: number, parentId: string, taskId: string, requestId: string,
      {ask, signal}: {ask?: ((request: {scope: unknown; source: {taskId: string; requestId: string}}, signal: AbortSignal) => Promise<unknown>) | undefined; signal: AbortSignal}) {
      const child = store.get(accountId, taskId), held = openApproval(child);
      if (!child || child.parentId !== parentId || !held?.toolCallId || (held.id ?? held.toolCallId) !== requestId) return;
      // A child that has ended meanwhile takes no answer.
      const answer = (verdict: 'allow' | 'deny') => this.forwardVerdict(accountId, taskId, held.toolCallId!, held.id, verdict).catch(() => {});
      const parent = store.get(accountId, parentId), scope = held.request?.scope;
      if (holdsBack(parent) && !isReadOnlyScope(scope as never)) return answer('deny');
      if (ask) {
        const given = await ask({scope, source: {taskId, requestId}}, signal).catch(() => undefined) as {verdict?: string} | undefined;
        return answer(given?.verdict === 'allow' ? 'allow' : 'deny');
      }
      await deps.steerOrQueue(accountId, parentId, requestNotice(child, held));
      await this.settled(accountId, taskId, requestId, signal);
    },
    /** The person's verdict, sent down to the child; never "always" (9.5). */
    async forwardVerdict(accountId: number, taskId: string, toolCallId: string, suspensionId: string | undefined, verdict: string) {
      const child = store.get(accountId, taskId), parent = child?.parentId ? store.get(accountId, child.parentId) : undefined;
      const read = isReadOnlyScope(openApproval(child)?.request?.scope as never);
      (await deps.loaded(accountId, taskId))?.resolveSuspension(toolCallId, {verdict: verdict === 'allow' && holdsBack(parent) && !read ? 'deny' : verdict}, suspensionId);
    },
    /** The answers to a child's question, sent down to it with who gave them: the person, or its parent agent. */
    async forwardAnswers(accountId: number, taskId: string, toolCallId: string, suspensionId: string | undefined, answers: {header: string; answer: string}[], from: 'user' | 'parent') {
      (await deps.loaded(accountId, taskId))?.resolveSuspension(toolCallId, {answers, ...from === 'parent' ? {from} : {}}, suspensionId);
    },
    /** Models a child may use, the parent's provider first (12.4 `list_models`; the answer's shape as recorded, 12.9). */
    async listModels(accountId: number, parent: Chat, query = '', limit = 20) {
      const wanted = query.trim().toLowerCase(), cap = Math.min(Math.max(limit, 1), 200);
      const matches = (await deps.listModels(accountId, parent)).filter(model => !wanted || `${model.provider}/${model.id} ${model.name ?? ''}`.toLowerCase().includes(wanted))
        .sort((a, b) => Number(b.provider === parent.model.provider) - Number(a.provider === parent.model.provider));
      return {models: matches.slice(0, cap).map(model => ({provider: model.provider, modelId: model.id, name: model.name ?? model.id, supportsVision: (model.input ?? []).includes('image')})),
        totalMatches: matches.length, hasMore: matches.length > cap};
    },
    async requestRaised(accountId: number, childId: string, suspension: Held, again = false) {
      const child = store.get(accountId, childId), parentId = child?.parentId;
      if (!child || !parentId || child.trigger?.type !== 'subagent' || child.trigger.workflowRunId || !suspension.toolCallId || (suspension.kind !== 'approval' && suspension.kind !== 'ask-user-question')) return;
      const parent = store.get(accountId, parentId), tracked = trackedOf(parent, childId), requestId = requestIdOf(suspension);
      if (!parent || (!again && (!tracked?.isBackground || tracked.told === requestId))) return;
      const card = parent.suspension, source = card?.request?.source;
      if (again && card?.toolCallId && card.response === undefined && card.error === undefined && source?.taskId === childId && source.requestId === requestId) {
        const rows = await store.listAllMessageRows(accountId, parentId);
        if (rows.some(({msg}) => msg.role === 'assistant' && Array.isArray(msg.content) && (msg.content as {type?: string; id?: string}[]).some(part => part.type === 'toolCall' && part.id === card.toolCallId))) return;
        (await deps.loaded(accountId, parentId))?.rejectSuspension(card.toolCallId, SUBAGENT_TEXT.cardRestarted, card.id);
      }
      await deps.steerOrQueue(accountId, parentId, requestNotice(child, suspension));
      tell(accountId, parentId, childId, requestId);
    },
    /** A child's run started, however it was started (resumed, messaged, woken for its own background work or written to
     * in its own chat): the parent no longer has that run's result, so its end is owed a notice again. */
    childStarted(accountId: number, childId: string) {
      const child = store.get(accountId, childId), parentId = child?.parentId;
      if (!child || !parentId || child.trigger?.type !== 'subagent' || child.trigger.workflowRunId) return;
      if (trackedOf(store.get(accountId, parentId), childId)) retrack(accountId, parentId, [childId], {isRunning: true, reported: false});
    },
    /** Relays a native subagent's live tool execution activity to its running parent (`tool_execution_update`, cliAgent shape)
     * and atomically updates `parent.toolState.subagent.subagents[childId]` (throttled ~500ms + on end). */
    childEvent(accountId: number, childId: string, event: {type?: string; toolName?: string; args?: unknown; isError?: boolean}) {
      if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end' && event.type !== 'agent_end') return;
      const child = store.get(accountId, childId), parentId = child?.parentId;
      if (!child || !parentId || child.trigger?.type !== 'subagent' || child.trigger.workflowRunId) return;
      const key = childKey(accountId, childId);
      const now = Date.now();
      let activity = liveActivity.get(key);
      if (!activity) {
        if (event.type === 'agent_end') return;
        activity = {startedAt: now, steps: 0, latestAction: '', work: [], lastPersistAt: 0};
        liveActivity.set(key, activity);
      }
      if (event.type === 'tool_execution_start' && typeof event.toolName === 'string' && event.toolName) {
        activity.steps += 1;
        activity.latestAction = summarizeAction(event.toolName, event.args);
        const args = compactArgs(event.args);
        activity.work = [...activity.work, {name: event.toolName, ...(args ? {arguments: args} : {})}].slice(-20);
        emitChildProgress(accountId, child, activity);
        if (now - activity.lastPersistAt >= 500) {
          activity.lastPersistAt = now;
          retrack(accountId, parentId, [childId], {latestAction: activity.latestAction, steps: activity.steps, work: activity.work});
        }
        return;
      }
      if (event.type === 'tool_execution_end') {
        emitChildProgress(accountId, child, activity);
        if (now - activity.lastPersistAt >= 500) {
          activity.lastPersistAt = now;
          retrack(accountId, parentId, [childId], {latestAction: activity.latestAction, steps: activity.steps, work: activity.work});
        }
        return;
      }
      // agent_end
      emitChildProgress(accountId, child, activity, now);
      retrack(accountId, parentId, [childId], {latestAction: activity.latestAction, steps: activity.steps, work: activity.work});
      liveActivity.delete(key);
    },
    /** 12.6: a child's run ended: its parent's tracking is updated, and the parent is told unless a wait of its own gets
     * the result or already did. */
    async childEnded(accountId: number, childId: string) {
      const child = store.get(accountId, childId), parentId = child?.parentId;
      if (!child || !parentId || child.trigger?.type !== 'subagent' || child.trigger.workflowRunId || ACTIVE.has(child.status ?? '')) return;
      retrack(accountId, parentId, [childId], {isRunning: false});
      if (trackedOf(store.get(accountId, parentId), childId)?.reported || isAwaited(accountId, parentId, childId)) return;
      await noticeOfEnd(accountId, parentId, childId);
    },
  };
}
export type Subagents = ReturnType<typeof createSubagents>;
