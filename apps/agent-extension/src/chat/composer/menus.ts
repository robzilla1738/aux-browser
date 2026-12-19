import type {Reference} from './references.ts';
import type {ListedSkill} from './pills.ts';
import type {Attachment} from '../messages.ts';
import type {ChatActionId} from '../chat-actions.ts';
import {t} from '../../strings/t.ts';

export type Trigger = '@' | '#' | '$' | '/';
export type OpenMenu = {trigger: Trigger; query: string; start: number};

/** Tabs can be mentioned anywhere; pull requests, skills and commands only at the start or after a space or a new line,
 * so `C#`, `a#b` and an address's `#part` stay text. */
const NEEDS_A_BREAK_BEFORE: readonly Trigger[] = ['#', '$', '/'];

/** The menu the caret is in, if any: a trigger character and what was typed after it with no space or new line. */
export function menuAt(text: string, caret: number): OpenMenu | undefined {
  for (let start = caret - 1; start >= 0; start--) {
    const character = text[start]!;
    if (/\s/.test(character)) return undefined;
    if (character !== '@' && character !== '#' && character !== '$' && character !== '/') continue;
    const isAfterBreak = start === 0 || /\s/.test(text[start - 1]!);
    if (NEEDS_A_BREAK_BEFORE.includes(character) && !isAfterBreak) continue;
    return {trigger: character, query: text.slice(start + 1, caret), start};
  }
  return undefined;
}

/** A tab captured for a mention, ready to attach: with its document capability when the browser gave one (a Space's). */
export type MentionedTab = {targetId: string; url: string; name: string; faviconUrl?: string; documentCapability?: string};
export type MenuItem = {id: string; name: string; group: string; detail?: string; keywords?: string; tab?: {targetId: string; url: string; faviconUrl?: string; isChatTab?: boolean; pane?: 'left' | 'right'; ghost?: boolean; splitId?: string; partnerTargetId?: string}; space?: {attach(): Promise<{tabs: MentionedTab[]} | {error: string}>}; reference?: Reference; skill?: ListedSkill; workspacePath?: {type: 'file' | 'directory'; attach(): Promise<Attachment>};
  /** Context gathered as it is chosen (context-mentions.ts): a diff, a commit, a symbol, the browser's console or network, an MCP resource. */
  contextMention?: {kind: ContextMentionKind; attach(): Promise<Attachment | {error: string}>};
  /** An MCP server's prompt in the `/` list: its text, with the arguments it takes, replaces the command. */
  mcpPrompt?: McpPrompt;
  /** A row that narrows the list: choosing it writes this after the trigger (`@commits:`), and the list follows. */
  narrows?: string};

export type ContextMentionKind = 'diff' | 'staged' | 'commit' | 'symbol' | 'console' | 'network' | 'mcp-resource';
export type McpPromptArgument = {name: string; description?: string; required?: boolean};
export type McpPrompt = {server: string; name: string; title?: string; description?: string; arguments?: McpPromptArgument[]; load(args?: Record<string, string>): Promise<{text: string}>};

/** The built-in commands, each with what it does in a few words. The chat's own (plan to continue) are offered only where
 * the composer or the page around it acts on them (use-suggestions.ts `offersCommand`). */
