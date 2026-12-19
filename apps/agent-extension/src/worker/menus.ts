import type {MenuClick, MenuItem, Tab} from './chrome.ts';
import type {Lease} from './lease.ts';
import type {StringName} from './strings.ts';

export const MENU = {githubTask: 'aux-github-task', githubProject: 'aux-github-project', capture: 'aux.capture.v2', recordClip: 'aux.record-clip.v1', smartPaste: 'aux-smart-paste', translateSelection: 'aux-translate-selection', translatePage: 'aux-translate-page'} as const;
export const CAPTURE_ENABLED_KEY = 'aux.capture.enabled.v2';

export type MenusDeps = {
  menus: {create(item: MenuItem, done?: () => void): unknown; update(id: string, change: Omit<MenuItem, 'id'>): Promise<void>; removeAll(): Promise<void>};
  lease: Lease;
  /** A catalog string in the browser's language (strings.ts), its `{1}` filled. */
  text(name: StringName, ...values: string[]): string;
  /** The browser's display language, and its name in that language. */
  language(): {code: string; name: string};
  isCaptureEnabled(): Promise<boolean>;
  isIncognito: boolean;
  githubProject(click: MenuClick, tab: Tab): Promise<void>;
  githubTask(click: MenuClick, tab: Tab): Promise<void>;
  /** Native capture over the tab's page. */
  startCapture(tabId: number): Promise<void>;
  /** Annotated bug-repro recording over the tab's page. */
  recordClip?(tab: Tab): Promise<void>;
  sendToTab(tabId: number, message: object): Promise<unknown>;
  translatePage(tabId: number, targetLanguage: string): Promise<void>;
  smartPaste?(tabId: number): Promise<void>;
};

export function createMenus(deps: MenusDeps) {
  const items = async (): Promise<MenuItem[]> => {
    const captureVisible = await deps.isCaptureEnabled();
    return [
      {id: MENU.capture, title: deps.text('capture'), contexts: ['page', 'selection', 'image', 'link'], visible: captureVisible},
      {id: MENU.recordClip, title: deps.text('recordClip'), contexts: ['page', 'selection', 'image', 'link'], visible: captureVisible},
      {id: MENU.smartPaste, title: deps.text('smartPaste'), contexts: ['editable']},
      {id: MENU.translateSelection, title: deps.text('translateThis', deps.language().name), contexts: ['selection']},
      {id: MENU.translatePage, title: deps.text('translatePage'), contexts: ['all']},
      {id: MENU.githubTask, title: deps.text('workInAux'), contexts: ['page', 'selection', 'link', 'tab'],
        documentUrlPatterns: ['https://github.com/*/*/pull/*', 'https://github.com/*/*/issues/*'], visible: !deps.isIncognito},
      {id: MENU.githubProject, title: deps.text('cloneToAux'), contexts: ['page', 'link', 'tab'],
        documentUrlPatterns: ['https://github.com/*/*'], visible: !deps.isIncognito},
    ];
  };
  const create = (item: MenuItem) => deps.lease.physical('chrome-context-menu', () => new Promise<void>(resolve => void deps.menus.create(item, resolve)));

  // The first worker wake, onStartup and onInstalled can overlap. Keep the
  // entire update-or-create pass together, including a rebuild's removeAll.
  let queue = Promise.resolve();
  function ordered(work: () => Promise<void>) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }

  return {
    /** At every worker start, and when capture is switched on or off. */
    sync: () => ordered(async () => {
      for (const {id, ...change} of await items()) await deps.lease.physical('chrome-context-menu', () => deps.menus.update(id, change)).catch(() => create({id, ...change}));
    }),
    /** On install or update: remove everything and build again. */
    rebuild: () => ordered(async () => {
      await deps.lease.physical('chrome-context-menu', () => deps.menus.removeAll());
      for (const item of await items()) await create(item);
    }),
    async clicked(click: MenuClick, tab: Tab | undefined) {
      if (tab?.id === undefined) return;
      if (click.menuItemId === MENU.githubTask) await deps.githubTask(click, tab);
      else if (click.menuItemId === MENU.githubProject) await deps.githubProject(click, tab);
      else if (click.menuItemId === MENU.capture) await deps.startCapture(tab.id);
      else if (click.menuItemId === MENU.recordClip) await deps.recordClip?.(tab);
      else if (click.menuItemId === MENU.smartPaste) await deps.smartPaste?.(tab.id);
      else if (click.menuItemId === MENU.translatePage) await deps.translatePage(tab.id, deps.language().code);
      else if (click.menuItemId === MENU.translateSelection && click.selectionText?.trim())
        await deps.sendToTab(tab.id, {type: 'translate:selection', targetLanguage: deps.language().code, selectionText: click.selectionText});
    },
  };
}
