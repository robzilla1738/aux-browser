import {existsSync, lstatSync, readdirSync, readFileSync, realpathSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {stringify as stringifyYaml} from 'yaml';
import {DaemonError} from '../errors.ts';
import {readLedgerEntries, sha256Hex} from './ledger.ts';
import {discover, parseSkillFrontmatter, readSkillDefinition, skillBody, SKILL_AGENTS, USER_SKILLS_PATH_PREFIX} from './skills.ts';

export interface SettingsSkill {
  name: string;
  description: string;
  enabled: boolean;
  /** Relative to the skills folder: `user/<folder>`, `builtin/<folder>` or a loose `<name>.md`. */
  path: string;
  absolutePath: string;
  definitionPath: string;
  creator: 'builtin' | 'user';
  group: 'user' | 'builtin' | 'builtin-site-specific';
  siteSpecific: boolean;
  lastUpdatedAt: string | null;
  metadata: Record<string, unknown>;
  files: string[];
  icon?: string;
  agents?: string[];
  overriddenBy?: string;
}

/** A path with its links resolved; a part not there yet is taken as named under its nearest existing parent. */
const realPath = (at: string): string => {
  try {
    return realpathSync(at);
  } catch {
    const parent = path.dirname(at);
    return parent === at ? at : path.join(realPath(parent), path.basename(at));
  }
};
const outside = (base: string, target: string) => (relative => relative.startsWith('..') || path.isAbsolute(relative))(path.relative(base, target));
const inside = (base: string, target: string) => !outside(base, target);
const DEFAULT_AUX_PRIVATE_ROOTS = [path.join(os.homedir(), 'Library', 'Application Support', 'Aux', 'Control')];
/** Whether a resolved symlink target enters Aux's own private state roots (`Control/`, account credential/model stores) or an
 * ancestor of `directory` (such as the Aux home directory or `/`). */
function entersAuxPrivateState(directory: string, resolved: string, deniedRoots: readonly string[] = []): boolean {
  const realBase = realPath(path.resolve(directory));
  if (inside(resolved, realBase)) return true;
  for (const root of [...DEFAULT_AUX_PRIVATE_ROOTS, ...deniedRoots]) {
    const realRoot = realPath(path.resolve(root));
    if (inside(realRoot, resolved) || inside(resolved, realRoot)) return true;
  }
  return false;
}
/** Whether `target` leaves `directory` as written (`lexical`) or once its links are resolved. */
const escapes = (directory: string, target: string) => {
  const resolvedBase = path.resolve(directory), resolvedTarget = path.resolve(target), realTarget = realPath(resolvedTarget);
  return {lexical: outside(resolvedBase, resolvedTarget), linked: outside(realPath(resolvedBase), realTarget), realTarget};
};
const isBuiltinTarget = (directory: string, target: string) => {
  const relative = path.relative(path.resolve(directory), path.resolve(target)).split(path.sep).join('/');
  return relative === 'builtin' || relative.startsWith('builtin/');
};
/** Refuses lexical escapes, symlinks under `builtin/`, and symlinks targeting Aux private state roots; allows
 * user-created symlinks under user/project skills (matching `discover()`). */
export const assertWithinDirectory = (directory: string, target: string, deniedRoots?: readonly string[]): void => {
  const {lexical, linked, realTarget} = escapes(directory, target);
  if (lexical) throw new DaemonError('BAD_REQUEST', 'Path escape');
  if (linked && (isBuiltinTarget(directory, target) || entersAuxPrivateState(directory, realTarget, deniedRoots)))
    throw new DaemonError('BAD_REQUEST', 'Path escape');
};
/** The memory folder's own refusal (namespaces/memory.mjs binds it as its `assertWithinDirectory`). */
export const assertWithinMemoryDirectory = (directory: string, target: string): void => {
  const {lexical, linked} = escapes(directory, target);
  if (lexical || linked) throw new DaemonError('BAD_REQUEST', 'Path escapes memory directory');
};

/** The newest modification time under a folder (names starting with a dot skipped, links not followed), in ms. */
const newestUnder = (folder: string): number => readdirSync(folder, {withFileTypes: true}).filter(entry => !entry.name.startsWith('.')).reduce((newest, entry) => {
  const at = path.join(folder, entry.name);
  return Math.max(newest, entry.isDirectory() ? newestUnder(at) : lstatSync(at).mtimeMs);
}, lstatSync(folder).mtimeMs);
/** When a file last changed, as today reads it: its own `lstat` time (a link is not followed) in whole milliseconds; for a
 * folder, the newest time of anything under it. Null when it cannot be read. */
export function getLastUpdatedAt(file: string): string | null {
  try {
    const own = lstatSync(file), newest = own.isDirectory() ? newestUnder(file) : own.mtimeMs;
    return new Date(newest).toISOString();
  } catch {
    return null;
  }
}

const skillPathOf = (skillsDir: string, file: string) => {
  const relative = path.relative(skillsDir, file).split(path.sep).join('/');
  return relative.endsWith('/SKILL.md') ? relative.slice(0, -'/SKILL.md'.length) : relative;
};
export function getBuiltinSkillPaths(skillsDir: string): Set<string> {
  try {
    return builtinSkillPathsIn(readFileSync(path.join(skillsDir, '.bootstrap-manifest.json'), 'utf8'));
  } catch {
    return new Set();
  }
}
/** The same from the manifest's text (read here or on an SSH host). */
export function builtinSkillPathsIn(manifest: string): Set<string> {
  try {
    const files = (JSON.parse(manifest) as {files?: unknown}).files;
    return new Set(files && typeof files === 'object' && !Array.isArray(files) ? Object.keys(files) : []);
  } catch {
    return new Set();
  }
}
const filesUnder = (folder: string, prefix = ''): string[] => readdirSync(folder, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
  if (entry.name.startsWith('.')) return [];
  const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
  return entry.isDirectory() ? filesUnder(path.join(folder, entry.name), relative) : [relative];
});

