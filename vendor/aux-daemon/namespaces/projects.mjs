/** The `projects` tRPC namespace: Projects, the files in their workspaces, and the skills of a
 * Project or of the account (`projectId: null`). Project rows stay in the supplied ProjectStore,
 * which sessions and routines read too; skill parsing, the skills cache and the built-in skill
 * catalog stay the supplied ones. */
import {accessSync, constants, realpathSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {cp, lstat, mkdir, opendir, readFile, readdir, realpath, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError, isTRPCError} from '../own-layer/packages/trpc.mjs';
import {listFiles, NOT_UTF8} from './code-files.mjs';
import {openOnHost, saveOnHost} from './code-ssh-card.mjs';

/** `name`, or `name (1)`, `name (2)`… when a file of that name exists. */
function uniqueFileName(directory, name, taken = candidate => existsSync(path.join(directory, candidate))) {
  if (!taken(name)) return name;
  const extension = path.extname(name), stem = path.basename(name, extension);
  for (let index = 1; ; index += 1) {
    const candidate = `${stem} (${index})${extension}`;
    if (!taken(candidate)) return candidate;
  }
}

/** The composer's per-attachment limit, which a file imported into a Project shares (chat/composer/attachments.ts): the
 * cloud's 100 MiB per-file sync limit. Settings sends one file a call, so each fits the daemon's 256 MiB socket message. */
const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

/** Every file under `directory`, as `/`-joined paths below it, depth first in directory order. */
async function filesUnder(directory, prefix = '') {
  const listed = [];
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listed.push(...await filesUnder(path.join(directory, entry.name), relative));
    else listed.push(relative);
  }
  return listed;
}

const isCode = (error, ...codes) => error && typeof error === 'object' && 'code' in error && codes.includes(error.code);

const WORKSPACE_RESULT_LIMIT = 12;
const WORKSPACE_ENTRY_LIMIT = 20_000;
// Hidden files count (`.env.example`, `.github/`, `.eslintrc`): only these generated folders and Finder's files are left out.
const WORKSPACE_IGNORED_FOLDERS = new Set(['node_modules', 'build', 'dist', 'target', '.git', '.venv', '.next', '.turbo', '.cache', '.build']);
const WORKSPACE_IGNORED_FILES = new Set(['.DS_Store']);
const relativeWorkspacePath = relative => !path.isAbsolute(relative) && !relative.split('/').some(piece => !piece || piece === '.' || piece === '..' || piece === '.git');

async function workspaceEntry(root, relative) {
  if (!relativeWorkspacePath(relative)) return;
  const candidate = path.join(root, relative);
  const [resolved, info] = await Promise.all([realpath(candidate), lstat(candidate)]).catch(() => []);
  if (resolved !== candidate) return;
  if (info?.isFile()) return {path: candidate, type: 'file'};
  if (info?.isDirectory()) return {path: candidate, type: 'directory'};
}

/** Project files follow Git's ignore rules in repositories. Ordinary folders are scanned breadth first with a fixed budget. */
async function workspaceEntries(root) {
  if (await lstat(path.join(root, '.git')).catch(() => undefined)) {
    const {files} = await listFiles(root);
    const entries = new Set();
    for (const file of files.filter(relativeWorkspacePath)) {
      entries.add(file);
      for (let folder = path.posix.dirname(file); folder !== '.'; folder = path.posix.dirname(folder)) entries.add(folder);
    }
    return [...entries];
  }
  const entries = [], folders = [''];
  let scanned = 0;
  for (const folder of folders) {
    if (folder && (await workspaceEntry(root, folder))?.type !== 'directory') continue;
    const opened = await opendir(path.join(root, folder)).catch(() => undefined);
    if (!opened) continue;
    for await (const entry of opened) {
      if (++scanned > WORKSPACE_ENTRY_LIMIT) return entries;
      if (!(entry.isFile() || entry.isDirectory()) || (entry.isFile() && (WORKSPACE_IGNORED_FILES.has(entry.name) || entry.name.startsWith('._')))) continue;
      if (entry.isDirectory() && WORKSPACE_IGNORED_FOLDERS.has(entry.name)) continue;
      const relative = folder ? `${folder}/${entry.name}` : entry.name;
      entries.push(relative);
      if (entry.isDirectory()) folders.push(relative);
    }
  }
  return entries;
}

