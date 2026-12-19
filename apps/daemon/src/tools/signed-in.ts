
export type Chat = {routineId?: string | null; trigger?: {type?: string; headless?: boolean; unpaired?: boolean} | null};
/** The chat and the chats that started it, nearest first: a sub-agent's origin is its parent's, and so on up. */
export type Lineage = readonly Chat[];
/** Whose cookies a chat's fetches send: the person's, for any chat of theirs, a routine they scheduled and a channel chat
 * with a sender they paired included (each works under the access its owner set). Never for a chat with an unpaired
 * sender on a channel ("Everyone"), itself or as an ancestor, which has no tools anyway (D59, D68). */
export const sendsCookies = (lineage: Lineage) => lineage.every(chat => !(chat.trigger?.type === 'channel' && chat.trigger.unpaired === true));
