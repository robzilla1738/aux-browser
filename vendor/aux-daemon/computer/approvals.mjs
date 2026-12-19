const MAX_ALLOWED = 500;
export const EVERY_CHAT = '*';

/** The apps the user allowed, per chat, kept in the account's experimental settings so Settings can
 * list them and a removal there applies to the very next action. Both writes change the list as it is stored when they
 * hold the settings lock, so a grant and a removal made at the same time both stand. */
export function settingsApprovals(settings) {
  const list = accountId => settings(accountId).get('experimental')?.computerUseAllowedApps ?? [];
  return {
    has: (accountId, chat, bundleId) => list(accountId).some(entry => (entry.chat === chat || entry.chat === EVERY_CHAT) && entry.bundleId === bundleId),
    /** A copy outside the app folders the person allowed with "Do not ask again": that path, in every chat. */
    hasPath: (accountId, path) => list(accountId).some(entry => entry.chat === EVERY_CHAT && entry.path === path),
    add: (accountId, chat, {bundleId, app, path}) => settings(accountId).setAsync('experimental', value => ({...value,
      computerUseAllowedApps: [...(value.computerUseAllowedApps ?? []).filter(entry => entry.chat !== chat || entry.bundleId !== bundleId), {chat, bundleId, app, ...path ? {path} : {}}].slice(-MAX_ALLOWED)})),
    /** An app taken back in every chat (Settings › Agent's Remove). */
    remove: (accountId, bundleId) => settings(accountId).setAsync('experimental', value => ({...value,
      computerUseAllowedApps: (value.computerUseAllowedApps ?? []).filter(entry => entry.bundleId !== bundleId)})),
  };
}