function workspaceSearch() {
  const cached = new Map();
  const entriesOf = root => {
    const existing = cached.get(root), now = Date.now();
    if (existing && now - existing.at < 5_000) return existing.entries;
    cached.delete(root);
    if (cached.size >= 24) cached.delete(cached.keys().next().value);
    const entries = workspaceEntries(root).catch(() => []);
    cached.set(root, {at: now, entries});
    return entries;
  };
  return async (roots, query) => {
    const candidates = (await Promise.all(roots.map(async root => (await entriesOf(root)).flatMap(relative => {
      const fullName = relative.toLowerCase(), name = path.posix.basename(fullName);
      const rank = name === query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2 : fullName.includes(query) ? 3 : -1;
      return rank < 0 ? [] : [{root, relative, rank}];
    })))).flat().sort((a, b) => a.rank - b.rank || a.relative.length - b.relative.length || a.relative.localeCompare(b.relative));
    const found = new Map();
    for (let start = 0; start < Math.min(candidates.length, WORKSPACE_RESULT_LIMIT * 3); start += WORKSPACE_RESULT_LIMIT) {
      const batch = candidates.slice(start, start + WORKSPACE_RESULT_LIMIT);
      for (const {match, entry} of await Promise.all(batch.map(async match => ({match, entry: await workspaceEntry(match.root, match.relative)})))) {
        if (entry && !found.has(entry.path)) found.set(entry.path, {root: match.root, relative: match.relative, type: entry.type});
        if (found.size === WORKSPACE_RESULT_LIMIT) return [...found.values()];
      }
    }
    return [...found.values()];
  };
}

export const workspacePathsInput = z.object({
  scope: z.discriminatedUnion('kind', [z.object({kind: z.literal('project'), id: z.string().min(1).max(256)}), z.object({kind: z.literal('session'), id: z.string().min(1).max(256)})]),
  request: z.discriminatedUnion('kind', [z.object({kind: z.literal('search'), query: z.string().trim().min(1).max(160)}), z.object({kind: z.literal('resolve'), root: z.string().min(1).max(4096), relative: z.string().min(1).max(4096)})]),
});

