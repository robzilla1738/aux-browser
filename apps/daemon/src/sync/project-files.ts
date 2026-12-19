import {lstatSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {isAgentFilePath, sha256Hex} from './drive.ts';

// Older agents skip browser/ objects. Keep these records there so an older peer cannot
// restore them into an unowned task folder or publish a deletion for an unmapped Project.
export const PROJECT_FILE_PREFIX = 'browser/agent-files/v1/projects/';
export const PROJECT_FILE_NAMES = ['AGENTS.md', 'MEMORY.md'] as const;
export type ProjectWorkspace = {id: string; workspace_path: string; created_at: number};
export type OwnedFile = {path: string; binding: string};
type OwnedProjectFile = OwnedFile & {legacy?: string};

export function projectFiles(workspaces: readonly ProjectWorkspace[], taskRoot: string): Map<string, OwnedProjectFile> {
  const resolve = realpathSync.native;
  let accountFolder = path.resolve(taskRoot);
  try { accountFolder = resolve(accountFolder); } catch { /* an account may not have a task directory yet */ }
  const roots = new Map<string, {id: string; createdAt: number; binding: string} | null>();
  for (const {id, workspace_path: configured, created_at: createdAt} of workspaces) {
    if (!path.isAbsolute(configured) || !id.length || !Number.isSafeInteger(createdAt)) continue;
    try {
      const stat = lstatSync(configured), root = resolve(configured);
      if (!stat.isDirectory()) continue;
      const relative = path.relative(accountFolder, root);
      const external = relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative);
      if (!external && !/^projects\/[^/]+$/.test(relative)) continue;
      roots.set(root, roots.has(root) ? null : {id, createdAt, binding: sha256Hex(JSON.stringify([root, stat.dev, stat.ino]))});
    } catch {
      // The configured folder may be on a volume that hasn't mounted yet.
    }
  }
  const found = new Map<string, OwnedProjectFile>();
  for (const [root, owner] of roots) {
    if (!owner) continue;
    const id = Buffer.from(owner.id).toString('base64url');
    for (const name of PROJECT_FILE_NAMES) {
      const file = `${PROJECT_FILE_PREFIX}${id}/${owner.createdAt}/${name}`, legacy = `projects/${owner.id}/${name}`;
      if (!isAgentFilePath(file)) continue;
      const exactLegacyFolder = path.basename(owner.id) === owner.id && !owner.id.startsWith('.') && isAgentFilePath(legacy)
        && path.join(accountFolder, 'projects', owner.id) === root;
      found.set(file, {path: path.join(root, name), binding: owner.binding, ...exactLegacyFolder ? {legacy} : {}});
    }
  }
  return found;
}
