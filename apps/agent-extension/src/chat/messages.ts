import type {Goal} from './composer/goal.ts';
import type {CliAgentActivity, AssistantDelta, AssistantMessage, StreamCheckpoint, TextBlock} from '../../../shared/assistant-stream.ts';
export {partialArguments, type CliAgentActivity, type CliAgentCall, type LiveCliAgent, type AssistantDelta, type AssistantMessage, type Block, type TextBlock, type ThinkingBlock, type ToolCallBlock} from '../../../shared/assistant-stream.ts';


export type ImageBlock = {type: 'image'; data: string; mimeType: string};
export type Attachment = {id: string; type: string; name?: string; [field: string]: unknown};
export type Content = string | (TextBlock | ImageBlock)[];

/** `outputOmitted`: a finished turn's result as its page left it (sessions.transcriptPage `withoutToolOutput`), without its
 * text until the turn is opened (sessions.toolOutput). */
export type ToolResultMessage = {role: 'toolResult'; toolCallId: string; toolName: string; content: (TextBlock | ImageBlock)[]; isError: boolean; details?: Record<string, unknown>; outputOmitted?: true; timestamp: number};
export type UserMessage = {role: 'user'; content: Content; attachments?: Attachment[]; timestamp: number; metadata?: {steer?: boolean; steeringMessageId?: string; interruptSteer?: boolean}};
export type MetadataMessage = {role: 'user-message-metadata'; attachments: Attachment[]; timestamp: number};
/** `after` is where it landed: the assistant message, by timestamp, and the index of its last block at that moment.
 * `sourceRole` names who steered it when it was not the person (a `system-message`: Aux's notice, a workflow's, another agent's). */
export type SteeringMessage = {role: 'steering'; id: string; content: Content; attachments?: Attachment[]; timestamp: number; after?: {timestamp: number; contentIndex: number}; sourceRole?: string};
export type SystemMessage = {role: 'system-message'; kind: string; content: string; metadata?: Record<string, unknown>; timestamp: number};
/** The loop declaring a run's tools; never drawn. */
export type ToolsMessage = {role: 'system'; content: string; timestamp: number; [field: string]: unknown};
export type CompactionMessage = {role: 'compaction'; summary: string; timestamp: number; [field: string]: unknown};
export type BranchMessage = {role: 'session-branch'; timestamp: number; [field: string]: unknown};
export type ModelHandoffMessage = {
  role: 'model-handoff';
  from: {provider: string; modelId: string};
  to: {provider: string; modelId: string};
  kind?: 'same-provider-model' | 'api-to-api' | 'api-to-cli' | 'cli-to-api' | 'cli-to-cli';
  mode?: 'model-switch' | 'context-handoff';
  recoveredFromError?: boolean;
  timestamp: number;
};
export type SessionOriginMessage = {role: 'session-origin'; tool: string; sessionId: string; date: number; mode?: 'same' | 'copy'; follow?: boolean; continuedAt?: number; timestamp: number};
export type LifecycleMessage = {role: 'turn-lifecycle'; event: string; turnId: string; timestamp: number};
export type GoalCheckMessage = {role: 'goal-check'; goalId: string; round: number; status: Goal['status']; phase?: Goal['phase']; cause?: Goal['cause']; reason?: string; verdict?: string; timestamp: number};
export type VerifyCheckEvidence = {command: string; exitCode: number | null; durationMs: number; passed: boolean; summary: string; timedOut?: boolean};
export type VerifyEvidenceMessage = {role: 'verify-evidence'; turnId: string; timestamp: number; passed: boolean; durationMs: number; cwd: string; checks: VerifyCheckEvidence[]};
export type MoaModelResponse = {provider: string; modelId: string; displayName: string; text: string; durationMs: number; status: 'ok' | 'error'; error?: string};
export type MoaAttribution = {prompt: string; synthesizer: {provider: string; modelId: string; displayName: string}; durationMs: number; models: MoaModelResponse[]};

