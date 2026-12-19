// The chat preview's states for what a chat does to itself: Fork, Undo, Redo and Export on their way,
// done or refused, over a short trip chat that wrote a to-do list. For looking, not for shipping.
import {assistant, call, result, text, user} from '../testing.ts';
import type {State} from '../preview/states.ts';

const TODOS = [
  {id: 'todo-1', content: 'Find trains from Lisbon to Porto', status: 'completed'},
  {id: 'todo-2', content: 'Pick two dinners near the river', status: 'in_progress'},
  {id: 'todo-3', content: 'Write the weekend plan', status: 'pending'},
];
/** Ten minutes ago, so the transcript's time reads as today's. */
const AT = Date.now() - 600_000;
const TRIP = [
  user(AT + 1_000, 'Plan a weekend in Porto by train.'),
  assistant(AT + 2_000, [call('td1', 'write_todos', {todos: TODOS})], {stopReason: 'toolUse'}),
  result('td1', 'Todo list updated.', {toolName: 'write_todos', details: {previousTodos: [], updatedTodos: TODOS}, timestamp: AT + 2_500}),
  assistant(AT + 3_000, [text('The 9:02 from Santa Apolónia gets you to Porto by noon. Two dinners by the river are on the list next.')]),
  user(AT + 4_000, 'Make it three days instead.'),
  assistant(AT + 5_000, [text('Three days it is: a day trip to Guimarães fits on the second.')]),
];
const ROWS = [
  {id: '0', messageKey: `user:${AT + 1_000}`, role: 'user'}, {id: '1', messageKey: `assistant:${AT + 2_000}`, role: 'assistant'},
  {id: '3', messageKey: `assistant:${AT + 3_000}`, role: 'assistant'}, {id: '4', messageKey: `user:${AT + 4_000}`, role: 'user'}, {id: '5', messageKey: `assistant:${AT + 5_000}`, role: 'assistant'},
];
const trip = (replies: State['replies'] = {}) => ({'sessions.messages': TRIP, 'sessions.messageRows': ROWS, ...replies});
const waits = () => new Promise(() => {});

/** Undo outside a repository: the latest turn leaves the transcript, its message comes back, and the files stay. */
function undoneAlone(): State {
  let isUndone = false;
  return {name: 'session: undid a turn, conversation only (no git)', session: TITLED, arrange: ({chat}) => chat.undo(), replies: trip({
    'sessions.messages': () => (isUndone ? TRIP.slice(0, 4) : TRIP), 'code.status': {repo: false},
    'chats.rewind': () => ((isUndone = true), {draft: 'Make it three days instead.', rewind: {messageId: '4', steps: 1, turns: 1, files: false}})})};
}

const TITLED = {title: 'A weekend in Porto'};

export const SESSION_STATES: State[] = [
  {name: 'session: a to-do list in the chat', session: TITLED, replies: trip()},
  {name: 'session: forking', session: TITLED, replies: trip({'chats.fork': waits}), arrange: ({chat}) => void chat.fork(`user:${AT + 4_000}`)},
  {name: 'session: fork failed', session: TITLED, replies: trip({'chats.fork': new Error('OpenCode did not open the forked session.')}), arrange: ({chat}) => chat.fork(`user:${AT + 4_000}`)},
  {name: 'session: undoing', session: TITLED, replies: trip({'code.status': {repo: true}, 'code.rewindPlan': waits}), arrange: ({chat}) => void chat.undo()},
  {name: 'session: undid two turns with their files', session: TITLED, replies: trip({'sessions.messages': TRIP.slice(0, 4), 'chats.rewindState': {rewind: {messageId: '0', steps: 2, turns: 2, files: true}}}),
    arrange: ({chat}) => chat.typed('Make it three days instead.')},
  undoneAlone(),
  {name: 'session: nothing to redo', session: TITLED, replies: trip(), arrange: ({chat}) => chat.redo()},
  {name: 'session: exporting', session: TITLED, replies: trip({'chats.export': waits}), arrange: ({chat}) => void chat.exportChat('markdown')},
];
