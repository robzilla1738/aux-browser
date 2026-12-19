/** Desktop SSH Environments procedures for the `code` namespace: saved SSH hosts, ~/.ssh/config
 * discovery, ControlMaster lifecycle, remote project detection, remote git/files/command execution,
 * and automatic loopback / SOCKS5 port forwarding for native Aux browser previews. */
import path from 'node:path';
import {z} from '../own-layer/packages/zod.mjs';

const hostIdSchema = z.string().min(1).max(128);
const projectIdSchema = z.string().min(1).max(256);
const remotePathSchema = z.string().min(1).max(4096);
const targetSelector = z.object({
  hostId: hostIdSchema.optional(),
  projectId: projectIdSchema.optional(),
  sessionId: z.string().min(1).max(256).optional(),
  remotePath: remotePathSchema.optional(),
});

/** Moves a Project to `folder` (its real path) on the saved host `hostId`: the Project's folder becomes that folder's key
 * (apps/daemon/src/ssh/identity.ts), the Project is bound there, and each of its chats working in its old folder (or under
 * it) works in the same place in the new one, its permission and shell with it, as a worktree move changes a chat's
 * (code-worktrees.mjs `moveChat`). Nothing on this Mac or on either host is moved or deleted. */
export function moveProjectToHost({ssh, services}, accountId, project, hostId, folder) {
  const key = ssh.hostIdentity(hostId, folder), old = project.workspacePath, oldKey = ssh.parseHostIdentity(old);
  services.ProjectStore.update(accountId, project.id, {workspacePath: key}, {remote: true});
  ssh.storeFor(accountId).bindProject(project.id, hostId, folder);
  // A chat's folder, as it was kept: the old key, the bare path on the host an earlier build kept, or Aux's empty folder.
  const before = [old, ...oldKey ? [oldKey.folder] : []];
  const from = value => typeof value === 'string' ? before.find(root => value === root || value.startsWith(`${root}/`)) : undefined;
  const hostPath = value => { const root = from(value); return root === undefined ? undefined : path.posix.join(folder, value.slice(root.length) || '.'); };
  const moved = [];
  for (const chat of services.SessionStore?.listFull?.(accountId, {projectId: project.id, archived: 'all', parent: 'all', routines: 'include'}) ?? []) {
    const there = hostPath(chat.cwd);
    if (there === undefined) continue;
    const cwd = ssh.hostIdentity(hostId, there);
    const permission = services.mergePermissionConfig?.(services.settings?.(accountId)?.get?.('permission') ?? {}, services.permissionForMode(chat.permissionMode ?? 'guard',
      cwd, services.getSessionTaskDir(chat, accountId), services.getAccountRoot(accountId), chat.runtimeConfig?.workingDirs));
    // The shell's folder is where its commands start on the host: its path there.
    const shell = hostPath(chat.toolState?.bash?.cwd), bash = shell === undefined ? {} : {bash: {...chat.toolState.bash, cwd: shell}};
    services.SessionStore.update(accountId, chat.id, {cwd, ...permission ? {permission} : {}, toolState: {...chat.toolState, ...bash}, systemPrompt: ''});
    moved.push(chat.id);
  }
  services.EventBus?.emit?.('project:updated', {accountId, projectId: project.id})?.catch?.(() => {});
  return moved;
}

// A Project made before SSH Projects were real was an empty folder of Aux's (`ssh-workspaces/<id>`) bound to the host, and
// one made by an earlier build of them kept the bare path on the host: both move to the host folder's key, once. The old
// folder stays where it is. A `~` path waits for the host to say where its home is.
export async function migrateSshProjects({ssh, services}, accountId) {
  if (!ssh || !services.ProjectStore || !services.getAccountRoot) return [];
  const store = ssh.storeFor(accountId), placeholders = path.join(services.getAccountRoot(accountId), 'ssh-workspaces'), migrated = [];
  for (const binding of Object.values(store.listBindings())) {
    const project = services.ProjectStore.get(accountId, binding.projectId), old = project?.workspacePath;
    const placeholder = typeof old === 'string' && path.dirname(old) === placeholders, bare = typeof old === 'string' && old === binding.remotePath && path.posix.isAbsolute(old);
    if (!placeholder && !bare) continue;
    const folder = path.posix.isAbsolute(binding.remotePath) ? path.posix.normalize(binding.remotePath)
      : await ssh.workspaceAt(accountId, binding.hostId, binding.remotePath)?.ready().then(facts => facts.root, () => null);
    if (!folder) continue;
    moveProjectToHost({ssh, services}, accountId, project, binding.hostId, folder);
    migrated.push(project.id);
  }
  return migrated;
}

