// The coding tools whose sessions Aux can continue, and the ways in to Continue in Aux (its address and its events): light
// enough for the command bar, which lists the sessions too, and for a page's first paint.
import {auxAddress} from '../platform/pages.ts';

export const TOOL_IDS = ['claude', 'codex', 't3', 'opencode', 'cursor', 'grok', 'droid', 'pi', 'muse', 'gemini', 'copilot', 'kiro', 'antigravity'] as const;
export type ToolId = (typeof TOOL_IDS)[number];

/* See THIRD_PARTY.md for applicable source credits. */
export const TOOLS: Readonly<Record<ToolId, {name: string; provider?: string}>> = {
  claude: {name: 'Claude Code', provider: 'claude-code'},
  codex: {name: 'Codex', provider: 'openai-codex'},
  t3: {name: 'T3 Code', provider: 't3-code'},
  opencode: {name: 'OpenCode', provider: 'opencode-cli'},
  cursor: {name: 'Cursor', provider: 'cursor-cli'},
  grok: {name: 'Grok Build', provider: 'grok-cli'},
  droid: {name: 'Droid', provider: 'droid-cli'},
  pi: {name: 'Pi', provider: 'pi-cli'},
  muse: {name: 'Muse Code', provider: 'muse-cli'},
  gemini: {name: 'Gemini CLI', provider: 'gemini-cli'},
  copilot: {name: 'Copilot CLI', provider: 'copilot-cli'},
  kiro: {name: 'Kiro', provider: 'kiro-cli'},
  antigravity: {name: 'Antigravity', provider: 'antigravity-cli'},
};
export const isTool = (tool: string): tool is ToolId => (TOOL_IDS as readonly string[]).includes(tool);
export const toolName = (tool: string, label?: string): string => (isTool(tool) ? TOOLS[tool].name : label || tool);
/** The tool a provider id runs, for a chat that started in Aux: its native session can go back to that tool too. */
export const toolOfProvider = (provider: string | undefined): ToolId | undefined =>
  provider === undefined ? undefined : provider.startsWith('openai-codex') ? 'codex' : TOOL_IDS.find(tool => TOOLS[tool].provider === provider);

/** What the sheet opens on: a folder (a Folder's key or path), a tool, and the session to show first. */
export type ContinueRequest = {folder?: string; tool?: string; session?: string};

/** The address that opens the sheet from outside a page (⌘K, the Library's + menu): the Chats page with the sheet over it. */
export function continueAddress(accountId: string | number, request: ContinueRequest = {}): string {
  const query = new URLSearchParams({continue: '1', ...Object.fromEntries(Object.entries(request).filter(([, value]) => value))});
  return auxAddress(`/u/${accountId}/tasks/?${query}`);
}

export const CONTINUE_EVENT = 'aux:continue-in-aux';
export const TERMINAL_EVENT = 'aux:continue-in-terminal';

/** Opens the Continue in Aux sheet in this page: every page that can show it listens (ContinueHost). */
export const openContinueInAux = (detail: ContinueRequest = {}): boolean => window.dispatchEvent(new CustomEvent(CONTINUE_EVENT, {detail}));
/** Continue in Terminal for a chat (plan 1.4): Aux lets go of the session and types its resume command into the chat's terminal. */
export const continueInTerminal = (chatId: string): boolean => window.dispatchEvent(new CustomEvent(TERMINAL_EVENT, {detail: {chatId}}));
