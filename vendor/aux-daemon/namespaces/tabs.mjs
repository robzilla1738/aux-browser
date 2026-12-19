/** The `tabs` tRPC namespace (Aux's own; no supplied router has it): the Mac's open browser tabs, for the
 * iPhone and iPad app over Remote Control. One entry per connected browser profile, each a Space's
 * hidden profile; a profile whose extension doesn't answer is left out rather than failing the list.
 * Favicons are kept only as web addresses, so a data: icon never rides the relay. */
const webIcon = url => /^https?:\/\//.test(url) && url.length <= 2048 ? url : '';
const sanitizeTabs = tabs => tabs.map(({faviconUrl, ...tab}) => ({...tab, faviconUrl: webIcon(faviconUrl)}));

export function create({accountProcedure, openTabs: t}) {
  return {
    list: accountProcedure.query(async ({ctx}) => {
      if (typeof t.listRemoteTabs === 'function') {
        const {profiles, spaces} = await t.listRemoteTabs(ctx.accountId);
        const sanitize = entry => ({...entry, tabs: sanitizeTabs(entry.tabs)});
        return {profiles: profiles.map(sanitize), ...spaces?.length ? {spaces: spaces.map(sanitize)} : {}};
      }
      const profiles = t.listCliBrowserProfiles(ctx.accountId).filter(profile => profile.connected);
      const listed = await Promise.all(profiles.map(async ({profileId, label}) => {
        try {
          const {tabs, folders} = await t.listOpenTabs(ctx.accountId, profileId);
          return {profileId, label, ...folders ? {folders} : {}, tabs: sanitizeTabs(tabs)};
        } catch {
          return null;
        }
      }));
      return {profiles: listed.filter(Boolean)};
    }),
  };
}
