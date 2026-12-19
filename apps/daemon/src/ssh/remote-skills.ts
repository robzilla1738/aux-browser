// Settings › Skills for a Project on an SSH host: its `.agents/skills` there listed, read, made,
// edited, copied, imported, switched on or off and deleted with the host's shell, by the rules namespaces/projects.mjs
// keeps for a skills folder here (skills/settings.ts): one entry per skill file, only user skills change, and nothing
// named leaves the folder. A folder picked to import is on this Mac and is copied there. The Project's skills a chat reads
// on the host (remote-tooling.ts `hostAgentFiles`) are read again after each change.
import {lstat, readdir, readFile, readlink, stat} from 'node:fs/promises';
import path from 'node:path';
import {DaemonError} from '../errors.ts';
import {builtinSkillPathsIn, createUserSkillSource, markOverriddenSkills, parseSkillFrontmatter, settingsSkillOf, type SettingsSkill, type SkillForm} from '../skills/settings.ts';
import {parseSkillDefinition, slugifySkillFolderName, USER_SKILLS_PATH_PREFIX, withSkillFrontmatter} from '../skills/skills.ts';
import {shellQuote as q} from './config.ts';
import {forgetHostAgentFiles, type HostAccess} from './remote-tooling.ts';

const POSIX = path.posix;
/** Exit codes the scripts answer with. */
const MISSING = 3, EXISTS = 17;
const MANIFEST = '.bootstrap-manifest.json';

/** Every skill file under `$1` as skills.ts `discover` finds it (`$2` 1: dot folders too), each with its change time, its
 * folder's files and its text; and the folder's bootstrap manifest. */
const LIST = [
  'd=$1; h=${2#0}; [ -d "$d" ] || exit 0', 'nl=\'\n\'; seen=$nl',
  'fresh() { r=$(cd "$1" 2>/dev/null && pwd -P) || return 1; case "$seen" in *"$nl$r$nl"*) return 1;; esac; seen="$seen$r$nl"; }',
  // When it last changed, its own time (a link not followed), in seconds with any fraction the host keeps.
  'mt() { find "$1" -maxdepth 0 -printf %T@ 2>/dev/null || stat -f %Fm -- "$1" 2>/dev/null; }',
  'skill() { printf "S\\0%s\\0%s\\0" "$1" "$(mt "$1")"; if [ "${1##*/}" = SKILL.md ]; then (cd "${1%/*}" && find . -mindepth 1 -name ".*" -prune -o ! -type d -print 2>/dev/null); fi;'
    + ' printf "\\0"; cat -- "$1"; printf "\\0"; }',
  // Folders are walked once each, by their real path; with `h` set, dot entries too.
  'walk() { fresh "$1" || return 0; if [ "$2" -gt 0 ] && [ -e "$1/SKILL.md" ]; then skill "$1/SKILL.md"; return 0; fi',
  '  for e in "$1"/* ${h:+"$1"/.[!.]* "$1"/..?*}; do [ -e "$e" ] || continue; case "${e##*/}" in node_modules) continue;; esac',
  '    if [ -d "$e" ]; then walk "$e" $(($2 + 1)); elif [ "$2" -eq 0 ] && [ -f "$e" ]; then case "$e" in *.md) skill "$e";; esac; fi; done; }',
  `[ -f "$d/${MANIFEST}" ] && { printf "M\\0"; cat -- "$d/${MANIFEST}"; printf "\\0"; }`,
  'walk "$d" 0', 'exit 0',
].join('\n');

const fields = (out: Buffer) => {
  const parts = out.toString('utf8').split('\0');
  return parts.at(-1) === '' ? parts.slice(0, -1) : parts;
};
const within = (base: string, target: string) => (relative => relative !== '' && !relative.startsWith('..') && !POSIX.isAbsolute(relative))(POSIX.relative(base, target));
const notFound = () => new DaemonError('NOT_FOUND', 'Skill not found');
const conflict = (message: string) => new DaemonError('CONFLICT', message);
const invalid = (message: string) => new DaemonError('BAD_REQUEST', message);

