import type {PreviewComponent} from '../platform/dev-preview.ts';
import {auxCreatePicker} from './aux-picker.mjs';
import type {DebuggerSession, Listenable} from './chrome.ts';

type PickerHost = {
  onEvent: Listenable<(source: DebuggerSession, method: string, params?: unknown) => void>;
  send(tabId: number, method: string, params?: object): Promise<unknown>;
};
type ComponentPick = PreviewComponent & {cropPng?: string};
type PickerState = {phase: string; error?: string};

export function selectPreviewComponent(host: PickerHost, tabId: number, url: string, signal: AbortSignal) {
  return new Promise<{component: PreviewComponent; image?: string}>((resolve, reject) => {
    let selected: ComponentPick | undefined;
    let settled = false;
    // The preview already holds this debugger. The picker releases its overlays without releasing the viewport.
    const picker = auxCreatePicker({
      attach: async () => {}, detach: async () => {},
      send: host.send, target: async () => ({url}),
      refuse: () => null,
      save(pick: ComponentPick) { selected = pick; },
      report(_tabId: number, state: PickerState) {
        if (state.phase === 'off') finish(state.error ? new Error('failed') : undefined);
      },
      newId: () => '', now: Date.now,
    });
    const forward = (source: DebuggerSession, method: string, params?: unknown) => {
      if (source.tabId === tabId && !source.sessionId) picker.event(tabId, method, params);
    };
    const cancel = () => finish(new Error('cancelled'));
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      host.onEvent.removeListener(forward);
      picker.closed(tabId);
      if (error || !selected) return reject(error ?? new Error('cancelled'));
      const {label, selector, text, role, name, cropPng} = selected;
      const component = {label, selector, ...(text ? {text} : {}), ...(role ? {role} : {}), ...(name ? {name} : {})};
      const image = cropPng?.match(/^data:image\/png;base64,([A-Za-z\d+/=]+)$/)?.[1];
      resolve({component, ...(image ? {image} : {})});
    }
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, {once: true});
    host.onEvent.addListener(forward);
    void picker.start(tabId).catch(finish);
  });
}
