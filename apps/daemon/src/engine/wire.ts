import type {AgentEvent} from '@earendil-works/pi-agent-core';
import type {AssistantMessage, AssistantMessageEvent} from '@earendil-works/pi-ai';

export const PROTOCOL_VERSION = 1;

/** A model's streaming event as the UI gets it: its kind, where it lands, the new piece, and the usage so far. */
export function encodeAssistantEvent(event: AssistantMessageEvent): Record<string, unknown> {
  const partial = ('partial' in event ? event.partial : 'message' in event ? event.message : 'error' in event ? event.error : undefined) as AssistantMessage | undefined;
  const encoded: Record<string, unknown> = {type: event.type};
  if ('contentIndex' in event) encoded.contentIndex = event.contentIndex;
  const block = 'contentIndex' in event ? partial?.content[event.contentIndex] as {type: string; id?: string; name?: string; textSignature?: string; thinkingSignature?: string} | undefined : undefined;
  if (event.type === 'toolcall_start' && block) {
    encoded.id = block.id;
    encoded.toolName = block.name;
  }
  if ('delta' in event) encoded.delta = event.delta;
  const signature = block?.type === 'text' ? block.textSignature : block?.type === 'thinking' ? block.thinkingSignature : undefined;
  if (signature !== undefined && (event.type === 'text_start' || event.type === 'text_end' || event.type === 'thinking_end')) encoded.contentSignature = signature;
  if (event.type === 'done') encoded.reason = event.reason;
  if (event.type === 'error') {
    encoded.reason = event.reason;
    encoded.errorMessage = event.error.errorMessage;
  }
  if (partial?.usage) encoded.usage = partial.usage;
  return encoded;
}

/** An agent event as a frame's `event`. */
export function encodeAgentEvent(event: AgentEvent): Record<string, unknown> {
  switch (event.type) {
    case 'message_update': {
      const telemetry = (event as {telemetry?: unknown}).telemetry;
      return {
        type: event.type,
        assistantMessageEvent: encodeAssistantEvent(event.assistantMessageEvent),
        ...(telemetry && typeof telemetry === 'object' ? {telemetry} : {}),
      };
    }
    case 'agent_end': return {type: event.type};
    case 'turn_start': return {type: event.type};
    default: return event as unknown as Record<string, unknown>;
  }
}

export const encodeAgentSessionEvent = ({runId, seq, event}: {runId: string; seq: number; event: AgentEvent}) => ({op: 'event', protocolVersion: PROTOCOL_VERSION, runId, seq, event: encodeAgentEvent(event)});
