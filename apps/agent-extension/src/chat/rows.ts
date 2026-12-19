import {DISK_FULL, isFullDiskError} from './disk-error.ts';
import {attachmentImages, attachmentResults, attachmentStep, isAttachmentTool, type AttachedImage} from './attached-images.ts';
import {sourceIndex, sourcesOf, type Source} from './citations.ts';
import {uniqueWidgets, widgetResults, type WidgetResult} from './widgets/results.ts';
import {isFollowupSuggestionStep} from './followup/followup-step.ts';
import {isAbortText, isInterruptionRecord, isPersonsSteer, messageKey, SHOWN_SYSTEM_KINDS, shownText, textOf, type AssistantMessage, type Attachment, type BranchMessage, type CliAgentActivity, type LiveCliAgent, type GoalCheckMessage, type Message, type MoaAttribution, type ModelHandoffMessage, type SteeringMessage, type SystemMessage, type ToolResultMessage, type VerifyEvidenceMessage} from './messages.ts';

export type ToolStep = {
  kind: 'tool';
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  state: 'running' | 'waiting' | 'error' | 'done';
  result: ToolResultMessage | undefined;
  cliAgent?: CliAgentActivity | undefined;
  /** The `bash_interact` calls made in the shell session this `bash` step started (3.7). */
  interactions: ToolStep[];
};
export type Step = {kind: 'thinking'; id: string; text: string} | ToolStep;

export type RunItem =
  | {kind: 'content'; key: string; text: string}
  | {kind: 'steps'; key: string; status: 'streaming' | 'done' | 'stopped'; steps: Step[]}
  /** A question put to the person (`ask_user_question`), drawn in the conversation with their answer once given: never
   * folded among the steps, so the reply after it reads as the reply to that answer. */
  | {kind: 'question'; key: string; step: ToolStep}
  /** The run's error as its last message gives it, for its kind (9.5b): the text (a full disk's taking precedence), the stop reason, the provider, the diagnostics and a local agent CLI's failure class. */
  | {kind: 'error'; key: string; message: string; stopReason: string; provider: string | undefined; diagnostics: unknown; failure: unknown};

export type McpAppStep = ToolStep & {result: ToolResultMessage & {details: {mcpApp: {title: string; server: string}}}};

export function isMcpApp(step: Step): step is McpAppStep {
  if (step.kind !== 'tool') return false;
  const app = (step.result?.details as {mcpApp?: {title?: unknown; server?: unknown}} | undefined)?.mcpApp;
  return typeof app?.title === 'string' && typeof app.server === 'string';
}

export type Row =
  | {type: 'user-message'; key: string; text: string; attachments: Attachment[]; timestamp: number; steering: 'pending' | 'consumed' | undefined}
  | {type: 'assistant-activity'; key: string; runId: string; items: RunItem[]; toolApps?: McpAppStep[]; widgets?: WidgetResult[]; followupSuggestions?: ToolStep[]; moa?: MoaAttribution; isStreaming: boolean; sources: Record<string, Source>; timestamp: number; completedAt?: number; startedAt?: number; opensTurn?: true}
  | {type: 'system-message'; key: string; message: SystemMessage}
  | {type: 'compacting'; key: string; status: 'running' | 'done' | 'failed'; summary: string | undefined}
  | {type: 'session-branch'; key: string; message: BranchMessage}
  /** Where a continued chat came from: the other tool and when the session began there. */
  | {type: 'session-origin'; key: string; tool: string; created?: number; mode: 'same' | 'copy'}
  | {type: 'model-handoff'; key: string; from: ModelHandoffMessage['from']; to: ModelHandoffMessage['to']; mode: 'model-switch' | 'context-handoff'; recoveredFromError?: boolean; pending?: boolean; timestamp: number}
  | {type: 'goal'; key: string; event: 'set' | 'resume'; objective: string | undefined; timestamp: number}
  | {type: 'goal'; key: string; event: 'check'; message: GoalCheckMessage}
  | {type: 'verify-evidence'; key: string; message: VerifyEvidenceMessage}
  /** `retryAt` (ms) when the retry says when its next attempt is: a local agent CLI's does. */
  | {type: 'retrying'; key: string; attempt: number; maxAttempts: number | undefined; retryAt: number | undefined; errorMessage: string}
  | {type: 'reconnecting'; key: string; lastError: string | undefined}
  | {type: 'error'; key: string; message: string};

