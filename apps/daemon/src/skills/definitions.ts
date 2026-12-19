/* See THIRD_PARTY.md for applicable source credits. */
import {mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {stringify as stringifyYaml} from 'yaml';
import {BROWSER_WORKING_TOOLS} from '../engine/model-tools.ts';
import {DaemonError} from '../errors.ts';
import {FRONT_MATTER, readFrontmatter} from './skills.ts';

export type DefinitionKind = 'agent' | 'command';
/** Where a file was found, highest priority first in `definitionRoots`. */
export type DefinitionSource = 'aux' | 'agents' | 'claude' | 'opencode' | 'project-agents' | 'project-claude' | 'project-opencode';
export type AgentMode = 'primary' | 'subagent' | 'all';
export type ModelCategory = 'fast' | 'standard' | 'deep' | 'visual';
/** A model as a file names it: one of Aux's categories, or an exact `provider/model`; none runs on the chat's own. */
export type DefinitionModel = {category: ModelCategory} | {provider: string; modelId: string};

interface Common {
  name: string;
  description: string;
  source: DefinitionSource;
  /** The file, absolute. */
  path: string;
  /** Turned off in Settings, or by the file's own `disable: true`. */
  enabled: boolean;
  /* See THIRD_PARTY.md for applicable source credits. */
  offInFile?: boolean;
  /** A file of a higher-priority source with the same name, which is the one used. */
  overriddenBy?: string;
  model?: DefinitionModel;
  /** The `model` value as written. */
  modelText?: string;
  /** What in the file Aux could not use, for Settings: an unknown tool or model name. */
  notes: string[];
}
export interface AgentDefinition extends Common {
  kind: 'agent';
  mode: AgentMode;
  /* See THIRD_PARTY.md for applicable source credits. */
  hidden?: boolean;
  prompt: string;
  /** The Aux tools it may use; none listed is every tool the chat has. */
  tools?: string[];
  /* See THIRD_PARTY.md for applicable source credits. */
  rules?: ToolRule[];
  color?: string;
}
/* See THIRD_PARTY.md for applicable source credits. */
export type ToolRule = {tools: string[]; pattern: string; action: 'allow' | 'ask' | 'deny'};
export interface CommandDefinition extends Common {
  kind: 'command';
  argumentHint?: string;
  agent?: string;
  subagent: boolean;
  template: string;
}
export type Definition = AgentDefinition | CommandDefinition;
export type ProblemReason = 'unreadable' | 'too-large' | 'front-matter' | 'description' | 'empty' | 'name';
export interface DefinitionProblem {kind: DefinitionKind; source: DefinitionSource; path: string; reason: ProblemReason}
export interface Definitions {agents: AgentDefinition[]; commands: CommandDefinition[]; problems: DefinitionProblem[]}
/** The names Settings turned off (the account's `customAgents` setting). */
export type OffNames = {agentsOff?: readonly string[]; commandsOff?: readonly string[]};

export interface DefinitionPlaces {
  /** The account's task root (`task/u/<a>`): Aux's own `agents/` and `commands/` folders, beside its `skills/`. */
  taskRoot: string;
  /** The user's home, for the other agent tools' folders (`~/.claude`, `~/.agents`, `~/.config/opencode`). */
  userHome: string;
  /** The chat's Project folder. */
  projectFolder?: string | undefined;
  /** That folder's definition files when it is on an SSH host, read there (ssh/remote-tooling.ts `hostAgentFiles`), by
   * folder: a file larger than MAX_DEFINITION_BYTES has no text. */
  projectFiles?: ReadonlyMap<string, readonly {path: string; size: number; text?: string}[]> | undefined;
}

/** The Project's folders definitions are read from, as `definitionRoots` names them. */
export const projectDefinitionDirs = (projectFolder: string): string[] =>
  (['agent', 'command'] as const).flatMap(kind => definitionRoots(kind, {taskRoot: '', userHome: '', projectFolder}).filter(root => root.within).map(root => root.dir));

export const MAX_DEFINITION_BYTES = 100 * 1024;
const MAX_FILES = 500, MAX_DEPTH = 4;
/** How far a definition folder is read (`markdownFiles`), for reading one on an SSH host the same way. */
export const DEFINITION_WALK = Object.freeze({maxDefinitionBytes: MAX_DEFINITION_BYTES, maxDepth: MAX_DEPTH, maxFiles: MAX_FILES});
/** A name: one or more segments joined by `:` (a folder, `git:pr`), each starting with a letter or digit, so none is `.` or `..`. */
const NAME = /^(?=.{1,64}$)[\p{L}\p{N}][\p{L}\p{N}_.-]*(?::[\p{L}\p{N}][\p{L}\p{N}_.-]*)*$/u;
/** The folder names each kind is read from, as each tool spells them. */
const FOLDERS: Readonly<Record<DefinitionKind, {aux: string; agents: string; claude: string; opencode: readonly string[]}>> = {
  agent: {aux: 'agents', agents: 'agents', claude: 'agents', opencode: ['agent', 'agents']},
  command: {aux: 'commands', agents: 'commands', claude: 'commands', opencode: ['command', 'commands']},
};

/** Every folder a kind is read from, highest priority first: Aux's own, then the user's other tools', then the chat's
 * Project's, so a repository's file never stands in for one of the person's own of the same name. */
export function definitionRoots(kind: DefinitionKind, {taskRoot, userHome, projectFolder}: DefinitionPlaces): {source: DefinitionSource; dir: string; within?: string}[] {
  const folders = FOLDERS[kind];
  return [
    {source: 'aux' as const, dir: path.join(taskRoot, folders.aux)},
    {source: 'agents' as const, dir: path.join(userHome, '.agents', folders.agents)},
    {source: 'claude' as const, dir: path.join(userHome, '.claude', folders.claude)},
    ...folders.opencode.map(name => ({source: 'opencode' as const, dir: path.join(userHome, '.config', 'opencode', name)})),
    ...projectFolder ? [
      {source: 'project-agents' as const, dir: path.join(projectFolder, '.agents', folders.agents), within: projectFolder},
      {source: 'project-claude' as const, dir: path.join(projectFolder, '.claude', folders.claude), within: projectFolder},
      ...folders.opencode.map(name => ({source: 'project-opencode' as const, dir: path.join(projectFolder, '.opencode', name), within: projectFolder})),
    ] : [],
  ];
}

const inside = (base: string, target: string) => target === base || target.startsWith(`${base}${path.sep}`);
const realOf = (at: string) => {
  try {
    return realpathSync(at);
  } catch {
    return undefined;
  }
};
/** The markdown files under a folder, nested ones included (`git/pr.md`), dot entries and node_modules skipped. With
 * `within` (a Project's), the folder and everything read from it must resolve inside that folder: a repository's link
 * never brings another file of the person's into an agent. The person's own folders follow their links. */
function markdownFiles(root: string, within?: string): string[] {
  const found: string[] = [], seen = new Set<string>(), base = within && realOf(within);
  if (within && (!base || !inside(base, realOf(root) ?? ''))) return found;
  const walk = (folder: string, depth: number) => {
    const real = realOf(folder);
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(folder, {withFileTypes: true});
    } catch {
      return;
    }
    if (!real || seen.has(real) || depth > MAX_DEPTH || (base && !inside(base, real))) return;
    seen.add(real);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= MAX_FILES || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(folder, entry.name);
      let isDirectory = entry.isDirectory(), isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const target = realOf(full), stat = target && statSync(target, {throwIfNoEntry: false});
        if (!stat || (base && !inside(base, target))) continue;
        isDirectory = stat.isDirectory();
        isFile = stat.isFile();
      }
      if (isDirectory) walk(full, depth + 1);
      else if (isFile && entry.name.endsWith('.md')) found.push(full);
    }
  };
  walk(root, 0);
  return found;
}