/** The skill procedures, scoped to a Project's `.agents/skills` or the account's `skills`. */
function skillProcedures({accountProcedure, projects: services, skills: k}) {
  const scope = accountProcedure.input(z.object({projectId: z.string().nullable()})).use(({ctx, input, next}) => {
    const project = input.projectId ? services.ProjectStore.get(ctx.accountId, input.projectId) : undefined;
    if (input.projectId && !project) throw new TRPCError({code: 'NOT_FOUND', message: 'Project not found'});
    const root = services.getAccountTaskRoot(ctx.accountId);
    // SSH Projects: a Project on a host keeps its skills there; each procedure answers from `host` (ssh/remote-skills.ts).
    const host = project ? k.hostSkills?.(ctx.accountId, project) : undefined;
    return next({ctx: {...ctx, cacheKey: root, host: host?.skills, skillsDir: host ? host.key : project ? path.join(project.workspacePath, '.agents/skills') : path.join(root, 'skills')}});
  });
  const conflict = message => new TRPCError({code: 'CONFLICT', message});
  const invalid = message => new TRPCError({code: 'BAD_REQUEST', message});
  const settingsSkills = skillsDir => k.collectSkillsForSettings(skillsDir, k.getBuiltinSkillPaths(skillsDir));
  /** A created or copied user skill, and the built-in skill of the same name it overrides. */
  const userSkill = (folder, name, builtinMatch) => {
    const skillPath = `${k.userSkillsPrefix}/${folder}`;
    return {path: skillPath, definitionPath: `${skillPath}/SKILL.md`, name, overridesBuiltin: !!builtinMatch, overriddenSkillPath: builtinMatch?.path};
  };
  const builtin = (skills, name) => skills.find(skill => skill.creator === 'builtin' && skill.name === name);
  const assertNoUserSkill = (skills, name, except) => {
    if (skills.find(skill => skill.creator === 'user' && skill.name === name && skill.path !== except)) throw conflict(`User skill already exists: ${name}`);
  };
  const changed = (ctx, result) => {
    k.Skills.clearSharedCache(ctx.cacheKey);
    return result;
  };

  return {
    getSkillsDirectory: scope.query(({ctx}) => ctx.skillsDir),
    listSkills: scope.query(async ({ctx}) => {
      const listed = new Map(), account = path.join(services.getAccountTaskRoot(ctx.accountId), 'skills');
      const folders = ctx.host ? [() => k.collectImmediateSkills(account, k.getBuiltinSkillPaths(account)), () => ctx.host.list({hidden: true})]
        : [...new Set([account, ctx.skillsDir])].map(directory => () => k.collectImmediateSkills(directory, k.getBuiltinSkillPaths(directory)));
      for (const read of folders) {
        const skills = (await read()).filter(skill => skill.path !== 'builtin/password-manager' && skill.enabled && k.isAuxSkill(skill.metadata ?? {}));
        for (const skill of k.dedupeSkillsByRuntimePriority(skills)) listed.set(skill.name, k.toListedSkill(skill));
      }
      return [...listed.values()];
    }),
    listSkillsForSettings: scope.query(({ctx}) => ctx.host ? ctx.host.forSettings() : existsSync(ctx.skillsDir)
      ? k.markOverriddenSkills(settingsSkills(ctx.skillsDir).filter(skill => skill.path !== 'builtin/password-manager')) : []),
    createSkill: scope.input(k.createSkillInputSchema).mutation(async ({ctx, input}) => {
      if (ctx.host) return ctx.host.create(input);
      const userDir = path.join(ctx.skillsDir, k.userSkillsPrefix), folder = k.slugifySkillFolderName(input.name), target = path.resolve(path.join(userDir, folder));
      const definitionFile = path.join(target, 'SKILL.md');
      k.assertWithinDirectory(userDir, target);
      const skills = existsSync(ctx.skillsDir) ? settingsSkills(ctx.skillsDir) : [];
      assertNoUserSkill(skills, input.name);
      if (existsSync(target)) throw conflict(`Skill folder already exists: ${folder}`);
      const source = k.createUserSkillSource(input), definition = k.parseSkillDefinition(source, definitionFile, folder);
      if (!definition) throw invalid('Generated skill frontmatter is invalid');
      await mkdir(userDir, {recursive: true});
      try {
        await mkdir(target);
      } catch (error) {
        throw isCode(error, 'EEXIST') ? conflict(`Skill folder already exists: ${folder}`) : error;
      }
      writeFileSync(definitionFile, source, 'utf-8');
      return changed(ctx, userSkill(folder, definition.name, builtin(skills, input.name)));
    }),
    updateSkill: scope.input(k.updateSkillInputSchema).mutation(({ctx, input}) => {
      if (ctx.host) return ctx.host.update(input);
      const {skillFilePath, definitionPath} = k.getUserSkillTarget(ctx.skillsDir, input.skillPath), skills = settingsSkills(ctx.skillsDir);
      const skillPath = skills.find(skill => skill.path === input.skillPath || skill.definitionPath === input.skillPath)?.path ?? input.skillPath;
      assertNoUserSkill(skills, input.name, skillPath);
      const folder = path.basename(path.dirname(skillFilePath));
      const source = k.createUserSkillSource(input, k.parseSkillFrontmatter(readFileSync(skillFilePath, 'utf-8'), folder)), definition = k.parseSkillDefinition(source, skillFilePath, folder);
      if (!definition) throw invalid('Generated skill frontmatter is invalid');
      writeFileSync(skillFilePath, source, 'utf-8');
      k.Skills.clearSharedCache(ctx.cacheKey);
      const builtinMatch = builtin(skills, input.name);
      return {path: skillPath, definitionPath, name: definition.name, overridesBuiltin: !!builtinMatch, overriddenSkillPath: builtinMatch?.path};
    }),
    copySkillForCustomization: scope.input(k.copySkillInputSchema).mutation(async ({ctx, input}) => {
      if (ctx.host) return ctx.host.copy(input.skillPath);
      const source = path.resolve(path.join(ctx.skillsDir, input.skillPath));
      k.assertWithinDirectory(ctx.skillsDir, source);
      if (!existsSync(source)) throw new TRPCError({code: 'NOT_FOUND', message: 'Skill not found'});
      const sourceStat = statSync(source), definitionFile = sourceStat.isDirectory() ? path.join(source, 'SKILL.md') : source;
      if (definitionFile !== source) k.assertWithinDirectory(ctx.skillsDir, definitionFile);
      if (!existsSync(definitionFile) || !definitionFile.endsWith('.md') || !statSync(definitionFile).isFile()) throw invalid('Invalid skill path');
      const definition = k.parseSkillDefinition(readFileSync(definitionFile, 'utf-8'), definitionFile, path.basename(source).replace(/\.md$/, ''));
      if (!definition) throw invalid('SKILL.md frontmatter is invalid');
      const userDir = path.join(ctx.skillsDir, k.userSkillsPrefix), folder = k.slugifySkillFolderName(definition.name), target = path.resolve(path.join(userDir, folder));
      const copiedFile = path.join(target, 'SKILL.md');
      k.assertWithinDirectory(userDir, target);
      const skills = settingsSkills(ctx.skillsDir);
      assertNoUserSkill(skills, definition.name);
      if (existsSync(target)) throw conflict(`Skill folder already exists: ${folder}`);
      await mkdir(userDir, {recursive: true});
      if (sourceStat.isDirectory()) await cp(source, target, {recursive: true, force: false, errorOnExist: true});
      else {
        await mkdir(target);
        writeFileSync(copiedFile, readFileSync(definitionFile, 'utf-8'), 'utf-8');
      }
      const copied = k.parseSkillDefinition(readFileSync(copiedFile, 'utf-8'), copiedFile, folder);
      if (!copied) throw invalid('Copied skill frontmatter is invalid');
      return changed(ctx, userSkill(folder, copied.name, builtin(skills, copied.name)));
    }),
    deleteSkill: scope.input(k.deleteSkillInputSchema).mutation(async ({ctx, input}) => {
      if (ctx.host) return ctx.host.remove(input.skillPath);
      const {targetPath} = k.getUserSkillTarget(ctx.skillsDir, input.skillPath);
      const entry = await lstat(targetPath);
      await rm(targetPath, {recursive: !entry.isSymbolicLink() && entry.isDirectory()});
      return changed(ctx, {success: true});
    }),
    importSkillFolder: scope.input(z.object({sourcePath: z.string().trim().min(1)})).mutation(async ({ctx, input}) => {
      if (ctx.host) return ctx.host.importFolder(input.sourcePath);
      const source = path.resolve(input.sourcePath), folder = path.basename(source);
      if (!folder || folder.startsWith('.') || folder === 'node_modules') throw invalid('Invalid skill folder name');
      const sourceStat = await stat(source).catch(() => null);
      if (!sourceStat) throw new TRPCError({code: 'NOT_FOUND', message: 'Selected folder was not found'});
      if (!sourceStat.isDirectory()) throw invalid('Selected path must be a folder');
      const definitionFile = path.join(source, 'SKILL.md');
      if (!(await stat(definitionFile).catch(() => null))?.isFile()) throw invalid('Selected folder must contain SKILL.md');
      let name = folder;
      try {
        const definition = k.parseSkillDefinition(await readFile(definitionFile, 'utf-8'), definitionFile, folder);
        if (!definition) throw invalid('SKILL.md frontmatter is invalid');
        name = definition.name;
      } catch (error) {
        throw isTRPCError(error) ? error : invalid(error instanceof Error ? error.message : 'SKILL.md frontmatter is invalid');
      }
      const userDir = path.join(ctx.skillsDir, k.userSkillsPrefix);
      await mkdir(userDir, {recursive: true});
      const target = path.resolve(path.join(userDir, folder));
      k.assertWithinDirectory(userDir, target);
      const fromSource = path.relative(source, target);
      if (fromSource === '' || !fromSource.startsWith('..') && !path.isAbsolute(fromSource)) throw invalid('Cannot import a folder into itself');
      if (existsSync(target)) throw conflict(`Skill folder already exists: ${folder}`);
      try {
        await cp(source, target, {recursive: true, force: false, errorOnExist: true});
      } catch (error) {
        throw isCode(error, 'ERR_FS_CP_EEXIST', 'EEXIST') ? conflict(`Skill folder already exists: ${folder}`) : error;
      }
      return changed(ctx, {path: `${k.userSkillsPrefix}/${folder}`, name});
    }),
    setSkillEnabled: scope.input(z.object({skillPath: z.string(), enabled: z.boolean()})).mutation(({ctx, input}) => {
      if (ctx.host) return ctx.host.setEnabled(input.skillPath, input.enabled);
      k.writeSkillFrontmatter(k.getSkillDefinitionFile(ctx.skillsDir, input.skillPath), 'disabled', !input.enabled || undefined);
      return changed(ctx, {success: true});
    }),
    setSkillAgents: scope.input(z.object({skillPath: z.string(), agents: z.array(k.skillAgentSchema).min(1)})).mutation(({ctx, input}) => {
      if (ctx.host) return ctx.host.setAgents(input.skillPath, k.skillAgents.filter(agent => input.agents.includes(agent)));
      k.writeSkillFrontmatter(k.getSkillDefinitionFile(ctx.skillsDir, input.skillPath), 'agents', k.skillAgents.filter(agent => input.agents.includes(agent)));
      return changed(ctx, {success: true});
    }),
    readSkillFile: scope.input(z.object({skillPath: z.string()})).query(({ctx, input}) => {
      if (ctx.host) return ctx.host.readFile(input.skillPath);
      const file = path.resolve(path.join(ctx.skillsDir, input.skillPath));
      k.assertWithinDirectory(ctx.skillsDir, file);
      try {
        const content = readFileSync(file, 'utf-8');
        return {content, lastUpdatedAt: k.getLastUpdatedAt(file), metadata: input.skillPath.endsWith('.md') ? k.parseSkillFrontmatter(content) : null};
      } catch {
        return {content: '', lastUpdatedAt: null, metadata: null};
      }
    }),
    listSkillFiles: scope.input(z.object({skillName: z.string()})).query(async ({ctx, input}) => {
      if (ctx.host) return ctx.host.files(input.skillName);
      const directory = path.resolve(ctx.skillsDir, input.skillName);
      k.assertWithinDirectory(ctx.skillsDir, directory);
      const stats = await stat(directory).catch(() => null);
      return stats?.isDirectory() ? filesUnder(directory) : [];
    }),
  };
}