export type RowOptions = {
  /** The assistant message still arriving, which is not among the messages yet. */
  live?: AssistantMessage | undefined;
  isStreaming: boolean;
  /** Whether these messages end the chat: only the chat's latest run may stream or show its error (3.4). */
  isLatest: boolean;
  cliAgents?: Readonly<Record<string, LiveCliAgent>> | undefined;
  /** The tool call the chat is suspended on, waiting for the user. */
  waitingToolCallId?: string | undefined;
  /** A side chat draws only what came after it was opened. */
  startFrom?: number | undefined;
};

/** Tool calls that are never steps: `status` is nothing to draw (3.1a), the other two are hidden (10). */
const HIDDEN_TOOLS: readonly string[] = ['status', 'get_time', 'subagent_wait'];

/** Some of a message's blocks: a steering message that landed mid-message splits it. */
type Part = {message: AssistantMessage; isLive: boolean; from: number; to: number};
type OpenRun = {id: string; contents: number; parts: Part[]; steeredBy: string | undefined; startedAt: number | undefined; opensTurn: boolean};
type Next = 'nothing' | 'a user message' | 'an interrupting steer';

/** Resolves the underlying tool name for direct calls, MCP-prefixed calls, and deferred CLI `tool_call`/`use_tool` wrappers. */
export function resolvedToolName(name: string, args: Record<string, unknown>): string {
  if (name === 'tool_call' && typeof args.name === 'string') return args.name;
  if (name === 'use_tool' && typeof args.tool_name === 'string') return args.tool_name;
  return name.startsWith('mcp__') ? name.split('__').at(-1) ?? name : name;
}

/** True when a completed `swarm_wait`/`swarm_park` call actually parked the member and ended its turn. */
export function isParkedSwarmWait(name: string, args: Record<string, unknown>, result: ToolResultMessage | undefined): boolean {
  if (!result || result.isError) return false;
  const tool = resolvedToolName(name, args);
  if (tool !== 'swarm_wait' && tool !== 'swarm_park') return false;
  return result.details?.parked === true || /^Parked after #\d+/.test(textOf(result.content).trim());
}

/** A message's blocks in reading order. Thinking a provider sends after its text, with no tool call after it, is read
 * before that text: it is what led to the answer, so it stays in the fold above it instead of trailing it. Thinking
 * that leads to a tool call keeps its place before the call. */
function readingOrder(content: AssistantMessage['content'], from = 0, to = content.length): number[] {
  const order: number[] = [];
  const lastCall = from + content.slice(from, to).findLastIndex(block => block.type === 'toolCall');
  let textAt = -1;
  for (let index = from; index < to; index++) {
    const {type} = content[index]!;
    if (type === 'thinking' && textAt >= 0 && index > lastCall) order.splice(textAt++, 0, index);
    else {
      if (type !== 'text') textAt = -1;
      else if (textAt < 0) textAt = order.length;
      order.push(index);
    }
  }
  return order;
}

