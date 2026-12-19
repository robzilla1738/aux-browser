import type {WorkspaceDestination} from './workspace-search.ts';

export type ChildChat = {id: string; title?: string; status: string; createdAt?: string | number; updatedAt?: string | number; triggeredBy?: string};
export type ChatRoutine = {id: string; name: string; status?: string; parentSessionId?: string};

const time = (value: string | number | undefined): number => (typeof value === 'number' ? value : value ? Date.parse(value) || 0 : 0);

export type FileNode = {name: string; path: string; children?: FileNode[]};

/** The chat's files as a tree: folders first, then files, each by name; an app bundle (`.app`) is a file and its insides are not listed. */
export function fileTree(paths: readonly string[]): FileNode[] {
  const root: FileNode = {name: '', path: '', children: []};
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    const bundle = parts.findIndex(part => part.endsWith('.app'));
    const kept = bundle >= 0 ? parts.slice(0, bundle + 1) : parts;
    let node = root;
    kept.forEach((part, index) => {
      const isLeaf = index === kept.length - 1;
      const at = kept.slice(0, index + 1).join('/');
      let next = node.children!.find(child => child.name === part);
      if (!next) node.children!.push((next = isLeaf ? {name: part, path: at} : {name: part, path: at, children: []}));
      else if (!isLeaf && !next.children) next.children = [];
      node = next;
    });
  }
  const order = (nodes: FileNode[]): FileNode[] =>
    nodes.map(node => (node.children ? {...node, children: order(node.children)} : node)).sort((a, b) => Number(!a.children) - Number(!b.children) || a.name.localeCompare(b.name));
  return order(root.children!);
}

/** Sub-agents in three groups, each newest first; a group with none is left out. */
export function subagentGroups(children: readonly ChildChat[]): {title: 'Active' | 'Complete' | 'Failed'; chats: ChildChat[]}[] {
  const groupOf = (status: string) => (status === 'running' || status === 'suspended' ? 'Active' : status === 'idle' ? 'Complete' : 'Failed');
  const newest = (a: ChildChat, b: ChildChat) => time(b.updatedAt ?? b.createdAt) - time(a.updatedAt ?? a.createdAt);
  return (['Active', 'Complete', 'Failed'] as const).map(title => ({title, chats: children.filter(child => groupOf(child.status) === title).sort(newest)})).filter(group => group.chats.length > 0);
}

export const PANEL = {width: 480, least: 320, chatKeeps: 360} as const;

/** The side panel's width for a wanted one: at least 320, and never so wide that the chat keeps less than 360. */
export const panelWidth = (wanted: number, windowWidth: number): number => Math.min(Math.max(PANEL.least, windowWidth - PANEL.chatKeeps), Math.max(PANEL.least, wanted));

export type PanelTab = {key: string; kind: 'side-chat'; chatId?: string} | {key: string; kind: 'file'; path: string} | {key: string; kind: 'subagents'; chosen?: string} | {key: string; kind: 'aux-code'}
  | {key: string; kind: 'preview'; tabId: number; origin?: string} | {key: string; kind: 'servers'; tabId: number; origin?: string}
  | {key: string; kind: 'terminal'} | {key: string; kind: 'changes'} | {key: string; kind: 'simulator'; deviceId?: string}
  | {key: string; kind: 'browser'; id: string; initial: WorkspaceDestination | undefined}
  | {key: string; kind: 'chat-files'} | {key: string; kind: 'repository-files'; path?: string} | {key: string; kind: 'swarm'} | {key: string; kind: 'plan'}
  | {key: string; kind: 'canvas'; artifactId?: string};

export const browserTab = (id: string, initial?: WorkspaceDestination) => ({key: `browser:${id}`, kind: 'browser', id, initial} as const);
export const fileTab = (path: string): PanelTab => ({key: `file:${path}`, kind: 'file', path});
export const SUBAGENTS_TAB = {key: 'subagents', kind: 'subagents'} as const;
export const SIMULATOR_TAB = {key: 'simulator', kind: 'simulator'} as const;
export const TERMINAL_TAB = {key: 'terminal', kind: 'terminal'} as const;
export const CHANGES_TAB = {key: 'changes', kind: 'changes'} as const;
export const CHAT_FILES_TAB = {key: 'chat-files', kind: 'chat-files'} as const;
export const REPOSITORY_FILES_TAB = {key: 'repository-files', kind: 'repository-files'} as const;
export const SWARM_TAB = {key: 'swarm', kind: 'swarm'} as const;
export const AUX_CODE_TAB: PanelTab = {key: 'aux-code', kind: 'aux-code'};
/** The chat's plan and to-do list. */
export const PLAN_TAB = {key: 'plan', kind: 'plan'} as const;
/** The chat's Canvas: its artifacts, each previewed, edited and versioned (chat/code/CanvasPanel.tsx). */
export const CANVAS_TAB = {key: 'canvas', kind: 'canvas'} as const;
export const sideChatTab = (id: string) => ({key: `side-chat:${id}`, kind: 'side-chat'} as const);

