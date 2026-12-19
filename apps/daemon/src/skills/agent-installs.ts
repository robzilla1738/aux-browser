import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {copyFile, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

export const SKILL_FOLDER = 'aux-browser', SKILL_FILE = 'SKILL.md';
/** What Aux wrote, beside the skill: a hidden file agent tools do not read. */
export const RECORD_FILE = '.aux-skill.json';
export const BACKUP_FILE = 'SKILL.md.backup';

/** The variables that move a tool's folders, as the user's shell has them. */
export type AgentEnv = {HOME: string; CODEX_HOME?: string | undefined; CLAUDE_CONFIG_DIR?: string | undefined; XDG_CONFIG_HOME?: string | undefined; GROK_HOME?: string | undefined};
export type Outcome = 'installed' | 'updated' | 'unchanged' | 'kept' | 'failed';
export interface InstallResult {id: string; name: string; path: string; outcome: Outcome; backup?: string; error?: string}
export interface Toast {kind: 'success' | 'warning' | 'error'; title: string; description?: string}

type Agent = {id: string; name: string; config(env: AgentEnv): string | null; skills(env: AgentEnv, config: string | null): string};
const set = (value: string | undefined) => value?.trim() || undefined;
const firstExisting = (folders: (string | undefined)[]) => folders.find((folder): folder is string => !!folder && existsSync(folder)) ?? null;
export const generalSkills = (env: AgentEnv) => path.join(env.HOME, '.agents', 'skills');
const claudeConfig = (env: AgentEnv) => set(env.CLAUDE_CONFIG_DIR) ?? path.join(env.HOME, '.claude');
const openCodeConfig = (env: AgentEnv) => path.join(set(env.XDG_CONFIG_HOME) ?? path.join(env.HOME, '.config'), 'opencode');

export const AGENTS: readonly Agent[] = [
  {id: 'codex', name: 'Codex', config: env => firstExisting([set(env.CODEX_HOME), path.join(env.HOME, '.codex'), '/etc/codex']), skills: generalSkills},
  {id: 'claude-code', name: 'Claude Code', config: env => firstExisting([claudeConfig(env)]), skills: (env, config) => path.join(config ?? claudeConfig(env), 'skills')},
  {id: 'cursor', name: 'Cursor', config: env => firstExisting([path.join(env.HOME, '.cursor')]), skills: env => path.join(env.HOME, '.cursor', 'skills')},
  {id: 'opencode', name: 'OpenCode', config: env => firstExisting([openCodeConfig(env)]), skills: (env, config) => path.join(config ?? openCodeConfig(env), 'skills')},
];
const SHARED = 'the shared skills folder';

const installation = (id: string, installed: boolean, config: string | null, skills: string) => {
  const file = path.join(skills, SKILL_FOLDER, SKILL_FILE);
  return {id, installed, dir: {config, skills: existsSync(skills) ? skills : null}, skill: {installed: existsSync(file), path: file}};
};
/** `checkAgentInstallations`'s answer. */
export const agentInstallations = (env: AgentEnv) => ({
  agents: AGENTS.map(agent => {
    const config = agent.config(env);
    return installation(agent.id, config !== null, config, agent.skills(env, config));
  }),
  general: installation('general', true, null, generalSkills(env)),
});

type Target = {id: string; name: string; folder: string};
/** One tool's target; a tool that is not installed is answered as `null`. */
export function agentTarget(env: AgentEnv, id: string): Target | null {
  const agent = AGENTS.find(candidate => candidate.id === id)!, config = agent.config(env);
  return config ? {id, name: agent.name, folder: path.join(agent.skills(env, config), SKILL_FOLDER)} : null;
}
/** Every installed tool's folder and the shared folder, each folder once (Codex reads the shared one). */
export function allTargets(env: AgentEnv): Target[] {
  const targets = [...AGENTS.map(agent => agentTarget(env, agent.id)).filter((target): target is Target => !!target),
    {id: 'general', name: SHARED, folder: path.join(generalSkills(env), SKILL_FOLDER)}];
  return targets.filter((target, index) => targets.findIndex(other => other.folder === target.folder) === index);
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const REASONS: Readonly<Record<string, string>> = {
  EACCES: 'no permission to write there', EPERM: 'no permission to write there', EROFS: 'the disk is read-only', ENOSPC: 'the disk is full',
  ENOTDIR: 'a file is in the way of the folder', EEXIST: 'a file is in the way of the folder', EISDIR: 'a folder is in the way of the file',
};
const reasonOf = (error: unknown) => REASONS[(error as {code?: string}).code ?? ''] ?? (error instanceof Error ? error.message : String(error));
/** A name for the backup that keeps any earlier one. */
const freeBackup = (folder: string) => {
  for (let n = 1; ; n++) {
    const file = path.join(folder, n === 1 ? BACKUP_FILE : `${BACKUP_FILE}-${n}`);
    if (!existsSync(file)) return file;
  }
};

/** Writes `skill` into one target, as the header says; `refresh` keeps a copy the user edited after Aux wrote it. */
export async function writeSkill(target: Target, skill: string, {refresh = false} = {}): Promise<InstallResult> {
  const file = path.join(target.folder, SKILL_FILE), recordFile = path.join(target.folder, RECORD_FILE), base = {id: target.id, name: target.name, path: file};
  try {
    const current = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error));
    const recorded = await readFile(recordFile, 'utf8').then(text => (JSON.parse(text) as {sha256?: string}).sha256, () => undefined);
    const record = () => writeFile(recordFile, `${JSON.stringify({sha256: sha256(skill)})}\n`);
    if (current === skill) {
      if (recorded !== sha256(skill)) await record().catch(() => {});
      return {...base, outcome: 'unchanged'};
    }
    const ours = current !== null && recorded === sha256(current);
    if (current !== null && !ours && refresh && recorded !== undefined) return {...base, outcome: 'kept'};
    await mkdir(target.folder, {recursive: true});
    let backup: string | undefined;
    if (current !== null && !ours) await copyFile(file, backup = freeBackup(target.folder));
    // A whole file or none: a partial write never replaces a good copy.
    const temporary = path.join(target.folder, `.${SKILL_FILE}.${process.pid}.tmp`);
    try {
      await writeFile(temporary, skill);
      await rename(temporary, file);
    } finally {
      await rm(temporary, {force: true});
    }
    await record();
    return {...base, outcome: current === null ? 'installed' : 'updated', ...backup ? {backup} : {}};
  } catch (error) {
    return {...base, outcome: 'failed', error: reasonOf(error)};
  }
}

