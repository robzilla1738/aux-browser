import type {PageDefinition} from '../search.ts';
import type {AgentFile, AgentFiles, CommandFile, DefinitionSource, ProblemReason} from '../../chat/composer/agents.ts';
import {t} from '../../strings/t.ts';

export const AGENT_FILES: PageDefinition = {page: 'plugins/agents', title: t('Skills & MCPs'), terms: ['plugins', 'plugin', 'agent files', 'subagents', 'slash commands'], sections: [t('Agents'), t('Commands'), t('Couldn’t read')].map(title => ({title, fields: []}))};

const SOURCES: Readonly<Record<DefinitionSource, string>> = {
  aux: t('Aux'), agents: '~/.agents', claude: 'Claude Code', opencode: 'OpenCode',
  'project-agents': t('Project · {1}', '.agents'), 'project-claude': t('Project · {1}', 'Claude Code'), 'project-opencode': t('Project · {1}', 'OpenCode'),
};
export const sourceName = (source: DefinitionSource): string => SOURCES[source];

const REASONS: Readonly<Record<ProblemReason, string>> = {
  unreadable: t('The file can’t be read.'), 'too-large': t('The file is larger than 100 KB.'), 'front-matter': t('Its front matter isn’t valid YAML.'), description: t('An agent needs a description in its front matter.'),
  empty: t('It has no instructions.'), name: t('Its name can only use letters, digits, hyphens, dots and colons.'),
};
export const reasonText = (reason: ProblemReason): string => REASONS[reason];

/** What a row says under its name: where it is from, then why it is not used, else its description. */
export function rowDetail(each: AgentFile | CommandFile, files: AgentFiles): string {
  const winner = each.overriddenBy && [...files.agents, ...files.commands].find(other => other.kind === each.kind && other.path === each.overriddenBy);
  const why = winner ? t('Replaced by the one in {1}', sourceName(winner.source)) : each.offInFile ? t('Turned off in its file') : each.description;
  return [sourceName(each.source), why].filter(Boolean).join(' · ');
}

export type Mode = AgentFile['mode'];
export const MODES: readonly {value: Mode; label: string}[] = [
  {value: 'all', label: t('Chat and sub-agent')}, {value: 'primary', label: t('Chat only')}, {value: 'subagent', label: t('Sub-agent only')},
];
/** The models a file of Aux's names: the chat's own, or a category; a file elsewhere may name another, kept as written. */
export function modelOptions(written: string | undefined): {value: string; label: string}[] {
  const options = [{value: '', label: t('Chat’s model')}, {value: 'fast', label: t('Fast')}, {value: 'standard', label: t('Standard')}, {value: 'deep', label: t('Deep')}];
  return written && !options.some(option => option.value === written) ? [...options, {value: written, label: written}] : options;
}
/** Tools as typed: comma or line separated, empty entries dropped. */
export const toolList = (text: string): string[] => text.split(/[\n,]/).map(each => each.trim()).filter(Boolean);
/** A name a person may give: letters, digits, hyphens and dots, and colons for a folder (`git:pr`), each part starting with a letter or digit, as the daemon checks. */
export const isName = (name: string): boolean => /^(?=.{1,64}$)[\p{L}\p{N}][\p{L}\p{N}_.-]*(?::[\p{L}\p{N}][\p{L}\p{N}_.-]*)*$/u.test(name.trim());
/** What Save or Create still needs, first missing first: a name of that shape, an agent's description, the body. */
export function whyNotSaved(draft: {name: string; description: string; body: string}, isAgent: boolean): string | undefined {
  if (!draft.name.trim()) return t('Add a name to continue.');
  if (!isName(draft.name)) return t('Use letters, numbers, dots, dashes and underscores, with : between parts.');
  if (isAgent && !draft.description.trim()) return t('Add a description to continue.');
  if (!draft.body.trim()) return isAgent ? t('Add instructions to continue.') : t('Add a prompt to continue.');
  return undefined;
}
