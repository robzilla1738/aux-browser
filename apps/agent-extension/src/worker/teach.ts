// Background worker coordinator for live "Teach" recording across browser tabs.
// Zero work when idle; activates the lazy `teach` content feature ONLY on the active user web tab
// while recording, never on background tabs or AI agent tabs.
import type {Daemon} from '../platform/daemon.ts';
import type {CompiledStep, TeachStatus} from '../platform/playbooks.ts';
import type {Tab, WorkerChrome} from './chrome.ts';

export interface TeachCoordinator {
  isActive(): boolean;
  start(space?: string): Promise<TeachStatus>;
  recordStep(step: CompiledStep): Promise<{active: boolean; stepCount: number}>;
  stop(options?: {name?: string; description?: string}): Promise<{saved: boolean; playbook?: unknown}>;
  cancel(): Promise<{cancelled: boolean}>;
  status(): Promise<TeachStatus>;
  onTabActivated(tabId: number): void;
  onTabUpdated(tabId: number, url: string | undefined, tab?: Pick<Tab, 'active' | 'url' | 'groupId' | 'incognito'>): void;
  onTabRemoved(tabId: number): void;
}

const isRecordableUrl = (url: string | undefined): url is string =>
  typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'));

export function createTeachCoordinator(deps: {
  chrome: Pick<WorkerChrome, 'tabs'>;
  daemon: Pick<Daemon, 'query' | 'mutate' | 'binding'>;
  sendToTab(tabId: number, message: object): Promise<unknown>;
  isAgentTab?(tabId: number, tab?: Pick<Tab, 'active' | 'url' | 'groupId' | 'incognito'>): Promise<boolean> | boolean;
}) : TeachCoordinator {
  let active = false;
  let stepCount = 0;
  const attachedTabs = new Set<number>();
  let lastRecordedUrl: string | undefined;

  const accountId = async () => (await deps.daemon.binding()).accountId;

  async function deactivateExcept(keepTabId?: number) {
    const ids = [...attachedTabs].filter(id => id !== keepTabId);
    for (const id of ids) attachedTabs.delete(id);
    if (!ids.length) return;
    await Promise.allSettled(ids.map(tabId => deps.sendToTab(tabId, {type: 'aux-teach:deactivate'})));
  }

  async function isEligibleUserTab(tabId: number, knownTab?: Pick<Tab, 'active' | 'url' | 'groupId' | 'incognito'>): Promise<boolean> {
    if (!active) return false;
    const tab = knownTab ?? (await deps.chrome.tabs.get(tabId).catch(() => undefined));
    if (tab && tab.active === false) return false;
    if (tab?.url !== undefined && !isRecordableUrl(tab.url)) return false;
    if (deps.isAgentTab && (await deps.isAgentTab(tabId, tab))) return false;
    return true;
  }

  async function activateTab(tabId: number) {
    if (!active) return;
    await deactivateExcept(tabId);
    attachedTabs.add(tabId);
    await deps.sendToTab(tabId, {type: 'aux-teach:activate', stepCount}).catch(() => {});
  }

  async function syncPills() {
    await Promise.allSettled([...attachedTabs].map(tabId => deps.sendToTab(tabId, {type: 'aux-teach:sync', stepCount})));
  }

  async function deactivateAll() {
    await deactivateExcept(undefined);
  }

  return {
    isActive: () => active,

    async status(): Promise<TeachStatus> {
      const id = await accountId();
      const current = (await deps.daemon.query('playbooks.teachStatus', {accountId: id})) as TeachStatus;
      active = current.active;
      stepCount = current.stepCount;
      return current;
    },

    async start(space?: string): Promise<TeachStatus> {
      const id = await accountId();
      const started = (await deps.daemon.mutate('playbooks.teachStart', {accountId: id, ...(space ? {space} : {})})) as TeachStatus;
      active = true;
      stepCount = started.stepCount;
      lastRecordedUrl = undefined;
      const tabs = await deps.chrome.tabs.query({active: true, lastFocusedWindow: true}).catch(() => []);
      const front = tabs[0];
      if (front?.id !== undefined && isRecordableUrl(front.url) && !(deps.isAgentTab && (await deps.isAgentTab(front.id, front)))) {
        lastRecordedUrl = front.url;
        const rec = (await deps.daemon.mutate('playbooks.teachRecord', {
          accountId: id,
          step: {domain: 'browser', action: 'open', url: front.url, intent: `Open ${front.url}`},
        })) as {stepCount: number};
        stepCount = rec.stepCount;
        await activateTab(front.id);
      }
      return {...started, stepCount};
    },

    async recordStep(step: CompiledStep) {
      if (!active) return {active: false, stepCount: 0};
      const id = await accountId();
      const result = (await deps.daemon.mutate('playbooks.teachRecord', {accountId: id, step})) as {active: boolean; stepCount: number};
      active = result.active;
      stepCount = result.stepCount;
      await syncPills();
      return result;
    },

    async stop(options?: {name?: string; description?: string}) {
      const id = await accountId();
      active = false;
      lastRecordedUrl = undefined;
      await deactivateAll();
      const res = (await deps.daemon.mutate('playbooks.teachStop', {
        accountId: id,
        ...(options?.name ? {name: options.name} : {}),
        ...(options?.description ? {description: options.description} : {}),
      })) as {saved: boolean; playbook?: unknown};
      stepCount = 0;
      return res;
    },

    async cancel() {
      const id = await accountId();
      active = false;
      stepCount = 0;
      lastRecordedUrl = undefined;
      await deactivateAll();
      return (await deps.daemon.mutate('playbooks.teachCancel', {accountId: id})) as {cancelled: boolean};
    },

    onTabActivated(tabId: number) {
      if (!active) return;
      void (async () => {
        if (!(await isEligibleUserTab(tabId))) {
          await deactivateAll();
          return;
        }
        await activateTab(tabId);
      })();
    },

    onTabUpdated(tabId: number, url: string | undefined, tab?: Pick<Tab, 'active' | 'url' | 'groupId' | 'incognito'>) {
      if (!active || !isRecordableUrl(url)) return;
      void (async () => {
        if (!(await isEligibleUserTab(tabId, tab ? {...tab, url} : undefined))) return;
        await activateTab(tabId);
        if (url === lastRecordedUrl) return;
        lastRecordedUrl = url;
        await this.recordStep({domain: 'browser', action: 'navigate', url, intent: `Navigate to ${url}`}).catch(() => {});
      })();
    },

    onTabRemoved(tabId: number) {
      attachedTabs.delete(tabId);
    },
  };
}
