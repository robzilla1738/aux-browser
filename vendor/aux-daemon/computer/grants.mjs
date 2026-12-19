const isGrant = (rule, tool, risk, site) => rule?.type === 'tool' && rule.tool === tool && Object.keys(rule.args ?? {}).length === 2
  && rule.args.risk?.$ === 'eq' && rule.args.risk.value === risk && rule.args.site?.$ === 'eq' && rule.args.site.value === site;

export function siteGrants(settings) {
  const kept = new Set(), key = (accountId, tool, risk, site) => JSON.stringify([accountId, tool, risk, site]);
  const approved = accountId => settings?.(accountId)?.get('permission')?.rules?.approved ?? [];
  return {
    // With settings the setting decides, so a grant removed in Settings asks again at once; without (a test), memory does.
    has: (accountId, tool, risk, site) => settings?.(accountId) ? approved(accountId).some(rule => isGrant(rule, tool, risk, site)) : kept.has(key(accountId, tool, risk, site)),
    /** The setting keeps the grant; memory keeps it where there is none. */
    async add(accountId, tool, risk, site) {
      kept.add(key(accountId, tool, risk, site));
      await settings?.(accountId)?.setAsync('permission', value => {
        const rules = value?.rules ?? {}, list = rules.approved ?? [];
        return list.some(rule => isGrant(rule, tool, risk, site)) ? value
          : {...value, rules: {...rules, approved: [...list, {type: 'tool', tool, args: {risk: {$: 'eq', value: risk}, site: {$: 'eq', value: site}}}]}};
      });
    },
  };
}