export function create(bindings) {
  return {...projectProcedures(bindings), ...skillProcedures(bindings)};
}

function projectProcedures({accountProcedure, stateDb, projects: services}) {
  const projectsDir = accountId => path.join(services.getAccountTaskRoot(accountId), 'projects');
  /** projects/<id>, or projects/<id>-2, -3… when taken. */
  const availableWorkspace = (accountId, projectId) => {
    const preferred = path.join(projectsDir(accountId), projectId);
    if (!existsSync(preferred)) return preferred;
    for (let index = 2; ; index += 1) {
      const candidate = path.join(projectsDir(accountId), `${projectId}-${index}`);
      if (!existsSync(candidate)) return candidate;
    }
  };
  /** A chosen path is kept unless it is a taken default (projects/<id> or projects/<id>-<n>). */
  const resolveWorkspace = (accountId, projectId, chosen) => {
    if (path.dirname(chosen) !== projectsDir(accountId)) return chosen;
    const name = path.basename(chosen), suffix = name.startsWith(`${projectId}-`) ? name.slice(projectId.length + 1) : undefined;
    const isDefault = name === projectId || suffix && /^\d+$/.test(suffix);
    return isDefault && existsSync(chosen) ? availableWorkspace(accountId, projectId) : chosen;
  };
  const projectSessions = ({accountId, chatSpace}, projectId) => services.SessionStore.listFull(accountId, {projectId, chatSpace, archived: 'include', parent: 'all', ephemeral: 'include', routines: 'include'});
  const assertNoRunningSessions = (ctx, projectId, action) => {
    if (projectSessions(ctx, projectId).some(session => services.GlobalAgentSessionServer.isRunning(ctx.accountId, session.id)))
      throw new TRPCError({code: 'BAD_REQUEST', message: `Cannot ${action} a Project while one of its tasks is running.`});
  };
  /** Detaches a deleted Project's sessions and routines and removes its row; returns the routine ids. Its
   * active routines are paused, with no next run, as stores/routines.mjs nextRoutineState keeps every routine. */
  const deleteProjectRows = (accountId, projectId, sessions) => {
    const database = stateDb(accountId).$client, seconds = Math.floor(Date.now() / 1000);
    database.prepare('begin').run();
    try {
      // Leave any foreign legacy chats in place. The FK detaches them on Project deletion.
      database.prepare('update "sessions" set "project_id" = ?, "system_prompt" = ?, "archived_at" = ? where "project_id" = ? and "id" in (select value from json_each(?))')
        .run(null, '', seconds, projectId, JSON.stringify(sessions.map(session => session.id)));
      const routines = database.prepare(`update "routines" set "project_id" = ?, "next_run_at" = ?, "updated_at" = ?, "paused_at" = ?,
        "status" = case when "status" = 'active' then 'paused' else "status" end where "routines"."project_id" = ? returning "id"`)
        .all(null, null, seconds, seconds, projectId);
      database.prepare('delete from "projects" where "projects"."id" = ?').run(projectId);
      database.prepare('commit').run();
      return routines.map(routine => routine.id);
    } catch (error) {
      database.prepare('rollback').run();
      throw error;
    }
  };

  const workspacePath = z.string().min(1, 'Workspace path is required').refine(path.isAbsolute, {message: 'Workspace path must be absolute'});
  const sourceFolders = z.array(workspacePath).min(1);
  const selectedFolders = folders => {
    const paths = folders.map(folder => {
      if (!statSync(folder, {throwIfNoEntry: false})?.isDirectory()) throw new TRPCError({code: 'BAD_REQUEST', message: `Folder is no longer available: ${folder}`});
      accessSync(folder, constants.R_OK | constants.W_OK | constants.X_OK);
      return realpathSync(folder);
    });
    return [...new Set(paths)];
  };
  // A Project on an SSH host names its folder by the host's key (apps/daemon/src/ssh/identity.ts).
  const sourcePath = z.string().min(1).refine(folder => path.isAbsolute(folder) || services.isHostFolder?.(folder) === true, {message: 'Workspace path must be absolute'}).optional();
  const sourceOf = (project, folder) => {
    if (!folder || folder === project.workspacePath) return project.workspacePath;
    if (project.additionalFolders?.includes(folder)) return folder;
    throw new TRPCError({code: 'BAD_REQUEST', message: 'This folder no longer belongs to the Project.'});
  };
  const fileName = z.enum(['AGENTS.md', 'MEMORY.md']);
  // ── SSH Projects, a file in Aux's Files editor: begin ──
  const editorPath = z.string().min(1).max(4096);
  /** A path in the Project's folder, refused outside it. */
  const inFolder = relative => {
    const clean = path.posix.normalize(relative);
    if (path.posix.isAbsolute(clean) || clean === '..' || clean.startsWith('../') || clean === '.') throw new TRPCError({code: 'BAD_REQUEST', message: 'That file isn’t in this Project’s folder.'});
    return clean;
  };
  /** Work on the Project's folder on its host; a host that can't be reached is refused in its own words. */
  const onHost = async (ctx, work) => {
    const folder = services.hostFolder?.(ctx.accountId, ctx.project);
    if (!folder) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This Project’s files are on this Mac.'});
    try {
      return await work(folder);
    } catch (error) {
      if (isTRPCError(error)) throw error;
      throw new TRPCError({code: error?.failure ? 'PRECONDITION_FAILED' : 'BAD_REQUEST', message: error?.message || 'Couldn’t reach this Project’s SSH host.'});
    }
  };
  /** One file as the editor reads it: its text, or why there is none (missing, too large, binary). */
  /** The host's editor services for a file of the Project's folder there. */
  const onEditor = (ctx, input, work) => onHost(ctx, folder => work(folder.editor, folder.folder, path.posix.join(folder.folder, inFolder(input.path))));
  const place = {line: z.number().int().min(1), character: z.number().int().min(0)};
  const outside = () => new TRPCError({code: 'BAD_REQUEST', message: 'That file isn’t in this Project’s folder.'});
  const readOnHost = async (folder, relative) => {
    const file = await openOnHost(folder, folder.folder, inFolder(relative));
    if (file.refused) throw outside();
    return {...file, path: relative};
  };
  // ── SSH Projects, a file in Aux's Files editor: end ──
  const {icon, color} = services.projectSchema.shape;
  const byId = accountProcedure.input(z.object({projectId: z.string()})).use(async ({input, ctx, next}) => {
    const project = services.ProjectStore.get(ctx.accountId, input.projectId);
    if (!project) throw new TRPCError({code: 'NOT_FOUND', message: 'Project not found'});
    return next({ctx: {...ctx, project}});
  });
  const withPreferences = (accountId, project, {start = false} = {}) => {
    const words = services.dictationVocabulary?.(accountId, project.id), modelPolicy = services.modelPolicy?.(accountId, project.id);
    // One Project's own record also says how its new chats start (`newChat`: whether it's in git, Local or New worktree).
    const newChat = start ? services.newChat?.(accountId, project) : undefined;
    return {...project, ...words ? {dictationVocabulary: words} : {}, ...modelPolicy ? {modelPolicy} : {}, ...newChat ? {newChat} : {}};
  };
  const searchWorkspace = workspaceSearch();
  const workspaceRoots = async (accountId, scope) => {
    const session = scope.kind === 'session' ? services.SessionStore.get(accountId, scope.id) : undefined;
    if (scope.kind === 'session' && (!session || session.incognito || session.archivedAt)) return [];
    const projectId = scope.kind === 'project' ? scope.id : session?.projectId;
    const project = projectId ? services.ProjectStore.get(accountId, projectId) : undefined;
    if (projectId && (!project || project.archivedAt)) return [];
    const taskRoot = services.getAccountTaskRoot(accountId);
    const taskDir = session && path.join(taskRoot, 'sessions', session.id);
    const chosen = new Set([session?.cwd, project?.workspacePath, ...(project?.additionalFolders ?? []), ...(session?.runtimeConfig?.workingDirs ?? [])]);
    return (await Promise.all([...chosen].map(async folder => {
      if (!folder || !path.isAbsolute(folder) || folder === taskRoot || folder === taskDir) return;
      const [root, info] = await Promise.all([realpath(folder), lstat(folder)]).catch(() => []);
      return root === folder && info?.isDirectory() ? root : undefined;
    }))).filter(Boolean);
  };

  return {
    list: accountProcedure.query(({ctx}) => services.ProjectStore.list(ctx.accountId).filter(project => !ctx.chatSpace || ctx.chatSpace.hasProject(project.id)).map(project => withPreferences(ctx.accountId, project))),
    get: byId.query(({ctx}) => withPreferences(ctx.accountId, ctx.project, {start: true})),
    // Dotfiles (`.env.example`, `.gitignore`) are listed when the page asks for hidden files.
    listFiles: byId.input(z.object({sourcePath, includeHidden: z.boolean().optional()})).query(async ({ctx, input}) => {
      const folder = sourceOf(ctx.project, input.sourcePath), host = folder === ctx.project.workspacePath ? services.hostFolder?.(ctx.accountId, ctx.project) : undefined;
      if (host) return (await host.fileNames(host.folder)).filter(name => input.includeHidden || !name.startsWith('.')).sort((a, b) => a.localeCompare(b));
      return existsSync(folder) ? readdirSync(folder, {withFileTypes: true}).filter(entry => entry.isFile() && (input.includeHidden || !entry.name.startsWith('.'))).map(entry => entry.name).sort((a, b) => a.localeCompare(b))
      : [];
    }),
    workspacePaths: accountProcedure.use(({ctx, next}) => {
      if (ctx.clientKind !== 'agent-manager-extension') throw new TRPCError({code: 'FORBIDDEN', message: 'Open this workspace in Aux to mention its paths.'});
      return next();
    }).input(workspacePathsInput).query(async ({ctx, input}) => {
      const roots = await workspaceRoots(ctx.accountId, input.scope), {request} = input;
      if (request.kind === 'search') return {items: await searchWorkspace(roots, request.query.toLowerCase())};
      const entry = roots.includes(request.root) ? await workspaceEntry(request.root, request.relative) : undefined;
      if (!entry) throw new TRPCError({code: 'NOT_FOUND', message: 'This path is no longer available in the workspace.'});
      return {entry};
    }),
    defaultWorkspacePath: accountProcedure.input(z.object({projectId: z.string().min(1)})).query(({ctx, input}) => {
      const availableProjectId = services.ProjectStore.getAvailableId(ctx.accountId, input.projectId);
      return {projectId: input.projectId, availableProjectId, projectsDir: projectsDir(ctx.accountId),
        defaultWorkspacePath: path.join(projectsDir(ctx.accountId), input.projectId), workspacePath: availableWorkspace(ctx.accountId, availableProjectId)};
    }),
    create: accountProcedure.input(z.object({id: z.string().min(1), name: z.string().min(1), icon: icon.optional(), color: color.optional(), workspacePath, sourceFolders: sourceFolders.optional()})).mutation(({ctx, input}) => {
      const id = services.ProjectStore.getAvailableId(ctx.accountId, input.id), name = path.basename(input.workspacePath);
      if (input.sourceFolders) {
        const [primary, ...additionalFolders] = selectedFolders(input.sourceFolders);
        return services.ProjectStore.create(ctx.accountId, {...input, id, workspacePath: primary, additionalFolders}, {chatSpace: ctx.chatSpace});
      }
      const isDefault = path.dirname(input.workspacePath) === projectsDir(ctx.accountId) && (name === input.id || name.startsWith(`${input.id}-`));
      const workspace = isDefault ? availableWorkspace(ctx.accountId, id) : resolveWorkspace(ctx.accountId, id, input.workspacePath);
      const project = services.ProjectStore.create(ctx.accountId, {...input, id, workspacePath: workspace}, {chatSpace: ctx.chatSpace});
      if (isDefault) writeFileSync(path.join(project.workspacePath, 'MEMORY.md'), '');
      return project;
    }),
    update: byId.input(z.object({name: z.string().min(1).optional(), icon: icon.optional(), color: color.optional(), workspacePath: workspacePath.optional(), sourceFolders: sourceFolders.optional()})).mutation(async ({ctx, input}) => {
      const sessions = projectSessions(ctx, input.projectId);
      assertNoRunningSessions(ctx, input.projectId, 'update');
      const folders = input.sourceFolders && selectedFolders(input.sourceFolders);
      services.ProjectStore.update(ctx.accountId, input.projectId, folders ? {...input, workspacePath: folders[0], additionalFolders: folders.slice(1)} : input);
      // An SSH Project given folders here is a Project here now.
      if ((folders || input.workspacePath) && services.isHostFolder?.(ctx.project.workspacePath)) services.leftHost?.(ctx.accountId, input.projectId);
      for (const session of sessions) {
        services.SessionStore.update(ctx.accountId, session.id, {systemPrompt: ''});
        await services.GlobalAgentSessionServer.disposeSession(ctx.accountId, session.id);
      }
      return services.ProjectStore.require(ctx.accountId, input.projectId);
    }),
    archive: byId.mutation(async ({ctx, input}) => {
      assertNoRunningSessions(ctx, input.projectId, 'archive');
      services.ProjectStore.archive(ctx.accountId, input.projectId);
      services.EventBus.emit('project:updated', {accountId: ctx.accountId, projectId: input.projectId});
      return services.ProjectStore.require(ctx.accountId, input.projectId);
    }),
    unarchive: byId.mutation(({ctx, input}) => {
      services.ProjectStore.unarchive(ctx.accountId, input.projectId);
      services.EventBus.emit('project:updated', {accountId: ctx.accountId, projectId: input.projectId});
      return services.ProjectStore.require(ctx.accountId, input.projectId);
    }),
    // A Project the person deletes straight from the list is archived first in the same step: its chats and routines go
    // exactly as an archived Project's do, and its files stay on the Mac.
    delete: byId.mutation(async ({ctx, input}) => {
      const sessions = projectSessions(ctx, input.projectId);
      assertNoRunningSessions(ctx, input.projectId, 'delete');
      if (!ctx.project.archivedAt) services.ProjectStore.archive(ctx.accountId, input.projectId);
      for (const session of sessions) await services.GlobalAgentSessionServer.disposeSession(ctx.accountId, session.id);
      await services.stopCoderWork(ctx.accountId, sessions.map(session => session.id));
      for (const routineId of deleteProjectRows(ctx.accountId, input.projectId, sessions)) services.EventBus.emit('routine:changed', {accountId: ctx.accountId, routineId});
      for (const {id} of sessions) {
        const session = services.SessionStore.get(ctx.accountId, id);
        if (session) services.EventBus.emit('session:updated', {accountId: ctx.accountId, sessionId: id, session});
      }
      services.notifyAgentFileChange(ctx.accountId);
      services.EventBus.emit('project:updated', {accountId: ctx.accountId, projectId: input.projectId});
      return {deleted: true};
    }),
    readFile: byId.input(z.object({fileName})).query(async ({ctx, input}) => {
      const host = services.hostFolder?.(ctx.accountId, ctx.project);
      // On an SSH Project's host, a file that isn't there reads as empty; a host that can't be reached says why.
      if (host) {
        const there = path.posix.join(host.folder, input.fileName);
        return {content: (await host.files.stat(there))?.type === 'file' ? (await host.files.read(there)).toString('utf8') : ''};
      }
      const file = path.join(ctx.project.workspacePath, input.fileName);
      try {
        return {content: readFileSync(file, 'utf-8')};
      } catch {
        return {content: ''};
      }
    }),
    writeFile: byId.input(z.object({fileName, content: z.string()})).mutation(async ({ctx, input}) => {
      const host = services.hostFolder?.(ctx.accountId, ctx.project);
      if (host) {
        await host.files.write(path.posix.join(host.folder, input.fileName), input.content);
        services.notifyAgentFileChange(ctx.accountId);
        return {success: true};
      }
      mkdirSync(ctx.project.workspacePath, {recursive: true});
      writeFileSync(path.join(ctx.project.workspacePath, input.fileName), input.content, 'utf-8');
      services.notifyAgentFileChange(ctx.accountId);
      return {success: true};
    }),
    // ── SSH Projects, a file in Aux's Files editor: begin ──
    // A file of a Project on an SSH host, opened from its page in Aux's Files editor: read and saved
    // in the Project's folder there, with the answers the Code card's editor reads on a host chat (code-ssh-card.mjs `file`,
    // `saveFile`). A Project on this Mac opens its files in their own apps.
    hostFile: byId.input(z.object({path: editorPath})).query(({ctx, input}) => onHost(ctx, folder => readOnHost(folder, input.path))),
    saveHostFile: byId.input(z.object({path: editorPath, text: z.string(), baseSha: z.string().regex(/^[\da-f]{64}$/).optional()})).mutation(({ctx, input}) =>
      onHost(ctx, async folder => {
        // Formatted first when the Project's editor settings there ask for it, as a chat's editor saves.
        const saved = await saveOnHost(folder, folder.folder, inFolder(input.path), input.text, {...input.baseSha ? {baseSha: input.baseSha} : {},
          format: folder.editor.formatOnSave});
        if (saved.refused) throw outside();
        if (saved.notUtf8) throw new TRPCError({code: 'BAD_REQUEST', message: NOT_UTF8});
        if (!saved.conflict && ['AGENTS.md', 'MEMORY.md'].includes(inFolder(input.path))) services.notifyAgentFileChange(ctx.accountId);
        return {...saved, path: input.path};
      })),
    // The editor's formatter and language servers for that file: the host's (ssh/remote-editor.ts), as a host chat's editor
    // has them; each answers as nothing to offer where the host has none installed.
    hostEditorTools: byId.input(z.object({path: editorPath})).query(({ctx, input}) => onEditor(ctx, input, (editor, root, file) => editor.tools(root, file))),
    hostFormatFile: byId.input(z.object({path: editorPath, text: z.string()})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.format(root, file, input.text))),
    hostLspDiagnostics: byId.input(z.object({path: editorPath, text: z.string()})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.diagnostics(root, file, input.text))),
    hostLspHover: byId.input(z.object({path: editorPath, text: z.string(), ...place})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.hover(root, file, input.text, input.line, input.character))),
    hostLspDefinition: byId.input(z.object({path: editorPath, text: z.string(), ...place})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.definition(root, file, input.text, input.line, input.character))),
    hostLspReferences: byId.input(z.object({path: editorPath, text: z.string(), ...place})).mutation(({ctx, input}) =>
      onEditor(ctx, input, (editor, root, file) => editor.references(root, file, input.text, input.line, input.character))),
    // ── SSH Projects, a file in Aux's Files editor: end ──
    importFiles: byId.input(z.object({sourcePath, files: z.array(z.object({name: z.string().min(1), data: z.string()})).min(1)})).mutation(async ({ctx, input}) => {
      const folder = sourceOf(ctx.project, input.sourcePath);
      const host = folder === ctx.project.workspacePath ? services.hostFolder?.(ctx.accountId, ctx.project) : undefined;
      if (host) {
        // On the host: a name already there gets the same " (2)" a file here would.
        const taken = new Set(await host.fileNames(host.folder)), imported = [];
        for (const file of input.files) {
          const name = path.basename(file.name);
          if (!name || name === '.' || name === '..') throw new TRPCError({code: 'BAD_REQUEST', message: `Invalid file name: ${file.name}`});
          if (Buffer.byteLength(file.data, 'base64') > MAX_IMPORT_BYTES) throw new TRPCError({code: 'PAYLOAD_TOO_LARGE', message: `${name} is larger than 100 MB.`});
          const unique = uniqueFileName(null, name, candidate => taken.has(candidate));
          await host.files.write(path.posix.join(host.folder, unique), Buffer.from(file.data, 'base64'));
          taken.add(unique);
          imported.push(unique);
        }
        return {imported};
      }
      if (!input.sourcePath) await mkdir(folder, {recursive: true});
      const imported = [];
      for (const file of input.files) {
        const name = path.basename(file.name);
        if (!name || name === '.' || name === '..') throw new TRPCError({code: 'BAD_REQUEST', message: `Invalid file name: ${file.name}`});
        if (Buffer.byteLength(file.data, 'base64') > MAX_IMPORT_BYTES) throw new TRPCError({code: 'PAYLOAD_TOO_LARGE', message: `${name} is larger than 100 MB.`});
        const unique = uniqueFileName(folder, name);
        await writeFile(path.join(folder, unique), Buffer.from(file.data, 'base64'));
        imported.push(unique);
      }
      return {imported};
    }),
  };
}
