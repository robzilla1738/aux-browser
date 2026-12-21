import {hideRules} from './shadow.ts';
import {keyFor, type Hidden, type Style} from './model.ts';

declare const chrome: {
  runtime: {
    sendMessage(message: object): Promise<string | undefined>;
    onMessage: {addListener(listener: (message: {type?: string; path?: string}, sender: {tab?: unknown}) => void): void};
  };
  storage: {
    local: {get(key: string): Promise<Record<string, Partial<Style>>>};
    onChanged: {addListener(listener: (change: Record<string, {newValue?: Partial<Style>}>, area: string) => void): void};
  };
};

function start() {
  const frame = window.top === window ? undefined : location.origin;
  const ancestors = location.ancestorOrigins;
  const key = keyFor(ancestors[ancestors.length - 1] ?? location.origin);
  const type = 'studio:scope';
  let page: string | undefined;
  let path = location.pathname;
  let style: Partial<Style> | undefined;
  let restore: (() => void) | undefined;
  let revision = 0;
  const temporary = new Set<Hidden>();

  function render() {
    restore?.();
    const rules = style?.enabled === false ? [] : style?.hidden ?? [];
    const active = rules.filter(rule => !rule.paused && rule.frame === frame &&
      (!rule.page || rule.page === page) && (!rule.path || rule.path === path));
    for (const rule of temporary) if (rule.path === path) active.push(rule);
    restore = hideRules(active);
  }
  async function load(record?: Partial<Style>) {
    style = record;
    if (frame && !page && record?.hidden?.some(rule => rule.frame === frame && rule.page)) {
      const at = revision;
      const current = await chrome.runtime.sendMessage({type}).catch(() => undefined);
      if (at !== revision || page) return;
      page = current;
    }
    render();
  }
  async function read() {
    const at = ++revision;
    const value = await chrome.storage.local.get(key);
    if (at === revision) await load(value[key]);
  }
  // Only the extension can supply the embedding page's path across origins.
  if (frame) chrome.runtime.onMessage.addListener((message, sender) => {
    if (!sender.tab && message?.type === type && page !== message.path) {
      page = message.path;
      render();
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[key]) {
      revision++;
      void load(changes[key].newValue);
    }
  });
  (window as Window & {navigation?: EventTarget}).navigation?.addEventListener('currententrychange', () => {
    if (path === location.pathname) return;
    path = location.pathname;
    if (!frame && style?.hidden?.some(rule => rule.frame)) void chrome.runtime.sendMessage({type}).catch(() => {});
    render();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      page = undefined;
      path = location.pathname;
      void read();
    }
  });
  void read();

  // Paused-site zaps stay in this document and share the same observer.
  return (rule: Hidden) => {
    temporary.add(rule);
    render();
    return () => {
      temporary.delete(rule);
      render();
    };
  };
}

export type HideWorld = typeof globalThis & {auxStudioHides?: ReturnType<typeof start>};
const world = globalThis as HideWorld;
world.auxStudioHides ??= start();