/** What is under a folder here, folders before what they hold: each folder, file (with whether it runs) and link (its target). */
async function entriesUnder(folder: string, prefix = ''): Promise<{relative: string; kind: 'folder' | 'file' | 'link'; runs?: boolean; target?: string}[]> {
  const entries = [];
  for (const entry of (await readdir(folder, {withFileTypes: true})).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name, at = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) entries.push({relative, kind: 'link' as const, target: await readlink(at)});
    else if (entry.isDirectory()) entries.push({relative, kind: 'folder' as const}, ...await entriesUnder(at, relative));
    else if (entry.isFile()) entries.push({relative, kind: 'file' as const, runs: ((await lstat(at)).mode & 0o111) !== 0});
  }
  return entries;
}

export type HostSkills = ReturnType<typeof createHostSkills>;

/** The skills folder `skillsDir` (a path on the host) of a Project there, for Settings. */
export function createHostSkills(access: HostAccess, skillsDir: string) {
  const userDir = POSIX.join(skillsDir, USER_SKILLS_PATH_PREFIX);
  const run = async (script: string, args: readonly string[] = [], input?: Buffer | string) => {
    const result = await access.run(`set -- ${args.map(q).join(' ')}\n${script}`, {timeoutMs: 120_000, ...input === undefined ? {} : {input}});
    if (result.exitCode === MISSING) throw notFound();
    if (result.exitCode === EXISTS) throw conflict(`Skill folder already exists: ${result.stdout.toString('utf8').trim()}`);
    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString('utf8').trim() || `Couldn’t change the skills on ${access.label}`}`);
    return result.stdout;
  };
  const changed = <T>(value: T): T => (forgetHostAgentFiles(access), value);
  /** A file written whole or not at all, its folder made first (remote-workspace.ts `files.write`). */
  const write = (file: string, text: string) => access.write(file, text);
  const read = async (file: string) => (await run('[ -f "$1" ] || exit 3; exec cat -- "$1"', [file])).toString('utf8');
  /** A path a change names, inside `base` as written: the folder itself and anything leaving it are refused. */
  const inside = (base: string, relative: string) => {
    const target = POSIX.resolve(skillsDir, relative);
    if (!within(base, target)) throw invalid(target === base ? 'Invalid skill path' : 'Path escape');
    return target;
  };

  const list = async ({hidden = false}: {hidden?: boolean} = {}): Promise<SettingsSkill[]> => {
    const answer = fields(await run(LIST, [skillsDir, hidden ? '1' : '0']));
    let builtinPaths = new Set<string>();
    const skills: SettingsSkill[] = [];
    for (let index = 0; index < answer.length;) {
      if (answer[index] === 'M') { builtinPaths = builtinSkillPathsIn(answer[index + 1] ?? ''); index += 2; continue; }
      if (answer[index] !== 'S') break;
      const [file, seconds, listed, text] = answer.slice(index + 1, index + 5) as [string, string, string, string];
      index += 5;
      const time = Number(seconds), skill = settingsSkillOf({skillsDir, file, text, builtinPaths, lastUpdatedAt: Number.isFinite(time) && seconds ? new Date(Math.floor(time * 1000)).toISOString() : null,
        folderFiles: () => listed.split('\n').filter(Boolean).map(line => line.replace(/^\.\//, ''))});
      if (skill) skills.push(skill);
    }
    return skills.sort((a, b) => a.path.localeCompare(b.path));
  };
  const builtinNamed = (skills: readonly SettingsSkill[], name: string) => skills.find(skill => skill.creator === 'builtin' && skill.name === name);
  const assertNoUserSkill = (skills: readonly SettingsSkill[], name: string, except?: string) => {
    if (skills.some(skill => skill.creator === 'user' && skill.name === name && skill.path !== except)) throw conflict(`User skill already exists: ${name}`);
  };
  const userSkill = (folder: string, name: string, builtinMatch?: SettingsSkill) => {
    const skillPath = `${USER_SKILLS_PATH_PREFIX}/${folder}`;
    return {path: skillPath, definitionPath: `${skillPath}/SKILL.md`, name, overridesBuiltin: !!builtinMatch, overriddenSkillPath: builtinMatch?.path};
  };
  /** A user skill a change may touch (settings.ts `getUserSkillTarget`): what was named, and its definition file. */
  const userTarget = async (skillPath: string) => {
    const targetPath = inside(userDir, skillPath), skillFilePath = targetPath.endsWith('.md') ? targetPath : POSIX.join(targetPath, 'SKILL.md');
    const kind = (await run('if [ -L "$1" ]; then echo l; elif [ -d "$1" ]; then echo d; elif [ -e "$1" ]; then echo f; else exit 3; fi', [targetPath])).toString('utf8').trim();
    return {targetPath, skillFilePath, definitionPath: POSIX.relative(skillsDir, skillFilePath), kind};
  };
  /** Any skill's definition file (settings.ts `getSkillDefinitionFile`). */
  const definitionFile = (skillPath: string) => {
    const target = inside(skillsDir, skillPath);
    return target.endsWith('.md') ? target : POSIX.join(target, 'SKILL.md');
  };
  const setFrontmatter = async (skillPath: string, key: string, value: unknown) => {
    const file = definitionFile(skillPath);
    await write(file, withSkillFrontmatter(await read(file), key, value));
    return changed({success: true});
  };

  return {
    skillsDir, list,
    async forSettings() {
      return markOverriddenSkills((await list()).filter(skill => skill.path !== 'builtin/password-manager'));
    },
    async create(input: SkillForm) {
      const folder = slugifySkillFolderName(input.name), target = inside(userDir, POSIX.join(USER_SKILLS_PATH_PREFIX, folder)), file = POSIX.join(target, 'SKILL.md');
      const skills = await list();
      assertNoUserSkill(skills, input.name);
      const source = createUserSkillSource(input), definition = parseSkillDefinition(source, file, folder);
      if (!definition) throw invalid('Generated skill frontmatter is invalid');
      await run(`mkdir -p -- "$1" && { mkdir -- "$2" 2>/dev/null || { printf %s "$3"; exit ${EXISTS}; }; }`, [userDir, target, folder]);
      // A definition that didn't arrive whole leaves no folder behind to hold the name.
      await write(file, source).catch(async error => { await run('rmdir -- "$1" 2>/dev/null; exit 0', [target]); throw error; });
      return changed(userSkill(folder, definition.name, builtinNamed(skills, input.name)));
    },
    async update(input: SkillForm & {skillPath: string}) {
      const {skillFilePath, definitionPath} = await userTarget(input.skillPath), skills = await list();
      const skillPath = skills.find(skill => skill.path === input.skillPath || skill.definitionPath === input.skillPath)?.path ?? input.skillPath;
      assertNoUserSkill(skills, input.name, skillPath);
      const folder = POSIX.basename(POSIX.dirname(skillFilePath));
      const source = createUserSkillSource(input, parseSkillFrontmatter(await read(skillFilePath), folder)), definition = parseSkillDefinition(source, skillFilePath, folder);
      if (!definition) throw invalid('Generated skill frontmatter is invalid');
      await write(skillFilePath, source);
      const builtinMatch = builtinNamed(skills, input.name);
      return changed({path: skillPath, definitionPath, name: definition.name, overridesBuiltin: !!builtinMatch, overriddenSkillPath: builtinMatch?.path});
    },
    async copy(skillPath: string) {
      const source = inside(skillsDir, skillPath);
      const kind = (await run('if [ -d "$1" ]; then echo d; elif [ -f "$1" ]; then echo f; else exit 3; fi', [source])).toString('utf8').trim();
      const file = kind === 'd' ? POSIX.join(source, 'SKILL.md') : source;
      if (!file.endsWith('.md')) throw invalid('Invalid skill path');
      const text = await read(file).catch(error => { throw error instanceof DaemonError && error.code === 'NOT_FOUND' ? invalid('Invalid skill path') : error; });
      const definition = parseSkillDefinition(text, file, POSIX.basename(source).replace(/\.md$/, ''));
      if (!definition) throw invalid('SKILL.md frontmatter is invalid');
      const folder = slugifySkillFolderName(definition.name), target = inside(userDir, POSIX.join(USER_SKILLS_PATH_PREFIX, folder)), skills = await list();
      assertNoUserSkill(skills, definition.name);
      await run(`mkdir -p -- "$1"; [ -e "$2" ] && { printf %s "$4"; exit ${EXISTS}; }; if [ -d "$3" ]; then cp -R -- "$3" "$2"; else mkdir -- "$2" && cat -- "$3" > "$2/SKILL.md"; fi`,
        [userDir, target, source, folder]);
      const copied = parseSkillDefinition(await read(POSIX.join(target, 'SKILL.md')), POSIX.join(target, 'SKILL.md'), folder);
      if (!copied) throw invalid('Copied skill frontmatter is invalid');
      return changed(userSkill(folder, copied.name, builtinNamed(skills, copied.name)));
    },
    async remove(skillPath: string) {
      const {targetPath, kind} = await userTarget(skillPath);
      await run(kind === 'd' ? 'rm -r -- "$1"' : 'rm -- "$1"', [targetPath]);
      return changed({success: true});
    },
    /** A folder on this Mac, copied into the Project's user skills there. */
    async importFolder(sourcePath: string) {
      const source = path.resolve(sourcePath), folder = path.basename(source);
      if (!folder || folder.startsWith('.') || folder === 'node_modules') throw invalid('Invalid skill folder name');
      const sourceStat = await stat(source).catch(() => null);
      if (!sourceStat) throw new DaemonError('NOT_FOUND', 'Selected folder was not found');
      if (!sourceStat.isDirectory()) throw invalid('Selected path must be a folder');
      const definitionPath = path.join(source, 'SKILL.md');
      if (!(await lstat(definitionPath).catch(() => null))?.isFile()) throw invalid('Selected folder must contain SKILL.md');
      const definition = parseSkillDefinition(await readFile(definitionPath, 'utf8'), definitionPath, folder);
      if (!definition) throw invalid('SKILL.md frontmatter is invalid');
      const target = inside(userDir, POSIX.join(USER_SKILLS_PATH_PREFIX, folder)), entries = await entriesUnder(source);
      // Its folder made (none there before), then what it holds: folders and links in one go, each file written whole.
      await run(`mkdir -p -- "$1"; mkdir -- "$2" 2>/dev/null || { printf %s "$3"; exit ${EXISTS}; }`, [userDir, target, folder]);
      const placed = entries.filter(entry => entry.kind !== 'file').flatMap(entry => [entry.kind, POSIX.join(target, entry.relative), entry.target ?? '']);
      if (placed.length) await run('while [ $# -gt 0 ]; do if [ "$1" = folder ]; then mkdir -p -- "$2"; else ln -s -- "$3" "$2"; fi || exit 1; shift 3; done', placed);
      for (const entry of entries) if (entry.kind === 'file') await access.write(POSIX.join(target, entry.relative), await readFile(path.join(source, entry.relative)));
      const runnable = entries.filter(entry => entry.runs).map(entry => POSIX.join(target, entry.relative));
      if (runnable.length) await run('exec chmod +x "$@"', runnable);
      return changed({path: `${USER_SKILLS_PATH_PREFIX}/${folder}`, name: definition.name});
    },
    setEnabled: (skillPath: string, enabled: boolean) => setFrontmatter(skillPath, 'disabled', !enabled || undefined),
    setAgents: (skillPath: string, agents: string[]) => setFrontmatter(skillPath, 'agents', agents),
    async readFile(skillPath: string) {
      const file = inside(skillsDir, skillPath);
      const answer = fields(await run('[ -f "$1" ] || exit 0; t=$(find "$1" -maxdepth 0 -printf %T@ 2>/dev/null || stat -f %Fm -- "$1" 2>/dev/null); printf "%s\\0" "$t"; cat -- "$1"; printf "\\0"', [file]));
      if (!answer.length) return {content: '', lastUpdatedAt: null, metadata: null};
      const [seconds = '', content = ''] = answer, time = Number(seconds);
      return {content, lastUpdatedAt: seconds && Number.isFinite(time) ? new Date(Math.floor(time * 1000)).toISOString() : null,
        metadata: skillPath.endsWith('.md') ? parseSkillFrontmatter(content) : null};
    },
    async files(skillName: string) {
      const directory = inside(skillsDir, skillName);
      return (await run('[ -d "$1" ] || exit 0; cd "$1" && find . -mindepth 1 ! -type d -print', [directory])).toString('utf8').split('\n').filter(Boolean)
        .map(line => line.replace(/^\.\//, '')).sort();
    },
  };
}
