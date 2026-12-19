
export const DEFAULT_AGENT_TAB_GROUP = 'Agent Tabs';
const MAX_CONTROLLER_LENGTH = 32;

const KNOWN_TOOLS: Readonly<Record<string, string>> = {
  grok: 'Grok Build',
  'grok-cli': 'Grok Build',
  'grok-build': 'Grok Build',
  'grok build': 'Grok Build',
  'grok-code': 'Grok Build',
  'grok-mcp': 'Grok Build',
  claude: 'Claude Code',
  'claude-code': 'Claude Code',
  'claude code': 'Claude Code',
  'claude-cli': 'Claude Code',
  'claude-desktop': 'Claude',
  'claude desktop': 'Claude',
  codex: 'Codex',
  'codex-cli': 'Codex',
  'codex-mcp-client': 'Codex',
  'codex-mcp': 'Codex',
  'openai-codex': 'Codex',
  'openai codex': 'Codex',
  cursor: 'Cursor',
  'cursor-agent': 'Cursor',
  'cursor-vscode': 'Cursor',
  'cursor-cli': 'Cursor',
  'cursor-ide': 'Cursor',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  'antigravity-cli': 'Antigravity',
  opencode: 'OpenCode',
  'opencode-cli': 'OpenCode',
  'open-code': 'OpenCode',
  gemini: 'Gemini CLI',
  'gemini-cli': 'Gemini CLI',
  'gemini cli': 'Gemini CLI',
  droid: 'Droid',
  'factory-droid': 'Droid',
  'droid-cli': 'Droid',
  muse: 'Muse Code',
  'muse-code': 'Muse Code',
  'muse-cli': 'Muse Code',
  'muse code': 'Muse Code',
  pi: 'Pi',
  'pi-cli': 'Pi',
  'pi-coding-agent': 'Pi',
  windsurf: 'Windsurf',
  'codeium-windsurf': 'Windsurf',
  cline: 'Cline',
  'roo-code': 'Roo Code',
  roo: 'Roo Code',
  aider: 'Aider',
  copilot: 'Copilot',
  'copilot-cli': 'Copilot',
  'github-copilot': 'Copilot',
  kiro: 'Kiro',
  'kiro-cli': 'Kiro',
};

const IGNORED_CLIENTS = new Set(['aux', 'aux-cli', 'unknown', 'default', 'mcp', 'mcp-client', 'agent', 'agent tabs']);

/** Clean, human-readable controller name for a local or remote AI tool, or undefined when none/generic.
 * Preserves an already-capitalized paired-device short name like "Grok" (from remote/handler.ts) while
 * mapping raw CLI/MCP identifiers like "grok", "grok-build", or "claude-code" to their canonical labels. */
export function normalizeToolController(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return undefined;
  const withoutTabs = cleaned.replace(/\s+tabs?$/iu, '').trim() || cleaned;
  const key = withoutTabs.toLowerCase().replace(/_/g, '-');
  if (IGNORED_CLIENTS.has(key)) return undefined;
  // Keep an explicit capitalized short name like "Grok" from paired remote devices unchanged;
  // map lowercase/hyphenated identifiers ("grok", "grok-build", "claude-code", ...) to display names.
  if (withoutTabs === 'Grok') return 'Grok';
  const mapped = KNOWN_TOOLS[key] ?? KNOWN_TOOLS[key.replace(/\s+/g, '-')];
  if (mapped) return mapped;
  const short = withoutTabs.replace(/[\s._-]+bot$/iu, '').replace(/(?<=\p{Ll})Bot$/u, '').trim() || withoutTabs;
  if (IGNORED_CLIENTS.has(short.toLowerCase())) return undefined;
  const chars = [...short];
  return chars.length > MAX_CONTROLLER_LENGTH ? `${chars.slice(0, MAX_CONTROLLER_LENGTH - 1).join('').trimEnd()}…` : short;
}

/** Tab group folder title in Chrome/Aux for a tool controller, e.g. "Grok Build" -> "Grok Build tabs",
 * falling back to "Agent Tabs" when no specific tool controller is known. */
export function toolTabFolderTitle(controller: unknown): string {
  const normalized = normalizeToolController(controller);
  return normalized ? `${normalized} tabs` : DEFAULT_AGENT_TAB_GROUP;
}

const ENV_TOOL_MARKERS: readonly [string, string][] = [
  ['GROK_BUILD', 'Grok Build'],
  ['GROK_CLI', 'Grok Build'],
  ['CLAUDECODE', 'Claude Code'],
  ['CLAUDE_CODE_ENTRYPOINT', 'Claude Code'],
  ['CODEX_THREAD_ID', 'Codex'],
  ['CODEX_CI', 'Codex'],
  ['CODEX_SANDBOX', 'Codex'],
  ['CURSOR_AGENT', 'Cursor'],
  ['CURSOR_TRACE_ID', 'Cursor'],
  ['ANTIGRAVITY_AGENT', 'Antigravity'],
  ['AGY_SESSION_ID', 'Antigravity'],
  ['OPENCODE', 'OpenCode'],
  ['OPENCODE_CLIENT', 'OpenCode'],
  ['GEMINI_CLI', 'Gemini CLI'],
  ['DROID_CLI', 'Droid'],
  ['FACTORY_DROID', 'Droid'],
  ['MUSE_CODE', 'Muse Code'],
  ['PI_CODING_AGENT', 'Pi'],
  ['WINDSURF_SESSION', 'Windsurf'],
  ['AIDER_SESSION', 'Aider'],
];

/** Infers the calling local AI tool from environment variables when no explicit --client/controller was passed. */
export function detectToolFromEnv(env: Record<string, string | undefined>): string | undefined {
  for (const key of ['AUX_CLIENT_NAME', 'AUX_TOOL_NAME']) {
    const named = normalizeToolController(env[key]);
    if (named) return named;
  }
  for (const [key, label] of ENV_TOOL_MARKERS) {
    const value = env[key]?.trim();
    if (value && value !== '0' && value.toLowerCase() !== 'false') return label;
  }
  return undefined;
}
