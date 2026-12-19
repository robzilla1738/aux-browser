/* See THIRD_PARTY.md for applicable source credits. */
import type {MenuItem} from './menus.ts';
import {t} from '../../strings/t.ts';

export type DefinitionSource = 'aux' | 'agents' | 'claude' | 'opencode' | 'project-agents' | 'project-claude' | 'project-opencode';
type Definition = {name: string; description: string; source: DefinitionSource; path: string; enabled: boolean; offInFile?: boolean; overriddenBy?: string;
  /** The model it names, as the composer can choose it (a category's model, or the exact one). */
  selection?: {provider: string; modelId: string};
  modelText?: string; notes: string[]};
export type AgentFile = Definition & {kind: 'agent'; mode: 'primary' | 'subagent' | 'all'; hidden?: boolean; prompt: string; tools?: string[]};
export type CommandFile = Definition & {kind: 'command'; argumentHint?: string; agent?: string; subagent: boolean; template: string};
export type ProblemReason = 'unreadable' | 'too-large' | 'front-matter' | 'description' | 'empty' | 'name';
export type AgentFiles = {agents: AgentFile[]; commands: CommandFile[]; problems: {kind: 'agent' | 'command'; source: DefinitionSource; path: string; reason: ProblemReason}[]};
export const NO_AGENT_FILES: AgentFiles = {agents: [], commands: [], problems: []};

const used = <Each extends Definition>(list: readonly Each[]): Each[] => list.filter(each => each.enabled && !each.overriddenBy);
/** The agents a chat can run as: on, the one used for its name, not sub-agent-only or hidden. */
export const chatAgents = (files: AgentFiles): AgentFile[] => used(files.agents).filter(agent => agent.mode !== 'subagent' && !agent.hidden);
/** The id a chat keeps for its agent (`runtimeConfig.agent`): its source and name, as the daemon resolves it. */
export const agentId = (agent: Pick<AgentFile, 'source' | 'name'>): string => `${agent.source}/${agent.name}`;
/** The name in an agent id. */
export const agentName = (id: string): string => id.slice(id.indexOf('/') + 1);
/** The agent a chat chose, as the daemon finds it: that file, on, one a chat can run as; undefined when it is not there,
 * which the daemon refuses to run without and the composer shows as missing. */
export const chosenAgent = (files: AgentFiles, id: string): AgentFile | undefined => files.agents.find(agent => agentId(agent) === id && agent.enabled && agent.mode !== 'subagent');

/** The words after a command's name: a quoted phrase is one, its quotes dropped. */
const words = (text: string): string[] => (text.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map(word => word.replace(/^(["'])([\s\S]*)\1$/, '$2'));
/** A command's template with what was typed after its name. Without a placeholder, what was typed follows the template. */
export function expandTemplate(template: string, typed: string): string {
  const given = typed.trim(), args = words(given), positional = /\$([1-9])(?!\d)/g;
  const last = Math.max(0, ...[...template.matchAll(positional)].map(match => Number(match[1])));
  const filled = template.replace(positional, (_, digit: string) => {
    const at = Number(digit) - 1;
    return Number(digit) === last ? args.slice(at).join(' ') : (args[at] ?? '');
  }).replaceAll('$ARGUMENTS', given);
  return !last && !template.includes('$ARGUMENTS') && given ? `${template}\n\n${given}` : filled;
}

/** The person's commands as the `/` list's rows, after the built-ins; a built-in keeps its name. */
export function commandItems(files: AgentFiles, builtIns: readonly string[]): MenuItem[] {
  return used(files.commands).filter(command => !builtIns.includes(command.name)).map(command => ({
    id: `custom:${command.name}`, name: command.name, group: 'Commands', ...(command.description || command.argumentHint ? {detail: command.description || command.argumentHint} : {}),
  }));
}
/** The person's command a draft is, with the text after its name. */
export function customCommandIn(text: string, files: AgentFiles, builtIns: readonly string[]): {command: CommandFile; rest: string} | undefined {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const command = match && !builtIns.includes(match[1]!) ? used(files.commands).find(each => each.name === match[1]) : undefined;
  return command ? {command, rest: match![2]?.trim() ?? ''} : undefined;
}

type Model = {provider: string; modelId: string};
/** What running a command sends, or why it can't run. Its agent and model are for this run only: a command whose agent or
 * model is not the chat's own, or that says `subagent: true`, hands its prompt to a sub-agent through the chat's subagent
 * tool, so the chat keeps its agent and model and the report comes back into it; the line asking for that is part of the
 * message the person sees. A model the account doesn't have is left out. */
export function commandRun(command: CommandFile, rest: string, files: AgentFiles, chat: {agent?: string | null | undefined; model?: Model | undefined}, hasModel: (model: Model) => boolean): {text: string} | {refusal: string} {
  const prompt = expandTemplate(command.template, rest), agent = command.agent ? used(files.agents).find(each => each.name === command.agent) : undefined;
  if (command.agent && !agent) return {refusal: t('/{1} names the agent {2}, which is missing or turned off.', command.name, command.agent)};
  const model = command.selection && hasModel(command.selection) && !(chat.model?.provider === command.selection.provider && chat.model.modelId === command.selection.modelId) ? command.selection : undefined;
  if (!command.subagent && !model && (!agent || chat.agent === agentId(agent))) return {text: prompt};
  if (agent && (agent.mode === 'primary' || agent.hidden))
    return {refusal: t('/{1} runs as the {2} agent, which works only as a chat’s agent. Choose it in the agent menu, then run /{1} again.', command.name, agent.name)};
  const on = model && `${model.provider}/${model.modelId}`;
  const ask = agent
    ? (on ? t('Use the subagent tool to hand this to the {1} agent on model {2}, then tell me what it reports:', agent.name, on) : t('Use the subagent tool to hand this to the {1} agent, then tell me what it reports:', agent.name))
    : (on ? t('Use the subagent tool to hand this to a sub-agent on model {1}, then tell me what it reports:', on) : t('Use the subagent tool to hand this to a sub-agent, then tell me what it reports:'));
  return {text: `${ask}\n\n${prompt}`};
}
