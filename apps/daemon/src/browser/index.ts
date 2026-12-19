// Browser control (plan node DM-6), loaded on demand: the parts that live in the daemon. The actions
// themselves are the native actor's (vendor/aux-daemon/computer); this is what resolves to it.
export * from './extension-api.ts';
export * from './selectors.ts';
export * from './settle.ts';
export * from './tabs.ts';
export {auxPageScript, PAGE_SCRIPT_SOURCE, type PageScript, type SnapshotOptions, type SnapshotResult} from './page-script.ts';
export * from './bridge.ts';
export * from './bound-actions.ts';
export {createBrowserCdp, CdpError, BROWSER_DEBUG_HOST, type BrowserCdp, type BrowserCdpOptions} from './browser-cdp.ts';
export {createWorld, Page, Locator, Keyboard, Mouse, keyOf, chordOf, TabNotAttachedError, TAB_CLOSED, isMissingTabError, OPEN_TAB_INTERACTIVE_MS, Download, FileChooser, DOWNLOAD_OWNER_REQUIRED, UPLOAD_OWNER_REQUIRED, type World, type WorldCursorEvent, type WorldFiles} from './world.ts';
