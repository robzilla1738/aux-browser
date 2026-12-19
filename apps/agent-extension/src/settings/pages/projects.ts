import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const PROJECTS: PageDefinition = {
  page: 'projects',
  title: t('Projects'),
  terms: ['verify on stop'],
  sections: [
    {title: t('Projects'), fields: [{title: t('Create')}]},
    {title: t('Archived'), fields: []},
    {title: t('SSH hosts'), terms: ['remote', 'ssh', 'server'], fields: [{title: t('Add SSH host')}]},
  ],
};

/** `workspacePath`: the Project's folder here, or its key on an SSH host (`ssh://…`, SshFolderDialog.tsx `hostFolderOf`). */
export type Project = {id: string; name: string; icon?: string; color?: string; workspacePath?: string; lastActiveAt?: string | number | null; updatedAt?: string | number | null; archivedAt?: string | number | null};

const lastActive = (project: Project) => project.lastActiveAt ?? project.updatedAt ?? undefined;
const time = (project: Project) => {
  const value = lastActive(project);
  const parsed = value === undefined ? NaN : new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** Active and archived Projects, each most recently active first. */
export function split(projects: readonly Project[]): {active: Project[]; archived: Project[]} {
  const ordered = [...projects].sort((a, b) => time(b) - time(a));
  return {active: ordered.filter(project => !project.archivedAt), archived: ordered.filter(project => project.archivedAt)};
}

/** The long localized date; a dash for a date that cannot be read; nothing when there is none. */
export function dateLabel(project: Project, locale?: string): string {
  const value = lastActive(project);
  if (value === undefined) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString(locale, {dateStyle: 'long'});
}

export type ProjectAction = 'archive' | 'delete';
/** What a row offers, destructive last: an active Project can be archived or deleted, an archived one deleted. */
export const actionsOf = (project: Project): ProjectAction[] => (project.archivedAt ? ['delete'] : ['archive', 'delete']);
/** The question for an action; the row's own (archive for an active Project, delete for an archived one) when none is named. */
export const confirmation = (project: Project, action: ProjectAction = project.archivedAt ? 'delete' : 'archive') =>
  action === 'delete'
    ? {action: t('Delete'), title: t('Delete {1}?', project.name), description: t('Deleting this Project removes it from Aux and leaves its files on this Mac.'), procedure: 'projects.delete', failure: t('Failed to delete Project.')}
    : {action: t('Archive'), title: t('Archive {1}?', project.name), description: t('Archiving keeps existing tasks and routines readable and pauses new work in this Project.'), procedure: 'projects.archive', failure: t('Failed to archive Project.')};
