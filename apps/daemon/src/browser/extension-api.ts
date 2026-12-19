
export const EXTENSION_API: ReadonlySet<string> = new Set([
  ...['create', 'get', 'getChildren', 'getRecent', 'getSubTree', 'getTree', 'move', 'remove', 'removeTree', 'search', 'update'].map(name => `chrome.bookmarks.${name}`),
  ...['cancel', 'download', 'erase', 'pause', 'resume', 'search'].map(name => `chrome.downloads.${name}`),
  ...['addUrl', 'deleteRange', 'deleteUrl', 'getVisits', 'search'].map(name => `chrome.history.${name}`),
  'chrome.runtime.getManifest', 'chrome.tabGroups.get', 'chrome.tabGroups.query', 'chrome.tabs.get', 'chrome.tabs.query', 'chrome.topSites.get',
  ...['get', 'getAll', 'getCurrent', 'getLastFocused'].map(name => `chrome.windows.${name}`),
]);

/** Named so a refusal can say the product has its own command for it. */
export const PRIVILEGED_EXTENSION_API: ReadonlySet<string> = new Set([
  'chrome.sessions.restore', 'chrome.tabGroups.move', 'chrome.tabGroups.update',
  ...['captureVisibleTab', 'connect', 'create', 'discard', 'duplicate', 'goBack', 'goForward', 'group', 'highlight', 'insertCSS', 'move', 'reload', 'remove', 'removeCSS', 'sendMessage', 'sendRequest',
    'setZoom', 'setZoomSettings', 'ungroup', 'update'].map(name => `chrome.tabs.${name}`),
  'chrome.windows.create', 'chrome.windows.remove', 'chrome.windows.update',
]);

export const isAllowedExtensionMv3ApiMethod = (method: string) => EXTENSION_API.has(method) && !PRIVILEGED_EXTENSION_API.has(method);