/** A skill's front matter as Settings shows it: `disabled` and `siteSpecific` always there, as booleans (procedure-runs.json, "skills in Settings"). */
const settingsMetadata = ({name, description, disabled: _disabled, siteSpecific: _siteSpecific, ...rest}: Record<string, unknown>, skill: {disabled: boolean; siteSpecific: boolean}) =>
  ({...name === undefined ? {} : {name}, ...description === undefined ? {} : {description}, disabled: skill.disabled, siteSpecific: skill.siteSpecific, ...rest});
/** One skill file of a skills folder as Settings sees it, from its text, when it last changed and (for a skill folder's
 * SKILL.md) the files of its folder; null when it isn't a skill. Read here or on an SSH host (ssh/remote-skills.ts). */
export function settingsSkillOf({skillsDir, file, text, builtinPaths, lastUpdatedAt, folderFiles}:
  {skillsDir: string; file: string; text: string; builtinPaths: ReadonlySet<string>; lastUpdatedAt: string | null; folderFiles: () => string[]}): SettingsSkill | null {
  const skillPath = skillPathOf(skillsDir, file), folder = path.basename(skillPath).replace(/\.md$/, ''), skill = readSkillDefinition(text, file, folder);
  if (!skill) return null;
  const builtin = builtinPaths.has(skillPath) || skillPath.startsWith('builtin/'), metadata = settingsMetadata(parseSkillFrontmatter(text) ?? {}, skill);
  const folderPath = path.basename(file) === 'SKILL.md' ? path.dirname(file) : undefined;
  return {name: skill.name, description: skill.description, enabled: !skill.disabled, path: skillPath, absolutePath: folderPath ?? file, definitionPath: path.relative(skillsDir, file).split(path.sep).join('/'),
    creator: builtin ? 'builtin' as const : 'user' as const, group: !builtin ? 'user' as const : skill.siteSpecific ? 'builtin-site-specific' as const : 'builtin' as const, siteSpecific: skill.siteSpecific,
    lastUpdatedAt, metadata, files: folderPath ? folderFiles().sort() : [path.basename(file)], ...skill.icon ? {icon: skill.icon} : {}, ...skill.agents ? {agents: skill.agents} : {}};
}
/** Older learned skills predate auxCreatedBy in front matter. Follow the ledger's exact
 * SKILL.md hashes back to creation. A replacement at a reused path starts a new history. */
