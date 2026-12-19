// The chat's plan: its to-do list as the agent last wrote it, while it is being written too, and the
// plan itself while the chat plans. Every to-do list arrives as a `write_todos` step: Aux's own agent's, a coding CLI's
// TodoWrite or update_plan, Codex's plan items and an ACP agent's plan (provider-cli aux-daemon.mjs). No DOM.
import {isPlanning} from '../composer/plan.ts';
import {partialArguments, type AssistantMessage, type Message} from '../messages.ts';

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type PlanItem = {id: string; content: string; status: TodoStatus};
export type Plan = {
  items: readonly PlanItem[];
  /** The plan's own words: a planning chat's latest reply (plan mode, composer/plan.ts). */
  text: string | undefined;
  /** The list is being written now. */
  isWriting: boolean;
};

const STATUSES: readonly string[] = ['pending', 'in_progress', 'completed', 'cancelled'];

function itemsOf(value: unknown): PlanItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item: {id?: unknown; content?: unknown; status?: unknown} | null, index) =>
    item && typeof item === 'object' && typeof item.content === 'string' && item.content.trim()
      ? [{id: typeof item.id === 'string' && item.id ? item.id : String(index), content: item.content, status: (STATUSES.includes(item.status as string) ? item.status : 'pending') as TodoStatus}]
      : []);
}

/** A write_todos call's list over the one before it: merged by id unless it says `merge: false` (tools/shell.ts). */
function written(previous: readonly PlanItem[], args: Record<string, unknown> | undefined): PlanItem[] | undefined {
  const given = itemsOf(args?.todos);
  if (!given) return undefined;
  if (args?.merge === false) return given;
  return [...previous.map(item => ({...item, ...given.find(change => change.id === item.id)})), ...given.filter(item => !previous.some(known => known.id === item.id))];
}

const toolStateItems = (toolState: unknown): PlanItem[] | undefined => {
  const state = toolState as {todos?: unknown; todo?: {todos?: unknown}} | null | undefined;
  return itemsOf(state?.todos) ?? itemsOf(state?.todo?.todos);
};

const textOf = (message: AssistantMessage | undefined) =>
  message?.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n\n').trim() || undefined;

export function planOf(messages: readonly Message[], live: AssistantMessage | undefined, toolState: unknown): Plan {
  let items: PlanItem[] | undefined;
  const answered = new Set<string>();
  for (const message of messages) if (message.role === 'toolResult' && message.toolName === 'write_todos') answered.add(message.toolCallId);
  let isWriting = false;
  for (const message of messages) {
    if (message.role === 'toolResult' && message.toolName === 'write_todos') {
      items = itemsOf(message.details?.updatedTodos) ?? items;
    } else if (message.role === 'assistant') {
      for (const block of message.content) {
        // A call still running: its list shows as it is written.
        if (block.type === 'toolCall' && block.name === 'write_todos' && !answered.has(block.id)) {
          items = written(items ?? [], block.arguments) ?? items;
          isWriting = true;
        }
      }
    }
  }
  for (const block of live?.content ?? []) {
    if (block.type !== 'toolCall' || block.name !== 'write_todos') continue;
    const args = block.partialJson ? partialArguments(block.partialJson) ?? block.arguments : block.arguments;
    items = written(items ?? [], args) ?? items;
    isWriting = true;
  }
  // A list written before the pages the transcript has read is the chat's own.
  items ??= toolStateItems(toolState) ?? [];
  const latestUser = messages.findLastIndex(message => message.role === 'user');
  const reply = isPlanning(toolState) ? textOf(live) ?? textOf(messages.slice(latestUser + 1).findLast((message): message is AssistantMessage => message.role === 'assistant')) : undefined;
  return {items, text: reply, isWriting};
}

/** How far along the list is: the done ones of those not dropped. */
export function progressOf(items: readonly PlanItem[]): {done: number; total: number} {
  const kept = items.filter(item => item.status !== 'cancelled');
  return {done: kept.filter(item => item.status === 'completed').length, total: kept.length};
}
