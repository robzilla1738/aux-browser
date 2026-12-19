import {terminalTabOf, type TerminalTab} from '../platform/terminal-tab.ts';
import type {Daemon} from '../platform/daemon.ts';
import {withEntry, withoutEntry, type WorkerState} from './state.ts';

type Registry = {tabs: Record<string, TerminalTab>; pending: Record<string, TerminalTab>};
const key = (tab: TerminalTab) => tab.accountId + ':' + tab.sessionId;

/** Navigation or closing the last view ends its PTYs. Reloading, suspending
 * a renderer and replacing a tab can all detach a socket without closing a tab.
 * Session storage survives a worker eviction, including unfinished cleanup. */
export function terminalTabs(state: WorkerState, origin: string, daemon: Pick<Daemon, 'query' | 'mutate'>) {
  const registry = state.slot<Registry>('terminal-tabs', {tabs: {}, pending: {}});
  const closing = new Set<string>();
  const route = (url?: string) => {
    if (!url?.startsWith(origin)) return;
    const page = new URL(url);
    if (page.pathname === '/aux-app.html' || page.pathname === '/main.html') return terminalTabOf(page.hash);
  };

  async function close(tab: TerminalTab) {
    const id = key(tab);
    if (closing.has(id)) return;
    closing.add(id);
    try {
      const input = {accountId: Number(tab.accountId), sessionId: tab.sessionId};
      const {terminals} = await daemon.query('code.terminalSlots', input) as {terminals: {slot: string | null}[]};
      // A second view may have joined while we were waiting for the daemon.
      if (!(await registry.read()).pending[id]) return;
      await Promise.all(terminals.map(({slot}) => daemon.mutate('code.terminalClose', slot ? {...input, slot} : input)));
      await registry.update(current => {
        const pending = {...current.pending};
        delete pending[id];
        return {...current, pending};
      });
    } finally {
      closing.delete(id);
    }
  }

  async function follow(tabId: number, url?: string) {
    const next = route(url);
    let end: TerminalTab | undefined;
    await registry.update(current => {
      const old = current.tabs[tabId];
      if (old?.sessionId === next?.sessionId && old?.accountId === next?.accountId) return current;
      const tabs = next ? withEntry(current.tabs, tabId, next) : withoutEntry(current.tabs, tabId);
      const pending = {...current.pending};
      if (next) delete pending[key(next)];
      if (old && !Object.values(tabs).some(each => key(each) === key(old))) {
        pending[key(old)] = old;
        end = old;
      }
      return {tabs, pending};
    });
    if (end) await close(end);
  }

  return {
    follow,
    replace: (added: number, removed: number) => registry.update(current => {
      const tab = current.tabs[removed];
      if (!tab) return current;
      return {...current, tabs: withEntry(withoutEntry(current.tabs, removed), added, tab)};
    }),
    retry: async () => Promise.all(Object.values((await registry.read()).pending).map(close)),
  };
}