export const COMMANDS: readonly (MenuItem & {takesText: boolean})[] = [
  {id: 'btw', name: 'btw', group: 'Commands', takesText: true, detail: t('Ask on the side')},
  {id: 'clear', name: 'clear', group: 'Commands', takesText: false, detail: t('Clear the chat')},
  {id: 'compact', name: 'compact', group: 'Commands', takesText: true, detail: t('Free up context')},
  {id: 'feedback', name: 'feedback', group: 'Commands', takesText: true, detail: t('Send feedback')},
  {id: 'goal', name: 'goal', group: 'Commands', takesText: true, detail: t('Set the goal')},
  {id: 'moa', name: 'moa', group: 'Commands', takesText: true, detail: t('Ask several models')},
  {id: 'new', name: 'new', group: 'Commands', takesText: false, detail: t('New chat')},
  {id: 'swarm', name: 'swarm', group: 'Commands', takesText: true, detail: t('Start a team of agents')},
  {id: 'plan', name: 'plan', group: 'Commands', takesText: true, detail: t('Plan mode on or off')},
  {id: 'model', name: 'model', group: 'Commands', takesText: false, detail: t('Choose a model')},
  {id: 'access', name: 'access', group: 'Commands', takesText: false, detail: t('Choose access')},
  {id: 'review', name: 'review', group: 'Commands', takesText: false, detail: t('Review changes')},
  {id: 'diff', name: 'diff', group: 'Commands', takesText: false, detail: t('Show changes')},
  {id: 'commit', name: 'commit', group: 'Commands', takesText: false, detail: t('Commit changes')},
  {id: 'pr', name: 'pr', group: 'Commands', takesText: false, detail: t('Create a pull request')},
  {id: 'worktree', name: 'worktree', group: 'Commands', takesText: false, detail: t('New worktree')},
  {id: 'fork', name: 'fork', group: 'Commands', takesText: false, detail: t('Fork from here')},
  {id: 'branches', name: 'branches', group: 'Commands', takesText: false, detail: t('Switch branches and checkpoints')},
  {id: 'rewind', name: 'rewind', group: 'Commands', takesText: false, detail: t('Rewind a message')},
  {id: 'undo', name: 'undo', group: 'Commands', takesText: false, detail: t('Undo last turn')},
  {id: 'redo', name: 'redo', group: 'Commands', takesText: false, detail: t('Redo turn')},
  {id: 'export', name: 'export', group: 'Commands', takesText: true, detail: t('Export the chat')},
  {id: 'terminal', name: 'terminal', group: 'Commands', takesText: false, detail: t('Continue in Terminal')},
  {id: 'continue', name: 'continue', group: 'Commands', takesText: true, detail: t('Continue a session')},
  {id: 'init', name: 'init', group: 'Commands', takesText: true, detail: t('Write AGENTS.md')},
  {id: 'agents', name: 'agents', group: 'Commands', takesText: false, detail: t('Manage agents')},
  {id: 'mcp', name: 'mcp', group: 'Commands', takesText: false, detail: t('Manage MCP servers')},
  {id: 'usage', name: 'usage', group: 'Commands', takesText: false, detail: t('Model usage')},
];

/** The commands that ask the page for one of the chat's actions (chat-actions.ts); their owners answer. */
export const SLASH_ACTIONS: Readonly<Record<string, ChatActionId>> = {
  review: 'review', diff: 'changes', commit: 'commit', pr: 'pr', worktree: 'worktree', fork: 'fork', rewind: 'rewind', undo: 'undo', redo: 'redo', export: 'export',
};

/** What `/init` asks the chat's agent: the repository's AGENTS.md, written by the agent that can read the code. */
export const INIT_PROMPT = t('Study this repository and write an AGENTS.md at its root for coding agents: how to build, test and run it, how it is laid out, its conventions, and what a newcomer would trip on. Keep it short and specific. If one exists, improve it and keep what still holds.');

const BUILT_IN = new Set<MenuItem>(COMMANDS);

/** assumed: an item matches when its name, or a tab's host, contains the query without regard to case. A built-in command
 * matches by its name alone: its detail only says what it does, and would match nearly anything typed. */
export function matching<Item extends MenuItem>(items: readonly Item[], query: string): Item[] {
  const needle = query.toLocaleLowerCase();
  return items.filter(item => [item.name, BUILT_IN.has(item) ? undefined : item.detail, item.keywords].some(text => text?.toLocaleLowerCase().includes(needle)));
}

/** The `/` list: the commands, then the skills a command of the same name does not already stand for (`/swarm` runs the swarm skill). */
export const slashList = (commands: readonly MenuItem[], skills: readonly MenuItem[]): MenuItem[] => {
  const named = new Set(commands.map(command => command.name));
  return [...commands, ...skills.filter(skill => !named.has(skill.name))];
};

/** The items under their group headings, in the order the groups first appear. */
export function grouped<Item extends MenuItem>(items: readonly Item[]): {group: string; items: Item[]}[] {
  const groups = new Map<string, Item[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  return [...groups].map(([group, members]) => ({group, items: members}));
}

/** ↑ and ↓ wrap; the first row is selected when the list opens or changes. */
export const movedSelection = (selected: number, count: number, step: 1 | -1): number => (count === 0 ? 0 : (selected + step + count) % count);

/** A command typed out, with the text after it: what `compact`, `feedback` and `goal` take as their instructions, comment or objective. */
export function commandIn(text: string): {command: string; rest: string} | undefined {
  const match = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const command = match && COMMANDS.find(known => known.id === match[1]);
  return command ? {command: command.id, rest: match[2]?.trim() ?? ''} : undefined;
}

/** The open tabs, kept five seconds per account and window; a bridge that is not connected reads as no tabs. */
export function tabCache<Tab>(list: (accountId: number, windowId: number) => Promise<Tab[]>, now: () => number) {
  const KEPT_MS = 5_000;
  const kept = new Map<string, {at: number; tabs: Promise<Tab[]>}>();
  return (accountId: number, windowId: number): Promise<Tab[]> => {
    const key = `${accountId}/${windowId}`;
    const entry = kept.get(key);
    if (entry && now() - entry.at < KEPT_MS) return entry.tabs;
    const tabs = list(accountId, windowId).catch(() => []);
    kept.set(key, {at: now(), tabs});
    return tabs;
  };
}