export function createSshProcedures({accountProcedure, services, ssh, refuse, notify}) {
  const unavailable = () => refuse('PRECONDITION_FAILED', 'SSH environments are not available in this daemon.');
  const requireRuntime = () => {
    if (!ssh) throw unavailable();
    return ssh;
  };

  /** Resolves `{host, remotePath}` from explicit parameters, a Project binding, or a chat's Project binding. */
  function resolveTarget(accountId, input, {requirePath = true} = {}) {
    const runtime = requireRuntime();
    const store = runtime.storeFor(accountId);
    let hostId = input.hostId;
    let remotePath = input.remotePath;
    let projectId = input.projectId;
    if (!projectId && input.sessionId) {
      projectId = services.SessionStore?.get?.(accountId, input.sessionId)?.projectId ?? undefined;
    }
    if (projectId) {
      const binding = store.getBinding(projectId);
      if (binding) {
        hostId = hostId ?? binding.hostId;
        remotePath = remotePath ?? binding.remotePath;
      }
    }
    if (!hostId) throw refuse('BAD_REQUEST', 'Choose an SSH host first.');
    const host = store.get(hostId);
    if (!host) throw refuse('NOT_FOUND', 'Saved SSH host not found.');
    const resolvedPath = remotePath ?? host.defaultPath;
    if (requirePath && !resolvedPath) throw refuse('BAD_REQUEST', 'Specify a remote folder path.');
    return {runtime, host, remotePath: resolvedPath};
  }

  const wrapError = error => {
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.name === 'TRPCError') return error;
    return refuse('BAD_REQUEST', error instanceof Error ? error.message : String(error));
  };

  /** A folder on a saved host, connected: its real path and what the host told (ssh/remote-workspace.ts). */
  const connectFolder = async (accountId, hostId, folder) => {
    const workspace = requireRuntime().workspaceAt(accountId, hostId, folder);
    if (!workspace) throw refuse('NOT_FOUND', 'Saved SSH host not found.');
    return {workspace, facts: await workspace.ready()};
  };

  const migrating = new Map();
  const migrateProjects = accountId => {
    if (!migrating.has(accountId)) migrating.set(accountId, migrateSshProjects({ssh, services}, accountId).finally(() => migrating.delete(accountId)));
    return migrating.get(accountId);
  };
  // At start, and again whenever the hosts are listed (a `~` path needs its host to answer).
  if (ssh) setImmediate(() => {
    for (const accountId of services.accountIds?.() ?? []) migrateProjects(accountId).catch(() => {});
  });

  return {
    sshHosts: accountProcedure.input(z.object({includeConfig: z.boolean().optional()})).query(async ({ctx, input}) => {
      const runtime = requireRuntime();
      await migrateProjects(ctx.accountId);
      const store = runtime.storeFor(ctx.accountId);
      return {
        hosts: store.list(),
        bindings: store.listBindings(),
        forwards: runtime.forwards.list(),
        connectedHostIds: runtime.transport.connectedHostIds(),
        ...(input?.includeConfig ? {configHosts: runtime.discoverConfigHosts()} : {}),
      };
    }),

    sshSaveHost: accountProcedure.input(z.object({
      id: hostIdSchema.optional(),
      name: z.string().trim().min(1).max(80),
      host: z.string().trim().min(1).max(253),
      user: z.string().trim().max(128).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      identityFile: z.string().trim().max(1024).optional(),
      proxyJump: z.string().trim().max(512).optional(),
      defaultPath: z.string().trim().max(4096).optional(),
      controlPersistSeconds: z.number().int().min(0).max(86_400).optional(),
    })).mutation(({ctx, input}) => {
      try {
        const host = requireRuntime().storeFor(ctx.accountId).save(input);
        return {host};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshDeleteHost: accountProcedure.input(z.object({hostId: hostIdSchema})).mutation(async ({ctx, input}) => {
      const runtime = requireRuntime();
      await runtime.disconnectHost(input.hostId, ctx.accountId);
      const deleted = runtime.storeFor(ctx.accountId).remove(input.hostId);
      return {deleted};
    }),

    sshTestHost: accountProcedure.input(z.object({hostId: hostIdSchema})).mutation(async ({ctx, input}) => {
      const {runtime, host} = resolveTarget(ctx.accountId, {hostId: input.hostId}, {requirePath: false});
      return runtime.transport.testConnection(host);
    }),

    sshDisconnect: accountProcedure.input(z.object({hostId: hostIdSchema})).mutation(async ({ctx, input}) => {
      return requireRuntime().disconnectHost(input.hostId, ctx.accountId);
    }),

    sshDetectProjects: accountProcedure.input(z.object({
      hostId: hostIdSchema,
      rootPath: remotePathSchema.optional(),
    })).query(async ({ctx, input}) => {
      try {
        const {runtime, host} = resolveTarget(ctx.accountId, {hostId: input.hostId}, {requirePath: false});
        const projects = await runtime.transport.detectProjects(host, input.rootPath ?? host.defaultPath ?? '~');
        return {projects};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    /** The folders in a folder on a host, for choosing a Project's: its real path, the host's home, its parent, and each
     * folder marked when it is a git repository. Nothing is created. */
    sshBrowseFolders: accountProcedure.input(z.object({
      hostId: hostIdSchema,
      path: remotePathSchema.optional(),
    })).query(async ({ctx, input}) => {
      try {
        const {workspace, facts} = await connectFolder(ctx.accountId, input.hostId, input.path ?? '~');
        const listed = await workspace.folders(facts.root);
        return {path: listed.path, home: facts.home, parent: listed.path === '/' ? null : path.posix.dirname(listed.path),
          folders: listed.folders.sort((a, b) => a.name.localeCompare(b.name))};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshBindProject: accountProcedure.input(z.object({
      projectId: projectIdSchema,
      hostId: hostIdSchema,
      remotePath: remotePathSchema,
    })).mutation(({ctx, input}) => {
      const project = services.ProjectStore?.get?.(ctx.accountId, input.projectId);
      if (!project || project.archivedAt) throw refuse('NOT_FOUND', 'Active Project not found.');
      try {
        const binding = requireRuntime().storeFor(ctx.accountId).bindProject(input.projectId, input.hostId, input.remotePath);
        services.EventBus?.emit?.('project:updated', {accountId: ctx.accountId, projectId: input.projectId})?.catch?.(() => {});
        return {binding};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshUnbindProject: accountProcedure.input(z.object({projectId: projectIdSchema})).mutation(({ctx, input}) => {
      const unbound = requireRuntime().storeFor(ctx.accountId).unbindProject(input.projectId);
      if (unbound) services.EventBus?.emit?.('project:updated', {accountId: ctx.accountId, projectId: input.projectId})?.catch?.(() => {});
      return {unbound};
    }),

    sshCreateProject: accountProcedure.input(z.object({
      id: projectIdSchema,
      name: z.string().trim().min(1).max(80),
      color: z.string().min(1).max(32).optional(),
      icon: z.string().min(1).max(32).optional(),
      hostId: hostIdSchema,
      remotePath: remotePathSchema,
    })).mutation(async ({ctx, input}) => {
      const runtime = requireRuntime();
      const store = runtime.storeFor(ctx.accountId);
      if (!store.get(input.hostId)) throw refuse('NOT_FOUND', 'Saved SSH host not found.');
      if (!services.ProjectStore) throw unavailable();
      // The Project's folder is the host's, by its real path: its chats work there (ssh/remote-workspace.ts).
      let root;
      try {
        root = (await connectFolder(ctx.accountId, input.hostId, input.remotePath)).facts.root;
      } catch (error) {
        throw wrapError(error);
      }
      const projectId = services.ProjectStore.getAvailableId(ctx.accountId, input.id);
      const project = services.ProjectStore.create(ctx.accountId, {
        id: projectId,
        name: input.name,
        icon: input.icon ?? 'folder',
        color: input.color ?? 'mono',
        workspacePath: runtime.hostIdentity(input.hostId, root),
        additionalFolders: [],
      }, {remote: true});
      try {
        const binding = store.bindProject(project.id, input.hostId, root);
        services.EventBus?.emit?.('project:updated', {accountId: ctx.accountId, projectId: project.id})?.catch?.(() => {});
        return {project, binding};
      } catch (error) {
        try { services.ProjectStore.remove(ctx.accountId, project.id); } catch {}
        throw wrapError(error);
      }
    }),

    // ── SSH Projects: a Project's folder changed to another on a host: begin ──
    // The Project's working folder, picked in the host's folders (Settings › Projects, the Project's page), on the same host
    // or another saved one. As a folder change here (projects.update), not while one of its chats runs, and each chat starts
    // its next turn afresh.
    sshMoveProject: accountProcedure.input(z.object({
      projectId: projectIdSchema,
      hostId: hostIdSchema,
      remotePath: remotePathSchema,
    })).mutation(async ({ctx, input}) => {
      const runtime = requireRuntime(), project = services.ProjectStore?.get?.(ctx.accountId, input.projectId);
      if (!project || project.archivedAt) throw refuse('NOT_FOUND', 'Active Project not found.');
      if (!runtime.storeFor(ctx.accountId).get(input.hostId)) throw refuse('NOT_FOUND', 'Saved SSH host not found.');
      const chats = services.SessionStore?.listFull?.(ctx.accountId, {projectId: project.id, archived: 'all', parent: 'all', routines: 'include'}) ?? [];
      if (chats.some(chat => services.GlobalAgentSessionServer?.isRunning?.(ctx.accountId, chat.id)))
        throw refuse('BAD_REQUEST', 'Cannot update a Project while one of its tasks is running.');
      let root;
      try {
        root = (await connectFolder(ctx.accountId, input.hostId, input.remotePath)).facts.root;
      } catch (error) {
        throw wrapError(error);
      }
      moveProjectToHost({ssh: runtime, services}, ctx.accountId, project, input.hostId, root);
      for (const chat of chats) await services.GlobalAgentSessionServer?.disposeSession?.(ctx.accountId, chat.id);
      return {project: services.ProjectStore.get(ctx.accountId, project.id), binding: runtime.storeFor(ctx.accountId).getBinding(project.id)};
    }),
    // ── SSH Projects: end ──

    sshGitStatus: accountProcedure.input(targetSelector).query(async ({ctx, input}) => {
      try {
        const {runtime, host, remotePath} = resolveTarget(ctx.accountId, input);
        return await runtime.transport.gitStatus(host, remotePath);
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshListFiles: accountProcedure.input(targetSelector.extend({
      limit: z.number().int().min(1).max(20_000).optional(),
    })).query(async ({ctx, input}) => {
      try {
        const {runtime, host, remotePath} = resolveTarget(ctx.accountId, input);
        return await runtime.transport.listFiles(host, remotePath, input.limit);
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshReadFile: accountProcedure.input(targetSelector.extend({
      path: z.string().min(1).max(4096),
    })).query(async ({ctx, input}) => {
      try {
        const {runtime, host, remotePath} = resolveTarget(ctx.accountId, input);
        return await runtime.transport.readFile(host, remotePath, input.path);
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshExec: accountProcedure.input(targetSelector.extend({
      command: z.string().min(1).max(16_384),
      timeoutMs: z.number().int().min(500).max(300_000).optional(),
    })).mutation(async ({ctx, input}) => {
      try {
        const {runtime, host, remotePath} = resolveTarget(ctx.accountId, input, {requirePath: false});
        return await runtime.transport.exec(host, input.command, {cwd: remotePath, timeoutMs: input.timeoutMs});
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshRemoteServers: accountProcedure.input(targetSelector).query(async ({ctx, input}) => {
      try {
        const {runtime, host} = resolveTarget(ctx.accountId, input, {requirePath: false});
        const servers = await runtime.forwards.discoverRemoteServers(host);
        return {hostId: host.id, hostName: host.name, servers, forwards: runtime.forwards.list(host.id)};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshForwardStart: accountProcedure.input(targetSelector.extend({
      mode: z.enum(['local', 'socks5']).optional(),
      remotePort: z.number().int().min(1).max(65535).optional(),
      remoteHost: z.string().min(1).max(128).optional(),
      localPort: z.number().int().min(1).max(65535).optional(),
      command: z.string().max(256).optional(),
    })).mutation(async ({ctx, input}) => {
      try {
        const {runtime, host} = resolveTarget(ctx.accountId, input, {requirePath: false});
        const mode = input.mode ?? 'local';
        const forward = mode === 'socks5'
          ? await runtime.forwards.startSocksForward(host, {localPort: input.localPort})
          : await runtime.forwards.startLocalForward(host, {
            remotePort: input.remotePort ?? (() => { throw new Error('Specify a remote port to forward.'); })(),
            remoteHost: input.remoteHost,
            localPort: input.localPort,
            command: input.command,
          });
        if (input.sessionId) notify(ctx.accountId, input.sessionId);
        return {forward};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshForwardStop: accountProcedure.input(z.object({
      forwardId: z.string().min(1).max(128),
      sessionId: z.string().min(1).max(256).optional(),
    })).mutation(async ({ctx, input}) => {
      const result = await requireRuntime().forwards.stopForward(input.forwardId);
      if (input.sessionId) notify(ctx.accountId, input.sessionId);
      return result;
    }),

    // ── Host sign-in ── A Project's host runs each chat's CLI under the host's own sign-in. Aux
    // says when a CLI the person has here is missing there or signed out, with the command that fixes it (run in Aux's
    // terminal on the host), and sends a key it holds only to a host the person chose (host-agents.ts).
    /** The coding agents this Mac has, as they stand on the Project's host. `refresh`: ask the host again. */
    sshAgents: accountProcedure.input(z.object({projectId: projectIdSchema, refresh: z.boolean().optional()})).query(async ({ctx, input}) => {
      const project = services.ProjectStore?.get?.(ctx.accountId, input.projectId);
      if (!project) throw refuse('NOT_FOUND', 'Project not found');
      const found = services.hostAgents?.on(ctx.accountId, project, await services.cliIdsHere?.() ?? [], {refresh: input.refresh === true});
      if (!found) throw refuse('PRECONDITION_FAILED', 'This Project isn’t on a saved SSH host.');
      return {host: found.host, agents: await found.agents};
    }),
    /** The keys in Aux a CLI on the host could use, each with whether the person sends it there. */
    sshHostKeys: accountProcedure.input(z.object({hostId: hostIdSchema})).query(async ({ctx, input}) => {
      if (!services.hostAgents) throw unavailable();
      try {
        return {keys: await services.hostAgents.keyChoices(ctx.accountId, input.hostId)};
      } catch (error) {
        throw wrapError(error);
      }
    }),
    /** Turns sending a key to the host on or off, on the person's click in the host's settings. */
    sshSetHostKey: accountProcedure.input(z.object({hostId: hostIdSchema, provider: z.string().min(1).max(128), on: z.boolean()})).mutation(({ctx, input}) => {
      if (!services.hostAgents) throw unavailable();
      try {
        const host = services.hostAgents.setKey(ctx.accountId, input.hostId, input.provider, input.on);
        return {sendKeys: host.sendKeys ?? []};
      } catch (error) {
        throw wrapError(error);
      }
    }),

    sshTerminalCommand: accountProcedure.input(targetSelector).query(({ctx, input}) => {
      try {
        const {runtime, host, remotePath} = resolveTarget(ctx.accountId, input);
        const launch = runtime.transport.interactiveTerminalCommand(host, remotePath);
        return {hostId: host.id, remotePath, ...launch};
      } catch (error) {
        throw wrapError(error);
      }
    }),
  };
}
