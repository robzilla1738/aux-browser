/** Where a Project's repository is read: its folder here with this Mac's git, or its folder on its
 * SSH host with the host's git, through the Project's workspace (apps/daemon/src/ssh/remote-workspace.ts). gh always runs
 * here, as the person: in the Project's folder for a Project here, and in no repository of this Mac's for one on a host
 * (every gh call the inbox and routines make names its repository). */

/** Where gh runs here for a Project on a host. */
const NOWHERE = '/';

/** `git` is code-git's (this Mac's); `ssh` the daemon's SSH runtime, or null where it has none. */
export function createProjectPlaces({git, ssh}) {
  const gits = new WeakMap();
  /** The host's git, in the code modules' shape (`{code, stdout, stderr}`). */
  const hostGit = workspace => {
    if (!gits.has(workspace)) gits.set(workspace, async (cwd, args, options = {}) => {
      const result = await workspace.capture('git', ['-c', 'core.quotePath=false', ...args],
        {cwd, ...options.input !== undefined ? {input: options.input} : {}, timeoutMs: options.timeout ?? 60_000});
      return {code: result.exitCode, stdout: result.stdout, stderr: result.stderr};
    });
    return gits.get(workspace);
  };
  /** `{root, git, here, host}` for an active Project: `root` the folder git reads, `here` where gh runs on this Mac, `host`
   * the host's name when it's on one. Undefined for a Project on a host that is no longer saved. */
  return (accountId, project) => {
    const key = ssh?.parseHostIdentity?.(project?.workspacePath);
    if (!key) return {root: project?.workspacePath, git, here: project?.workspacePath};
    const workspace = ssh.workspaceFor(accountId, project);
    return workspace ? {root: workspace.folder, git: hostGit(workspace), here: NOWHERE, host: workspace.label} : undefined;
  };
}
