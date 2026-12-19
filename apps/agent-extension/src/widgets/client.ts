import type {Widget, WidgetLibrary, WidgetSpec, WidgetState, WidgetSurface} from '../../../shared/widgets.ts';
import type {Daemon} from '../platform/daemon.ts';

// Notify open extension pages immediately after a local write, including
// while the daemon event stream reconnects. Never broadcast widget contents.
const channelName = 'aux.widgets.changed';
export function onWidgetWrite(reload: () => void) {
  if (typeof window === 'undefined' || !window.BroadcastChannel) return;
  const channel = new window.BroadcastChannel(channelName);
  channel.onmessage = reload;
  return () => channel.close();
}

export function widgetClient(daemon: Daemon) {
  async function send<T>(args: object, invoke: (input: {accountId: number}) => Promise<unknown>): Promise<T> {
    const {accountId} = await daemon.binding();
    const result = await invoke({...args, accountId});
    if (typeof window !== 'undefined' && window.BroadcastChannel) {
      const channel = new window.BroadcastChannel(channelName);
      channel.postMessage(null);
      channel.close();
    }
    return result as T;
  }
  return {
    async list(account?: number): Promise<WidgetLibrary> {
      const accountId = account ?? (await daemon.binding()).accountId;
      return (await daemon.query('widgets.list', {accountId})) as WidgetLibrary;
    },
    async state(id: string, account: number): Promise<WidgetState> {
      const {accountId} = await daemon.binding();
      if (accountId !== account) throw new Error('Widget account changed');
      return await daemon.query('widgets.state', {id, accountId}) as WidgetState;
    },
    async updateState(id: string, account: number, state: WidgetState): Promise<WidgetState> {
      const {accountId} = await daemon.binding();
      if (accountId !== account) throw new Error('Widget account changed');
      return await daemon.mutate('widgets.updateState', {id, accountId, version: state.version, values: state.values}) as WidgetState;
    },
    pin: (id: string, surface: WidgetSurface, pinned: boolean, account: number) =>
      send<Widget>({id, surface, pinned}, input => {
        if (account !== input.accountId) throw new Error('Widget account changed');
        return daemon.mutate('widgets.pin', input);
      }),
    save: (args: {spec: WidgetSpec; id?: string; revision?: number; secret?: string}) => send<Widget>(args, input => daemon.mutate('widgets.save', input)),
    publish: (id: string, data: unknown) => send<Widget>({id, data}, input => daemon.mutate('widgets.publish', input)),
    restore: (id: string, revision: number) => send<Widget>({id, revision}, input => daemon.mutate('widgets.restore', input)),
    refresh: (id: string) => send<Widget>({id}, input => daemon.mutate('widgets.refresh', input)),
    async removingRoutines(id: string) {
      const {accountId} = await daemon.binding();
      const result = await daemon.query('widgets.list', {accountId, removing: id}) as {removingRoutines?: string[]};
      return result.removingRoutines ?? [];
    },
    remove: (id: string) => send<void>({id}, input => daemon.mutate('widgets.remove', input)),
    enable: (enabled: boolean) => send<WidgetLibrary>({enabled}, input => daemon.mutate('widgets.enable', input)),
    reorder: (surface: WidgetSurface, ids: string[]) => send<WidgetLibrary>({surface, ids}, input => daemon.mutate('widgets.reorder', input)),
    runRoutine: (routineId: string) => daemon.binding().then(({accountId}) => daemon.mutate('routines.runNow', {accountId, routineId})),
  };
}