const list = (names: string[]) => names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** The toast for an install (D3): what was written where, what was already current, what was saved, what failed. */
export function installToast(results: readonly InstallResult[], {general, sharedFolder}: {general: boolean; sharedFolder: string}): Toast {
  const named = (outcomes: Outcome[]) => results.filter(result => outcomes.includes(result.outcome)).map(result => result.id === 'general' ? SHARED : result.name);
  const written = named(['installed', 'updated']), current = named(['unchanged']), failed = results.filter(result => result.outcome === 'failed');
  const details = [
    general && !results.some(result => result.id !== 'general') ? `No coding agents were found, so the skill is in ${SHARED} (${sharedFolder}), which agents can read.` : '',
    current.length && written.length ? `${sentence(list(current))} already had the latest skill.` : '',
    ...results.filter(result => result.backup).map(result => `${result.id === 'general' ? 'The shared folder' : result.name} had a different copy; it is saved as ${result.backup}.`),
    ...failed.map(result => `Could not write to ${result.id === 'general' ? SHARED : result.name} (${path.dirname(result.path)}): ${result.error}.`),
  ].filter(Boolean);
  const description = details.length ? {description: details.join(' ')} : {};
  if (failed.length === results.length) return {kind: 'error', title: 'Could not install the skill.', ...description};
  const title = written.length ? `Skill installed to ${list(written)}.` : `${sentence(list(current))} already ${current.length > 1 ? 'have' : 'has'} the latest skill.`;
  return {kind: failed.length ? 'warning' : 'success', title, ...description};
}