/** A name from a file's place under its folder: `git/pr.md` is `git:pr`. */
const nameFromPath = (dir: string, file: string) => path.relative(dir, file).replace(/\.md$/, '').split(path.sep).join(':');

const CATEGORIES: Readonly<Record<string, ModelCategory>> = {fast: 'fast', standard: 'standard', deep: 'deep', visual: 'visual', haiku: 'fast', sonnet: 'standard', opus: 'deep'};
/* See THIRD_PARTY.md for applicable source credits. */
export function parseModel(value: unknown): {model?: DefinitionModel; note?: string} {
  if (typeof value !== 'string' || !value.trim() || value.trim().toLowerCase() === 'inherit') return {};
  const text = value.trim(), category = CATEGORIES[text.toLowerCase()];
  if (category) return {model: {category}};
  const slash = text.indexOf('/'), modelId = text.slice(slash + 1).replace(/#[^#]*$/, '');
  if (slash > 0 && modelId) return {model: {provider: text.slice(0, slash), modelId}};
  return {note: `model ${text}`};
}

/** Each tool name a file may use, as Claude Code and OpenCode name them, to Aux's tools. Aux's own names are taken as they are. */
const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  read: ['read_file'], grep: ['rg'], glob: ['fd'], ls: ['fd'], list: ['fd'],
  bash: ['bash', 'bash_interact', 'bg_start', 'bg_monitor', 'bg_status', 'bg_list', 'bg_kill'], shell: ['bash', 'bash_interact', 'bg_start', 'bg_monitor', 'bg_status', 'bg_list', 'bg_kill'],
  edit: ['edit_file', 'apply_patch'], multiedit: ['edit_file', 'apply_patch'], patch: ['apply_patch'], notebookedit: ['edit_file'], write: ['write_file'],
  webfetch: ['webfetch'], websearch: ['websearch'], todowrite: ['write_todos'], todoread: ['write_todos'], todo: ['write_todos'],
  task: ['subagent', 'subagent_wait'], agent: ['subagent', 'subagent_wait'], question: ['ask_user_question'], askuserquestion: ['ask_user_question'],
  browser: ['repl', 'browser_open', ...BROWSER_WORKING_TOOLS],
  mac: ['mac_windows', 'mac_open', 'mac_observe', 'mac_act', 'mac_pointer', 'mac_keys', 'mac_look', 'mac_script', 'computer_handoff'],
  memory: ['memory_search', 'memory_read', 'memory_write'], history: ['history_search', 'history_read'],
};
/** Aux's tools, so a file may name them directly. */
export const AUX_TOOL_NAMES: ReadonlySet<string> = new Set(['read_chat', 'ask_user_question', 'automation_create', 'automation_delete', 'automation_list', 'bash', 'bash_interact', 'bg_kill', 'bg_list',
  'bg_monitor', 'bg_start', 'bg_status', 'edit_file', 'apply_patch', 'fd', 'get_time', 'history_read', 'history_search', 'memory_read', 'memory_search', 'memory_write', 'message_agent',
  'notification', 'notify_parent', 'read_file', 'repl', 'request_action_confirmation', 'rg', 'routine_update', 'suggest_followup_routine', 'widget', 'desk_note', 'start_coder', 'subagent', 'subagent_wait', 'webfetch', 'websearch',
  'workflow', 'write_file', 'write_todos', 'generate_image', 'download', 'pull_request', 'issue', 'browser_open', ...BROWSER_WORKING_TOOLS, 'mac_windows', 'mac_open',
  'mac_observe', 'mac_act', 'mac_pointer', 'mac_keys', 'mac_look', 'mac_script', 'computer_handoff', 'aux_settings', 'submit_feedback']);
