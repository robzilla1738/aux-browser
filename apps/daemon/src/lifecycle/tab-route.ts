export type TabBinding = {profileId?: string; browserMode?: string; windowId?: number} | null | undefined;

/** The close's route for a chat's binding; undefined with no profile to close it in. */
export const tabCloseRoute = (accountId: number, binding: TabBinding) => binding?.profileId
  ? {accountId, profileId: binding.profileId, browserMode: (binding.browserMode ?? 'default') as 'default', ...Number.isInteger(binding.windowId) ? {windowId: binding.windowId!} : {}}
  : undefined;
/** Only the browser's own answer counts: that it closed the tab, or that the tab was already gone. */
export const tabClosed = (answer: unknown) => (answer as {closed?: boolean} | undefined)?.closed === true || (answer as {gone?: boolean} | undefined)?.gone === true;
