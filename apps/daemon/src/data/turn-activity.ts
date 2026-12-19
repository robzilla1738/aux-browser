import {receiptOf} from '../mcp/apps.ts';
import {getCitationSources} from './citation-sources.ts';

type ActivityMessage = Record<string, unknown> & {role?: string; timestamp?: number};
const MAX_ACTIVITY_BYTES = 48 * 1024;
const fits = (value: unknown, maxBytes: number) => Buffer.byteLength(JSON.stringify(value)) <= maxBytes;

function projectActivity(message: ActivityMessage): ActivityMessage | undefined {
  const {role, timestamp} = message;
  const date = timestamp === undefined ? {} : {timestamp};
  if (role === 'verify-evidence') {
    return fits(message, 8192) ? message : {role, ...date, passed: message.passed === true, durationMs: message.durationMs, checks: []};
  }
  if (role === 'assistant' && Array.isArray(message.content)) {
    const content = message.content.flatMap(part => {
      if (part?.type !== 'toolCall' || typeof part.id !== 'string' || typeof part.name !== 'string') return [];
      const {type, id, name, arguments: args} = part;
      return [{type, id, name, arguments: args && typeof args === 'object' && fits(args, 2048) ? args : {}}];
    });
    return content.length ? {role, ...date, content} : undefined;
  }
  if (role !== 'toolResult' || typeof message.toolCallId !== 'string' || typeof message.toolName !== 'string') return undefined;

  const details: Record<string, unknown> = {};
  const sources = getCitationSources({toolName: message.toolName, content: message.content, details: message.details})
    .map(({id, url, title}) => ({id, url, title}));
  if (sources.length) details.sources = sources;
  const result = message.details as {taskId?: unknown; cliAgent?: {model?: unknown; startedAt?: unknown; endedAt?: unknown}} | undefined;
  if (typeof result?.taskId === 'string') details.taskId = result.taskId;
  if (result?.cliAgent) {
    const {model, startedAt, endedAt} = result.cliAgent;
    details.cliAgent = {model, startedAt, endedAt};
  }
  const app = receiptOf(message.details);
  if (app) details.mcpApp = {title: app.title, server: app.server, result: fits(app.result, 8192) ? app.result : {content: []}};
  return {role, ...date, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError === true, details};
}

/** Keep the overview small enough to page while the complete transcript remains available under Show Activity. */
export function appendTurnActivity(activity: ActivityMessage[], message: ActivityMessage): ActivityMessage[] {
  const part = projectActivity(message);
  if (!part) return activity;
  const summary = [...activity, part];
  return fits(summary, MAX_ACTIVITY_BYTES) ? summary : activity;
}

export function projectTurnActivity(rows: readonly {msg: ActivityMessage}[]): ActivityMessage[] {
  return rows.reduce<ActivityMessage[]>((activity, row) => appendTurnActivity(activity, row.msg), []);
}
