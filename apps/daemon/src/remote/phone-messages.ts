/** The messages a paired phone sent into each chat, known by their timestamps. Computer Use brings a Mac app to the front
 * before its input only in a chat whose latest message came from the phone (computer-use.md): the person isn't at the
 * Mac then, and many apps (a Metal canvas) take no input under another window. A chat run at the Mac never has its
 * person's windows rearranged. Kept in memory: after a restart a chat counts as the phone's again from its next message. */
const sent = new Map<string, number[]>();
const MAX_CHATS = 500, PER_CHAT = 20;
const key = (accountId: number, chatId: string) => `${accountId}:${chatId}`;

export function notePhoneMessage(accountId: number, chatId: unknown, timestamp: unknown) {
  if (typeof chatId !== 'string' || !chatId || typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return;
  const at = key(accountId, chatId), list = sent.get(at) ?? [];
  sent.delete(at);
  sent.set(at, [...list, timestamp].slice(-PER_CHAT));
  for (const oldest of sent.keys()) { if (sent.size <= MAX_CHATS) break; sent.delete(oldest); }
}

/** Whether the message sent at `timestamp` into the chat came from the phone. */
export const fromPhone = (accountId: number, chatId: string, timestamp: unknown) =>
  typeof timestamp === 'number' && (sent.get(key(accountId, chatId))?.includes(timestamp) ?? false);

/** The timestamps of a prompt, steer or queue command's message as the chat socket takes it (`routes/agent-chat.ts`). */
export function commandTimestamps(frame: unknown): number[] {
  const {op, command} = (frame ?? {}) as {op?: unknown; command?: {type?: unknown; message?: unknown}};
  if (op !== 'command' || !command || !['prompt', 'steer', 'queue'].includes(command.type as string)) return [];
  const messages = Array.isArray(command.message) ? command.message : [command.message];
  return messages.flatMap(message => {
    const {role, timestamp} = (message ?? {}) as {role?: unknown; timestamp?: unknown};
    return role === 'user' && typeof timestamp === 'number' ? [timestamp] : [];
  });
}
