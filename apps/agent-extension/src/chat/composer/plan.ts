import type {Message} from '../messages.ts';

/** Whether the chat plans. */
export const isPlanning = (toolState: unknown): boolean => (toolState as {plan?: unknown} | null | undefined)?.plan === true;

/** A planning chat's plan is ready once its run has settled on a whole reply: the person builds it, or answers to change it. */
export function isPlanReady(chat: {status: string; toolState?: unknown} | undefined, messages: readonly Message[]): boolean {
  if (!chat || !isPlanning(chat.toolState) || chat.status !== 'idle') return false;
  // The conversation's last word, past the rows that only mark a turn.
  const last = messages.findLast(message => ['user', 'assistant', 'toolResult', 'steering'].includes(message.role));
  return last?.role === 'assistant' && last.stopReason === 'stop' && last.content.some(block => block.type === 'text' && block.text.trim() !== '');
}
