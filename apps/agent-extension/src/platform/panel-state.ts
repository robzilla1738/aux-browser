// Both records belong to the current Chromium session. Tab ids are unique across
// its windows. Neither an address nor an opener identifies a conversation.
export const panelTabKey = (tabId: number) => 'aux.panel.tab.v1.' + tabId;
export const TASK_TABS_KEY = 'aux.taskTabs.v1';
/** Tabs actually opened by a task, keyed by owner and then debugger target id. */
export type TaskTabs = Record<string, Record<string, number>>;