export type Message = UserMessage | AssistantMessage | ToolResultMessage | MetadataMessage | SteeringMessage | SystemMessage | ToolsMessage | CompactionMessage | BranchMessage | ModelHandoffMessage | SessionOriginMessage | LifecycleMessage | GoalCheckMessage | VerifyEvidenceMessage;

export type AgentEvent =
  | {type: 'agent_start' | 'agent_end' | 'auto_retry_end' | 'auto_compaction_start'}
  | {type: 'message_start' | 'message_end'; message: Message}
  | {type: 'message_update'; assistantMessageEvent: AssistantDelta}
  | {type: 'auto_retry_start'; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string}
  | {type: 'auto_compaction_end'; errorMessage?: string}
  | {type: 'agent_error'; errorMessage: string}
  | {type: 'tool_execution_update'; toolCallId?: string; toolName?: string; args?: Record<string, unknown>; partialResult?: {details?: {cliAgent?: CliAgentActivity}}}
  | {type: 'tool_execution_start' | 'tool_execution_end' | 'turn_start' | 'turn_end'};

/** A frame of `/agents/chat/:sessionId` the transcript reads; the other ops (ack, cliStatus, ping) do not change rows. */
export type Frame =
  | {op: 'ready'; running: boolean}
  | {op: 'resync'}
  | {op: 'snapshot'; rows: {id: string; msg: Message}[]; truncated: boolean; checkpoint: StreamCheckpoint}
  | {op: 'event'; runId: string; seq: number; event: AgentEvent};

export const textOf = (content: Content): string => (typeof content === 'string' ? content : content.map(block => (block.type === 'text' ? block.text : '')).join(''));

export const SHOWN_SYSTEM_KINDS: readonly string[] = ['routine_trigger', 'memory_signal', 'agent_message', 'pull_request_watch'];

const SUBAGENT_DONE_TEXT = /^Subagent \S+ \(.*\) finished: \w+\.(?: Error: [\s\S]*)? Use subagent_wait for its result\.$/;

/** Whether a steering row is the person's own message: one Aux, a workflow or another agent steered in never is; what
 * it carried is drawn, if at all, by its delivered system message's kind. */
export const isPersonsSteer = (message: SteeringMessage): boolean => (message.sourceRole ?? 'user') === 'user' && !SUBAGENT_DONE_TEXT.test(textOf(message.content));

const ABORT_TEXTS: readonly string[] = ['request was aborted', 'request was aborted.', 'the operation was aborted.'];

/** Text that only says the user stopped the run. */
export const isAbortText = (message: string | undefined): boolean => message !== undefined && ABORT_TEXTS.includes(message.trim().toLowerCase());

/** An assistant message that only records an interruption: nothing in it, stopped as aborted, with an abort text. */
export const isInterruptionRecord = (message: AssistantMessage): boolean => message.stopReason === 'aborted' && message.content.length === 0 && isAbortText(message.errorMessage);

/** The text of an assistant block as shown: markup meant for the model is taken out first. */
export const shownText = (text: string): string =>
  text
    .replace('<has_function_call>', '')
    .replace(/<system-message>[\s\S]*?<\/system-message>/gi, '')
    .trim();

/** The key of a message, the same whether it arrived live or was read back. */
export function messageKey(message: Message): string {
  if (message.role === 'turn-lifecycle') return `turn:${message.turnId}:${message.event}`;
  if (message.role === 'steering') return `steering:${message.id}`;
  if (message.role === 'user') {
    const steeringId = message.metadata?.steeringMessageId;
    if (steeringId) return `user:steering:${steeringId}`;
  }
  if (message.role === 'toolResult') return `toolResult:${message.toolCallId}`;
  if (message.role === 'verify-evidence') return `verify-evidence:${message.turnId}:${message.timestamp}`;
  return `${message.role}:${message.timestamp}`;
}
