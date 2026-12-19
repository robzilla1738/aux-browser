// Split membership comes from Chromium. Only an explicit Minimize keeps
// context after a pane leaves the split. Never infer membership from a URL.
export type Tab = {id: number; key: string; url: string; title: string; split: string; join: boolean};
export type Snapshot = {active: number; space: string; tabs: Tab[]; canAppend?: boolean};
export type Group = {name: string; color: string; visible: string[]; parked: string[]};
export type Workspace = {group: Group; visible: Tab[]; parked: Tab[]; active: Tab; choices: Tab[]; canAppend: boolean};
export const emptyGroup = (): Group => ({name: '', color: '', visible: [], parked: []});

export function project(snapshot: Snapshot, read: (key: string) => Group | undefined): Workspace | undefined {
  const active = snapshot.tabs.find(row => row.id === snapshot.active);
  if (!active) return;
  const visible = snapshot.tabs.filter(row => row === active || (active.split && row.split === active.split));
  const groups = visible.map(row => read(row.key)).filter((g): g is Group => Boolean(g));
  // After a manual unsplit the first surviving member keeps parked context.
  // Other former members are independent, even if they still have a saved copy.
  const previous = groups.find(group => {
    const anchor = group.visible.find(key => snapshot.tabs.some(row => row.key === key));
    return visible.some(row => row.key === anchor);
  });
  const group = previous ? {...previous} : emptyGroup();
  group.visible = visible.map(row => row.key);
  const parked = snapshot.tabs.filter(row => !row.split && row !== active && group.parked.includes(row.key));
  group.parked = parked.map(row => row.key);
  const choices = snapshot.tabs.filter(row => row.join && !parked.includes(row) && !visible.includes(row));
  return {active, visible, parked, group, choices, canAppend: snapshot.canAppend !== false};
}

export function minimize(group: Group, key: string): Group {
  if (group.visible.length < 2 || !group.visible.includes(key)) return group;
  return {...group, visible: group.visible.filter(id => id !== key), parked: [...group.parked, key]};
}

export function parseGroup(raw: string | null): Group | undefined {
  if (!raw) return;
  try {
    const group = JSON.parse(raw);
    if (typeof group?.name === 'string' && typeof group.color === 'string' &&
        [group.visible, group.parked].every(items => Array.isArray(items) && items.every(item => typeof item === 'string'))) return group;
  } catch { /* A bad local label must not prevent opening or selecting a tab. */ }
}

// Collect split members before independent tabs. A minimized chat can also
// be selected directly in the sidebar without losing its working context.
export function chatGroups(state: Snapshot, read: (key: string) => Group | undefined, chat: (tab: Tab) => boolean) {
  if (!state.tabs.some(chat)) return [];
  const live = new Map(state.tabs.map(tab => [tab.key, tab]));
  const splits = new Map<string, Tab[]>();
  for (const tab of state.tabs) {
    if (!tab.split) continue;
    const members = splits.get(tab.split) ?? [];
    members.push(tab);
    splits.set(tab.split, members);
  }
  const taken = new Set<string>();
  const result: Tab[][] = [];
  for (const tab of state.tabs) {
    if (taken.has(tab.key)) continue;
    const visible = splits.get(tab.split) ?? [tab];
    const saved = visible.map(row => read(row.key)).find(group => {
      const anchor = group?.visible.find(key => live.has(key));
      return visible.some(row => row.key === anchor);
    });
    if (!tab.split && !saved?.parked.length) continue;
    const parked = (saved?.parked ?? []).map(key => live.get(key))
      .filter((row): row is Tab => !!row && !row.split && row !== tab && !taken.has(row.key));
    const panes = [...visible, ...parked];
    for (const row of panes) taken.add(row.key);
    if (panes.some(chat)) result.push(panes);
  }
  for (const tab of state.tabs) {
    if (chat(tab) && !taken.has(tab.key)) result.push([tab]);
  }
  return result;
}
