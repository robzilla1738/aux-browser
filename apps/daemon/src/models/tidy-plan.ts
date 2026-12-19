
// Shown when the model's reply can't be used.
export const NO_PLAN = 'The model did not return a usable tab plan. Try again.';
const MAX_GROUPS = 32;
type Tab = {id: string};

/** The model's plan, checked as 4.8 says: JSON `{groups: [{title, tabIds}]}`, at most 32 groups, titles 1 to 64 characters
 * once trimmed, every id one of the tabs given and none twice; empty groups dropped. */
export function validateTidyPlan(text: string, tabs: readonly Tab[]): {groups: {title: string; tabIds: string[]}[]} {
  const json = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw new Error(NO_PLAN); }
  const groups = (parsed as {groups?: unknown})?.groups;
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) throw new Error(NO_PLAN);
  const known = new Set(tabs.map(tab => tab.id)), used = new Set<string>();
  const checked = groups.map(group => {
    const title = typeof group?.title === 'string' ? group.title.trim() : '', ids = group?.tabIds;
    if (!title || title.length > 64 || !Array.isArray(ids)) throw new Error(NO_PLAN);
    for (const id of ids) {
      if (typeof id !== 'string' || !known.has(id) || used.has(id)) throw new Error(NO_PLAN);
      used.add(id);
    }
    return {title, tabIds: ids as string[]};
  });
  return {groups: checked.filter(group => group.tabIds.length)};
}
