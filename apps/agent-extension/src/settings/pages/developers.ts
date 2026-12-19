import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const ROWS = {
  cli: {title: t('Aux CLI'), description: t('Browse and run web tasks from Codex, Claude Code, and more.')},
  skills: {title: t('Aux Skills'), description: t('Allow agents to interact with Aux through CLI and skills')},
  mcp: {title: t('Enable Aux MCP server')},
  remote: {title: t('Allow remote sessions on this machine'), description: t('Start tasks on this Mac from your other devices. It keeps your sign-ins and browser activity here.')},
  tailscaleServe: {title: t('Tailscale Serve'), terms: ['tailscale', 'https', 'magicdns', 'tailnet']},
  routeOrder: {title: t('Route order'), terms: ['lan', 'tailscale', 'relay', 'failover']},
  routeFailover: {title: t('Always-on route failover'), description: t('Probe LAN, Tailscale, and Relay automatically and learn the fastest sealed route.')},
  runtimeVersion: {title: t('Current version'), description: t('The agent runtime ships with Aux: Node.js, Python, fast file search and other tools.'), terms: ['node', 'python', 'toolchain', 'shell']},
  developerMode: {title: t('Developer mode'), description: t('Enable unpacked extension tools. Only load extensions you trust.')},
  extensions: {title: t('Extensions'), description: t('Manage extension permissions or load your own extension.')},
  toolVisibility: {title: t('Tool visibility'), terms: ['zen', 'tools', 'steps', 'thoughts']},
  messageDetails: {title: t('Message details'), description: t('Choose what stays visible. Click … on a reply to see the rest.'),
    terms: ['footer', 'worked for', 'timestamp', 'TTFT', 'tok/s', 'tokens', 'cost', 'metadata', 'copy', 'read aloud', 'pin', 'exclude', 'widget', 'actions']},
  codeWrap: {title: t('Wrap lines'), description: t('Fit code blocks and file previews to the width of the pane.')},
  stripAiCoAuthoredBy: {title: t('Strip AI Co-Authored-By on merge'), description: t('Remove AI agent Co-Authored-By trailers when merging while keeping human co-authors.')},
  autoSettleOnPrMerge: {title: t('Auto-settle when PR merges'), description: t('Settle a thread automatically once its pull request is merged.')},
  autoSettleIdleDays: {title: t('Auto-settle idle threads'), description: t('Automatically settle inactive threads after a number of days.')},
  terminal: {title: t('Terminal')},
  terminalFont: {title: t('Font'), terms: ['terminal font', 'typeface', 'JetBrains Mono', 'OpenMono Nerd', 'Nerd Font', 'SF Mono', 'Menlo', 'Monaco', 'Courier New']},
  terminalFontSize: {title: t('Font size')},
  terminalLineHeight: {title: t('Line height')},
  terminalCursor: {title: t('Cursor')},
  terminalCursorBlink: {title: t('Blinking cursor')},
  continueAux: {title: t('/aux in your agents'), description: t('Type /aux in another tool’s session and Aux continues it as a chat, with everything so far. The tool closes, and the session goes on in Aux.')},
  diagnostics: {title: t('Daemon & renderer diagnostics'), description: t('Live memory usage, running child processes, trace latency, and synchronized heap snapshots.'), terms: ['heap', 'memory', 'cpu', 'trace', 'latency', 'processes']},
} as const;

export const CURSORS = [{value: 'bar', label: t('Bar')}, {value: 'block', label: t('Block')}, {value: 'underline', label: t('Underline')}] as const;
export const IDLE_SETTLE_CHOICES = [
  {value: 'off', label: t('Off')},
  {value: '7', label: t('7 days')},
  {value: '14', label: t('14 days')},
  {value: '30', label: t('30 days')},
] as const;

/** The words for the install buttons, which are also the actions' names. */
export const INSTALL_WORDS: Record<'Install' | 'Update' | 'Reinstall', string> = {Install: t('Install'), Update: t('Update'), Reinstall: t('Reinstall')};

