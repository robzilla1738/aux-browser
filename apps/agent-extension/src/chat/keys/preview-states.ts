// The KEYS lane's composer states for the chat preview (chat/preview/states.ts): the slash list with the chat's own
// commands, offered as a coding chat's page would take them, and the keys sheet.
import {takeChatActions, type ChatActionId} from '../chat-actions.ts';
import type {State} from '../preview/states.ts';
import type {StandIn} from '../session/stand-in.ts';

const CODING: readonly ChatActionId[] = ['terminal', 'changes', 'commit', 'push', 'pr', 'review', 'worktree', 'fork', 'rewind', 'undo', 'redo', 'take-back', 'export'];
const CLAUDE_CODE = {provider: 'claude-code', modelId: 'claude-opus-4', thinkingLevel: 'medium', fastMode: false};
let release: (() => void) | undefined;

/** What a coding chat's page takes (the Code card's git actions, the transcript's fork and undo): stand-ins that do nothing. */
function asCodingChat({chat}: StandIn) {
  release?.();
  release = takeChatActions(chat.session.get()?.id, Object.fromEntries(CODING.map(action => [action, () => {}])));
}

export const KEYS_STATES: State[] = [
  {name: 'keys: / in a coding chat', session: {model: CLAUDE_CODE}, arrange: standIn => (asCodingChat(standIn), standIn.chat.typed('/'))},
  {name: 'keys: /co in a coding chat', session: {model: CLAUDE_CODE}, arrange: standIn => (asCodingChat(standIn), standIn.chat.typed('/co'))},
  {name: 'keys: / in a plain chat', arrange: standIn => (release?.(), (release = undefined), standIn.chat.typed('/'))},
];