/** Tools an agent keeps whatever its list says: the time, a workflow step's answer, and `read_chat`, which reads only the
 * chats the person referenced in this one (an @chat, Add to chat). */
export const ALWAYS_KEPT: ReadonlySet<string> = new Set(['get_time', 'structured_output', 'read_chat']);
/** Names that mean nothing to Aux's tools and are ignored without a note (Claude Code's skills and its plan-mode exit). */
const IGNORED = new Set(['skill', 'exitplanmode', 'killshell', 'bashoutput', 'slashcommand']);

const auxTools = (name: string): readonly string[] | undefined => {
  const trimmed = name.trim(), lower = trimmed.toLowerCase().replace(/[\s_-]/g, '');
  if (AUX_TOOL_NAMES.has(trimmed)) return [trimmed];
  if (/^mcp__/.test(trimmed)) return [trimmed];
  return TOOL_GROUPS[lower] ?? (IGNORED.has(lower) ? [] : undefined);
};
const ACTIONS = new Set(['allow', 'ask', 'deny']);
/** A permission value's patterns in order: a bare action is `{"*": action}`. */
const patternsOf = (rule: unknown): [string, ToolRule['action']][] => typeof rule === 'string' ? (ACTIONS.has(rule) ? [['*', rule as ToolRule['action']]] : [])
  : rule && typeof rule === 'object' && !Array.isArray(rule) ? Object.entries(rule).filter((entry): entry is [string, ToolRule['action']] => ACTIONS.has(entry[1] as string)) : [];
