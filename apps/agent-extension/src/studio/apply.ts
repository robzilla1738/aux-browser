// Registered only on hosts the owner has edited. The stylesheet belongs to
// this document. Keep embedded rules separate from top-level customization.
import {initial, keyFor, previewChannel, stylesheet, type Adjustment, type Style} from './model.ts';

type Preview = {
  name: string;
  sender?: {url?: string};
  onMessage: {addListener(listener: (message: {origin: string; adjustment: Adjustment}) => void): void};
  onDisconnect: {addListener(listener: () => void): void};
};
declare const chrome: {runtime: {
  getURL(path: string): string;
  onConnect: {addListener(listener: (port: Preview) => void): void};
}, storage: {
  local: {get(key: string): Promise<Record<string, Partial<Style>>>};
  onChanged: {addListener(listener: (change: Record<string, {newValue?: Partial<Style>}>, area: string) => void): void};
}};
const world = globalThis as typeof globalThis & {auxStudioReady?: boolean};
function start() {
  const key = keyFor(location.origin);
  const sheet = new CSSStyleSheet();
  let style: Style | undefined;
  let revision = 0;
  let current = '';
  let rootSize = 0;
  let preview: {port: Preview; adjustment: Adjustment} | undefined;
  // The site's own root size, read with our rules out of the way. Its styles
  // and the window can change it, so those moments measure it again. A site
  // that animates every change would report a size on its way back from ours,
  // and replay the change for the reader, so nothing animates meanwhile.
  const still = '*{transition:none !important}\n';
  const readRoot = () => parseFloat(getComputedStyle(document.documentElement).fontSize);
  function measure() {
    sheet.replaceSync(still);
    rootSize = readRoot();
    sheet.replaceSync(still + current);
    readRoot();
    sheet.replaceSync(current);
  }
  let settling = 0;
  function remeasure() {
    clearTimeout(settling);
    settling = window.setTimeout(() => {
      if (rootSize) measure();
      render();
    }, 100);
  }
  // A page can replace the document's sheet list at any time. Put ours back.
  const observer = new MutationObserver(render);
  function render() {
    const active = preview ? {...(style ?? initial), ...preview.adjustment} : style;
    if (!active || active.size === initial.size) rootSize = 0;
    else if (!rootSize) measure();
    const css = active ? stylesheet(active, rootSize) : '';
    if (!!css !== !!current) {
      if (css) {
        observer.observe(document, {childList: true, subtree: true});
        // Switching a theme changes the root's attributes and may swap sheets.
        observer.observe(document.documentElement, {attributes: true});
      } else observer.disconnect();
    }
    if (current !== css) {
      sheet.replaceSync(css);
      current = css;
    }
    if (css && !document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets.push(sheet);
    if (!css && document.adoptedStyleSheets.includes(sheet)) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
    }
  }
  // A direct zap can create a record with only hidden rules. The editor
  // fills out the rest when the owner first adjusts the site's appearance.
  function load(record?: Partial<Style>) {
    style = record && {...initial, ...record};
    render();
  }
  async function read() {
    const at = ++revision;
    const value = await chrome.storage.local.get(key);
    if (at === revision) load(value[key]);
  }
  // A drag belongs to one editor and this document only. Closing the editor
  // disconnects its port, restoring the saved appearance even mid-drag.
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== previewChannel || port.sender?.url?.split('#')[0] !== chrome.runtime.getURL('aux-studio.html')) return;
    port.onMessage.addListener(({origin, adjustment}) => {
      if (origin !== location.origin) return;
      preview = {port, adjustment};
      render();
    });
    port.onDisconnect.addListener(() => {
      if (preview?.port !== port) return;
      preview = undefined;
      render();
    });
  });
  chrome.storage.onChanged.addListener((changed, area) => {
    if (area === 'local' && changed[key]) {
      revision++;
      load(changed[key].newValue);
    }
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) void read();
    else render();
  });
  document.addEventListener('visibilitychange', render);
  for (const moment of ['DOMContentLoaded', 'load', 'resize']) window.addEventListener(moment, remeasure);
  void read();
}
if (!world.auxStudioReady && window.top === window) {
  world.auxStudioReady = true;
  start();
}
