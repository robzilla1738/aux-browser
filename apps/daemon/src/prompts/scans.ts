import {readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {Skills} from '../skills/skills.ts';
import type {MemoryPage, Skill, SystemPromptOptions} from './system.ts';

export const CHAT_DENIED_SKILLS = Object.freeze(['password-manager', 'apple-passwords']);
/** A connected external password manager's skill (2.4); Apple Passwords has none. */
const MANAGER_SKILL: Readonly<Record<string, string>> = {'1password': '1password', bitwarden: 'bitwarden', dashlane: 'dashlane', lastpass: 'lastpass', nordpass: 'nordpass',
  'proton-pass': 'proton-pass'};
/** The briefing pages, relative to a Space's memory folder (memory/pages.mjs `BRIEFINGS`). */
export const BRIEFING_PAGES = Object.freeze(['USER.md', 'MEMORY.md']);
/** The most of one file the prompt quotes, in characters (about 25,000 tokens). */
export const CONTEXT_FILE_CAP = 100_000;
/** A file's text as the prompt quotes it: trimmed, cut at the cap with a note saying where the rest is. */
export const quotedFile = (file: string, text: string): string => {
  const trimmed = text.trim();
  return trimmed.length <= CONTEXT_FILE_CAP ? trimmed : `${trimmed.slice(0, CONTEXT_FILE_CAP)}\n[… cut here; the rest is in ${file}]`;
};

/** A chat's Space as memory sees it (vendor/aux-daemon/memory/spaces.mjs): its folder under `memory/`, its name. */
export type MemoryScope = {prefix: string; name?: string; home?: boolean; closed?: boolean};
export interface ScanInputs {
  /** The account's task root (`task/u/<a>`). */
  taskRoot: string;
  /** The chat's Project folder, when it is in one. */
  projectFolder?: string | undefined;
  /** How a file in that folder is read when the folder is on an SSH host (ssh/remote-workspace.ts); here, otherwise. */
  readProjectFile?: ((file: string) => Promise<string | undefined>) | undefined;
  /** The skills in that folder's `.agents/skills` when the folder is on an SSH host (ssh/remote-tooling.ts), read there. */
  projectSkills?: (() => Promise<{root: string; files: readonly {path: string; text: string}[]; stamp: string}>) | undefined;
  incognito: boolean;
  /** The setup conversation: no memory (5.2). */
  setup: boolean;
  coder?: boolean;
  /** The chat has `generate_image`: the image-generation skill is offered only then (skills/skills.ts). */
  imageTool?: boolean;
  setting(key: string): unknown;
  /** The chat's Space (curation's `promptScope`); read only when the chat has memory. */
  scope(): Promise<MemoryScope>;
}
export interface Scans {
  account: NonNullable<SystemPromptOptions['account']>;
  memory?: {dir: string; space?: string; briefings?: MemoryPage[]};
  project?: NonNullable<SystemPromptOptions['project']>;
}

// ---------------------------------------------------------------------------
// mtime / ino / size caches for prompt files and skill directory trees
// ---------------------------------------------------------------------------

interface CachedFile {
  mtimeMs: number;
  size: number;
  ino: number;
  text: string;
}

const MAX_FILE_CACHE_ENTRIES = 256;
const MAX_SKILL_CACHE_ENTRIES = 64;
const fileCache = new Map<string, CachedFile>();
const skillsCache = new Map<string, {stamp: string; gateKeys: string[]; gateValues: unknown[]; skills: Skill[]}>();

function statFile(file: string): {mtimeMs: number; size: number; ino: number} | undefined {
  try {
    const st = statSync(file);
    return {mtimeMs: st.mtimeMs, size: st.size, ino: st.ino};
  } catch {
    return undefined;
  }
}

const fileExists = (file: string): boolean => statFile(file) !== undefined;

const readText = (file: string): string | undefined => {
  const st = statFile(file);
  if (!st) {
    fileCache.delete(file);
    return undefined;
  }
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) {
    return hit.text;
  }
  try {
    const text = readFileSync(file, 'utf8');
    if (fileCache.size >= MAX_FILE_CACHE_ENTRIES) {
      const oldest = fileCache.keys().next().value;
      if (oldest !== undefined) fileCache.delete(oldest);
    }
    fileCache.set(file, {...st, text});
    return text;
  } catch {
    fileCache.delete(file);
    return undefined;
  }
};