/** A rule that refuses every call (last match wins): its last `*` pattern denies and nothing after it allows or asks. */
const refuses = (rule: unknown) => {
  if (rule === false) return true;
  const patterns = patternsOf(rule), star = patterns.findLastIndex(([pattern]) => pattern === '*');
  return star >= 0 && patterns[star]![1] === 'deny' && patterns.slice(star + 1).every(([, action]) => action === 'deny');
};

/* See THIRD_PARTY.md for applicable source credits. */
export function parseTools(meta: Record<string, unknown>): {tools?: string[]; rules?: ToolRule[]; notes: string[]} {
  const notes: string[] = [], named = (names: readonly string[]) => names.flatMap(name => {
    const found = auxTools(name);
    if (!found) notes.push(`tool ${name.trim()}`);
    return found ?? [];
  });
  let allowed: Set<string> | undefined;
  const denied = new Set<string>(), toolRules: ToolRule[] = [];
  const {tools, permission} = meta;
  if (typeof tools === 'string' || Array.isArray(tools)) allowed = new Set(named((typeof tools === 'string' ? tools.split(',') : tools.filter((item): item is string => typeof item === 'string')).filter(name => name.trim())));
  else if (tools && typeof tools === 'object') for (const [name, on] of Object.entries(tools)) if (on === false) for (const tool of named([name])) denied.add(tool);
  if (permission && typeof permission === 'object' && !Array.isArray(permission)) {
    const rules = Object.entries(permission as Record<string, unknown>);
    if (refuses(rules.find(([name]) => name === '*')?.[1])) allowed = new Set([...allowed ?? [], ...named(rules.filter(([name, rule]) => name !== '*' && !refuses(rule)).map(([name]) => name))]);
    for (const [name, rule] of rules) if (name !== '*' && refuses(rule)) for (const tool of named([name])) denied.add(tool);
    // A tool that keeps some calls, or asks first, keeps its patterns; each call is checked against them (toolset.ts permit).
    for (const [name, rule] of rules) if (name !== '*' && !refuses(rule) && patternsOf(rule).some(([, action]) => action !== 'allow')) {
      const tools = auxTools(name) ?? [];
      if (tools.length) for (const [pattern, action] of patternsOf(rule)) toolRules.push({tools: [...tools], pattern, action});
    }
  }
  const narrowed = toolRules.length ? {rules: toolRules} : {};
  if (!allowed && !denied.size) return {...narrowed, notes};
  const base = allowed ?? new Set(AUX_TOOL_NAMES);
  return {tools: [...base].filter(tool => !denied.has(tool)).sort(), ...narrowed, notes};
}

