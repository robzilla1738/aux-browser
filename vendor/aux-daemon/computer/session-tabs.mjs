/** A background-tab surface as one of its chat's session tabs (the supplied store's rows), so the
 * chat's agent tabs and the sidebar's Agent Tabs group list it. A row the chat already holds for
 * that tab isn't the surface's to remove. "owned": closing the chat closes the tab, as for any tab
 * the agent opened. */
export const sessionTabs = t => ({
  add({owner: {accountId, sessionId}, surface}) {
    if (t.getSessionTabByTargetId(accountId, sessionId, surface.targetId)) return null;
    const tab = t.insertSessionTab(accountId, {sessionId, targetId: surface.targetId, url: surface.url, ownership: 'owned', source: 'computer-use', data: {title: surface.title ?? ''}});
    return {accountId, id: tab.id};
  },
  /** The row follows the page the agent last read, replacing the request's address as soon as the page commits. */
  show({accountId, id}, {url, title}) {
    const current = t.getSessionTab?.(accountId, id);
    let prev = {};
    if (typeof current?.data === 'string') {
      try { const parsed = JSON.parse(current.data); if (parsed && typeof parsed === 'object') prev = parsed; } catch {}
    } else if (current?.data && typeof current.data === 'object') prev = current.data;
    const nextTitle = title || (current?.url === url && typeof prev.title === 'string' ? prev.title : '');
    return t.updateSessionTab(accountId, id, {url, data: {...prev, title: nextTitle}});
  },
  remove: ({accountId, id}) => t.removeSessionTab(accountId, id),
  /** Removes the rows surfaces of an earlier browser session left: the daemon stopped before it
   * could, and the browser gave those tabs back to the user when that session closed. Run only
   * while no surface is open. */
  releaseLeftovers() {
    let accounts;
    try { accounts = t.AccountRegistry.allAccountIds(); }
    catch (error) { console.warn(`[computer-use] earlier session tabs stay listed: ${error.message}`); return; }
    for (const accountId of accounts) {
      try {
        const rows = t.stateDb(accountId).select({id: t.SessionTabTable.id}).from(t.SessionTabTable).where(t.eq(t.SessionTabTable.source, 'computer-use')).all();
        for (const {id} of rows) t.removeSessionTab(accountId, id);
      } catch (error) { console.warn(`[computer-use] earlier session tabs stay listed for account ${accountId}: ${error.message}`); }
    }
  },
});