/** Focuses an existing tab, optionally opening a specific file inside the repository browser, a device or an artifact. */
export function withTab(tabs: readonly PanelTab[], tab: PanelTab): {tabs: PanelTab[]; active: string} {
  const open = tabs.find(each => each.key === tab.key);
  if (!open) return {tabs: [...tabs, tab], active: tab.key};
  if ((tab.kind === 'repository-files' && tab.path) || (tab.kind === 'simulator' && tab.deviceId) || (tab.kind === 'canvas' && tab.artifactId)) return {tabs: tabs.map(each => each.key === tab.key ? tab : each), active: tab.key};
  return {tabs: [...tabs], active: tab.key};
}

/** Closes a tab; the one before it, else the next, becomes active when the closed one was. */
export function withoutTab(tabs: readonly PanelTab[], key: string, active: string | undefined): {tabs: PanelTab[]; active: string | undefined} {
  const index = tabs.findIndex(tab => tab.key === key);
  const rest = tabs.filter(tab => tab.key !== key);
  if (active !== key) return {tabs: rest, active};
  return {tabs: rest, active: (rest[index - 1] ?? rest[index])?.key};
}

export function withAuxCode<State extends {tabs: PanelTab[]; active: string | undefined}>(state: State, hasAuxCode: boolean): State {
  const isThere = state.tabs.some(tab => tab.kind === 'aux-code');
  if (hasAuxCode === isThere) return state;
  if (!hasAuxCode) return {...state, tabs: state.tabs.filter(tab => tab.kind !== 'aux-code'), active: state.active === AUX_CODE_TAB.key ? undefined : state.active};
  const after = state.tabs.findIndex(tab => tab.kind === 'subagents') + 1;
  return {...state, tabs: [...state.tabs.slice(0, after), AUX_CODE_TAB, ...state.tabs.slice(after)], active: state.active ?? AUX_CODE_TAB.key};
}

/** The panel's split (4.4): `active` in the first pane and `secondary` in the second, two different open tabs. */
type Split = {tabs: readonly PanelTab[]; active: string | undefined; secondary?: string | undefined};

/** The tab the second pane shows: `secondary` while it is open, another than the active one, and there is an active one. */
export const secondaryTabOf = (state: Split): PanelTab | undefined =>
  state.active && state.secondary !== state.active && state.tabs.some(tab => tab.key === state.active) ? state.tabs.find(tab => tab.key === state.secondary) : undefined;

/** Keeps the split to two different open tabs, and drops it when that can no longer be. */
export function reconcileSplit<State extends Split>(state: State): State {
  if (state.secondary === undefined || secondaryTabOf(state)) return state;
  return {...state, secondary: undefined};
}

/** Splits the panel, the tab after the active one (else the one before) in the second pane; or goes back to one pane. */
export function toggleSplitPane<State extends Split>(state: State): State {
  if (secondaryTabOf(state)) return {...state, secondary: undefined};
  const index = state.tabs.findIndex(tab => tab.key === state.active);
  const beside = index < 0 ? undefined : (state.tabs[index + 1] ?? state.tabs[index - 1])?.key;
  return beside ? {...state, secondary: beside} : reconcileSplit(state);
}

/** Puts an open tab in the second pane; the active one trades places with it. */
export function setSecondaryTab<State extends Split>(state: State, key: string): State {
  if (key === state.active) return swapSplitPanes(state);
  return state.tabs.some(tab => tab.key === key) ? {...state, secondary: key} : state;
}

/** Trades the two panes' tabs. */
export function swapSplitPanes<State extends Split>(state: State): State {
  return secondaryTabOf(state) ? {...state, active: state.secondary, secondary: state.active} : state;
}

/** Makes `key` the first pane's tab; the second pane's tab trades places with it rather than showing twice. */
export function withPrimary<State extends Split>(state: State, key: string): State {
  return key === state.secondary && secondaryTabOf(state) ? swapSplitPanes(state) : reconcileSplit({...state, active: key});
}
