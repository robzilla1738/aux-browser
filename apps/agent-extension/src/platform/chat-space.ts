/** The browser owns Space membership. A URL or a saved chat cannot choose it. */
export type ChatSpace = {profileId: string; spaceId: string; firstSpaceId: string; homeSpaceId: string};
export type ChatTarget = {tabId?: number; windowId?: number};

export type ChatSpaceBrowser = {
  auxBrowserPreferences?: {
    commitCommand?(request: Record<string, unknown>): Promise<unknown>;
    onOrganizationSyncChanged?: {addListener(listener: (change: Record<string, unknown>) => void): void};
  };
  auxAccount?: {setProfileAccount?: unknown};
};

/** Only stand-ins outside Aux may have no native API. An unresolved window in
 * Aux must never turn a scoped request into an account-wide request. */
export async function readChatSpace(browser: ChatSpaceBrowser, target: ChatTarget = {}): Promise<ChatSpace | undefined> {
  const prefs = browser.auxBrowserPreferences;
  if (!prefs?.commitCommand && !browser.auxAccount?.setProfileAccount) return;
  const reply = await prefs?.commitCommand?.({kind: 'chatSpace', ...target}) as Partial<ChatSpace> & {error?: string} | undefined;
  const {profileId, spaceId, firstSpaceId, homeSpaceId} = reply ?? {};
  if (!reply?.error && typeof profileId === 'string' && profileId && typeof spaceId === 'string' && spaceId &&
      typeof firstSpaceId === 'string' && firstSpaceId && typeof homeSpaceId === 'string' && homeSpaceId) {
    return {profileId, spaceId, firstSpaceId, homeSpaceId};
  }
  throw new Error(reply?.error || 'Aux could not identify this Space.');
}
