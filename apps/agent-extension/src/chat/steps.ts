import type {CliAgentCall, ImageBlock} from './messages.ts';
import type {Step, ToolStep} from './rows.ts';
import {isSpawn} from './view/subagents.ts';
import {t} from '../strings/t.ts';

const IMPORTANCE = {'file-edit': 1, 'settings-change': 1, skill: 2, image: 2, 'web-search': 3, 'web-read': 3, 'memory-search': 3, 'history-search': 3, 'file-read': 4, 'file-search': 4, command: 4,
  'settings-read': 4, action: 5, browse: 5, mac: 5, mcp: 5, lookup: 5, tool: 5} as const;
export type ActivityKind = keyof typeof IMPORTANCE;

/** `name`: the one thing a kind's steps were about, where the summary can name it (a skill, a setting changed). */
type ActivityPart = {kind: ActivityKind; count: number; added: number; removed: number; name?: string};
export type ActivitySummary = {parts: ActivityPart[]; more: number; all: ActivityPart[]};
export type StepLine = {kind: 'step'; step: Step} | {kind: 'summary'; key: string; steps: ToolStep[]; summary: ActivitySummary} | {kind: 'subagents'; key: string; steps: ToolStep[]};

const MOST_STEPS_IN_A_GROUP = 200;
const KINDS_NAMED = 3;
// `getMcpTools`: a coding CLI looking up what an MCP server offers (Grok's), before it calls a tool there.
const KIND_BY_TOOL: Readonly<Record<string, ActivityKind>> = {websearch: 'web-search', write_file: 'file-edit', edit_file: 'file-edit', apply_patch: 'file-edit', webfetch: 'web-read', memory_search: 'memory-search', browsing_history_search: 'history-search', repl: 'action', bash: 'command', browser: 'browse', getMcpTools: 'lookup'};

export const isSkillRead = (step: ToolStep): boolean => step.name === 'read_file' && (stepPath(step.arguments).endsWith('SKILL.md') || typeof step.result?.details?.skillName === 'string');

/** The kind of a step that can be folded into a summary line, or nothing for one that is shown by itself. */
export function activityKind(step: Step): ActivityKind | undefined {
  // Only a step that finished without anything worth showing is folded: thinking, a failure and a step still going are not.
  if (step.kind !== 'tool' || step.state !== 'done') return undefined;
  if (step.name === 'read_file') return isSkillRead(step) ? 'skill' : 'file-read';
  if (step.name.startsWith('mac_')) return picturesOf(step).length ? undefined : 'tool';
  return step.name.startsWith('mcp__') ? 'mcp' : KIND_BY_TOOL[step.name];
}

/** Tools a turn's summary leaves out: waiting, asking and keeping a list say nothing of what was done. */
const UNSAID = new Set(['get_time', 'subagent_wait', 'write_todos', 'ask_user_question', 'request_action_confirmation', 'suggest_followup_routine', 'attach_image']);

/** What a finished step did, for a turn's summary (6.4): its quiet kind, else what its tool does. Nothing for thinking, a
 * failure, a step still going, a sub-agent (the fold counts those) or a tool the summary leaves out. */
export function workKind(step: Step): ActivityKind | undefined {
  if (step.kind !== 'tool' || step.state !== 'done' || isSpawn(step) || UNSAID.has(step.name)) return undefined;
  if (step.name === 'aux_settings') {
    const changes = settingsChange(step);
    return changes === undefined ? 'tool' : changes ? 'settings-change' : 'settings-read';
  }
  if (step.name.startsWith('mac_')) return 'mac';
  if (step.name.startsWith('browser_')) return 'browse';
  if (step.name === 'rg' || step.name === 'fd') return 'file-search';
  if (step.name === 'generate_image') return 'image';
  return activityKind(step) ?? 'tool';
}

/** Whether an `aux_settings` step changed something: a `set` does; a `call` as its result says (`details.changes`, the
 * daemon's own answer). A call recorded before the daemon said is unknown. */
export function settingsChange(step: ToolStep): boolean | undefined {
  if (step.arguments.action === 'set') return true;
  if (step.arguments.action !== 'call') return false;
  const changes = step.result?.details?.changes;
  return typeof changes === 'boolean' ? changes : undefined;
}

/** A setting or procedure in plain words: `defaultModel` is "default model", `models.listAvailable` "models list
 * available"; a browser setting drops its prefix. */
export const settingName = (target: string): string => target.replace(/^browser\./, '').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('.', ' ').toLowerCase();

/** The pictures a step's result carries (mac_look's window): they stand under the step, so it is not folded. */
export const picturesOf = (step: ToolStep): ImageBlock[] => (step.result?.content ?? []).filter((block): block is ImageBlock => block.type === 'image');

export const patchedFiles = ({input}: ToolStep['arguments']): string[] => typeof input === 'string'
  ? [...new Set([...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1]!.trim()))] : [];

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A file step's path: Aux's own `path`, or the `file_path` and `notebook_path` a coding CLI's tools name it by. */
export const stepPath = (args: ToolStep['arguments']): string => text(args.path) || text(args.file_path) || text(args.notebook_path);

