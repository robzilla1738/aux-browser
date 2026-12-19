/** One switch per chat between the supplied text and Aux's, so a real-model comparison can run both
 * on the same tasks and a chat can be turned back until the text is accepted.
 *
 * The switch is one value, read once per chat where the prompt is built and passed to all three
 * places. Each chooser returns its `supplied` argument untouched (the same object) for `'supplied'`,
 * so that side is byte for byte what the build sends today. */
import {buildSystemPrompt} from './system.ts';
import type {SystemPromptOptions} from './system.ts';
import {subagentPrompt} from './subagents.ts';
import type {SubagentPromptOptions} from './subagents.ts';
import {withToolText} from './tools.ts';
import type {ToolDefinition, ToolTextOptions} from './tools.ts';

export type PromptSet = 'aux' | 'supplied';

/** The chat's prompt set from its stored value: `'aux'` or `'supplied'`; anything else gives `fallback`. */
export const promptSet = (value: unknown, fallback: PromptSet): PromptSet => value === 'aux' || value === 'supplied' ? value : fallback;

/** Place 1: the system prompt. `supplied` is what today's builder returned for this chat. */
export const chooseSystemPrompt = (set: PromptSet, supplied: string, options: SystemPromptOptions): string =>
  set === 'aux' ? buildSystemPrompt(options) : supplied;

/** Place 2: the tool list. `supplied` is the list as the tool modules built it. */
export const chooseTools = <T extends ToolDefinition>(set: PromptSet, supplied: readonly T[], options: ToolTextOptions = {}): readonly T[] =>
  set === 'aux' ? supplied.map(tool => withToolText(tool, options)) : supplied;

/** Place 3: a background or one-shot prompt. `own` is not built unless it is chosen. */
export const choosePrompt = (set: PromptSet, supplied: string, own: () => string): string => set === 'aux' ? own() : supplied;

/** Place 1 for a sub-agent: `supplied` is the child's prompt as today's builder makes it (the parent's
 * prompt and the supplied directive). */
export const chooseSubagentPrompt = (set: PromptSet, supplied: string, options: SubagentPromptOptions): string =>
  set === 'aux' ? subagentPrompt(options) : supplied;

/** What the hook knows about a chat when it applies the tool text. */
export interface ToolTextContext {
  /** `sessions.harness_id`: `coder` gets the background `bash` and the overwriting `write_file`. */
  readonly harnessId?: string;
  /** The profiles the chat's own `subagent` schema offers, and `MAX_ACTIVE_SUBAGENTS`. */
  readonly profiles?: readonly string[];
  readonly maxActive?: number;
  /** Whether Context Awareness is readable for this chat (false for incognito and onboarding chats). */
  readonly contextAwareness?: boolean;
  /** True once the chat's `bash` is Aux's own (`apps/daemon/src/tools/shell.ts`), which refuses the terminal form. */
  readonly auxShell?: boolean;
}

/** The `ToolTextOptions` for a chat, from what the hook knows of it: one place for every rule, so the
 * runtime passes facts and never decides a wording. */
export function toolTextOptions({harnessId, profiles, maxActive, contextAwareness = true, auxShell = false}: ToolTextContext = {}): ToolTextOptions {
  const coder = harnessId === 'coder';
  return {
    subagent: {...(profiles && {profiles}), ...(maxActive !== undefined && {maxActive})},
    bash: {background: coder, tty: !auxShell},
    writeFile: {overwrite: coder},
    historySearch: {contextAwareness},
  };
}