/** Compute a cheap directory + nested SKILL.md mtime/size fingerprint for skill roots without reading file bodies. */
function skillRootsStamp(roots: readonly string[]): string {
  const parts: string[] = [];
  const walk = (dir: string, depth: number) => {
    const dirStat = statFile(dir);
    if (!dirStat) {
      parts.push(`${dir}:missing`);
      return;
    }
    parts.push(`${dir}:${dirStat.mtimeMs}:${dirStat.ino}`);
    if (depth >= 3) return;
    try {
      const entries = readdirSync(dir, {withFileTypes: true});
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const entryPath = path.join(dir, entry.name);
        const es = statFile(entryPath);
        if (!es) continue;
        if (entry.name === 'SKILL.md' || (depth === 0 && entry.name.endsWith('.md'))) {
          parts.push(`${entryPath}:${es.mtimeMs}:${es.size}:${es.ino}`);
        } else if (entry.isDirectory() || entry.isSymbolicLink()) {
          walk(entryPath, depth + 1);
        }
      }
    } catch {
      parts.push(`${dir}:err`);
    }
  };
  for (const root of roots) walk(root, 0);
  return parts.join('|');
}

/** Clear cached file and skill scans (used by tests or explicit reload hooks). */
export function clearPromptScanCache(): void {
  fileCache.clear();
  skillsCache.clear();
}