export const DEVELOPERS: PageDefinition = {
  page: 'developers',
  title: t('Developers'),
  sections: [
    {title: t('Aux CLI'), fields: [ROWS.cli]},
    {title: t('Chat messages'), fields: [ROWS.toolVisibility, ROWS.messageDetails]},
    {title: t('Aux for other agents'), terms: ['skill & mcp', 'codex', 'claude code', 'cursor', 'mcp'], fields: [ROWS.skills, ROWS.mcp]},
    {title: t('CLI process pool'), fields: [
      {title: t('Warm agent CLIs'), terms: ['recycle', 'processes', t('Recycle all')]},
    ]},
    {title: t('Continue in Aux'), terms: ['/aux', 'continue', 'hand off', 'handoff', 'move session', 'claude code', 'codex', 'opencode', 'grok', 'cursor', 'droid'], fields: [ROWS.continueAux]},
    {title: t('Remote Control'), terms: ['phone', 'pair', 'pairing', 'pair phone', 'mobile', 'iphone', 'ipad', 'remote sessions', 'other devices', 'remote access'], fields: [ROWS.remote, ROWS.tailscaleServe, ROWS.routeOrder, ROWS.routeFailover]},
    {title: t('Agent runtime'), fields: [ROWS.runtimeVersion]},
    {title: t('Extensions'), fields: [ROWS.developerMode, ROWS.extensions]},
    {title: t('Code display'), fields: [ROWS.codeWrap]},
    {title: ROWS.terminal.title, fields: [ROWS.terminalFont, ROWS.terminalFontSize, ROWS.terminalLineHeight, ROWS.terminalCursor, ROWS.terminalCursorBlink]},
    {title: t('Git & workflow'), fields: [ROWS.stripAiCoAuthoredBy, ROWS.autoSettleOnPrMerge, ROWS.autoSettleIdleDays]},
    {title: t('Lifecycle hooks'), terms: [t('Add hook'), 'webhooks', 'PreToolUse', 'PostToolUse', 'SessionStart', 'SubagentStop'], fields: [
      {title: t('Repository hooks'), terms: ['trust hooks', 'aux.json', '.aux/hooks.json']},
    ]},
    {title: t('Diagnostics'), fields: [ROWS.diagnostics]},
    {title: t('FAQs'), fields: []},
  ],
};

export type Cli = {installed: boolean; updateAvailable: boolean; currentVersion?: string; latestVersion?: string; installCommand?: string; commandPath?: string; platform?: string | null};

/** The tile's main button, and what it asks before acting; a first install asks nothing. */
export function cliAction(cli: Cli | undefined): {label: 'Install' | 'Update' | 'Reinstall'; confirm?: {title: string; description: string; action: string}; done: string} {
  if (cli?.installed && cli.updateAvailable) return {label: 'Update', confirm: {title: t('Update Aux CLI?'), description: t('This will update Aux CLI from {1} to {2}.', cli.currentVersion, cli.latestVersion), action: t('Update')}, done: t('Aux CLI updated.')};
  if (cli?.installed) return {label: 'Reinstall', confirm: {title: t('Reinstall Aux CLI?'), description: t('This will link the bundled Aux CLI again and may overwrite your current CLI installation.'), action: t('Reinstall')}, done: t('Aux CLI installed.')};
  return {label: 'Install', done: t('Aux CLI installed.')};
}

/** Off while the state loads, while installing, and when the daemon reports no supported platform. */
export const isCliButtonOff = (cli: Cli | undefined, isInstalling: boolean): boolean => cli === undefined || isInstalling || !cli.platform;
export const updateLine = (cli: Cli | undefined): string | undefined => (cli?.updateAvailable && cli.latestVersion ? t('Aux CLI {1} is available.', cli.latestVersion) : undefined);

export const AGENTS = [
  {id: 'codex', name: 'Codex', folder: '~/.agents/skills'},
  {id: 'claude-code', name: 'Claude Code', folder: '~/.claude/skills'},
  {id: 'cursor', name: 'Cursor', folder: '~/.cursor/skills'},
  {id: 'opencode', name: 'OpenCode', folder: '~/.config/opencode/skills'},
] as const;

/** An install item is off while the CLI state loads, without the CLI, during an install, and for an agent not found here. */
export const isSkillItemOff = (id: string, state: {cli: Cli | undefined; isInstalling: boolean; found: readonly string[] | undefined}): boolean => !state.cli?.installed || state.isInstalling || (id !== 'general' && !(state.found ?? []).includes(id));