const linesOf = (value: string): string[] => (value ? value.replace(/\n$/, '').split('\n') : []);
/** Past this many lines changed on either side, a replacement is drawn as all out, then all in. */
const MOST_COMPARED = 400;

/** One replacement as a hunk with no line numbers: the lines both sides share as context, and between them what it took
 * out and what it put in (the longest common run of lines, as a diff tool finds it). */
function replacement(before: string, after: string): string {
  const a = linesOf(before), b = linesOf(after);
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const left = a.slice(start, a.length - end), right = b.slice(start, b.length - end);
  const middle: string[] = [];
  if (left.length > MOST_COMPARED || right.length > MOST_COMPARED) middle.push(...left.map(line => `-${line}`), ...right.map(line => `+${line}`));
  else {
    // common[i][j]: the longest run shared by left from i and right from j.
    const common = Array.from({length: left.length + 1}, () => new Array<number>(right.length + 1).fill(0));
    for (let i = left.length - 1; i >= 0; i--)
      for (let j = right.length - 1; j >= 0; j--) common[i]![j] = left[i] === right[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    let i = 0, j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) (middle.push(` ${left[i]}`), i++, j++);
      else if (i < left.length && (j === right.length || common[i + 1]![j]! >= common[i]![j + 1]!)) middle.push(`-${left[i++]}`);
      else middle.push(`+${right[j++]}`);
    }
  }
  return ['@@', ...a.slice(0, start).map(line => ` ${line}`), ...middle, ...a.slice(a.length - end).map(line => ` ${line}`)].join('\n');
}

/** What an edit changed, as a unified diff: its result's (Aux's own tools), the CLI's own (Codex), or, for a coding CLI's
 * edit that came with none, made from the replacements it asked for; a write's content is all added. */
export function diffOf(step: ToolStep): string {
  const recorded = text(step.result?.details?.diff) || text(step.arguments.diff);
  if (recorded) return recorded;
  const args = step.arguments;
  if (step.name === 'write_file') return text(args.content) ? replacement('', text(args.content)) : '';
  // Aux's `edits` ({oldText, newText}), Claude Code's MultiEdit `edits` ({old_string, new_string}) or its one Edit.
  const edits = (Array.isArray(args.edits) ? args.edits : 'old_string' in args || 'new_string' in args ? [args] : []) as Record<string, unknown>[];
  return edits.map(edit => replacement(text(edit.oldText ?? edit.old_string), text(edit.newText ?? edit.new_string))).filter(hunk => hunk !== '@@').join('\n');
}

/** Where a file a step names is, for opening it: as named when that is a full path; else the file its tool reports writing
 * when that is the one (Aux's own tools name it from the folder they ran in); else in the folder a coding CLI ran in (its
 * worktree or Project, which its result records); else as named, which the page takes from the chat's own folder. */
export function fileLocation(step: ToolStep, file: string): string {
  if (file.startsWith('/')) return file;
  const named = file.replace(/^(?:\.\/)+/, ''), written = text((step.result?.details?.auxFile as {path?: unknown} | undefined)?.path);
  if (written.endsWith(`/${named}`)) return written;
  const folder = text(step.result?.details?.cwd);
  return folder ? `${folder.replace(/\/+$/, '')}/${named}` : file;
}

/** The lines an edit added and removed (the `+++`, `---` and `@@` lines left out). */
export function editedLines(step: ToolStep): {added: number; removed: number} {
  const changed = diffOf(step).split('\n').filter(line => /^[+-]/.test(line) && !/^(\+\+\+|---)( |$)/.test(line));
  return {added: changed.filter(line => line.startsWith('+')).length, removed: changed.filter(line => line.startsWith('-')).length};
}

/** The setting or procedure an `aux_settings` step names. */
const settingsTarget = (step: ToolStep): string => text(step.arguments.key) || text(step.arguments.procedure);

/** What a step is counted by: a file by its path, a page by its address, a skill by its path, a setting by its key;
 * anything else is counted per call. */
const thingOf = (step: ToolStep): string => stepPath(step.arguments) || text(step.arguments.url) || (step.name === 'aux_settings' ? settingsTarget(step) : '') || step.id;

/** The one thing a kind's steps were about, where a summary names it: a skill, a setting changed. */
function nameOf(step: ToolStep): string {
  if (isSkillRead(step)) return text(step.result?.details?.skillName) || (stepPath(step.arguments).split('/').at(-2) ?? '');
  return step.name === 'aux_settings' && settingsChange(step) ? settingName(settingsTarget(step)) : '';
}

