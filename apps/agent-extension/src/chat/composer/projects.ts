// The Project picker of a new chat's composer, without a screen: what its rows are for what is typed, and how many
// chats each Project has.

type Named = {id: string; name: string};

/** A name as it is compared: no case, width or accent. */
const folded = (text: string): string => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();

/**
 * The picker's rows: the Projects whose name holds what was typed, and the name its last row would make. Words that are
 * not exactly a Project's name can be passed to the creation dialog.
 */
export function pickerRows<Project extends Named>(projects: readonly Project[], typed: string): {shown: Project[]; makes: string | undefined} {
  const name = typed.trim();
  const wanted = folded(name);
  const shown = wanted ? projects.filter(project => folded(project.name).includes(wanted)) : [...projects];
  return {shown, makes: wanted && !projects.some(project => folded(project.name) === wanted) ? name : undefined};
}

/** The Project already named this, compared as the picker compares names: making it again would only be refused. */
export function namedProject<Project extends Named>(projects: readonly Project[], typed: string): Project | undefined {
  const wanted = folded(typed);
  return wanted ? projects.find(project => folded(project.name) === wanted) : undefined;
}

/** How many of these chats each Project has, by its id: the count the Library's Projects view shows beside a Project. */
export function countByProject(chats: readonly {projectId?: string | null}[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const chat of chats) if (chat.projectId) counts.set(chat.projectId, (counts.get(chat.projectId) ?? 0) + 1);
  return counts;
}