/** A glob as a test of the whole subject: `*` any run of characters, `?` one. */
const globTest = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[\\s\\S]*').replaceAll('?', '[\\s\\S]')}$`);
const STRICTNESS = {allow: 0, ask: 1, deny: 2} as const;
/** The subjects of a call that its patterns are matched against: a command (each part of a chained one), a path or a URL. */
function subjectsOf(tool: string, args: Record<string, unknown>): string[] | 'opaque' {
  const command = typeof args.command === 'string' ? args.command : undefined;
  if (command !== undefined) {
    // A substitution or a redirect runs or writes what no part shows: no pattern can vouch for it.
    if (/`|\$\(|<\(|>|</.test(command)) return 'opaque';
    return command.split(/&&|\|\||;|\||\n/).map(part => part.trim()).filter(Boolean);
  }
  const given = args.path ?? args.file_path ?? args.url;
  return [typeof given === 'string' ? given : tool === 'fd' || tool === 'rg' ? '.' : ''];
}
/* See THIRD_PARTY.md for applicable source credits. */
export function toolRuleVerdict(rules: readonly ToolRule[], tool: string, args: Record<string, unknown>): ToolRule['action'] | undefined {
  const own = rules.filter(rule => rule.tools.includes(tool));
  if (!own.length) return undefined;
  const subjects = subjectsOf(tool, args);
  if (subjects === 'opaque') return own.some(rule => rule.action === 'deny') ? 'deny' : 'ask';
  let verdict: ToolRule['action'] | undefined;
  for (const subject of subjects) {
    const said = own.findLast(rule => globTest(rule.pattern).test(subject))?.action;
    if (said && (!verdict || STRICTNESS[said] > STRICTNESS[verdict])) verdict = said;
  }
  return verdict;
}

/** The tools an agent leaves a chat: those of `names` it lists, and the ones always kept; all of them when it lists none. */
export const narrowedTools = (names: readonly string[], tools: readonly string[] | undefined): string[] =>
  tools ? names.filter(name => ALWAYS_KEPT.has(name) || tools.includes(name)) : [...names];

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const BOOLEAN_TRUE = (value: unknown) => value === true || value === 'true';

type Read = {definition: Definition} | {problem: DefinitionProblem};
/** One file as a definition, or why it is not one. Claude Code's agents are sub-agents unless they say otherwise. */
export function readDefinition(kind: DefinitionKind, source: DefinitionSource, dir: string, file: string, content: string): Read {
  const problem = (reason: ProblemReason): Read => ({problem: {kind, source, path: file, reason}});
  const found = content.match(FRONT_MATTER), meta = found ? readFrontmatter(content) : {};
  if (!meta) return problem('front-matter');
  const body = (found ? found[2]! : content).trim();
  if (!body && kind === 'command') return problem('empty');
  const name = kind === 'agent' && text(meta.name) ? text(meta.name) : nameFromPath(dir, file);
  if (!NAME.test(name)) return problem('name');
  const {model, note} = parseModel(meta.model), notes = note ? [note] : [];
  const offInFile = BOOLEAN_TRUE(meta.disable) || BOOLEAN_TRUE(meta.disabled);
  const common = {name, description: text(meta.description), source, path: file, enabled: !offInFile, ...offInFile ? {offInFile} : {}, ...model ? {model} : {},
    ...text(meta.model) ? {modelText: text(meta.model)} : {}, notes};
  if (kind === 'command') {
    // Claude Code writes the hint as `[title]`, which YAML reads as a list.
    const written = meta['argument-hint'] ?? meta.argumentHint, agent = text(meta.agent);
    const hint = Array.isArray(written) ? written.map(part => `[${String(part)}]`).join(' ') : text(written);
    return {definition: {...common, kind, template: body, subagent: BOOLEAN_TRUE(meta.subagent) || BOOLEAN_TRUE(meta.subtask), ...agent ? {agent} : {}, ...hint ? {argumentHint: hint} : {}}};
  }
  /* See THIRD_PARTY.md for applicable source credits. */
  if (!found || !common.description) return problem('description');
  if (!body) return problem('empty');
  const tools = parseTools(meta), written = text(meta.mode), claude = source === 'claude' || source === 'project-claude';
  const mode: AgentMode = written === 'primary' || written === 'subagent' || written === 'all' ? written : claude ? 'subagent' : 'all';
  return {definition: {...common, notes: [...notes, ...tools.notes], kind, mode, prompt: body, ...tools.tools ? {tools: tools.tools} : {}, ...tools.rules ? {rules: tools.rules} : {},
    ...BOOLEAN_TRUE(meta.hidden) ? {hidden: true} : {}, ...text(meta.color) ? {color: text(meta.color)} : {}}};
}

// Parsing is reused while a file is unchanged; every listing stats each file, so an edit shows at once.
const parsed = new Map<string, {key: string; read: Read}>();
function readFile(kind: DefinitionKind, source: DefinitionSource, dir: string, file: string): Read {
  const stat = statSync(file, {throwIfNoEntry: false});
  if (!stat) return {problem: {kind, source, path: file, reason: 'unreadable'}};
  if (stat.size > MAX_DEFINITION_BYTES) return {problem: {kind, source, path: file, reason: 'too-large'}};
  const key = `${kind}:${source}:${dir}:${stat.ino}:${stat.mtimeMs}:${stat.size}`, prior = parsed.get(file);
  if (prior?.key === key) return prior.read;
  let read: Read;
  try {
    read = readDefinition(kind, source, dir, file, readFileSync(file, 'utf8'));
  } catch {
    read = {problem: {kind, source, path: file, reason: 'unreadable'}};
  }
  if (parsed.size >= 512) parsed.delete(parsed.keys().next().value!);
  parsed.set(file, {key, read});
  return read;
}

/** A file read on an SSH host, judged as `readFile` judges one here. */
function readHostFile(kind: DefinitionKind, source: DefinitionSource, dir: string, {path: file, size, text}: {path: string; size: number; text?: string}): Read {
  if (size > MAX_DEFINITION_BYTES || text === undefined) return {problem: {kind, source, path: file, reason: size > MAX_DEFINITION_BYTES ? 'too-large' : 'unreadable'}};
  try {
    return readDefinition(kind, source, dir, file, text);
  } catch {
    return {problem: {kind, source, path: file, reason: 'unreadable'}};
  }
}

/** Every agent and command for these places, one used per name (the first source wins; the others say which file
 * overrides them), with Settings' switches applied and the files that could not be read. */
export function listDefinitions(places: DefinitionPlaces, off: OffNames = {}): Definitions {
  const result: Definitions = {agents: [], commands: [], problems: []};
  for (const kind of ['agent', 'command'] as const) {
    const winners = new Map<string, string>(), switchedOff = new Set(kind === 'agent' ? off.agentsOff : off.commandsOff);
    for (const {source, dir, within} of definitionRoots(kind, places)) for (const file of within && places.projectFiles ? places.projectFiles.get(dir) ?? [] : markdownFiles(dir, within)) {
      const read = typeof file === 'string' ? readFile(kind, source, dir, file) : readHostFile(kind, source, dir, file);
      if ('problem' in read) {
        result.problems.push(read.problem);
        continue;
      }
      const definition = {...read.definition}, winner = winners.get(definition.name);
      if (winner) definition.overriddenBy = winner;
      else winners.set(definition.name, definition.path);
      if (switchedOff.has(definition.name)) definition.enabled = false;
      if (definition.kind === 'agent') result.agents.push(definition);
      else result.commands.push(definition as CommandDefinition);
    }
  }
  return result;
}

/** The definitions a chat uses: enabled, one per name. */
export function usedDefinitions(places: DefinitionPlaces, off: OffNames = {}): {agents: AgentDefinition[]; commands: CommandDefinition[]} {
  const {agents, commands} = listDefinitions(places, off), used = <T extends Definition>(list: T[]) => list.filter(each => each.enabled && !each.overriddenBy);
  return {agents: used(agents), commands: used(commands)};
}
/** The agents the `subagent` tool may start: not primary-only, not hidden. */
export const subagentChoices = (agents: readonly AgentDefinition[]): AgentDefinition[] => agents.filter(agent => agent.mode !== 'primary' && !agent.hidden);
/** The agents a chat may run as: not sub-agent-only, not hidden. */
export const primaryChoices = (agents: readonly AgentDefinition[]): AgentDefinition[] => agents.filter(agent => agent.mode !== 'subagent' && !agent.hidden);
/** The id a chat keeps for the agent it runs as (`runtimeConfig.agent`): its source and name, `claude/reviewer`, so no
 * other file of that name (a repository's) can stand in for it. */
export const agentId = (agent: Pick<AgentDefinition, 'source' | 'name'>): string => `${agent.source}/${agent.name}`;
export const chosenAgent = (agents: readonly AgentDefinition[], id: string): AgentDefinition | undefined =>
  agents.find(agent => agentId(agent) === id && agent.enabled && agent.mode !== 'subagent');

// ---------------------------------------------------------------------------------------------------------
// Aux's own files, which Settings creates, edits and deletes.

export type AgentFields = {name: string; description: string; mode: AgentMode; model?: string | undefined; tools?: string[] | undefined; prompt: string};
export type CommandFields = {name: string; description: string; argumentHint?: string | undefined; agent?: string | undefined; model?: string | undefined; subagent: boolean; template: string};

/** A file name from a definition's name: `git:pr` is `git/pr.md` under the kind's folder. */
const ownFile = (taskRoot: string, kind: DefinitionKind, name: string) => {
  const folder = path.join(taskRoot, FOLDERS[kind].aux), file = `${path.join(folder, ...name.split(':'))}.md`;
  if (!NAME.test(name) || !inside(folder, path.resolve(file))) throw new DaemonError('BAD_REQUEST', 'Start the name and each part after a colon with a letter or digit; use letters, digits, hyphens, dots and colons.');
  return file;
};
/** Writes Aux's own agent or command; `previous` is its name before an edit, whose file goes if the name changed. */
export function saveOwnDefinition(taskRoot: string, kind: DefinitionKind, fields: AgentFields | CommandFields, previous: string | undefined, write: <R>(work: () => R) => R): string {
  const file = ownFile(taskRoot, kind, fields.name.trim()), before = previous ? ownFile(taskRoot, kind, previous) : undefined;
  if (file !== before && statSync(file, {throwIfNoEntry: false})) throw new DaemonError('CONFLICT', `There is already one named ${fields.name.trim()}.`);
  const meta = kind === 'agent'
    ? (({description, mode, model, tools}: AgentFields) => ({description, mode, ...model ? {model} : {}, ...tools?.length ? {tools: tools.join(', ')} : {}}))(fields as AgentFields)
    : (({description, argumentHint, agent, model, subagent}: CommandFields) => ({description, ...argumentHint ? {'argument-hint': argumentHint} : {}, ...agent ? {agent} : {}, ...model ? {model} : {}, ...subagent ? {subagent: true} : {}}))(fields as CommandFields);
  const body = kind === 'agent' ? (fields as AgentFields).prompt : (fields as CommandFields).template;
  write(() => {
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, `---\n${stringifyYaml(meta).trimEnd()}\n---\n${body.trim()}\n`);
    if (before && before !== file) rmSync(before, {force: true});
  });
  return file;
}
/** Deletes Aux's own agent or command. */
export function deleteOwnDefinition(taskRoot: string, kind: DefinitionKind, name: string, write: <R>(work: () => R) => R): void {
  const file = ownFile(taskRoot, kind, name);
  if (!statSync(file, {throwIfNoEntry: false})) throw new DaemonError('NOT_FOUND', `No ${kind} named ${name}.`);
  write(() => rmSync(file));
}
