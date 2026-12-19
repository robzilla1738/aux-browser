import {openInLittleAux} from './little-aux.ts';

export type LinkTarget = 'mini' | 'background-tab' | 'foreground-tab';
type Press = {button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean};
type Tabs = {
  query(filter: {active: true; lastFocusedWindow: true}): Promise<{id?: number; windowId: number; index?: number}[]>;
  create(tab: {url: string; active: boolean; openerTabId?: number; windowId?: number; index?: number}): Promise<unknown>;
};

/** Only a web address is opened this way: a mail address, a file or one of Aux's own pages keeps the browser's handling. */
export const isWebAddress = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\//i.test(url.trim());

/** Where a press opens a link. The main button: Little Aux. With ⌘ (Ctrl elsewhere), or the middle button: a tab behind
 * the current one, as the browser's own links do. With ⇧ as well, or ⇧ alone: a tab in front. No other button opens it. */
export function linkTarget({button, metaKey, ctrlKey, shiftKey}: Press): LinkTarget | undefined {
  if (button !== 0 && button !== 1) return undefined;
  if (shiftKey) return 'foreground-tab';
  return button === 1 || metaKey || ctrlKey ? 'background-tab' : 'mini';
}

/** Opens the page there. A tab goes beside the window's current one; a page without the browser's tabs opens a window. */
export function openLink(url: string, target: LinkTarget): void {
  if (target === 'mini') return openInLittleAux(url);
  const tabs = (globalThis as {chrome?: {tabs?: Tabs}}).chrome?.tabs;
  const inWindow = () => void window.open(url, '_blank', 'noopener');
  if (!tabs?.create) return inWindow();
  void (async () => {
    const [current] = await tabs.query({active: true, lastFocusedWindow: true});
    await tabs.create({url, active: target === 'foreground-tab', ...(current?.id === undefined ? {} : {openerTabId: current.id, windowId: current.windowId, ...(current.index === undefined ? {} : {index: current.index + 1})})});
  })().catch(inWindow);
}
