import {base64ToBytes, bytesToBase64} from '../../platform/base64.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const SKILLS: PageDefinition = {
  page: 'plugins/skills',
  title: t('Skills & MCPs'),
  terms: ['plugins', 'plugin'],
  sections: [
    ...[t('My Skills'), t('Created by Aux'), t('Built-in Skills'), t('System'), t('Password Manager')].map(title => ({title, fields: []})),
    {title: t('Custom project tools'), terms: ['custom tools', 'workspace tools', '.aux/tools'], fields: [
      {title: t('Workspace')},
      {title: t('Trust project tools')},
    ]},
  ],
};

export type Skill = {
  path: string;
  definitionPath?: string;
  name: string;
  description?: string;
  group?: string;
  creator?: string;
  enabled?: boolean;
  agents?: string[];
  overridesBuiltin?: boolean;
  siteSpecific?: boolean;
  files?: string[];
  /** The built-in's metadata: a settings gate, or the internal mark one level down, keeps it out of Settings. */
  metadata?: {auxCreatedBy?: string; settingsGate?: unknown; metadata?: {internal?: boolean}};
};

const SYSTEM = ['aux', 'captcha-solver', 'draft-preview', 'image-search', 'imagegen', 'notification-activation', 'skill-creator', 'visual-browse', 'visualize'];
const PASSWORD_MANAGERS = ['password-manager', 'apple-passwords', '1password', 'bitwarden', 'dashlane', 'lastpass', 'nordpass'];
/** Built-ins that call the browser's password commands (`Aux.applePasswords.*`, the generated-password refs and autofill), which Aux does not offer (cutover.md G7). */
const NEEDS_PASSWORD_COMMANDS = ['password-manager', 'apple-passwords'];
const HIDDEN_BUILTINS = ['1password', 'dashlane', 'kakaotalk', 'lastpass', 'linkedin', 'nordpass', 'onboarding', 'proton-pass', 'x-twitter'];

