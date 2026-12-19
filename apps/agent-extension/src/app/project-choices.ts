// The Projects a new chat's composer offers, in the app: the account's active Projects, each with its chats' count, and
// the local list update after the Project dialog creates one.
import {useEffect, useState} from 'react';
import {countByProject} from '../chat/composer/projects.ts';
import type {ProjectChoice} from '../chat/composer/view/Menus.tsx';
import {split, type Project} from '../settings/pages/projects.ts';
import {LARGEST_ANSWER, listRequest, type ChatItem} from './chat-row.ts';
import type {AppEnv} from './env.ts';

/** The most chats counted: five of the daemon's largest answers. A longer list counts its newest thousand. */
const MOST_COUNTED = 5 * LARGEST_ANSWER;

/** Each Project's chats, over the account's list of chats: the read the Chats page and the Library's Projects view
 * make (`sessions.listPreviewItems`, whose rows carry their Project), taken to its end. */
export async function projectCounts(ask: (rows: {limit: number; cursor?: number}) => Promise<ChatItem[]>): Promise<Map<string, number>> {
  const chats: ChatItem[] = [];
  while (chats.length < MOST_COUNTED) {
    const rows = await ask({limit: LARGEST_ANSWER, ...(chats.length ? {cursor: chats.length} : {})});
    chats.push(...rows);
    if (rows.length < LARGEST_ANSWER) break;
  }
  return countByProject(chats);
}

export function useProjectChoices(env: Pick<AppEnv, 'accountId' | 'daemon'>): {projects: ProjectChoice[]; add(project: ProjectChoice): void} {
  const account = {accountId: Number(env.accountId)};
  const [projects, setProjects] = useState<Project[]>([]);
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(new Map());
  useEffect(() => {
    let current = true;
    void env.daemon.query('projects.list', account).then(list => (current ? setProjects(split(list as Project[]).active) : undefined), () => {});
    // The counts are a second read: the names do not wait for it, and a list that cannot be read leaves them bare.
    void projectCounts(rows => env.daemon.query('sessions.listPreviewItems', {...listRequest(account.accountId, ''), ...rows}) as Promise<ChatItem[]>).then(found => (current ? setCounts(found) : undefined), () => {});
    return () => void (current = false);
  }, [env.accountId]);
  const add = (project: ProjectChoice) => setProjects(list => [project, ...list.filter(each => each.id !== project.id)]);
  return {projects: projects.map(project => ({id: project.id, name: project.name, ...(counts.get(project.id) ? {count: counts.get(project.id)!} : {})})), add};
}
