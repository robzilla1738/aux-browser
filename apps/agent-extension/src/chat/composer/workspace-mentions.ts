import type {Daemon} from '../../platform/daemon.ts';
import {t} from '../../strings/t.ts';
import type {Attachment} from '../messages.ts';
import type {MenuItem} from './menus.ts';

export type WorkspaceMentionScope = {kind: 'project' | 'session'; id: string};
type PathType = 'file' | 'directory';
type WorkspaceMatch = {root: string; relative: string; type: PathType};
type WorkspaceFile = {path: string; type: PathType};

export const isWorkspaceMention = (attachment: Attachment): attachment is Attachment & WorkspaceFile =>
  typeof attachment.id === 'string' && attachment.id.startsWith('workspace-path:') && (attachment.type === 'file' || attachment.type === 'directory') && typeof attachment.path === 'string';

/** Workspace results hold only path metadata. Selecting a row resolves it against the same scoped workspace again. */
export async function workspaceMentionItems(daemon: Pick<Daemon, 'query'>, accountId: number, scope: WorkspaceMentionScope, query: string): Promise<MenuItem[]> {
  const reply = await daemon.query('projects.workspacePaths', {accountId, scope, request: {kind: 'search', query}}) as {items?: WorkspaceMatch[]} | undefined;
  const items = reply?.items ?? [];
  return items.map(match => {
    const {root, relative, type} = match;
    const id = `workspace-path:${JSON.stringify([root, relative])}`;
    const folder = root.split('/').at(-1) || root;
    const duplicates = items.filter(item => item.relative === relative);
    const folderIsUnique = duplicates.filter(item => item.root.split('/').at(-1) === folder).length === 1;
    const name = duplicates.length === 1 ? relative : `${folderIsUnique ? folder : root}/${relative}`;
    return {id, name, detail: folder, group: t('Workspace'), workspacePath: {type, attach: async () => {
      const resolved = await daemon.query('projects.workspacePaths', {accountId, scope, request: {kind: 'resolve', root, relative}}) as {entry: WorkspaceFile};
      const entry = resolved.entry;
      return {id, name, ...entry, ...(entry.type === 'file' ? {mimeType: 'application/octet-stream'} : {})};
    }}};
  });
}