function learnedOrigins(skillsDir: string) {
  const origins = new Map<string, {hash: string; actor: string}>();
  let entries: ReturnType<typeof readLedgerEntries>;
  try {
    entries = readLedgerEntries(skillsDir);
  } catch {
    // A locked or disappearing ledger must not make the skills themselves unreadable.
    return origins;
  }
  for (const entry of entries.reverse()) {
    const next = entry.after?.['SKILL.md'];
    if (next === undefined) continue;
    const previous = origins.get(entry.skillDir);
    if (next && entry.action === 'create' && (entry.actor === 'agent' || entry.actor === 'background_review')) {
      origins.set(entry.skillDir, {hash: next, actor: entry.actor});
    } else if (next && previous && entry.before?.['SKILL.md'] === previous.hash) {
      previous.hash = next;
    } else {
      origins.delete(entry.skillDir);
    }
  }
  return origins;
}

/** Every skill file of a skills folder as Settings and the chat lists see it: one entry per file, no filters. */
export function collectSkillsForSettings(skillsDir: string, builtinPaths: ReadonlySet<string> = getBuiltinSkillPaths(skillsDir), {hidden = false}: {hidden?: boolean} = {}): SettingsSkill[] {
  if (!existsSync(skillsDir)) return [];
  let origins: ReturnType<typeof learnedOrigins> | undefined;
  return discover(skillsDir, {hidden}).flatMap(file => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const skill = settingsSkillOf({skillsDir, file, text, builtinPaths, lastUpdatedAt: getLastUpdatedAt(file), folderFiles: () => filesUnder(path.dirname(file))});
    if (!skill) return [];
    if (!hidden && skill.group === 'user' && !skill.metadata.auxCreatedBy) {
      origins ??= learnedOrigins(skillsDir);
      const origin = origins.get(skill.path);
      if (origin && origin.hash === sha256Hex(text)) skill.metadata.auxCreatedBy = origin.actor;
    }
    return [skill];
  }).sort((a, b) => a.path.localeCompare(b.path));
}
/** The same list for a chat's skill list (the account's folder, then a Project's); today's also lists a hidden folder's skill. */
export const collectImmediateSkills = (skillsDir: string, builtinPaths?: ReadonlySet<string>): SettingsSkill[] => collectSkillsForSettings(skillsDir, builtinPaths, {hidden: true});

/** A built-in skill with an enabled user skill of the same name is marked overridden by it. */
export function markOverriddenSkills(skills: readonly SettingsSkill[]): SettingsSkill[] {
  const users = new Map(skills.filter(skill => skill.creator === 'user' && skill.enabled).map(skill => [skill.name, skill.path]));
  return skills.map(skill => skill.creator === 'builtin' && users.has(skill.name) ? {...skill, overriddenBy: users.get(skill.name)!} : skill);
}
const runtimeKind = (skill: SettingsSkill) => skill.path.startsWith(`${USER_SKILLS_PATH_PREFIX}/`) ? 3 : skill.path.startsWith('builtin/') ? 2 : 1;
/** One skill per name within one folder: a user skill over a built-in over any other (2.2's kinds). */
export function dedupeSkillsByRuntimePriority(skills: readonly SettingsSkill[]): SettingsSkill[] {
  const best = new Map<string, SettingsSkill>();
  for (const skill of skills) {
    const known = best.get(skill.name);
    if (!known || runtimeKind(skill) > runtimeKind(known)) best.set(skill.name, skill);
  }
  return [...best.values()];
}
/** Whether a skill is for Aux's own agent: no `agents` list, or one that names it. */
export const isAuxSkill = (metadata: Record<string, unknown>): boolean => !Array.isArray(metadata.agents) || metadata.agents.includes(SKILL_AGENTS[0]);
/** A skill as a chat's skill list shows it: today's nine fields. */
export const toListedSkill = ({name, description, enabled, path: skillPath, absolutePath, creator, lastUpdatedAt, metadata, files}: SettingsSkill) =>
  ({name, description, enabled, path: skillPath, absolutePath, creator, lastUpdatedAt, metadata, files});