/** The agent tools `developers.checkAgentInstallations` found installed: its answer is `{agents: [{id, installed, …}], general}`. */
export const foundAgents = (reply: unknown): string[] =>
  ((reply as {agents?: {id?: unknown; installed?: unknown}[]} | undefined)?.agents ?? []).filter(agent => agent.installed === true && typeof agent.id === 'string').map(agent => agent.id as string);

export type SkillToast = {kind: 'success' | 'warning' | 'error'; title: string; description?: string};
/** The toast after an install: the daemon's own, which says what was written where, what was already current, what was
 * saved and what failed (D3); a daemon that sends none gets the plain line. */
export const skillToast = (id: string, reply: {toast?: SkillToast} | undefined): SkillToast =>
  reply?.toast ?? {kind: 'success', title: id === 'general' ? t('Skill installed to all available agents.') : t('Skill installed to {1}', AGENTS.find(agent => agent.id === id)?.name ?? id)};

/** The `mcp.json` the dialog shows, with the CLI's real path when it is known. */
export const mcpConfig = (cli: Cli | undefined): string => JSON.stringify({mcpServers: {aux: {command: cli?.commandPath ?? 'aux', args: ['mcp']}}}, null, 2);

/** An agent tool in `developers.auxMcpStatus` and `developers.setAuxMcp`'s answers: whether it is installed and has Aux's
 * server, `where` its config file is (from `~`), and why the last change couldn't be made. */
export type McpAgent = {id: string; label: string; installed: boolean; registered: boolean; where: string; error?: string};
export type McpState = {agents: McpAgent[]};
/** Each tool's mark, as the model picker draws it (kit/ProviderLogo.tsx). */
export const MCP_MARKS: Readonly<Record<string, string>> = {'claude-code': 'claude-code', codex: 'openai-codex', cursor: 'cursor-cli', opencode: 'opencode-cli', gemini: 'gemini-cli',
  grok: 'grok-cli', droid: 'droid-cli', antigravity: 'antigravity-cli', muse: 'muse-cli', pi: 'pi-cli'};

/** The tools the switch acts on. */
export const mcpAgents = (state: McpState | undefined): McpAgent[] => state?.agents.filter(agent => agent.installed) ?? [];
/** On when every installed tool has Aux, or the way it is turning (`turning`) while a change runs; it waits while one runs,
 * and has nothing to act on before the tools are known or when none is installed. */
export const mcpSwitch = (state: McpState | undefined, turning: boolean | undefined): {isOn: boolean; isDisabled: boolean} => {
  const agents = mcpAgents(state);
  return {isOn: turning ?? (agents.length > 0 && agents.every(agent => agent.registered)), isDisabled: turning !== undefined || !agents.length};
};
/** A tool's line: the file that has Aux, that it hasn't, what is happening to it, or why it couldn't be changed. */
export const mcpLine = (agent: McpAgent, turning: boolean | undefined): {text: string; isError: boolean} =>
  turning !== undefined && turning !== agent.registered ? {text: `${agent.label} · ${turning ? t('Adding…') : t('Removing…')}`, isError: false}
    : {text: `${agent.label} · ${agent.error ?? (agent.registered ? agent.where : t('Not added'))}`, isError: agent.error !== undefined};

/** `local`: on while the account is signed out, so there is no relay link; devices paired with this Mac alone (`direct.local`)
 * reach it on its network. */
export type RemoteStatus = {status: 'disabled' | 'local' | 'connecting' | 'connected' | 'errored'; deviceName?: string; error?: string;
  direct?: {available: boolean; enrolled: boolean; local?: boolean; listening: boolean; error?: string}};

/** The switch works signed in or out: signed out it pairs devices with this Mac alone, on its network. */
export function remoteSwitch(remote: RemoteStatus | undefined, isChanging: boolean): {isOn: boolean; isDisabled: boolean; tooltip: string} {
  const isOn = remote !== undefined && remote.status !== 'disabled';
  return {isOn, isDisabled: remote === undefined || isChanging, tooltip: isOn ? t('Only devices you pair with this Mac can start a session on it.') : t('Enable this to start browser tasks on this Mac from another device.')};
}

/** The box under the switch while Remote Control is on. A connected Mac serves only the devices paired with it (`paired`,
 * unknown until they are read), so with none it says so, and without the signed app's pairing it says that. */