export function buildRows(messages: readonly Message[], options: RowOptions): Row[] {
  const results = new Map<string, ToolResultMessage>();
  const steeringIds = new Set<string>();
  const deliveredSteers = new Set<string>();
  const anchored = new Map<number, SteeringMessage[]>();
  const assistantTimes = new Set<number>(options.live ? [options.live.timestamp] : []);
  for (const message of messages) if (message.role === 'assistant') assistantTimes.add(message.timestamp);
  for (const message of messages) {
    if (message.role === 'toolResult') results.set(message.toolCallId, message);
    else if (message.role === 'user' && message.metadata?.steer && message.metadata.steeringMessageId) deliveredSteers.add(message.metadata.steeringMessageId);
    else if (message.role === 'steering') {
      steeringIds.add(message.id);
      // Anchored where it landed (3.1a); one whose message is not here falls back to its place in the list.
      if (isPersonsSteer(message) && message.after && assistantTimes.has(message.after.timestamp)) anchored.set(message.after.timestamp, [...(anchored.get(message.after.timestamp) ?? []), message]);
    }
  }

  const rows: Row[] = [];
  let attachments: Attachment[] = [];
  let run: OpenRun | undefined;
  let crossedTurnBoundary = false;
  const imagePaths = new Set<string>();
  let pendingImages: AttachedImage[] = [];
  function collectImages(images: AttachedImage[]) {
    for (const image of images) {
      if (imagePaths.has(image.path)) continue;
      imagePaths.add(image.path);
      pendingImages.push(image);
    }
  }

  let previous: Message | undefined;
  let pendingWakeAt: number | undefined;
  let nextRunOpensTurn = false;

  function startRun(message: AssistantMessage): OpenRun {
    const opened = {id: messageKey(message), contents: 0, parts: [], steeredBy: undefined, startedAt: pendingWakeAt, opensTurn: nextRunOpensTurn};
    pendingWakeAt = undefined;
    nextRunOpensTurn = false;
    return opened;
  }

  /** Ends the row of the run so far. The run itself goes on when a steering message split it. */
  function closeRunRow(isEnd: boolean, next: Next = 'nothing', isLastOfChat = false) {
    if (!run) return;
    const parts = isEnd ? withoutInterruptionRecords(run.parts, next) : run.parts;
    const row = parts.length ? runRow(run, parts, isLastOfChat) : undefined;
    if (row?.type === 'assistant-activity' && (row.items.length || row.followupSuggestions?.length)) rows.push(row);
    pendingImages = [];
    if (isEnd) imagePaths.clear();
    run = isEnd ? undefined : {...run, parts: []};
  }

  /** Interruption records are dropped (3.1a, 11), except those after the run's last real message while nothing follows it. */
  function withoutInterruptionRecords(parts: Part[], next: Next): Part[] {
    const lastReal = parts.findLastIndex(part => !isInterruptionRecord(part.message));
    let kept = parts.filter((part, index) => !isInterruptionRecord(part.message) || (index > lastReal && next === 'nothing'));
    const last = kept.at(-1)?.message;
    // An interrupting steer takes over where the run stopped: the stopped message goes even if it has content.
    if (next === 'an interrupting steer' && last?.stopReason === 'aborted' && isAbortText(last.errorMessage)) kept = kept.filter(part => part.message !== last);
    return kept;
  }

  /** `isLastOfChat`: nothing follows this run in the chat, so it alone may be streaming or show its error. */
  function runRow(open: OpenRun, parts: Part[], isLastOfChat: boolean): Row {
    // A run whose last message already ended for good is over, even if the chat has begun streaming again:
    // between a new run's start and its first message, the answer before it must not look alive.
    const {message: last, isLive} = parts.at(-1)!;
    const isStreaming = options.isStreaming && isLastOfChat && (isLive || (!crossedTurnBoundary && last.stopReason === 'toolUse'));
    // A tool request finishes before the action runs. For turns without a later reply, the
    // matching results are the last measured work, including when the output was omitted.
    let completedAt = typeof last.completedAt === 'number' ? last.completedAt : undefined;
    if (last.stopReason === 'toolUse') for (const block of last.content) {
      if (block.type !== 'toolCall') continue;
      const at = results.get(block.id)?.timestamp;
      if (at !== undefined && at > (completedAt ?? last.timestamp)) completedAt = at;
    }
    const items: RunItem[] = [];
    const found: Source[] = [];
    const widgets: WidgetResult[] = [];
    const followupSuggestions: ToolStep[] = [];
    const shells = new Map<unknown, ToolStep>();
    const prefix = `agent-run/${open.id}`;
    for (const {message, from, to} of parts) {
      let group: Step[] | undefined;
      for (const index of readingOrder(message.content, from, to)) {
        const block = message.content[index]!;
        if (block.type === 'text') {
          const text = shownText(block.text);
          if (!text) continue;
          group = undefined;
          items.push({kind: 'content', key: `${prefix}/content/${open.contents++}`, text});
          continue;
        }
        if (block.type === 'thinking' ? !block.thinking.trim() : HIDDEN_TOOLS.includes(block.name)) continue;
        const step: Step = block.type === 'thinking' ? {kind: 'thinking', id: `thinking:${message.timestamp}:${index}`, text: block.thinking} : toolStep(block, isStreaming);
        // A successful attachment is displayed with the answer. Keep errors, approvals and other tools intact.
        if (step.kind === 'tool' && isAttachmentTool(step.name) && step.result && attachmentResults(step.result).length) continue;
        if (step.kind === 'tool' && step.name === 'ask_user_question') {
          group = undefined;
          items.push({kind: 'question', key: `${prefix}/question/${step.id}`, step});
          continue;
        }
        if (step.kind === 'tool' && isFollowupSuggestionStep(step)) {
          followupSuggestions.push(step);
          continue;
        }
        if (step.kind === 'tool') {
          for (const result of widgetResults(step)) widgets.push(result);
          // The run's sources, for its citations (6.2).
          if (step.result) found.push(...sourcesOf({name: step.name, details: step.result.details as Record<string, unknown> | undefined, text: textOf(step.result.content)}));
          // A shell's follow-up calls join the `bash` step that opened its session; one naming no known session is dropped (16a).
          if (step.name === 'bash_interact') {
            shells.get(String(step.arguments.exec_session_id))?.interactions.push(step);
            continue;
          }
          const opened = step.name === 'bash' ? step.result?.details?.execSessionId : undefined;
          if (typeof opened === 'string' || typeof opened === 'number') shells.set(String(opened), step);
        }
        if (!group) items.push({kind: 'steps', key: `${prefix}/step/${step.id}`, status: 'done', steps: (group = [])});
        group.push(step);
      }
    }
    if (pendingImages.length) {
      // Keep the final prose last: turn folding, Zen and the files footer all use it as the answer.
      const step = attachmentStep(prefix + '/images/' + pendingImages[0]!.path, last.timestamp, pendingImages);
      const index = items.at(-1)?.kind === 'content' ? items.length - 1 : items.length;
      items.splice(index, 0, {kind: 'steps', key: step.id, status: 'done', steps: [step]});
    }
    const hasStoppedBadly = last.stopReason === 'error' || last.stopReason === 'aborted';
    items.forEach((item, index) => {
      if (item.kind !== 'steps') return;
      const isLastGroup = !items.slice(index + 1).some(later => later.kind === 'steps');
      const isFollowedByText = items.slice(index + 1).some(later => later.kind === 'content');
      item.status = isStreaming ? 'streaming' : isFollowedByText || !isLastGroup || !hasStoppedBadly ? 'done' : 'stopped';
    });
    // An error, or an abort with a message: a stopped run keeps its box and Retry (16a point 2).
    if (isLastOfChat && !options.isStreaming && hasStoppedBadly && last.errorMessage) {
      const hasFullDisk = parts.flatMap(({message}) => message.content).some(block => block.type === 'toolCall' && results.get(block.id)?.isError && isFullDiskError(textOf(results.get(block.id)!.content)));
      items.push({kind: 'error', key: `${prefix}/error`, message: hasFullDisk ? DISK_FULL : last.errorMessage, stopReason: last.stopReason, provider: typeof last.provider === 'string' ? last.provider : undefined, diagnostics: last.diagnostics, failure: last.failure});
    }
    const toolApps = items.flatMap(item => item.kind === 'steps' ? item.steps.filter(isMcpApp) : []);
    const moa = (last as AssistantMessage & {auxMoa?: MoaAttribution}).auxMoa;
    return {type: 'assistant-activity', ...(toolApps.length ? {toolApps} : {}), ...(widgets.length ? {widgets: uniqueWidgets(widgets)} : {}), ...(followupSuggestions.length ? {followupSuggestions} : {}), ...(moa ? {moa} : {}), ...(open.startedAt !== undefined ? {startedAt: open.startedAt} : {}), ...(open.opensTurn ? {opensTurn: true} : {}), key: open.steeredBy ? `${prefix}/after/${open.steeredBy}` : prefix, runId: open.id, items, isStreaming, sources: sourceIndex(found), timestamp: last.timestamp, ...(completedAt !== undefined ? {completedAt} : {})};
  }

  function toolStep(block: {id: string; name: string; arguments: Record<string, unknown>}, isStreaming: boolean): ToolStep {
    const result = results.get(block.id);
    const state = result ? (result.isError ? 'error' : 'done') : block.id === options.waitingToolCallId ? 'waiting' : isStreaming ? 'running' : 'done';
    return {kind: 'tool', id: block.id, name: block.name, arguments: block.arguments, state, result, ...(options.cliAgents?.[block.id] ? {cliAgent: options.cliAgents[block.id]!.cliAgent} : {}), interactions: []};
  }

  /** A steering row, drawn where it landed: the run it interrupted is split around it (3.5). */
  function steeringRow(id: string, content: SteeringMessage['content'], timestamp: number, given: Attachment[], state: 'pending' | 'consumed') {
    closeRunRow(false);
    if (run) run.steeredBy = id;
    rows.push({type: 'user-message', key: `steering:${id}`, text: textOf(content), attachments: given, timestamp, steering: state});
  }

  const walk: {message: Message; isLive: boolean}[] = messages.map(message => ({message, isLive: false}));
  // A CLI commits its assistant call and result together at completion. Until then, project its
  // reported children ahead of the still-growing reply; the real call takes over by ID.
  const childEntries = Object.entries(options.cliAgents ?? {});
  let live = options.live;
  if (options.isStreaming && childEntries.length) {
    const committed = new Set(messages.flatMap(message => message.role === 'assistant'
      ? message.content.flatMap(block => block.type === 'toolCall' ? [block.id] : []) : []));
    const pending = childEntries.filter(([id]) => !committed.has(id)).map(([id, child]) => ({type: 'toolCall' as const, name: 'subagent', id, arguments: child.args}));
    if (pending.length) {
      live ??= {role: 'assistant', timestamp: childEntries[0]![1].cliAgent.startedAt, stopReason: 'toolUse', content: []};
      live = {...live, content: [...pending, ...live.content]};
    }
  }
  if (live) walk.push({message: live, isLive: true});

  for (const {message, isLive} of walk) {
    const before = previous;
    previous = message;
    // On disk a turn ends with 'finished'. Live, 'started' arrives before agent_start
    // and the new prompt. Neither should restart the previous turn's tool clock.
    if (message.role === 'turn-lifecycle') {
      if (message.event === 'finished' || message.event === 'started') crossedTurnBoundary = true;
      continue;
    }
    if (message.role === 'system') continue;
    if (options.startFrom !== undefined && message.timestamp < options.startFrom) continue;
    switch (message.role) {
      case 'toolResult': {
        const images = attachmentResults(message);
        if (!images.length) break;
        if (!run?.parts.length) {
          // A projected image can be the only row on this page or after a steer.
          const reply: AssistantMessage = {role: 'assistant', content: [], timestamp: message.timestamp, stopReason: 'stop'};
          run ??= startRun(reply);
          run.parts.push({message: reply, isLive: false, from: 0, to: 0});
        }
        collectImages(images);
        break;
      }
      case 'user-message-metadata':
        attachments = message.attachments;
        break;
      case 'assistant': {
        // A question answered by typing leaves an interruption record right after the question's result; it is never drawn.
        if (isInterruptionRecord(message) && before?.role === 'toolResult' && before.toolName === 'ask_user_question') break;
        crossedTurnBoundary = false;
        run ??= startRun(message);
        let from = 0;
        for (const steer of (anchored.get(message.timestamp) ?? []).toSorted((a, b) => a.after!.contentIndex - b.after!.contentIndex)) {
          const to = Math.min(message.content.length, steer.after!.contentIndex + 1);
          run.parts.push({message, isLive, from, to});
          from = to;
          steeringRow(steer.id, steer.content, steer.timestamp, steer.attachments ?? [], deliveredSteers.has(steer.id) ? 'consumed' : 'pending');
        }
        if (!isLive && message.stopReason === 'stop' && message.details) collectImages(attachmentImages(message.details));
        run.parts.push({message, isLive, from, to: message.content.length});
        // A completed swarm park ends this turn so a later wakeup never merges back into its reply.
        if (!isLive && message.content.some(block => block.type === 'toolCall' && isParkedSwarmWait(block.name, block.arguments, results.get(block.id)))) {
          closeRunRow(true);
          nextRunOpensTurn = true;
        }
        break;
      }
      case 'steering':
        if (isPersonsSteer(message) && !(message.after && assistantTimes.has(message.after.timestamp))) steeringRow(message.id, message.content, message.timestamp, message.attachments ?? [], deliveredSteers.has(message.id) ? 'consumed' : 'pending');
        break;
      case 'user': {
        const attached = message.attachments ?? attachments;
        const steerId = message.metadata?.steer ? message.metadata.steeringMessageId : undefined;
        if (steerId !== undefined) {
          // The delivered form of a steer. While its steering message is still here that row stands for it;
          // once the steering message has been dropped in its favour, it is that row.
          if (!steeringIds.has(steerId)) steeringRow(steerId, message.content, message.timestamp, attached, 'consumed');
          attachments = [];
          break;
        }
        closeRunRow(true, message.metadata?.interruptSteer ? 'an interrupting steer' : 'a user message');
        pendingWakeAt = undefined;
        nextRunOpensTurn = false;
        rows.push({type: 'user-message', key: messageKey(message), text: textOf(message.content), attachments: attached, timestamp: message.timestamp, steering: undefined});
        attachments = [];
        break;
      }
      case 'system-message': {
        // A goal's kickoff and resume show as a quiet row; its continuations and reminders are the agent's alone.
        const event = message.kind === 'goal' ? message.metadata?.event : undefined;
        if (event === 'set' || event === 'resume') {
          closeRunRow(true);
          pendingWakeAt = undefined;
          nextRunOpensTurn = false;
          rows.push({type: 'goal', key: messageKey(message), event, objective: typeof message.metadata?.objective === 'string' ? message.metadata.objective : undefined, timestamp: message.timestamp});
        }
        if (message.kind === 'swarm_wake' || (message.metadata?.turnBoundary === true && !SHOWN_SYSTEM_KINDS.includes(message.kind))) {
          closeRunRow(true);
          pendingWakeAt = message.timestamp;
          nextRunOpensTurn = true;
          break;
        }
        if (!SHOWN_SYSTEM_KINDS.includes(message.kind)) break;
        closeRunRow(true);
        pendingWakeAt = undefined;
        nextRunOpensTurn = false;
        rows.push({type: 'system-message', key: messageKey(message), message});
        break;
      }
      case 'goal-check':
        closeRunRow(true);
        rows.push({type: 'goal', key: messageKey(message), event: 'check', message});
        break;
      case 'verify-evidence':
        closeRunRow(true);
        rows.push({type: 'verify-evidence', key: messageKey(message), message});
        break;
      case 'compaction':
        closeRunRow(true);
        rows.push({type: 'compacting', key: messageKey(message), status: 'done', summary: message.summary});
        break;
      case 'session-branch':
        closeRunRow(true);
        rows.push({type: 'session-branch', key: messageKey(message), message});
        break;
      case 'session-origin':
        closeRunRow(true);
        rows.push({type: 'session-origin', key: messageKey(message), tool: message.tool, ...(Number.isFinite(message.date) ? {created: message.date} : {}),
          mode: message.mode === 'copy' ? 'copy' : 'same'});
        break;
      case 'model-handoff':
        closeRunRow(true);
        rows.push({
          type: 'model-handoff',
          key: messageKey(message),
          from: message.from,
          to: message.to,
          mode: message.mode ?? 'model-switch',
          ...(message.recoveredFromError ? {recoveredFromError: true} : {}),
          timestamp: message.timestamp,
        });
        break;
    }
  }
  closeRunRow(true, 'nothing', options.isLatest);
  return rows;
}