const isBuiltin = (skill: Skill) => skill.creator === 'builtin' || skill.path.startsWith('builtin/');
const folder = (skill: Skill) => skill.path.replace(/^builtin\//, '').split('/')[0]!;
const isPasswordManager = (skill: Skill) => PASSWORD_MANAGERS.includes(skill.name.toLowerCase()) || PASSWORD_MANAGERS.includes(folder(skill));
const isSystem = (skill: Skill) => isBuiltin(skill) && SYSTEM.includes(folder(skill));

/** Left out of Settings altogether. */
export const isListed = (skill: Skill): boolean =>
  skill.group !== 'builtin-site-specific' &&
  !(isBuiltin(skill) && (skill.metadata?.settingsGate !== undefined || skill.metadata?.metadata?.internal || HIDDEN_BUILTINS.includes(skill.name.toLowerCase()) || NEEDS_PASSWORD_COMMANDS.includes(folder(skill))));

export type SkillGroup = {title: string; skills: Skill[]};

/** Authorship is independent of ownership. Both groups keep every user skill action. */
export function groups(skills: readonly Skill[]): SkillGroup[] {
  const listed = skills.filter(isListed);
  const mine: Skill[] = [], learned: Skill[] = [];
  for (const skill of listed) {
    if (skill.group !== 'user') continue;
    const author = skill.metadata?.auxCreatedBy;
    if (author === 'agent' || author === 'background_review') learned.push(skill);
    else mine.push(skill);
  }
  const passwords = listed.filter(skill => skill.group !== 'user' && isPasswordManager(skill));
  const system = listed.filter(skill => skill.group !== 'user' && !isPasswordManager(skill) && isSystem(skill)).sort((a, b) => SYSTEM.indexOf(folder(a)) - SYSTEM.indexOf(folder(b)) || a.name.localeCompare(b.name));
  const builtin = listed.filter(skill => skill.group !== 'user' && isBuiltin(skill) && !isPasswordManager(skill) && !isSystem(skill));
  return [
    ...(mine.length ? [{title: t('My Skills'), skills: mine}] : []),
    ...(learned.length ? [{title: t('Created by Aux'), skills: learned}] : []),
    {title: t('Built-in Skills'), skills: builtin},
    {title: t('System'), skills: system},
    {title: t('Password Manager'), skills: passwords},
  ];
}

const UPPER = ['api', 'csv', 'docx', 'html', 'pdf', 'pptx', 'url', 'xlsx'];
const NAMED: Readonly<Record<string, string>> = {'x-twitter': 'X / Twitter', aux: 'Aux'};
export function displayName(skill: Pick<Skill, 'name' | 'path'>): string {
  const id = skill.path.replace(/^(builtin|user)\//, '').split('/')[0]!;
  if (skill.name !== id && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(skill.name)) return skill.name;
  const kebab = skill.name.toLowerCase();
  return NAMED[kebab] ?? kebab.split('-').map(word => (UPPER.includes(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1))).join(' ');
}

/** A skill's id in the address: its path as UTF-8, base64 with - for +, _ for / and no padding. */
export const skillId = (path: string): string => bytesToBase64(new TextEncoder().encode(path)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export const skillPath = (id: string): string => new TextDecoder().decode(base64ToBytes(id.replaceAll('-', '+').replaceAll('_', '/')));

/** A definition file's front matter (between a first `---` line and the next) and the instructions after it. */
export function definition(file: string): {frontMatter: string; body: string} {
  const [, frontMatter, body] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(file) ?? [];
  return frontMatter === undefined ? {frontMatter: '', body: file} : {frontMatter, body: body!};
}

/** The front matter's `key: value` lines, for the table over a definition file. */
export const declared = (frontMatter: string): [label: string, value: string][] => frontMatter.split(/\r?\n/).map(line => /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)).filter(match => match !== null).map(match => [match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1), match[2]!.replace(/^\[|\]$/g, '') || '-']);

export function skillDocument(frontMatter: string, body: string): {title?: string; rows: [label: string, value: string][]; rest: string} {
  const field = (name: string) => declared(frontMatter).find(([label]) => label.toLowerCase() === name)?.[1]?.replace(/^(['"])(.*)\1$/, '$2');
  const rows: [string, string][] = [[t('Description'), field('description') ?? '-'], [t('Keywords'), field('keywords') ?? '-']];
  const [, title, rest] = /^\s*#\s+(.+)\r?\n([\s\S]*)$/.exec(body) ?? [];
  return title === undefined ? {rows, rest: body} : {title: title.trim(), rows, rest: rest!};
}

const unquoted = (value: string): string => {
  const text = value.trim();
  if (/^".*"$/.test(text)) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  return /^'.*'$/.test(text) ? text.slice(1, -1).replaceAll("''", "'") : text;
};
/** One YAML value as a list: a bracketed list, or a single value. */
const inlineList = (value: string): string[] => (value.startsWith('[') ? (value.replace(/^\[|\]$/g, '').match(/\s*"(?:[^"\\]|\\.)*"|\s*'(?:[^']|'')*'|[^,]+/g) ?? []) : [value]).map(unquoted).filter(Boolean);

/** A user skill's activation as its front matter keeps it: `autoInject.keywords` and `autoInject.url`, as the daemon
 * writes them (one entry to a line under the key) or as a person may (in brackets, on one line, or a single value). The
 * edit dialog starts from these, so saving an edit does not erase them. */
export function activation(frontMatter: string): {keywords: string[]; websites: string[]} {
  const lines = frontMatter.split(/\r?\n/);
  const start = lines.findIndex(line => /^autoInject:/.test(line));
  if (start < 0) return {keywords: [], websites: []};
  const flow = /^autoInject:\s*\{(.*)\}\s*$/.exec(lines[start]!)?.[1];
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  const block = lines.slice(start + 1, end < 0 ? undefined : end);
  const listOf = (key: string): string[] => {
    if (flow !== undefined) return inlineList(new RegExp(`(?:^|,)\\s*${key}:\\s*(\\[[^\\]]*\\]|[^,]*)`).exec(flow)?.[1]?.trim() ?? '');
    const at = block.findIndex(line => new RegExp(`^\\s+${key}:`).test(line));
    if (at < 0) return [];
    const inline = block[at]!.slice(block[at]!.indexOf(':') + 1).trim();
    if (inline) return inlineList(inline);
    const items: string[] = [];
    for (const line of block.slice(at + 1)) {
      const item = /^\s*-\s+(.*)$/.exec(line)?.[1];
      if (item === undefined) break;
      items.push(unquoted(item));
    }
    return items.filter(Boolean);
  };
  return {keywords: listOf('keywords'), websites: listOf('url')};
}

/** Keywords and website patterns: split at line breaks and commas, trimmed, empty entries dropped. */
export const entries = (text: string): string[] => text.split(/[\n,]/).map(entry => entry.trim()).filter(Boolean);

/** A website pattern with a scheme or a space is refused. */
export const PATTERN_REFUSAL = t('URL patterns should omit the scheme, e.g. github.com/**.');
export const isPatternRefused = (pattern: string): boolean => pattern.includes('://') || pattern.includes(' ');

/** "N keyword(s) · N website(s)", or "Manual only". */
export function activationSummary(keywords: readonly string[], websites: readonly string[]): string {
  const keywordWords = keywords.length === 1 ? t('1 keyword') : keywords.length ? t('{1} keywords', keywords.length) : undefined;
  const websiteWords = websites.length === 1 ? t('1 website') : websites.length ? t('{1} websites', websites.length) : undefined;
  return [keywordWords, websiteWords].filter(Boolean).join(' · ') || t('Manual only');
}

/** assumed rule: a skill needs a name and its instructions; the spec leaves the required fields open. */
/** What Create or Save still needs. */
export const whyNotSubmitted = (draft: {name: string; body: string}): string | undefined => (!draft.name.trim() ? t('Add a name to continue.') : !draft.body.trim() ? t('Add instructions to continue.') : undefined);
export const canSubmit = (draft: {name: string; body: string}, isSaving: boolean): boolean => !isSaving && draft.name.trim() !== '' && draft.body.trim() !== '';

/** The agents select shows only with Aux Code on, for a user skill under `user/` that is not site-specific. */
export const showsAgents = (skill: Skill, hasAuxCode: boolean): boolean => hasAuxCode && skill.group === 'user' && skill.path.startsWith('user/') && !skill.siteSpecific;

/** A skill's files as the picker lists them: `SKILL.md` first, then folders, then files by name. */
export function fileOrder(files: readonly string[]): string[] {
  const rank = (file: string) => (file === 'SKILL.md' ? 0 : file.includes('/') ? 1 : 2);
  return [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export const isMarkdown = (file: string): boolean => /\.(md|markdown)$/i.test(file);
export const createdToast = (name: string, overridesBuiltin: boolean | undefined): string => overridesBuiltin ? t('Created {1}. It will override the built-in skill.', name) : t('Created {1}.', name);