export function remoteBox(remote: RemoteStatus | undefined, paired?: number): {line: string; command?: string; error?: string} | undefined {
  if (!remote || remote.status === 'disabled') return undefined;
  if (remote.status === 'connected' || remote.status === 'local') {
    const isLocal = remote.status === 'local';
    if (!remote.direct?.available) return {line: t('Private pairing is available in the signed Mac app.')};
    if (paired === undefined) return {line: t('Connecting…')};
    if (!paired) return {line: isLocal ? t('No device is paired with this Mac yet. Pair one on your network to start remote sessions.') : t('No device is paired with this Mac yet. Pair one to start remote sessions.')};
    const name = remote.deviceName, suffix = name ? ` · ${name}` : '';
    return {line: isLocal ? t('Ready for remote sessions on your network{1}', suffix) : t('Ready for remote sessions{1}', suffix),
      ...(name ? {command: `aux exec --host '${name.replaceAll("'", "'\\''")}' "Your task"`} : {})};
  }
  return {line: remote.status === 'connecting' ? t('Connecting…') : t('Error'), ...(remote.error ? {error: remote.error} : {})};
}

/** Quick while the link connects or pairing is still starting, slow once both are settled. */
/** A status and the number of the last change made here when it was asked for (a poll) or answered (a change). */
export type Numbered = {status: RemoteStatus; at: number};
/** What the switch shows: the change's reply until a poll asked after that reply answers. A poll already on its way when
 * the switch moved may carry the state from before it. */
export const shownRemote = (polled: Numbered | undefined, changed: Numbered | undefined): RemoteStatus | undefined =>
  changed && (!polled || polled.at < changed.at) ? changed.status : polled?.status;

/** How long a step that needs this Mac on the relay waits for it: about as long as the link takes to give up on an upgrade. */
export const REMOTE_WAIT_MS = 30_000;
/** Remote Control's status once this Mac is connected to the account through the relay (and `ready` says it is enough), as
 * a device pairing or a channel's setup needs it. `enable` returns before the link opens, so this asks until it has. A
 * status that waiting won't change (the service refused this Mac, or Remote Control is off) fails at once with its reason. */
export async function untilRemoteConnected(status: () => Promise<RemoteStatus>, ready: (remote: RemoteStatus) => boolean = () => true, waitMs = REMOTE_WAIT_MS): Promise<RemoteStatus> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const now = await status();
    if (now.status === 'connected' && ready(now)) return now;
    // Signed out (`local`) there is no relay link to wait for.
    const isSettled = now.status === 'errored' || now.status === 'disabled' || now.status === 'local';
    if (isSettled || Date.now() >= deadline) throw new Error(now.error || t('Remote Control couldn’t connect this Mac to your account. Check Settings › Developers, then try again.'));
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

export const remotePollMs = (remote: RemoteStatus | undefined): number =>
  remote?.status === 'connecting' || ((remote?.status === 'connected' || remote?.status === 'local') && remote.direct?.available === true && !remote.direct.listening && !remote.direct.error) ? 1_000 : 5_000;

// ---- Agent runtime

export type RuntimeStatus = {installed?: boolean; version?: string; latestVersion?: string; updateAvailable?: boolean};
export type RuntimeJob = {state: 'idle' | 'running' | 'succeeded' | 'failed'; percent?: number; error?: string; status?: RuntimeStatus};
export const RUNTIME_POLL_MS = 400;
export type RuntimeRow = {kind: 'failed'; error: string} | {kind: 'unused'} | {kind: 'version'; line: string; action: 'Install' | 'Update' | 'Reinstall'; percent: number | undefined};

export function runtimeRow(status: RuntimeStatus | undefined, job: RuntimeJob | undefined): RuntimeRow {
  if (job?.state === 'failed') return {kind: 'failed', error: job.error ?? ''};
  const isRunning = job?.state === 'running';
  if (!status?.installed && !isRunning) return {kind: 'unused'};
  const line = !status?.version ? t('Not installed') : status.updateAvailable && status.latestVersion ? t('{1} ({2} is available)', status.version, status.latestVersion) : status.version;
  return {kind: 'version', line, action: !status?.installed ? 'Install' : status.updateAvailable ? 'Update' : 'Reinstall', percent: isRunning ? (job.percent ?? 0) : undefined};
}

