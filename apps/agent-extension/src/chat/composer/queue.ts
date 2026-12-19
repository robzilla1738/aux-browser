import {t} from '../../strings/t.ts';

export type Queued = {timestamp: number; text: string};

/** The queue with one message moved, and what `sessions.moveQueuedMessage` is told: the timestamp of the message it now sits before, or null at the end. */
export function moved(queue: readonly Queued[], from: number, to: number): {queue: Queued[]; timestamp: number; beforeTimestamp: number | null} {
  const next = [...queue];
  const [message] = next.splice(from, 1);
  if (!message) throw new RangeError(t('No queued message at {1}.', from));
  next.splice(to, 0, message);
  return {queue: next, timestamp: message.timestamp, beforeTimestamp: next[to + 1]?.timestamp ?? null};
}

/** Every action of the list waits while one is in flight, while a message is being edited, and during a suspension prompt. */
export const canActOnQueue = (state: {isActionInFlight: boolean; isEditing: boolean; isSuspended: boolean}): boolean => !state.isActionInFlight && !state.isEditing && !state.isSuspended;

export type Input = {text: string; editing: {timestamp: number; draftSetAside: string} | undefined};

export const editingQueued = (input: Input, message: Queued): Input => ({text: message.text, editing: {timestamp: message.timestamp, draftSetAside: input.editing?.draftSetAside ?? input.text}});

/** Back to the user's draft: after a save, a cancel, or the message being delivered while it was edited. */
export const doneEditing = (input: Input): Input => (input.editing ? {text: input.editing.draftSetAside, editing: undefined} : input);

/** What Save sends: the trimmed text, which must not be empty. */
export const queuedEdit = (input: Input): {timestamp: number; text: string} | undefined => (input.editing && input.text.trim() ? {timestamp: input.editing.timestamp, text: input.text.trim()} : undefined);

/** The input after the chat's queue changed: an edit ends when its message is no longer queued. */
export const afterQueueChanged = (input: Input, queue: readonly Queued[]): Input => (input.editing && !queue.some(message => message.timestamp === input.editing!.timestamp) ? doneEditing(input) : input);