/** A skill's page pattern as the prompt names it: `*.notion.com/**` reads notion.com, `docs.google.com/document/**` keeps its path. */
const siteOf = (pattern: string) => pattern.replace(/^[a-z*]+:\/\//i, '').replace(/^\*\./, '').replace(/\/\*+$/, '');

/** The chat's skills, one line each in the prompt: `{name, description, path}` (the path of its SKILL.md).
 * Memoized by skill root mtimes + relevant settings so unchanged directories skip repeated YAML parsing. */
export async function chatSkills({taskRoot, projectFolder, projectSkills, coder, setting, imageTool}: Pick<ScanInputs, 'taskRoot' | 'projectFolder' | 'projectSkills' | 'coder' | 'setting' | 'imageTool'>): Promise<Skill[]> {
  const projectRoot = projectFolder && path.join(projectFolder, '.agents', 'skills'), hosted = projectRoot && projectSkills ? await projectSkills() : undefined;
  const roots = [path.join(taskRoot, 'skills'), ...projectRoot && !hosted ? [projectRoot] : []];
  const read = hosted ? [{root: hosted.root, files: hosted.files}] : [];
  const managers = ((setting('externalPasswordManagers') ?? []) as {provider?: string}[]).map(connection => MANAGER_SKILL[connection.provider ?? '']).filter(Boolean);
  const disabledSkills = setting('disabledSkills');
  const enabledSkills = setting('enabledSkills');
  const cacheKey = JSON.stringify({roots, hostRoot: read[0]?.root, coder: !!coder, imageTool: imageTool === true, managers, disabledSkills, enabledSkills});
  const stamp = `${skillRootsStamp(roots)}|${hosted?.stamp ?? ''}`;
  const hit = skillsCache.get(cacheKey);
  if (
    hit
    && hit.stamp === stamp
    && hit.gateKeys.every((key, idx) => JSON.stringify(setting(key)) === JSON.stringify(hit.gateValues[idx]))
  ) {
    return hit.skills.map(skill => ({...skill, ...skill.sites ? {sites: [...skill.sites]} : {}}));
  }

  const consultedKeys = new Set<string>();
  const trackedSetting = (key: string) => {
    consultedKeys.add(key);
    return setting(key);
  };
  const listed = (await new Skills([...roots, ...read], {setting: trackedSetting, imageTool: imageTool === true, agent: coder ? 'aux-code' : 'aux'}).list()).filter(skill => !CHAT_DENIED_SKILLS.includes(skill.name));
  const first = managers.flatMap(name => listed.filter(skill => skill.name === name));
  const skills = [...new Set([...first, ...listed])].map(({name, description, path: file, urls}) => ({name, description, path: file, ...urls?.length ? {sites: [...new Set(urls.map(siteOf))]} : {}}));
  const gateKeys = [...consultedKeys].sort();
  const gateValues = gateKeys.map(key => setting(key));

  if (skillsCache.size >= MAX_SKILL_CACHE_ENTRIES) {
    const oldest = skillsCache.keys().next().value;
    if (oldest !== undefined) skillsCache.delete(oldest);
  }
  skillsCache.set(cacheKey, {stamp, gateKeys, gateValues, skills});
  return skills.map(skill => ({...skill, ...skill.sites ? {sites: [...skill.sites]} : {}}));
}

/** Whether the account has a Space other than home with a memory folder (`memory/spaces/<name>-<id>`). */
const hasOtherSpaces = (memoryRoot: string) => {
  try {
    return readdirSync(path.join(memoryRoot, 'spaces'), {withFileTypes: true}).some(entry => entry.isDirectory() && !entry.name.startsWith('.'));
  } catch {
    return false;
  }
};

/** Everything the prompt takes from the user's files, for one chat. */
export async function promptScans(inputs: ScanInputs): Promise<Scans> {
  const {taskRoot, projectFolder} = inputs, soul = path.join(taskRoot, 'SOUL.md'), agents = path.join(taskRoot, 'AGENTS.md'), instructions = readText(agents)?.trim();
  const account = {...fileExists(soul) ? {characterPath: soul} : {}, ...fileExists(agents) ? {instructionsPath: agents} : {}, ...instructions ? {instructions: quotedFile(agents, instructions)} : {},
    skills: await chatSkills(inputs)};
  // The Project's two files; its MEMORY.md is memory, so it goes with the rest of memory (none for setup).
  const projectAgents = projectFolder && path.join(projectFolder, 'AGENTS.md'), projectMemory = projectFolder && path.join(projectFolder, 'MEMORY.md');
  const projectText = inputs.readProjectFile ?? (async (file: string) => readText(file));
  const ownInstructions = projectAgents ? (await projectText(projectAgents))?.trim() : undefined, ownMemory = projectMemory ? await projectText(projectMemory) : undefined;
  const project = {...ownInstructions && projectAgents ? {instructionsPath: projectAgents, instructions: quotedFile(projectAgents, ownInstructions)} : {},
    ...!inputs.setup && ownMemory !== undefined && projectMemory ? {memoryPath: projectMemory, ...ownMemory.trim() ? {memory: quotedFile(projectMemory, ownMemory)} : {}} : {}};
  const withProject = Object.keys(project).length ? {project} : {};
  if (inputs.setup) return {account, ...withProject};
  const scope = await inputs.scope();
  if (scope.closed) return {account, ...withProject};
  const memoryRoot = path.join(taskRoot, 'memory'), dir = path.join(memoryRoot, scope.prefix);
  const briefings = BRIEFING_PAGES.flatMap(page => {
    const text = readText(path.join(dir, page));
    return text?.trim() ? [{path: path.join(dir, page), text: quotedFile(path.join(dir, page), text)}] : [];
  });
  // The Space's name only when the user has more than one (prompts.md, `memory`).
  const space = scope.name && (!scope.home || hasOtherSpaces(memoryRoot)) ? scope.name : undefined;
  return {account, memory: {dir, ...space ? {space} : {}, ...briefings.length ? {briefings} : {}}, ...withProject};
}