/** The three questions and their answers, as paragraphs and lists; `code` marks a command. Aux's own text. */
export const FAQS: {question: string; answer: (string | string[])[]}[] = [
  {
    question: t('How can I use Aux CLI?'),
    answer: [
      t('Choose the command that matches the task:'),
      [
        t('`aux ask "..."` sends one prompt to the agent’s ongoing chat and prints the reply. Anything that needs approval waits for you in Aux.'),
        t('`aux exec "..."` runs one prompt in a chat of its own and prints JSON. Anything that needs approval is refused unless you name it with `--allow`.'),
        t('`aux repl` is `aux ask`, one line at a time.'),
        t('`aux mcp` lets an MCP-compatible coding agent call Aux tools itself.'),
      ],
      t('Aux must be open. Run `aux --help`, `aux ask --help`, or `aux exec --help` for current command options.'),
    ],
  },
  {
    question: t('Can’t this already be done with Codex or Claude?'),
    answer: [t('Aux gives coding agents such as Codex, Claude, Cursor, and OpenCode access to your open tabs, Spaces, and the agent that works in the browser.'), t('For example, your coding agent can list your tabs, or hand Aux’s agent a check to run on a page with `aux ask`. Your passwords and cookies stay in Aux instead of being copied into prompts.')],
  },
  {
    question: t('What’s the difference between Aux CLI and MCP?'),
    answer: [
      t('Use `ask`, `exec`, `repl`, and `mcp` from a terminal or script. With MCP over stdio, compatible agents can discover and call `open`, `tabs`, `spaces`, `chats`, `status`, `resolve`, and `ask`.'),
      t('Use CLI commands for direct terminal work and repeatable scripts. Set up MCP for agents that need to find and call Aux tools themselves. Run `exec` from the CLI, where a person can choose what to approve with `--allow`.'),
    ],
  },
];

/** One tool's `/aux`, as `developers.checkContinueCommands` answers. */
export type ContinueTool = {id: string; name: string; found: boolean; state: 'installed' | 'outdated' | 'missing'; paths: string[]; error?: string};
export type ContinueResult = {id: string; name: string; outcome: 'installed' | 'updated' | 'unchanged' | 'failed'; backups: string[]; error?: string};

/** What a person types in each tool: Codex runs a skill by `$` and its name. */
const TYPED: Readonly<Record<string, string>> = {codex: '$aux'};

/** A tool's row: what it says and its one action. */
export function continueRow(tool: ContinueTool): {description: string; action: 'add' | 'update' | 'remove'} {
  const typed = TYPED[tool.id] ?? '/aux';
  if (tool.state === 'installed') return {description: t('Type {1} in {2} to continue the session in Aux.', typed, tool.name), action: 'remove'};
  if (tool.state === 'outdated') return {description: t('A newer {1} is ready for {2}.', typed, tool.name), action: 'update'};
  if (!tool.found) return {description: t('{1} isn’t set up on this Mac yet. Add {2} now and it’s there when it is.', tool.name, typed), action: 'add'};
  return {description: t('Adds {1} to {2}.', typed, tool.name), action: 'add'};
}

export const CONTINUE_ACTIONS: Record<'add' | 'update' | 'remove', string> = {add: t('Add'), update: t('Update'), remove: t('Remove')};

/** The toast after adding or updating: where it went, and any file of the person's that was saved beside it. */
export function continueToast(results: readonly ContinueResult[]): {kind: 'success' | 'warning' | 'error'; title: string; description?: string} {
  const failed = results.filter(result => result.outcome === 'failed'), done = results.filter(result => result.outcome !== 'failed');
  const names = (list: readonly ContinueResult[]) => list.map(result => result.name).join(', ');
  const saved = done.flatMap(result => result.backups).map(backup => t('Your earlier file is saved as {1}.', backup));
  const why = failed.map(result => t('{1}: {2}.', result.name, result.error ?? t('it could not be written')));
  const description = [...saved, ...why].join(' ');
  if (!results.length) return {kind: 'warning', title: t('No agent tools were found on this Mac.')};
  if (!done.length) return {kind: 'error', title: t('Could not add /aux.'), ...description ? {description} : {}};
  return {kind: failed.length ? 'warning' : 'success', title: t('/aux is ready in {1}.', names(done)), ...description ? {description} : {}};
}