/** Steps summed up by kind (`kindOf`: the quiet kinds a summary line folds, or `workKind` for a whole turn). */
export function summarize(steps: readonly ToolStep[], kindOf: (step: ToolStep) => ActivityKind | undefined = activityKind): ActivitySummary {
  const kinds: ActivityKind[] = [];
  for (const step of steps) {
    const kind = kindOf(step);
    if (kind && !kinds.includes(kind)) kinds.push(kind);
  }
  // By importance, ties by which appeared first.
  const all = [...kinds]
    .sort((a, b) => IMPORTANCE[a] - IMPORTANCE[b] || kinds.indexOf(a) - kinds.indexOf(b))
    .map(kind => {
      const ofKind = steps.filter(step => kindOf(step) === kind);
      const lines = kind === 'file-edit' ? ofKind.map(editedLines) : [];
      const count = new Set(ofKind.map(thingOf)).size, name = count === 1 ? nameOf(ofKind[0]!) : '';
      return {kind, count, added: lines.reduce((sum, each) => sum + each.added, 0), removed: lines.reduce((sum, each) => sum + each.removed, 0), ...(name ? {name} : {})};
    });
  return {parts: all.slice(0, KINDS_NAMED), more: Math.max(0, all.length - KINDS_NAMED), all};
}

/** A group's steps as the lines to draw: runs of two or more quiet steps become one summary line. */
export function stepLines(steps: readonly Step[]): StepLine[] {
  const lines: StepLine[] = [];
  let quiet: ToolStep[] = [];
  const flush = () => {
    if (quiet.length === 1) lines.push({kind: 'step', step: quiet[0]!});
    else if (quiet.length) lines.push({kind: 'summary', key: `summary/${quiet[0]!.id}`, steps: quiet, summary: summarize(quiet)});
    quiet = [];
  };
  for (const step of steps) {
    if (step.kind === 'tool' && isSpawn(step)) {
      flush();
      const last = lines.at(-1);
      if (last?.kind === 'subagents') last.steps.push(step);
      else lines.push({kind: 'subagents', key: `subagents/${step.id}`, steps: [step]});
      continue;
    }
    if (activityKind(step) === undefined) {
      flush();
      lines.push({kind: 'step', step});
      continue;
    }
    if (quiet.length === MOST_STEPS_IN_A_GROUP) flush();
    quiet.push(step as ToolStep);
  }
  flush();
  return lines;
}

const counted = (count: number, one: string, many: string) => (count === 1 ? one : many.replace('{n}', String(count)));
const ENGLISH: Record<ActivityKind, (count: number, name: string | undefined) => string> = {
  'file-edit': count => counted(count, t('Edited a file'), t('Edited {n} files')),
  'settings-change': (count, name) => (name ? t('Changed {1}', name) : counted(count, t('Changed a setting'), t('Changed {n} settings'))),
  skill: (count, name) => (name ? t('Used {1} skill', name) : counted(count, t('Used a skill'), t('Used {n} skills'))),
  image: count => counted(count, t('Made an image'), t('Made {n} images')),
  'web-search': () => t('Searched the web'),
  'web-read': count => counted(count, t('Read a web page'), t('Read {n} web pages')),
  'memory-search': () => t('Searched memory'),
  'history-search': () => t('Searched browsing history'),
  'file-read': count => counted(count, t('Read a file'), t('Read {n} files')),
  'file-search': () => t('Searched files'),
  command: count => counted(count, t('Ran a command'), t('Ran commands')),
  'settings-read': () => t('Checked settings'),
  action: () => t('Ran actions'),
  browse: () => t('Browsed the web'),
  mac: () => t('Worked in Mac apps'),
  lookup: () => t('Looked up tools'),
  mcp: count => counted(count, t('Used an MCP tool'), t('Used MCP tools')),
  tool: count => counted(count, t('Used a tool'), t('Used tools')),
};

const phrasesOf = (parts: ActivitySummary['all']): string[] =>
  parts.map(({kind, count, added, removed, name}, index) => {
    const phrase = ENGLISH[kind](count, name) + (kind === 'file-edit' && (added || removed) ? ` +${added} -${removed}` : '');
    return index === 0 ? phrase : phrase[0]!.toLowerCase() + phrase.slice(1);
  });

/** A summary in English: the first three kinds, the first with its capital, then how many kinds were left out. */
export function describe({parts, more}: ActivitySummary): string {
  if (!parts.length) return t('Tool activity');
  return [...phrasesOf(parts), ...(more ? [t('+{1} more', more)] : [])].join(', ');
}
/** Every kind, for the line's tooltip. */
export const describeAll = (summary: ActivitySummary): string => phrasesOf(summary.all).join(', ') || t('Tool activity');

/** What a coding CLI's subagent did, from the calls it made (`id`: its step's), as a turn's work line says it (6.4);
 * nothing when none of them says anything of the work. */
export function workDone(calls: readonly CliAgentCall[], id: string): string {
  const steps = calls.map((call, index): ToolStep => ({kind: 'tool', id: `${id}/${index}`, name: call.name, arguments: call.arguments, state: 'done', result: undefined, interactions: []}));
  const work = summarize(steps, workKind);
  return work.all.length ? describeAll(work) : '';
}
