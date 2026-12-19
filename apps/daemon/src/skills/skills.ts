import {createHash} from 'node:crypto';
import {readdirSync, readFileSync, realpathSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {parse as parseYaml, stringify as stringifyYaml} from 'yaml';
import {DaemonError} from '../errors.ts';

export const USER_SKILLS_PATH_PREFIX = 'user', SKILL_AGENTS = Object.freeze(['aux', 'aux-code']), REMEMBERED_RUNS_PER_SESSION = 32;
export const CACHE_MS = 5000;
export const ALWAYS_DENIED = Object.freeze(['password-manager']), IMAGE_TOOL_SKILLS = Object.freeze(['imagegen']);
/** A built-in skill's folder name (`…/builtin/<folder>/SKILL.md`), or '' for a skill of the user's or a Project's. */
const builtinFolder = (file: string): string => {
  const folder = path.dirname(file);
  return path.basename(path.dirname(folder)) === 'builtin' ? path.basename(folder) : '';
};
const PLATFORM: Record<string, string> = {darwin: 'mac', win32: 'windows', ios: 'ios', android: 'android'};

export interface Skill {
  name: string;
  description: string;
  icon?: string;
  disabled: boolean;
  siteSpecific: boolean;
  body: string;
  path: string;
  platform?: string[];
  agents?: string[];
  keywords?: string[];
  urls?: string[];
  settingsGate?: string;
  internal?: boolean;
  locked?: boolean;
}

export const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
/** The one repair tried when the front matter does not parse: each plain `key: value` line's value quoted. */
const repairYaml = (text: string) => text.split('\n').map(line => {
  const found = line.match(/^(\s*[\w-]+):\s+(.+?)\s*$/);
  return found && !/^["'[{|>&*!]/.test(found[2]!) ? `${found[1]}: ${JSON.stringify(found[2])}` : line;
}).join('\n');
const list = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : typeof value === 'string' ? [value] : undefined;

/** A skill file's front matter as written (with the one repair), or null when it has none that parses. */
export function readFrontmatter(text: string): Record<string, unknown> | null {
  const found = text.match(FRONT_MATTER);
  if (!found) return null;
  for (const attempt of [found[1]!, repairYaml(found[1]!)]) {
    try {
      const parsed = parseYaml(attempt);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Try the repair, then give up.
    }
  }
  return null;
}
/** A skill's front matter as Aux's Settings reads it: null without a description or when it does not parse; the
 * description trimmed (a folded one ends in a line break), `disabled` and `siteSpecific` always there as booleans. */
export function parseSkillFrontmatter(text: string, _folder?: string): Record<string, unknown> | null {
  const meta = readFrontmatter(text);
  if (!meta || typeof meta.description !== 'string') return null;
  return {...meta, description: meta.description.trim(), disabled: meta.disabled === true, siteSpecific: meta.siteSpecific === true};
}
/** A skill file's text without its front matter. */
export const skillBody = (text: string): string => text.match(FRONT_MATTER)?.[2] ?? text;

/** A skill from its file's text, with its triggers, or null when the text is not one (no front matter that parses, or no
 * description). `folder` names it when its front matter does not. */
export function readSkillDefinition(text: string, file: string, folder: string): Skill | null {
  const found = text.match(FRONT_MATTER), meta = found ? readFrontmatter(text) : null;
  if (!found || !meta || typeof meta.description !== 'string') return null;
  const auto = (meta.autoInject && typeof meta.autoInject === 'object' ? meta.autoInject : {}) as Record<string, unknown>;
  const skill: Skill = {name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : folder, description: meta.description.trim(),
    disabled: meta.disabled === true, siteSpecific: meta.siteSpecific === true, body: found[2]!, path: file};
  if (typeof meta.icon === 'string') skill.icon = meta.icon;
  const platform = list(meta.platform), agents = list(meta.agents), keywords = list(auto.keywords), urls = list(auto.url);
  if (platform) skill.platform = platform;
  if (agents) skill.agents = agents;
  if (keywords) skill.keywords = keywords;
  if (urls) skill.urls = urls;
  if (typeof meta.settingsGate === 'string') skill.settingsGate = meta.settingsGate;
  if ((meta.metadata as {internal?: unknown} | undefined)?.internal === true) skill.internal = true;
  if (meta.locked === true || (meta.metadata as {locked?: unknown} | undefined)?.locked === true) skill.locked = true;
  return skill;
}
/** The skill as Aux's Settings module takes it (`parseSkillDefinition`): today's fields in today's order, without the
 * triggers (Settings reads those from the front matter). */
export function parseSkillDefinition(text: string, file: string, folder: string) {
  const skill = readSkillDefinition(text, file, folder);
  if (!skill) return null;
  const {name, description, icon, agents, disabled, siteSpecific, body, path: at, platform, settingsGate, internal} = skill;
  return {name, description, ...icon === undefined ? {} : {icon}, ...agents ? {agents} : {}, disabled, siteSpecific, body, path: at,
    ...platform ? {platform} : {}, ...settingsGate === undefined ? {} : {settingsGate}, ...internal ? {internal} : {}};
}

/** A skill file's text with a front-matter field set (or removed with `undefined`), the rest kept as it is. */
export function withSkillFrontmatter(text: string, key: string, value: unknown): string {
  const found = text.match(FRONT_MATTER);
  if (!found) throw new DaemonError('BAD_REQUEST', 'The skill file has no front matter.');
  const meta = (parseYaml(found[1]!) ?? {}) as Record<string, unknown>;
  if (value === undefined) delete meta[key];
  else meta[key] = value;
  return `---\n${stringifyYaml(meta).trimEnd()}\n---\n${found[2]}`;
}

/** Sets a front-matter field (or removes it with `undefined`), keeping the rest of the file as it is. */
export function writeSkillFrontmatter(file: string, key: string, value: unknown, write: <R>(work: () => R) => R = work => work()): void {
  const text = withSkillFrontmatter(readFileSync(file, 'utf8'), key, value);
  write(() => writeFileSync(file, text));
}

/** A folder name from a skill's name: lower case, letters and digits kept (any script), the rest one hyphen. */
export function slugifySkillFolderName(name: string): string {
  const slug = name.normalize('NFC').toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new DaemonError('BAD_REQUEST', 'Invalid skill name');
  return slug;
}

/** The files under a root that are skills: a folder's `SKILL.md`, or a loose `.md` directly in the root. */
export function discover(root: string, {hidden = false}: {hidden?: boolean} = {}): string[] {
  const found: string[] = [], seen = new Set<string>();
  const walk = (folder: string, depth: number) => {
    let real: string;
    try {
      real = realpathSync(folder);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(folder, {withFileTypes: true}).sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
    } catch {
      return;
    }
    if (depth > 0 && entries.some(entry => entry.name === 'SKILL.md')) {
      found.push(path.join(folder, 'SKILL.md'));
      return;
    }
    for (const entry of entries) {
      const {name} = entry;
      if (name.startsWith('.') && !hidden || name === 'node_modules') continue;
      const full = path.join(folder, name);
      let stat;
      try {
        stat = entry.isSymbolicLink() ? statSync(full) : entry;
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full, depth + 1);
      else if (depth === 0 && name.endsWith('.md')) found.push(full);
    }
  };
  walk(root, 0);
  return found;
}

const escape = (value: string) => value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
/** A glob as a case-insensitive test: `**` anything, `*` and `?` within one segment (in a host, which has no `/`,
 * across dots), `{a,b}` alternatives and `[…]` classes. */
function globSource(glob: string): string {
  let source = '';
  for (let at = 0; at < glob.length; at++) {
    const character = glob[at]!;
    if (character === '*' && glob[at + 1] === '*') {
      source += '.*';
      at++;
    } else if (character === '*') source += '[^/]*';
    else if (character === '?') source += '[^/]';
    else if (character === '{') {
      const close = glob.indexOf('}', at);
      if (close < 0) source += '\\{';
      else {
        source += `(?:${glob.slice(at + 1, close).split(',').map(globSource).join('|')})`;
        at = close;
      }
    } else if (character === '[') {
      const close = glob.indexOf(']', at + 1);
      if (close < 0) source += '\\[';
      else {
        source += `[${glob.slice(at + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        at = close;
      }
    } else source += escape(character);
  }
  return source;
}
export function urlPattern(pattern: string) {
  const slash = pattern.indexOf('/'), host = slash < 0 ? pattern : pattern.slice(0, slash), pathPattern = slash < 0 ? '/**' : pattern.slice(slash);
  const hostTest = new RegExp(`^${globSource(host.toLowerCase().replace(/\.$/, ''))}$`, 'i'), pathTest = new RegExp(`^${globSource(pathPattern)}$`, 'i');
  const plain = (part: string) => part.replace(/\*/g, '').length;
  return {
    score: 100 * plain(host) + 10 * plain(pathPattern) - (pattern.match(/\*/g)?.length ?? 0),
    matches(url: URL) {
      return hostTest.test(url.hostname.toLowerCase().replace(/\.$/, '')) && pathTest.test(url.pathname || '/');
    },
  };
}
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const parsedUrl = (url: string) => {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed : undefined;
  } catch {
    return undefined;
  }
};
const wholeWord = (word: string, text: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escape(word)}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(text);

// Different chats apply their own gates to the same on-disk definitions. Reuse only parsing;
// stat each path so edits and replacements are visible even before a watcher fires.
const parsedSkills = new Map<string, {ino: number; ctimeMs: number; size: number; skill: Skill | null}>();
function parsedSkill(file: string): Skill | null {
  const stat = statSync(file), prior = parsedSkills.get(file);
  if (prior?.ino === stat.ino && prior.ctimeMs === stat.ctimeMs && prior.size === stat.size) return prior.skill;
  const folder = path.basename(file) === 'SKILL.md' ? path.basename(path.dirname(file)) : path.basename(file, '.md');
  const skill = readSkillDefinition(readFileSync(file, 'utf8'), file, folder);
  if (parsedSkills.size >= 256) parsedSkills.delete(parsedSkills.keys().next().value!);
  parsedSkills.set(file, {ino: stat.ino, ctimeMs: stat.ctimeMs, size: stat.size, skill});
  return skill;
}

/** A skills folder already read: an SSH Project's `.agents/skills` on its host (ssh/remote-tooling.ts), its files' text
 * as this Mac's would be read. */
export type ReadSkillsRoot = {root: string; files: readonly {path: string; text: string}[]};
const readSkills = new Map<string, Skill | null>();
function indexReadRoot({root, files}: ReadSkillsRoot) {
  const entries = new Map<string, {skill: Skill; kind: number}>();
  for (const {path: file, text} of files) {
    const key = `${file}\0${text}`;
    let skill = readSkills.get(key);
    if (skill === undefined) {
      try {
        skill = readSkillDefinition(text, file, path.basename(file) === 'SKILL.md' ? path.basename(path.dirname(file)) : path.basename(file, '.md'));
      } catch {
        skill = null;
      }
      if (readSkills.size >= 256) readSkills.delete(readSkills.keys().next().value!);
      readSkills.set(key, skill);
    }
    const source = path.relative(root, file).split('/', 1)[0], kind = source === USER_SKILLS_PATH_PREFIX ? 3 : source === 'builtin' ? 2 : 1;
    if (skill && kind > (entries.get(skill.name)?.kind ?? 0)) entries.set(skill.name, {skill, kind});
  }
  return entries;
}

const indexedRoots = new Map<string, {at: number; entries: ReadonlyMap<string, {skill: Skill; kind: number}>}>();
function indexRoot(root: string) {
  const previous = indexedRoots.get(root);
  const now = Date.now();
  if (previous && now - previous.at < CACHE_MS) return previous.entries;
  const entries = new Map<string, {skill: Skill; kind: number}>();
  for (const file of discover(root)) {
    let skill;
    try { skill = parsedSkill(file); } catch { continue; }
    if (!skill) continue;
    const source = path.relative(root, file).split(path.sep, 1)[0];
    const kind = source === USER_SKILLS_PATH_PREFIX ? 3 : source === 'builtin' ? 2 : 1;
    if (kind > (entries.get(skill.name)?.kind ?? 0)) entries.set(skill.name, {skill, kind});
  }
  indexedRoots.delete(root);
  if (indexedRoots.size >= 128) indexedRoots.delete(indexedRoots.keys().next().value!);
  indexedRoots.set(root, {at: now, entries});
  return entries;
}

export class Skills {
  readonly #roots: readonly (string | ReadSkillsRoot)[];
  readonly #setting: (key: string) => unknown;
  readonly #platform: string;
  readonly #agent: string;
  readonly #denied: ReadonlySet<string>;
  /** A skill was created, changed or deleted (2.2). Account and project roots can share the same file. */
  static clearSharedCache(_key?: string): void {
    parsedSkills.clear();
    indexedRoots.clear();
  }

  constructor(roots: readonly (string | ReadSkillsRoot)[], {setting = () => undefined, platform = PLATFORM[process.platform] ?? process.platform, agent = 'aux', imageTool = false}:
    {setting?: (key: string) => unknown; platform?: string; agent?: string; imageTool?: boolean} = {}) {
    this.#roots = roots;
    this.#setting = setting;
    this.#platform = platform;
    this.#agent = agent;
    this.#denied = new Set([...ALWAYS_DENIED, ...(imageTool ? [] : IMAGE_TOOL_SKILLS)]);
  }

  /** One skill per name: the highest priority wins, `10 × (the root's index) + kind`, kind 3 for `user/`, 2 for `builtin/`, 1 otherwise. */
  async list(): Promise<Skill[]> {
    const best = new Map<string, Skill>();
    for (const root of this.#roots) {
      for (const [name, {skill}] of typeof root === 'string' ? indexRoot(root) : indexReadRoot(root)) best.set(name, skill);
    }
    return [...best.values()].filter(skill => !skill.disabled && !this.#denied.has(skill.name) && !this.#denied.has(builtinFolder(skill.path))
      && (!skill.platform || skill.platform.includes(this.#platform)) && (skill.agents ? skill.agents.includes(this.#agent) : this.#agent === 'aux')
      && (!skill.settingsGate || !!skill.settingsGate.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], {[skill.settingsGate.split('.')[0]!]: this.#setting(skill.settingsGate.split('.')[0]!)})))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The skills a message offers: its name or a keyword as a whole word, or a URL in the message matching one of its patterns. */
  async resolveForMessage(text: string): Promise<Skill[]> {
    const words = (word: string) => wholeWord(word, text);
    const urls = [...text.matchAll(URL_IN_TEXT)].map(match => parsedUrl(match[0])).filter((url): url is URL => !!url);
    return (await this.list()).filter(skill => !skill.internal && (words(skill.name) || skill.keywords?.some(words) || skill.urls?.some(pattern => urls.some(url => urlPattern(pattern).matches(url)))));
  }

  /** The skills for a page's address, best score first (its best pattern's, or a keyword's length when it is a whole
   * word of the address), then by name. Text that is not a URL offers none. */
  async resolve(url: string): Promise<Skill[]> {
    const page = /^https?:\/\//i.test(url) ? parsedUrl(url) : undefined;
    if (!page) return [];
    const scored = (await this.list()).filter(skill => !skill.internal).map(skill => ({skill, score: Math.max(-1, ...(skill.urls ?? []).map(pattern => {
      const compiled = urlPattern(pattern);
      return compiled.matches(page) ? compiled.score : -1;
    }), ...(skill.keywords ?? []).map(keyword => wholeWord(keyword, url) ? keyword.length : -1))})).filter(entry => entry.score >= 0);
    return scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name)).map(entry => entry.skill);
  }

  /** A hash of the names in order, so the same set is not announced twice. */
  signatureOf(skills: readonly {name: string}[]): string {
    return createHash('sha256').update(skills.map(skill => skill.name).join('\n')).digest('hex').slice(0, 16);
  }
}
