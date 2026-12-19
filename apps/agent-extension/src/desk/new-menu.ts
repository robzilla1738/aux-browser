import type {Icon} from './icons.ts';
import type {Tab, Workspace} from './workspace.ts';

export type Creation = 'blank'|'chat'|'note'|'agent'|'routine'|'meeting';
export type NativeItem = {key: string; label: string; shortcut: string; enabled: boolean};
export type Section = 'windows'|'tools'|'organize'|'tabs';
type Link = {type: 'section'; key: Section; label: string; icon: Icon; count?: number};
type Entry =
  | {type: 'create'; key: Creation; label: string; detail: string}
  | {type: 'native'; item: NativeItem; icon: Icon}
  | {type: 'tab'; tab: Tab}
  | {type: 'pane'; tab: Tab}
  | Link;
export type Group = {label?: string; entries: Entry[]};

const actions: [Creation, string, string][] = [
  ['blank', 'New tab', 'Search or enter an address'],
  ['chat', 'Chat', 'Ask about these pages'],
  ['note', 'Note', 'Write alongside your tabs'],
  ['agent', 'Autopilot', 'Give Aux a browser task'],
  ['routine', 'Scheduled tasks', 'Set up or edit a routine'],
];
const sections: Link[] = [
  {type: 'section', key: 'windows', label: 'Tabs & windows', icon: 'split'},
  {type: 'section', key: 'tools', label: 'Chat & tools', icon: 'terminal'},
  {type: 'section', key: 'organize', label: 'Spaces & folders', icon: 'folder'},
  {type: 'section', key: 'tabs', label: 'Open tabs', icon: 'stack'},
];
const native = new Map<string, [Section, Icon]>([
  ['tab', ['windows', 'tab']], ['little', ['windows', 'little']],
  ['split', ['windows', 'split']], ['stacked', ['windows', 'stacked']],
  ['chat', ['tools', 'chat']], ['terminal', ['tools', 'terminal']], ['widget', ['tools', 'widget']],
  ['space', ['organize', 'space']], ['folder', ['organize', 'folder']], ['live', ['organize', 'live']],
]);

export const sectionName = (key: Section) => sections.find(section => section.key === key)!.label;
export const isSection = (key: string | undefined): key is Section => sections.some(section => section.key === key);

// The main search reaches every command without making the user open its
// submenu. Never synthesize unavailable commands or their keyboard shortcuts.
export function newMenu(items: NativeItem[], tabs: Tab[], canAppend: boolean, query: string, section?: Section,
                        split?: Pick<Workspace, 'visible'|'parked'>) {
  const needle = query.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(needle);
  const groups: Group[] = [];
  const links: Entry[] = [];
  if (!section) {
    const entries: Entry[] = [];
    for (const [key, label, detail] of actions) {
      if (matches(label + ' ' + detail)) entries.push({type: 'create', key, label, detail});
    }
    if (matches('Meeting Brain Transcribe & record recordings audio')) {
      // Recording controls always get their own tab, including from a split.
      (canAppend ? links : entries).push({type: 'create', key: 'meeting', label: 'Meeting Brain',
        detail: canAppend ? 'Open in a new tab' : 'Transcribe & record'});
    }
    if (entries.length) groups.push({label: canAppend ? 'Open side by side' : 'Opens in a separate tab', entries});
  }
  for (const link of sections) {
    if (section && link.key !== section) continue;
    const entries: Entry[] = [];
    let count = 0;
    if (link.key === 'tabs') {
      // Single tabs already have a row in the sidebar. Show split controls
      // only for multiple panes or a tab the person explicitly minimized.
      const visible = split && split.visible.length > 1 ? split.visible : [];
      const panes = [...visible, ...(split?.parked ?? [])];
      count = tabs.length + panes.length;
      for (const tab of panes) {
        const action = visible.includes(tab) ? '' : 'restore';
        if (matches(tab.title + ' ' + tab.url + ' ' + action)) entries.push({type: 'pane', tab});
      }
      for (const tab of tabs) {
        if (matches(tab.title + ' ' + tab.url)) entries.push({type: 'tab', tab});
      }
    } else {
      for (const item of items) {
        const [group, icon] = native.get(item.key) ?? ['tools', 'add'];
        if (group !== link.key) continue;
        count++;
        if (matches(item.label)) entries.push({type: 'native', item, icon});
      }
    }
    // A match on the heading can open its submenu. It must never make an
    // unrelated command the first result, which Return would execute.
    if (entries.length && (section || needle)) groups.push({label: section ? undefined : link.label, entries});
    else if (count && !section && matches(link.label)) links.push(link.key === 'tabs' ? {...link, count} : link);
  }
  if (links.length) groups.push({entries: links});
  return groups;
}
