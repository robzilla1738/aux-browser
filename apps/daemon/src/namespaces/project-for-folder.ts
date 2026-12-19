// The Project a working folder belongs to, made silently when there is none: `aux .`, Work in
// folder and Continue in Aux all land in a Project without a dialog or a folder picker. A folder belongs to the active
// Project whose folders hold it (the deepest one wins); a git worktree belongs to its repository's Project. Otherwise a
// new Project is made for the repository root (or the folder itself outside git), named after it.
import {realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {createProjectStore} from '../aux-modules.ts';
import {git} from '../../../../vendor/aux-daemon/namespaces/code-git.mjs';
import {slugifyProjectId} from '../../../../vendor/aux-daemon/namespaces/code-workspace.mjs';
import type {Bindings} from '../bindings.ts';
import type {ChatSpace} from '../chat-space.ts';
import type {Daemon} from '../daemon.ts';

type Project = {id: string; name: string; workspacePath: string; additionalFolders?: string[]; archivedAt?: unknown};

const real = (folder: string): string | null => {
  try { return realpathSync(folder); } catch { return null; }
};

/** The main checkout of the repository `folder` is in (a worktree's own repository included), or null outside git. Asked
 * through Aux's own git (code-git.mjs), which starts it with the daemon's launcher: the daemon may not start one itself. */
export async function repositoryRoot(folder: string): Promise<string | null> {
  const result = await git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {timeout: 5_000}) as {code: number; stdout: string};
  if (result.code !== 0) return null;
  const common = result.stdout.trim();
  return path.basename(common) === '.git' ? real(path.dirname(common)) : real(folder);
}

const holds = (root: string, folder: string) => folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The active Project whose folders hold `folder` (realpaths), the deepest match first; undefined when none does. */
export function projectHolding(projects: readonly Project[], folder: string): Project | undefined {
  let best: {project: Project; depth: number} | undefined;
  for (const project of projects) {
    if (project.archivedAt) continue;
    for (const candidate of [project.workspacePath, ...(project.additionalFolders ?? [])]) {
      const root = real(candidate);
      if (root && holds(root, folder) && (!best || root.length > best.depth)) best = {project, depth: root.length};
    }
  }
  return best?.project;
}

export async function ensureProjectForFolder(bindings: Bindings, daemon: Daemon, accountId: number, folder: string, chatSpace?: ChatSpace): Promise<{project: Project; created: boolean}> {
  const resolved = real(folder);
  if (!resolved || !statSync(resolved).isDirectory()) throw Object.assign(new Error(`Folder is not available: ${folder}`), {code: 'NOT_FOUND'});
  const repository = await repositoryRoot(resolved);
  const store = createProjectStore(bindings);
  const projects = (store.list(accountId) as Project[]).filter(project => !chatSpace || chatSpace.hasProject(project.id));
  const existing = projectHolding(projects, resolved) ?? (repository ? projectHolding(projects, repository) : undefined);
  if (existing) return {project: existing, created: false};
  const workspacePath = repository ?? resolved;
  const name = path.basename(workspacePath);
  const project = store.create(accountId, {id: store.getAvailableId(accountId, slugifyProjectId(name)), name, workspacePath}, {chatSpace}) as Project;
  void daemon.bus.emit('project:updated', {accountId, projectId: project.id});
  return {project, created: true};
}
