// SSH environment runtime: per-account saved host store + multiplexed OpenSSH transport + loopback/SOCKS5 forwards.
import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {supervisedProcesses, type CodeProcesses} from '../code/processes.ts';
import {createSshHostStore, discoverSshConfigHosts, type SshHostStore} from './config.ts';
import {createPortForwardManager} from './port-forward.ts';
import {createSshTransport} from './transport.ts';
import {createRemoteWorkspace, sshShell, type RemoteWorkspace} from './remote-workspace.ts';
import {hostIdentity, parseHostIdentity} from './identity.ts';
import {createHostAgents, type HostAgents} from './host-agents.ts';

export * from './config.ts';
export * from './socket-path.ts';
export * from './transport.ts';
export * from './port-forward.ts';
export * from './remote-workspace.ts';
export * from './identity.ts';
export * from './host-agents.ts';

const runtimes = new WeakMap<Daemon, SshRuntime>(), agents = new WeakMap<Daemon, HostAgents>();

/** The coding agents on the daemon's SSH hosts (host-agents.ts), one for the Code card, the Project page and the chats'
 * turns: `keyFor` reads a provider's key in the account's Aux. */
export function sshHostAgents(daemon: Daemon, keyFor: (accountId: number, provider: string) => Promise<string | undefined>): HostAgents {
  let made = agents.get(daemon);
  if (!made) agents.set(daemon, made = createHostAgents({ssh: sshRuntime(daemon), keyFor}));
  return made;
}

/** Returns the shared SSH runtime for a daemon, registering ControlMaster + port-forward teardown on shutdown. */
export function sshRuntime(daemon: Daemon): SshRuntime {
  let runtime = runtimes.get(daemon);
  if (!runtime) {
    runtime = createSshRuntime({
      accountRoot: daemon.data.paths.accountRoot,
      ...(daemon.launcher ? {runner: supervisedProcesses(daemon.launcher)} : {}),
      ...(daemon.sshBinary ? {sshBinary: daemon.sshBinary} : {}),
      write: work => daemon.boundary.sync(work),
      logger: daemon.logger,
    });
    runtimes.set(daemon, runtime);
    daemon.onStop('coder', () => runtime!.closeAll());
  }
  return runtime;
}

export interface SshRuntimeOptions {
  accountRoot(accountId: number): string;
  runner?: CodeProcesses;
  sshBinary?: string;
  socketDir?: string;
  sshConfigPath?: string;
  write?: <R>(work: () => R) => R;
  logger?: {info?(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void};
}

export function createSshRuntime(options: SshRuntimeOptions) {
  const stores = new Map<number, SshHostStore>();
  const transport = createSshTransport({
    ...(options.runner ? {runner: options.runner} : {}),
    ...(options.sshBinary ? {sshBinary: options.sshBinary} : {}),
    ...(options.socketDir ? {socketDir: options.socketDir} : {}),
    ...(options.logger ? {logger: options.logger} : {}),
  });
  const forwards = createPortForwardManager(transport);

  const storeFor = (accountId: number): SshHostStore => {
    let store = stores.get(accountId);
    if (!store) {
      store = createSshHostStore(path.join(options.accountRoot(accountId), 'ssh-hosts.json'), options.write);
      stores.set(accountId, store);
    }
    return store;
  };

  // One workspace per SSH Project, kept while its binding stays the same: what it learned on connecting (the login PATH)
  // is reused by every chat there, and its commands share the host's one ControlMaster.
  const workspaces = new Map<string, {key: string; workspace: RemoteWorkspace}>();
  /** A folder on a saved host, not (yet) a Project's: for choosing one and for creating the Project there. */
  const workspaceAt = (accountId: number, hostId: string, folder: string): RemoteWorkspace | undefined => {
    const profile = storeFor(accountId).get(hostId);
    return profile && createRemoteWorkspace({shell: sshShell(transport, profile), folder, label: profile.name, hostId: profile.id});
  };
  /** The folder a Project is bound to on its host, whether or not the Project has moved there yet. */
  const boundWorkspace = (accountId: number, projectId: string): RemoteWorkspace | undefined => {
    const store = storeFor(accountId), binding = store.getBinding(projectId), profile = binding && store.get(binding.hostId);
    if (!binding || !profile) return undefined;
    const id = `${accountId}:${projectId}`, key = `${binding.remotePath}\0${profile.updatedAt}\0${binding.updatedAt}`, cached = workspaces.get(id);
    if (cached?.key === key) return cached.workspace;
    const workspace = createRemoteWorkspace({shell: sshShell(transport, profile), folder: binding.remotePath, label: profile.name, hostId: profile.id});
    workspaces.set(id, {key, workspace});
    return workspace;
  };
  /** The Project's folder on its host: only once the Project's own folder is that folder's key (`hostIdentity`), so an
   * older SSH Project still in Aux's empty folder here (code-ssh.mjs migrates it) and a Project on this Mac stay here. */
  const workspaceFor = (accountId: number, project: {id: string; workspacePath?: string | null} | null | undefined): RemoteWorkspace | undefined => {
    const workspace = project ? boundWorkspace(accountId, project.id) : undefined, key = parseHostIdentity(project?.workspacePath);
    return workspace && key?.hostId === workspace.hostId && key.folder === workspace.folder ? workspace : undefined;
  };

  /** A port on the host's loopback that reaches `localPort` here (`ssh -R` on the host's ControlMaster), for a CLI on the
   * host to reach Aux's tools; it connects first when needed. */
  const hostPortFor = async (accountId: number, projectId: string, localPort: number): Promise<number> => {
    const workspace = boundWorkspace(accountId, projectId), profile = workspace && storeFor(accountId).get(workspace.hostId);
    if (!workspace || !profile) throw new Error('This Project isn’t on an SSH host.');
    await workspace.ready();
    return forwards.remoteForward(profile, localPort);
  };

  return {
    storeFor,
    transport,
    forwards,
    workspaceFor,
    workspaceAt,
    hostPortFor,
    // How a folder on a host is keyed, for the Project and chat stores (vendor/aux-daemon code-ssh.mjs).
    hostIdentity,
    parseHostIdentity,
    discoverConfigHosts: () => discoverSshConfigHosts(options.sshConfigPath),
    async disconnectHost(hostId: string, accountId?: number) {
      await forwards.stopHostForwards(hostId);
      for (const [id, {workspace}] of workspaces) if (workspace.hostId === hostId) workspaces.delete(id);
      const profile = accountId === undefined ? undefined : storeFor(accountId).get(hostId);
      return transport.disconnect(hostId, profile);
    },
    async closeAll() {
      workspaces.clear();
      await forwards.closeAll();
      await transport.closeAll();
    },
  };
}

export type SshRuntime = ReturnType<typeof createSshRuntime>;
