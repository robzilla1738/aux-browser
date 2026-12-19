import {DaemonError} from '../../platform/daemon.ts';
import type {NewChatChoices, WorkingFolder, Workspace} from './draft-store.ts';

/** How a Project's new chats start, as `projects.get` says. */
export type ProjectStart = {git: boolean; workspace: Workspace};

/** Whether New worktree is offered for this new chat, and which is chosen: never a worktree outside git or incognito. */
export function startOf(choices: Pick<NewChatChoices, 'incognito' | 'folder' | 'workspace' | 'projectId'>, project: ProjectStart | undefined): {git: boolean; workspace: Workspace} {
  const git = !choices.incognito && (choices.folder ? choices.folder.git : !!choices.projectId && !!project?.git);
  return {git, workspace: git ? choices.workspace ?? project?.workspace ?? 'local' : 'local'};
}

/** What `sessions.createAndPrompt` (and `sessions.compare`, `cwd` only) takes for it. */
export function startFields(choices: Pick<NewChatChoices, 'incognito' | 'folder' | 'workspace' | 'projectId'>, project: ProjectStart | undefined): {cwd?: string; worktree?: true} {
  const {folder} = choices;
  return {...(folder && !choices.incognito && folder.path !== folder.projectFolder ? {cwd: folder.path} : {}),
    ...(startOf(choices, project).workspace === 'worktree' ? {worktree: true as const} : {})};
}

/** The chosen folder as the composer says it beside the Project's name: its path within the Project, its last two folders
 * when deeper (the end is what tells folders apart; the full path is the row's title), else its own name; nothing when it
 * is the Project's folder. */
export function folderLabel(folder: WorkingFolder | null | undefined): string | undefined {
  if (!folder || folder.path === folder.projectFolder) return undefined;
  const root = folder.projectFolder.endsWith('/') ? folder.projectFolder : `${folder.projectFolder}/`;
  if (!folder.path.startsWith(root)) return folder.path.split('/').filter(Boolean).at(-1) ?? folder.path;
  const parts = folder.path.slice(root.length).split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : parts.join('/');
}

/** The daemon couldn't make the chat's worktree (`WORKTREE_FAILED`): said as itself, with Retry, never started in the folder instead. */
export const isWorktreeFailure = (failure: unknown): boolean => failure instanceof DaemonError && failure.appCode === 'WORKTREE_FAILED';
