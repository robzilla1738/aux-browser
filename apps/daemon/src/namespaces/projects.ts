import {accessSync, constants, existsSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {createProjectStore, createProjectsNamespace} from '../aux-modules.ts';
import {inspectCodeWorkspace, slugifyProjectId} from '../../../../vendor/aux-daemon/namespaces/code-workspace.mjs';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import * as settingsHelpers from '../skills/settings.ts';
import {parseSkillDefinition, Skills, SKILL_AGENTS, slugifySkillFolderName, USER_SKILLS_PATH_PREFIX, writeSkillFrontmatter} from '../skills/skills.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chats, loadedAgentServer, loadedCoderWork} from './chat-stores.ts';
import {createProjectCloner} from './project-clone.ts';
import {agentFileProcedures} from './agent-files.ts';
import {z} from 'zod';
import {TRPCError} from '@trpc/server';
import {projectLinearProcedures} from './projects-linear.ts';
import {projectModelPolicy, projectModelPolicyOf, type ProjectModelPolicy} from '../models/project-models.ts';
import {gitDirOf} from '../../../../vendor/aux-daemon/stores/recentSessions.mjs';
import {ensureProjectForFolder} from './project-for-folder.ts';

/** Where a Project's new chats start: in its folder, or each on a branch in a worktree of its own. */
const workspaceChoice = z.enum(['local', 'worktree']);
type WorkspaceChoice = z.infer<typeof workspaceChoice>;
/** Aux's code namespace, loaded on first use: what keeps a Project's next worktree ready. */
type CodeWorktrees = {warmWorktree(accountId: number, projectId: string, folder: string): Promise<{ready: boolean}>};

import {isHostIdentity, sshRuntime} from '../ssh/index.ts';
import {createHostSkills} from '../ssh/remote-skills.ts';

export const NEEDS_BINDINGS = true;

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const ProjectStore = createProjectStore(bindings);
  const cloner = createProjectCloner({accountTaskRoot: daemon.data.paths.accountTaskRoot, projects: ProjectStore, write: work => daemon.boundary.awaited(work)});
  // Aux's Projects page, and a paired phone, whose calls the daemon runs as the browser's (remote-control.ts callProcedure).
  const cloneProcedure = core.accountProcedure.use(({ctx, next}) => {
    if (ctx.clientKind !== 'agent-manager-extension' && ctx.clientKind !== 'chromium') throw new TRPCError({code: 'FORBIDDEN', message: 'Open Projects in Aux to clone a repository.'});
    return next();
  });
  const workspaceOf = (accountId: number, projectId: string): WorkspaceChoice =>
    (bindings.settings(accountId).get('projectWorkspaces') as Record<string, WorkspaceChoice> | undefined)?.[projectId] ?? 'local';
  /** Makes the Project's next worktree ready in the background; outside git there is none to make. */
  const warmWorktree = (accountId: number, projectId: string, folder: string) => {
    if (!gitDirOf(folder)) return false;
    void (async () => {
      await (await daemon.api()).warm(['code']);
      await (globalThis as {__auxCode?: CodeWorktrees}).__auxCode!.warmWorktree(accountId, projectId, folder);
    })().catch(error => daemon.logger.warn('[projects] the next worktree wasn’t made ready', {accountId, projectId, error}));
    return true;
  };
  const activeProject = (accountId: number, id: string) => {
    const project = ProjectStore.get(accountId, id) as {id: string; workspacePath: string; archivedAt?: unknown} | undefined;
    if (!project || project.archivedAt) throw new TRPCError({code: 'NOT_FOUND', message: 'Active Project not found'});
    return project;
  };
  const wordsOf = (accountId: number, projectId: string) => {
    const saved = bindings.settings(accountId).get('projectDictation') as Record<string, string[]> | undefined;
    return saved && Object.hasOwn(saved, projectId) ? saved[projectId] : undefined;
  };
  const accountProcedure = core.accountProcedure.use(({type, next}) => type === 'mutation' ? daemon.boundary.awaited(() => next()) : next());
  const skillDeniedRoots = () => [
    daemon.data.paths.controlHome,
    ...daemon.data.accounts.getAll().accounts.flatMap(account => [
      path.join(daemon.data.paths.accountTaskRoot(account.id), 'credentials.json'),
      path.join(daemon.data.paths.accountTaskRoot(account.id), 'models.json'),
    ]),
  ];
  const record = createProjectsNamespace({
    accountProcedure, stateDb: bindings.stateDb,
    projects: {ProjectStore, projectSchema: bindings.schema('projectSchema'), getAccountTaskRoot: daemon.data.paths.accountTaskRoot, SessionStore: chats(daemon, bindings),
      EventBus: daemon.bus, notifyAgentFileChange: bindings.notifyAgentFileChange, dictationVocabulary: wordsOf,
      modelPolicy: (accountId: number, projectId: string) => projectModelPolicyOf(bindings, accountId, projectId),
      // How its new chats start: whether its folder is in git (New worktree is offered only then), and Local or New worktree.
      newChat: (accountId: number, project: {id: string; workspacePath: string}) => ({git: !!gitDirOf(project.workspacePath), workspace: workspaceOf(accountId, project.id)}),
      // The agent server once made (a chat runs only after it is): whether a chat runs, and disposing one.
      GlobalAgentSessionServer: {isRunning: (accountId: number, id: string) => loadedAgentServer(daemon)?.isRunning(accountId, id) ?? false,
        disposeSession: async (accountId: number, id: string) => loadedAgentServer(daemon)?.disposeSession(accountId, id)},
      stopCoderWork: async (accountId: number, chatIds: readonly string[]) => loadedCoderWork(daemon)?.(accountId, chatIds, {clearSaved: true}),
      // An SSH Project's folder is its host's: its files, its own AGENTS.md and MEMORY.md, are read and
      // written there. A Project here answers undefined; one whose host is no longer saved says so, and nothing is made here.
      hostFolder: (accountId: number, project: {id: string; workspacePath: string}) => {
        if (!isHostIdentity(project.workspacePath)) return undefined;
        const remote = sshRuntime(daemon).workspaceFor(accountId, project);
        if (!remote) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This Project’s SSH host isn’t saved on this Mac any more.'});
        return {files: remote.files, folder: remote.folder, fileNames: (folder: string) => remote.fileNames(folder),
          // A program run there to its end, for the Files editor's read of one of its files (projects.hostFile).
          capture: (file: string, args: string[], options: {cwd: string; timeoutMs?: number}) => remote.capture(file, args, options),
          // Its formatter and language servers there, for the same editor (projects.hostEditorTools and the rest).
          editor: remote.editor};
      },
      isHostFolder: isHostIdentity,
      // Its folder changed to one here: it is no longer bound to the host it was on.
      leftHost: (accountId: number, projectId: string) => { sshRuntime(daemon).storeFor(accountId).unbindProject(projectId); }},
    skills: {
      ...settingsHelpers,
      assertWithinDirectory: (directory: string, target: string) => settingsHelpers.assertWithinDirectory(directory, target, skillDeniedRoots()),
      getSkillDefinitionFile: (skillsDir: string, skillPath: string) => settingsHelpers.getSkillDefinitionFile(skillsDir, skillPath, skillDeniedRoots()),
      getUserSkillTarget: (skillsDir: string, skillPath: string) => settingsHelpers.getUserSkillTarget(skillsDir, skillPath, skillDeniedRoots()),
      Skills, parseSkillDefinition, slugifySkillFolderName,
      writeSkillFrontmatter: (file: string, key: string, value: unknown) => writeSkillFrontmatter(file, key, value, work => daemon.boundary.sync(work)),
      userSkillsPrefix: USER_SKILLS_PATH_PREFIX, skillAgents: SKILL_AGENTS, skillAgentSchema: bindings.schema('skillAgentSchema'),
      createSkillInputSchema: bindings.schema('createSkillInputSchema'), updateSkillInputSchema: bindings.schema('updateSkillInputSchema'),
      copySkillInputSchema: bindings.schema('copySkillForCustomizationInputSchema'), deleteSkillInputSchema: bindings.schema('deleteSkillInputSchema'),
      // ── SSH Projects: begin ── A Project on a host keeps its skills there (ssh/remote-skills.ts); undefined for one here.
      hostSkills: (accountId: number, project: {id: string; workspacePath: string}) => {
        if (!isHostIdentity(project.workspacePath)) return undefined;
        const runtime = sshRuntime(daemon), remote = runtime.workspaceFor(accountId, project);
        if (!remote) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This Project’s SSH host isn’t saved on this Mac any more.'});
        const skillsDir = path.posix.join(remote.folder, '.agents', 'skills');
        return {skills: createHostSkills(remote.access, skillsDir), key: runtime.hostIdentity(remote.hostId, skillsDir)};
      },
      // ── SSH Projects: end ──
    },
  }) as ProcedureRecord;
  return {...record, ...agentFileProcedures(accountProcedure, daemon, bindings), ...projectLinearProcedures(core, daemon, ProjectStore),
    setModelPolicy: accountProcedure.input(z.object({id: z.string().min(1).max(256), policy: projectModelPolicy})).mutation(async ({ctx, input}) => {
      const project = ProjectStore.get(ctx.accountId, input.id);
      if (!project || project.archivedAt) throw new TRPCError({code: 'NOT_FOUND', message: 'Active Project not found'});
      const allowedProviders = [...new Set(input.policy.allowedProviders)], {preferred} = input.policy;
      if (preferred && allowedProviders.length && !allowedProviders.includes(preferred.provider))
        throw new TRPCError({code: 'BAD_REQUEST', message: 'The preferred model must use an allowed provider.'});
      const policy = {preferred, allowedProviders};
      await bindings.settings(ctx.accountId).setAsync('projectModelPolicies', stored => {
        const previous = stored as Record<string, ProjectModelPolicy> | undefined;
        return {...previous, [project.id]: policy};
      });
      void daemon.bus.emit('project:updated', {accountId: ctx.accountId, projectId: project.id});
      return {policy};
    }),
    /** Work in folder: the Project a folder belongs to, made silently when there is none, and the folder as
     * a chat would work in it (`folder`, its real path; `git`, whether it's in a repository, so New worktree can be offered). */
    forFolder: accountProcedure.input(z.object({folder: z.string().min(1).max(4096)})).mutation(async ({ctx, input}) => {
      if (!path.isAbsolute(input.folder)) throw new TRPCError({code: 'BAD_REQUEST', message: `There is no folder at ${input.folder}.`});
      try {
        const {project, created} = await ensureProjectForFolder(bindings, daemon, ctx.accountId, input.folder, ctx.chatSpace);
        const folder = realpathSync(input.folder);
        return {project, created, folder, git: !!gitDirOf(folder)};
      } catch (error) {
        if ((error as {code?: string}).code === 'NOT_FOUND') throw new TRPCError({code: 'NOT_FOUND', message: `There is no folder at ${input.folder}.`});
        throw error;
      }
    }),
    /** The Project's default for new chats, Local or New worktree, kept as its model policy is; New worktree readies one. */
    setWorkspace: accountProcedure.input(z.object({id: z.string().min(1).max(256), workspace: workspaceChoice})).mutation(async ({ctx, input}) => {
      const project = activeProject(ctx.accountId, input.id);
      await bindings.settings(ctx.accountId).setAsync('projectWorkspaces', stored => ({...stored as Record<string, WorkspaceChoice> | undefined, [project.id]: input.workspace}));
      void daemon.bus.emit('project:updated', {accountId: ctx.accountId, projectId: project.id});
      if (input.workspace === 'worktree') warmWorktree(ctx.accountId, project.id, project.workspacePath);
      return {workspace: input.workspace};
    }),
    /** A new chat set to New worktree: the Project's next worktree is made ready now, in `folder`'s repository (the
     * Project's own folder by default), so the chat's start takes it. Answers at once; `warming` is false outside git. */
    warmWorktree: accountProcedure.input(z.object({id: z.string().min(1).max(256), folder: z.string().min(1).max(4096).optional()})).mutation(({ctx, input}) => {
      const project = activeProject(ctx.accountId, input.id);
      return {warming: warmWorktree(ctx.accountId, project.id, input.folder ?? project.workspacePath)};
    }),
    planGitHubClone: cloneProcedure.input(z.object({url: z.string().min(1).max(2048)})).query(({ctx, input}) => cloner.inspect(ctx.accountId, input.url, ctx.chatSpace)),
    cloneGitHub: cloneProcedure.input(z.object({planId: z.uuid()})).mutation(({ctx, input}) => cloner.start(ctx.accountId, input.planId, ctx.chatSpace)),
    cancelGitHubClone: cloneProcedure.input(z.object({planId: z.uuid()})).mutation(({ctx, input}) => cloner.cancel(ctx.accountId, input.planId, ctx.chatSpace)),
    setDictationVocabulary: accountProcedure.input(z.object({
      id: z.string().min(1).max(256),
      words: z.array(z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)).max(100),
    })).mutation(async ({ctx, input}) => {
      const project = ProjectStore.get(ctx.accountId, input.id);
      if (!project || project.archivedAt) throw new TRPCError({code: 'NOT_FOUND', message: 'Active Project not found'});
      const seen = new Set<string>();
      const words = input.words.filter(word => {
        const key = word.normalize('NFC').toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      await bindings.settings(ctx.accountId).setAsync('projectDictation', saved => ({...(saved as Record<string, string[]> | undefined), [project.id]: words}));
      return {words};
    }),
    inspectCodeWorkspace: accountProcedure.input(z.object({
      filePath: z.string().min(1).max(4096).optional(),
      content: z.string().max(1_000_000).optional(),
      baseDir: z.string().min(1).max(4096).optional(),
      fileName: z.string().min(1).max(256).optional(),
    })).query(({input}) => {
      try {
        return inspectCodeWorkspace(input);
      } catch (error) {
        const code = (error as {code?: string})?.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'BAD_REQUEST';
        throw new TRPCError({code, message: error instanceof Error ? error.message : 'Could not inspect workspace.'});
      }
    }),
    importCodeWorkspace: accountProcedure.input(z.object({
      filePath: z.string().min(1).max(4096).optional(),
      content: z.string().max(1_000_000).optional(),
      baseDir: z.string().min(1).max(4096).optional(),
      fileName: z.string().min(1).max(256).optional(),
      name: z.string().trim().min(1).max(120).optional(),
      color: z.string().min(1).max(32).optional(),
      folders: z.array(z.string().min(1).max(4096)).min(1).optional(),
    })).mutation(({ctx, input}) => {
      let inspected: ReturnType<typeof inspectCodeWorkspace> | null = null;
      if (input.filePath || input.content) {
        try {
          inspected = inspectCodeWorkspace(input);
        } catch (error) {
          const code = (error as {code?: string})?.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'BAD_REQUEST';
          throw new TRPCError({code, message: error instanceof Error ? error.message : 'Could not import workspace.'});
        }
      }
      const rawFolders = input.folders ?? inspected?.folders.filter(folder => folder.exists).map(folder => folder.path) ?? [];
      const resolved: string[] = [];
      const seen = new Set<string>();
      for (const folder of rawFolders) {
        if (!path.isAbsolute(folder) || !existsSync(folder) || !statSync(folder, {throwIfNoEntry: false})?.isDirectory()) {
          throw new TRPCError({code: 'BAD_REQUEST', message: `Folder is no longer available: ${folder}`});
        }
        accessSync(folder, constants.R_OK | constants.W_OK | constants.X_OK);
        const canonical = realpathSync(folder);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          resolved.push(canonical);
        }
      }
      if (!resolved.length) {
        throw new TRPCError({code: 'BAD_REQUEST', message: 'None of the folders in this workspace exist on disk.'});
      }
      const name = input.name?.trim() || inspected?.name || path.basename(resolved[0]!);
      const id = ProjectStore.getAvailableId(ctx.accountId, slugifyProjectId(name));
      const [primary, ...additionalFolders] = resolved;
      const project = ProjectStore.create(ctx.accountId, {
        id,
        name,
        ...(input.color ? {color: input.color} : {}),
        workspacePath: primary!,
        additionalFolders,
      }, {chatSpace: ctx.chatSpace});
      void daemon.bus.emit('project:updated', {accountId: ctx.accountId, projectId: project.id});
      return project;
    }),
  };
}
