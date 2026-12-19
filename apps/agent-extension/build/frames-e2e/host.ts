// The content script of frames-e2e.test.mjs's extension: the real frame host makes the two frames the features
// make, shows each when its READY arrives, and writes what it saw into the page's title for the test to read.
import {createFrameHost, framePage} from '../../src/content/frame-host.ts';

declare const chrome: {runtime: Parameters<typeof framePage>[0]};

const seen: Record<string, unknown> = {};
const report = () => void (document.title = JSON.stringify(seen));

function make(route: string, size: {width: number; height: number}, ready: string, top: number, parameters: Record<string, unknown> = {}) {
  const host = createFrameHost({
    tag: `aux-${route}`,
    page: framePage(chrome.runtime),
    route,
    parameters,
    size,
    onMessage(message) {
      seen[message.type] = true;
      // Who the handle answered: the test's page posts a sync of its own, which must never be among them.
      if (message.type === 'SELECTION_HANDLE_SYNCED') seen.syncedFor = [...((seen.syncedFor as unknown[] | undefined) ?? []), message.requestKey];
      if (message.type === ready) {
        host.setVisible(true);
        seen[route] = document.querySelector<HTMLElement>(`aux-${route}`)?.style.visibility;
      }
      report();
    },
  });
  host.moveTo(0, top);
  return host;
}

const handle = make('selection-handle', {width: 40, height: 40}, 'SELECTION_HANDLE_READY', 0, {handlePlacement: 'top-left'});
// When the test's page asks (by an attribute, the one thing both worlds see), the host syncs the handle itself.
new MutationObserver(() => handle.post({type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'bottom-right', requestKey: 'host'})).observe(document.documentElement, {attributes: true, attributeFilter: ['data-sync']});
make('translate-status', {width: 290, height: 60}, 'TRANSLATE_STATUS_READY', 300);

report();
