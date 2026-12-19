// A chat over a made-up daemon and stream, for the component tests and the preview page. The daemon keeps
// one chat record in memory and answers the store's calls from it; nothing leaves the page.
import type {Daemon} from '../../platform/daemon.ts';
import type {Frame, Message} from '../messages.ts';
import type {Command, ConnectionState} from './stream-client.ts';
import {createChat, type Session, type StoreOptions} from './store.ts';
import {NO_AGENT_FILES, type AgentFiles} from '../composer/agents.ts';

type Handlers = Parameters<StoreOptions['openStream']>[1];
type Input = {message?: Message; beforeTimestamp?: number | null; text?: string; [field: string]: unknown};

export const STAND_IN_MODELS = [
  {provider: 'muse', id: 'ember', name: 'Ember'},
  {provider: 'muse', id: 'spark', name: 'Spark'},
  {provider: 'local', id: 'pine', name: 'Pine 4'},
];

/* See THIRD_PARTY.md for applicable source credits. */
const file = {notes: [], enabled: true};
/** The skills `projects.listSkills` gives: built-ins with their own glyphs and marks, one of the person's with a long name. */
export const STAND_IN_SKILLS = [
  {name: 'pdf', description: 'Read, fill and merge PDF files', path: 'builtin/pdf', creator: 'builtin'},
  {name: 'notion', description: 'Read and write Notion pages', path: 'builtin/notion', creator: 'builtin'},
  {name: 'quarterly-board-report-in-the-house-style', description: 'Draft the quarterly board report', path: 'user/quarterly-board-report-in-the-house-style', creator: 'user'},
];

export const STAND_IN_AGENT_FILES: AgentFiles = {
  agents: [
    {...file, kind: 'agent', name: 'writer', description: 'Drafts docs and release notes in the house style', source: 'aux', path: '/Users/me/Aux/agents/writer.md', mode: 'primary', prompt: 'Write plainly.', selection: {provider: 'muse', modelId: 'spark'}},
    {...file, kind: 'agent', name: 'code-reviewer', description: 'Reviews a change for bugs and missed cases', source: 'claude', path: '/Users/me/.claude/agents/code-reviewer.md', mode: 'subagent', prompt: 'Review.', tools: ['read_file', 'rg', 'fd']},
    {...file, kind: 'agent', name: 'planner', description: 'Breaks work into steps before anything changes', source: 'opencode', path: '/Users/me/.config/opencode/agent/planner.md', mode: 'all', prompt: 'Plan first.'},
  ],
  commands: [
    {...file, kind: 'command', name: 'review', description: 'Review the current change', source: 'claude', path: '/Users/me/.claude/commands/review.md', subagent: true, agent: 'code-reviewer', template: 'Review $ARGUMENTS for bugs.'},
    {...file, kind: 'command', name: 'git:pr', description: 'Write a pull request description', argumentHint: '[title]', source: 'aux', path: '/Users/me/Aux/commands/git/pr.md', subagent: false, template: 'Write a PR description titled $ARGUMENTS.'},
  ],
  problems: [{kind: 'agent', source: 'claude', path: '/Users/me/.claude/agents/draft.md', reason: 'front-matter'}],
};

export type StandInOptions = {
  /** The chat's record; `null` is a chat not yet created. */
  session?: Partial<Session> | null;
  messages?: Message[];
  /** Answers that replace the stand-in's own, by procedure; a function is called with the input, an Error is thrown. */
  replies?: Record<string, unknown>;
  whileRunning?: 'steer' | 'queue';
  onSent?(command: Command): void;
  /** A draft store, as the pages give one: a new chat then reads its scope's draft and choices. */
  drafts?: StoreOptions['drafts'];
  draftScope?: string;
  /** A new chat was created, as a page's store reports it. */
  onCreated?(sessionId: string): void;
  /** A new chat whose page shows a compare group: the model menu then offers Compare. */
  onCompared?: StoreOptions['onCompared'];
};

export async function standInChat(given: StandInOptions = {}) {
  const sent: Command[] = [];
  let handlers: Handlers | undefined;
  let record: Session | undefined = given.session === null ? undefined : {id: 'chat1', status: 'idle', model: {provider: 'muse', modelId: 'ember', thinkingLevel: 'off', fastMode: false}, ...given.session};
  const queued = () => record?.queuedMessages ?? [];
  const isSame = (message: Message, other: Message | undefined) => message.timestamp === other?.timestamp;
  const own: Record<string, (input: Input) => unknown> = {
    'models.listAvailable': () => STAND_IN_MODELS,
    'sessions.get': () => record,
    'sessions.messages': () => given.messages ?? [],
    'sessions.messageRows': () => [],
    'sessions.listRuns': () => [],
    'projects.listAgentFiles': () => NO_AGENT_FILES,
    'sessions.createAndPrompt': () => ({id: 'chat-new'}),
    'sessions.update': ({accountId, sessionId, ...change}) => (record = {...record!, ...change}),
    'sessions.removeQueuedMessage': ({message}) => (record = {...record!, queuedMessages: queued().filter(waiting => !isSame(waiting, message))}),
    'sessions.updateQueuedMessage': ({message, text}) => (record = {...record!, queuedMessages: queued().map(waiting => (isSame(waiting, message) && waiting.role === 'user' ? {...waiting, content: text!} : waiting))}),
    'sessions.moveQueuedMessage'({message, beforeTimestamp}) {
      const rest = queued().filter(waiting => !isSame(waiting, message));
      const index = beforeTimestamp == null ? rest.length : rest.findIndex(waiting => waiting.timestamp === beforeTimestamp);
      return (record = {...record!, queuedMessages: [...rest.slice(0, index), message!, ...rest.slice(index)]});
    },
  };
  const answer = async (path: string, input: Input = {}) => {
    const reply = given.replies && path in given.replies ? given.replies[path] : own[path];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : (reply ?? null);
  };
  const recordSent = (command: Command) => (sent.push(command), given.onSent?.(command), `command-${sent.length}`);
  const daemon = {binding: async () => ({accountId: 1, browserProfile: {profileId: 'P1'}}), query: answer, mutate: answer} as unknown as Daemon;
  const chat = createChat({
    sessionId: record?.id,
    source: 'sidepanel',
    daemon,
    openStream: (_id, given) => ((handlers = given), {send: recordSent, sendConfirmed: async (command, onSent) => { recordSent(command); onSent?.(); }, close() {}}),
    whileRunning: given.whileRunning ?? 'steer',
    now: Date.now,
    later: (run, ms) => setTimeout(run, ms),
    onCreated: id => given.onCreated?.(id),
    ...(given.drafts ? {drafts: given.drafts} : {}),
    ...(given.draftScope ? {draftScope: given.draftScope} : {}),
    ...(given.onCompared ? {onCompared: given.onCompared} : {}),
  });
  await chat.open();
  return {
    chat,
    /** The stand-in daemon, for a preview that gives it to the chat's page services too (ChatQoLContext). */
    daemon,
    sent,
    frames: (frames: Frame[]) => handlers?.onFrames(frames),
    connection: (state: ConnectionState) => handlers?.onConnection(state),
    setRecord: (change: Partial<Session>) => void (record = {...record!, ...change}),
  };
}

export type StandIn = Awaited<ReturnType<typeof standInChat>>;