export interface SkillForm {
  name: string;
  description: string;
  body: string;
  enabled?: boolean;
  keywords?: string[];
  urlPatterns?: string[];
}
/** A skill file from the form (2.3): name, description, its triggers and body, `siteSpecific: true` when it has URL
 * patterns; front-matter fields the form does not edit are kept from `existing` (its `disabled` and `siteSpecific` are
 * the form's to say). */
export function createUserSkillSource(...[form, existing]: [form: SkillForm, existing?: Record<string, unknown> | null]): string {
  const {name: _name, description: _description, disabled: _disabled, siteSpecific: _siteSpecific, autoInject, ...kept} = existing ?? {};
  const keepInject = autoInject && typeof autoInject === 'object' ? Object.fromEntries(Object.entries(autoInject).filter(([key]) => key !== 'keywords' && key !== 'url')) : {};
  const keywords = form.keywords ?? [], urls = form.urlPatterns ?? [];
  const inject = {...keepInject, ...keywords.length ? {keywords} : {}, ...urls.length ? {url: urls} : {}};
  const meta = {name: form.name, description: form.description, ...form.enabled === false ? {disabled: true} : {}, ...urls.length ? {siteSpecific: true} : {}, ...kept,
    ...Object.keys(inject).length ? {autoInject: inject} : {}};
  return `---\n${stringifyYaml(meta).trimEnd()}\n---\n${form.body.trim()}\n`;
}
export {parseSkillFrontmatter, skillBody};

/** Refuses a skill path leaving `directory` ("Path escape"), or a symlink entering Aux private state or `builtin/` ("Invalid skill path"). */
function skillPathWithin(directory: string, target: string, deniedRoots?: readonly string[]) {
  const {lexical, linked, realTarget} = escapes(directory, target);
  if (lexical) throw new DaemonError('BAD_REQUEST', 'Path escape');
  if (linked && (isBuiltinTarget(directory, target) || entersAuxPrivateState(directory, realTarget, deniedRoots)))
    throw new DaemonError('BAD_REQUEST', 'Invalid skill path');
}
/** A skill's definition file inside the folder: a skill folder's `SKILL.md`, or the `.md` file itself. */
export function getSkillDefinitionFile(skillsDir: string, skillPath: string, deniedRoots?: readonly string[]): string {
  const target = path.resolve(skillsDir, skillPath);
  skillPathWithin(skillsDir, target, deniedRoots);
  const file = target.endsWith('.md') ? target : path.join(target, 'SKILL.md');
  if (file !== target) skillPathWithin(skillsDir, file, deniedRoots);
  if (!existsSync(file)) throw new DaemonError('NOT_FOUND', 'Skill not found');
  return file;
}
/** The paths of a user skill a change may touch; anything else is refused (only user skills change). `targetPath` is
 * what was named, as today: a skill's folder, or its `SKILL.md` alone (deleting that removes the file, not the folder). */
export function getUserSkillTarget(skillsDir: string, skillPath: string, deniedRoots?: readonly string[]): {targetPath: string; skillFilePath: string; definitionPath: string} {
  const userDir = path.join(skillsDir, USER_SKILLS_PATH_PREFIX), targetPath = path.resolve(skillsDir, skillPath);
  skillPathWithin(userDir, targetPath, deniedRoots);
  if (targetPath === path.resolve(userDir)) throw new DaemonError('BAD_REQUEST', 'Invalid skill path');
  if (!existsSync(targetPath)) throw new DaemonError('NOT_FOUND', 'Skill not found');
  const skillFilePath = targetPath.endsWith('.md') ? targetPath : path.join(targetPath, 'SKILL.md');
  if (skillFilePath !== targetPath) skillPathWithin(userDir, skillFilePath, deniedRoots);
  return {targetPath, skillFilePath, definitionPath: path.relative(skillsDir, skillFilePath).split(path.sep).join('/')};
}
