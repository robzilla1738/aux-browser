// The browser's own settings, as Settings reads and writes them (settings/pages/General.tsx, Agent.tsx, Appearance.tsx,
// Shortcuts.tsx, MiniPopup.tsx, Privacy.tsx): which of Aux's private browser APIs holds each, and its getter and setter. The
// daemon's settings tool names them to the agent (apps/daemon/src/agent/settings-control.ts), the extension's worker runs them
// (`Aux.browserSetting`, worker/browser-settings.ts) and the offscreen page reaches the extension's own local storage for
// them (notification/page.ts), so all three agree on one list.

/** Where a setting lives, by the name the worker holds it under: one of Aux's private browser APIs; `storage`, the profile's
 * chrome.storage.local; or `pageStorage`, the extension origin's `localStorage`, which New Tab and Settings read as they
 * draw and which the worker reaches through its offscreen page. */
import {MESSAGE_DETAILS, messageDetailKey, type MessageDetail, CHAT_LINE_HEIGHT_KEY, CHAT_WIDTH_KEY, CODE_WRAP_KEY, NEW_TAB_HINTS_KEY, PAGE_STORAGE_KEYS, TERMINAL_CURSOR_BLINK_KEY, TERMINAL_CURSOR_KEY, TERMINAL_CURSORS, TERMINAL_FONT_KEY,
  TERMINAL_FONT_SIZE_KEY, TERMINAL_FONT_SIZES, TERMINAL_FONTS, TERMINAL_LINE_HEIGHT_KEY, TERMINAL_LINE_HEIGHTS, TOOL_VISIBILITY_KEY, TOOL_VISIBILITY_MODES} from './page-storage-keys.ts';

export type BrowserSettingApi = 'preferences' | 'miniPopup' | 'adblock' | 'storage' | 'pageStorage';

export type BrowserSetting = {
  /** The tool's key, always `browser.<name>`. */
  key: string;
  section: string;
  description: string;
  api: BrowserSettingApi;
  /** The getter's and setter's names; for `storage` and `pageStorage`, the storage key. */
  get: string;
  set?: string;
  /** The value's JSON type, as the agent is told it. */
  type: string;
  /** The getter answers an object: the setting is this field of it. */
  field?: string;
  /** The setter takes `{[wrap]: value}` rather than the value. */
  wrap?: string;
  /** A switch that is on unless it is `false` (Screenshot, Actions). */
  absentIsOn?: boolean;
  /** Kept as text, as Settings writes it: a switch as "true"/"false" or, with digits, "1"/"0". */
  booleanText?: 'words' | 'digits';
  /** The values a text setting takes, as Settings offers them; the first is what an absent or unknown one reads as. */
  values?: readonly string[];
};

const pref = (key: string, section: string, description: string, type: string, get: string, set: string, extra: Partial<BrowserSetting> = {}): BrowserSetting =>
  ({key: `browser.${key}`, section, description, api: 'preferences', get, set, type, ...extra});
const toggle = (key: string, section: string, description: string, name: string) => pref(key, section, description, 'boolean', `get${name}`, `set${name}`);

const replyDetails: Record<MessageDetail, string> = {
  work: 'work summary and duration', time: 'timestamp', ttft: 'time to first token (TTFT)', speed: 'output speed in tokens per second',
  tokens: 'output token count', cost: 'cost', copy: 'Copy', readAloud: 'Read aloud', widget: 'Turn into a widget',
  pin: 'Pin across compaction', exclude: 'Exclude from context', memory: 'memory updates',
};

export const BROWSER_SETTINGS: readonly BrowserSetting[] = [
  pref('searchEngine', 'General', 'Default search engine for the address bar. Get lists `searchEngines` ({id, name}); set takes an engine id.', 'string', 'getSearchEngines', 'setDefaultSearchEngine'),
  {key: 'browser.newTabMode', section: 'General', description: 'What a new tab opens in: "search" (Search) or "ask" (Aux). Open New Tab pages switch at once.', api: 'pageStorage', get: 'aux.new-tab.omnibox-mode.v2', set: 'aux.new-tab.omnibox-mode.v2', type: 'string', values: ['search', 'ask']},
  toggle('askBeforeQuitting', 'General', 'Hold ⌘Q to quit, so a stray press does not close Aux.', 'ConfirmToQuitEnabled'),
  {key: 'browser.nameDownloads', section: 'General', description: 'The selected model names generic downloads from their file, page title and address.', api: 'storage', get: 'aux.smartDownloadNames.v1', set: 'aux.smartDownloadNames.v1', type: 'boolean'},
  toggle('autoPictureInPicture', 'General', 'Show a floating player when switching away from a video tab.', 'AutoPipEnabled'),
  toggle('liveCaption', 'General', 'Captions for speech in videos and audio, made on this Mac.', 'LiveCaptionEnabled'),
  {key: 'browser.screenshot', section: 'General', description: 'Capture the current page from the right-click menu.', api: 'storage', get: 'aux.capture.enabled.v2', set: 'aux.capture.enabled.v2', type: 'boolean', absentIsOn: true},
  pref('screenshotStyle', 'General', 'How every screenshot is framed when it is copied, saved or dragged out: {padding (0-160 pt), radius (0-64 pt), background ("none", "space", "color" or "backdrop"), color ("#RRGGBB"), backdrop ("mist", "dusk", "sea" or "sand"), shadow}. Set takes the fields to change; padding and radius 0 is the picture as captured.', 'object', 'getScreenshotStyle', 'setScreenshotStyle'),
  pref('developerMode', 'General', 'Unpacked extension tools in the Extensions page.', 'boolean', 'getDeveloperSettings', 'setDeveloperMode', {field: 'developerMode', wrap: 'enabled'}),
  pref('preferredLanguages', 'General', 'Languages sites are asked for, most preferred first (codes such as "en-US").', 'string[]', 'getLanguageSettings', 'setPreferredLanguages', {field: 'preferredLanguages'}),
  pref('spellCheck', 'General', 'Check spelling as you type.', 'boolean', 'getLanguageSettings', 'setSpellCheckEnabled', {field: 'spellCheckEnabled'}),
  pref('automaticUpdates', 'General', 'Download and install Aux updates automatically.', 'boolean', 'getAutomaticUpdates', 'setAutomaticUpdates', {field: 'enabled'}),
  pref('crashReports', 'Security & Privacy', 'Send crash reports to help fix Aux.', 'boolean', 'getCrashReports', 'setCrashReports'),
  {key: 'browser.chatWidth', section: 'Appearance', description: 'Width of the conversation column in a full-page chat.', api: 'pageStorage', get: CHAT_WIDTH_KEY, set: CHAT_WIDTH_KEY, type: 'string', values: ['default', 'narrow', 'wider']},
  {key: 'browser.chatLineHeight', section: 'Appearance', description: 'Line spacing in chat replies.', api: 'pageStorage', get: CHAT_LINE_HEIGHT_KEY, set: CHAT_LINE_HEIGHT_KEY, type: 'string', values: ['default', 'compact', 'relaxed']},
  {key: 'browser.newTabHints', section: 'Appearance', description: 'Show the New chat and Chats hints at the top and bottom of New Tab. A swipe or scroll still reaches both. Open New Tab pages change at once.', api: 'pageStorage', get: NEW_TAB_HINTS_KEY, set: NEW_TAB_HINTS_KEY, type: 'boolean', absentIsOn: true, booleanText: 'digits'},
  {key: 'browser.toolVisibility', section: 'Developers', description: 'Show all activity in chats ("show-all"), hide successful steps ("hide-successful"), hide all tools ("hide-all"), or show the final reply when ready ("zen"). Approvals remain visible.', api: 'pageStorage', get: TOOL_VISIBILITY_KEY, set: TOOL_VISIBILITY_KEY, type: 'string', values: TOOL_VISIBILITY_MODES},
  ...MESSAGE_DETAILS.map((detail): BrowserSetting => ({
    key: `browser.chatShow${detail[0]!.toUpperCase()}${detail.slice(1)}`, section: 'Developers', description: `Keep ${replyDetails[detail]} visible on chat replies, outside the … button.`,
    api: 'pageStorage', get: messageDetailKey(detail), set: messageDetailKey(detail), type: 'boolean', booleanText: 'digits',
  })),
  {key: 'browser.wrapLines', section: 'Developers', description: 'Wrap long lines in code blocks and file previews.', api: 'pageStorage', get: CODE_WRAP_KEY, set: CODE_WRAP_KEY, type: 'boolean', absentIsOn: true, booleanText: 'digits'},
  {key: 'browser.terminalFont', section: 'Developers', description: 'The terminal\'s font: "aux" (JetBrains Mono, Aux\'s code font), "openmono" (OpenMono Nerd, with the Nerd Fonts icons), "sf-mono", "menlo", "monaco" or "courier" (Courier New). Open terminals change at once.', api: 'pageStorage', get: TERMINAL_FONT_KEY, set: TERMINAL_FONT_KEY, type: 'string', values: TERMINAL_FONTS},
  {key: 'browser.terminalFontSize', section: 'Developers', description: 'The terminal\'s type size in points. Open terminals change at once.', api: 'pageStorage', get: TERMINAL_FONT_SIZE_KEY, set: TERMINAL_FONT_SIZE_KEY, type: 'string', values: TERMINAL_FONT_SIZES},
  {key: 'browser.terminalLineHeight', section: 'Developers', description: 'The terminal\'s line height, as a multiple of the font\'s own. Open terminals change at once.', api: 'pageStorage', get: TERMINAL_LINE_HEIGHT_KEY, set: TERMINAL_LINE_HEIGHT_KEY, type: 'string', values: TERMINAL_LINE_HEIGHTS},
  {key: 'browser.terminalCursor', section: 'Developers', description: 'The terminal\'s cursor: "bar", "block" or "underline".', api: 'pageStorage', get: TERMINAL_CURSOR_KEY, set: TERMINAL_CURSOR_KEY, type: 'string', values: TERMINAL_CURSORS},
  {key: 'browser.terminalCursorBlink', section: 'Developers', description: 'Whether the terminal\'s cursor blinks while it has focus.', api: 'pageStorage', get: TERMINAL_CURSOR_BLINK_KEY, set: TERMINAL_CURSOR_BLINK_KEY, type: 'boolean', absentIsOn: true, booleanText: 'digits'},
  pref('colorScheme', 'Appearance', 'Light, dark or following the system ("light", "dark", "system").', 'string', 'getBrowserColorScheme', 'setBrowserColorScheme'),
  pref('windowStyle', 'Appearance', 'The window material (as Appearance › Transparency names it).', 'string', 'getWindowStyle', 'setWindowStyle'),
  pref('windowBackgroundBlur', 'Appearance', 'Blur of a frosted window; get answers {value, max}.', 'number', 'getWindowBackgroundBlur', 'setWindowBackgroundBlur', {field: 'value'}),
  pref('frostedSidebarOpacity', 'Appearance', 'Opacity of a frosted sidebar.', 'number', 'getFrostedSidebarOpacity', 'setFrostedSidebarOpacity'),
  toggle('windowVibrancy', 'Appearance', 'The window background\'s vibrancy.', 'WindowBackgroundVibrancyEnabled'),
  pref('framePresentation', 'Appearance', 'Where the address field sits and how the window frame shows: set takes the fields to change, e.g. {"addressPosition": "top"}.', 'object', 'getFramePresentation', 'setFramePresentation'),
  pref('tabStyle', 'Appearance', 'How tabs are drawn.', 'string', 'getTabStyle', 'setTabStyle'),
  pref('defaultZoom', 'Appearance', 'Default page zoom.', 'number', 'getDefaultZoom', 'setDefaultZoom'),
  pref('appIcon', 'Appearance', 'Which of Aux\'s app icons the Dock shows (an index).', 'number', 'getAppIcon', 'setAppIcon'),
  toggle('alwaysShowFullUrl', 'Appearance', 'Show the whole address in the address field.', 'AlwaysShowFullUrl'),
  toggle('darkPages', 'Appearance', 'Show web pages dark.', 'DarkPages'),
  toggle('verticalTabsBookmarksSection', 'Appearance', 'Show the bookmarks section in the sidebar.', 'VerticalTabsBookmarksSectionEnabled'),
  toggle('verticalTabsSpacesAtBottom', 'Appearance', 'Show the Spaces as a strip at the foot of the sidebar instead of the menu in its top row.', 'VerticalTabsSpacesAtBottom'),
  pref('verticalTabInsertionPosition', 'Appearance', 'Where a new tab goes in the sidebar.', 'string', 'getVerticalTabInsertionPosition', 'setVerticalTabInsertionPosition'),
  toggle('tabSwitcherSortByRecentlyUsed', 'Appearance', 'Order the tab switcher by recent use.', 'TabSwitcherSortByRecentlyUsed'),
  toggle('horizontalTabShrink', 'Appearance', 'Let horizontal tabs shrink to fit.', 'HorizontalTabShrinkEnabled'),
  {key: 'browser.slipstreamEnabled', section: 'Experiments', description: 'Enable Slipstream by Aux for voice and typed control of the Mac. Off by default. Its global shortcut works independently of Mini. Enabling this starts no session or microphone.', api: 'miniPopup', get: 'getSlipstreamEnabled', set: 'setSlipstreamEnabled', type: 'boolean'},
  {key: 'browser.slipstreamShortcut', section: 'Experiments', description: 'Slipstream’s global shortcut. An empty string clears it. Active only when Slipstream is enabled.', api: 'miniPopup', get: 'getSlipstreamShortcut', set: 'setSlipstreamShortcut', type: 'string'},
  toggle('experimentGhostTabs', 'Experiments', 'Ghost tabs: open a link in its own clean room that leaves no history, sign-ins or downloads behind. On unless switched off.', 'ExperimentGhostTabs'),
  toggle('experimentLiveFolders', 'Experiments', 'Live folders: sidebar folders that fill themselves from a feed or GitHub. Off stops them updating; nothing is deleted.', 'ExperimentLiveFolders'),
  toggle('experimentSinceLastVisit', 'Experiments', 'Since last visit: the Updated pill and highlights of what changed on a followed page. Off keeps each site\'s choice for later.', 'ExperimentSinceLastVisit'),
  toggle('experimentPopOutSmartCopy', 'Experiments', 'Pop Out Element and Smart Copy (⇧⌘C).', 'ExperimentPopOutSmartCopy'),
  {key: 'browser.miniPopup', section: 'Mini popup', description: 'The mini popup, a small Aux chat over any app.', api: 'miniPopup', get: 'getEnabled', set: 'setEnabled', type: 'boolean'},
  {key: 'browser.miniPopupShortcut', section: 'Mini popup', description: 'The mini popup\'s global shortcut.', api: 'miniPopup', get: 'getShortcut', set: 'setShortcut', type: 'string'},
  {key: 'browser.askBeforeActing', section: 'Agent', description: 'Actions: whether new chats ask before they send, pay, delete or submit anything (true, the default) or act without asking (false).', api: 'storage', get: 'aux.last-final-confirm.v2', set: 'aux.last-final-confirm.v2', type: 'boolean', absentIsOn: true, booleanText: 'words'},
  {key: 'browser.rememberLastAccess', section: 'Agent', description: 'Remember last choice: new chats start with the access last picked in a chat.', api: 'pageStorage', get: 'aux.remember-permission-mode.v1', set: 'aux.remember-permission-mode.v1', type: 'boolean'},
  {key: 'browser.screenReaderAnnouncements', section: 'Agent', description: 'What VoiceOver reads as Aux works: "status", "messages" (status and messages) or "steps" (status, messages and steps).', api: 'pageStorage', get: 'aux.chat-screen-reader.v1', set: 'aux.chat-screen-reader.v1', type: 'string', values: ['status', 'messages', 'steps']},
  {key: 'browser.adBlocker', section: 'Security & Privacy', description: 'Aux\'s ad and tracker blocker; get answers its whole state.', api: 'adblock', get: 'getState', set: 'setEnabled', type: 'boolean'},
];

/** The browser calls Settings makes beyond a single value, which the agent makes with `call` and `browser.<method>`: link
 * routing, tab cleanup, shortcuts, the theme, languages and the blocker's lists. Each takes the arguments Settings passes. */
export const BROWSER_CALLS: Readonly<Record<string, {api: BrowserSettingApi; description: string}>> = {
  getRoutingState: {api: 'preferences', description: 'Link routing: which Space opens sites from other apps. Answers {configuration: {revision, rules, …}}.'},
  setRoutingRules: {api: 'preferences', description: 'Link routing: one argument {revision, configuration}, the configuration getRoutingState gave with your changes, its revision unchanged.'},
  testRoutingUrl: {api: 'preferences', description: 'Link routing: where an address would open. One argument, the address.'},
  getOrganizationSettings: {api: 'preferences', description: 'Tab cleanup: whether inactive unpinned tabs are closed, after how many hours, in which Spaces, with ownerGeneration and revision.'},
  setOrganizationCleanupPolicy: {api: 'preferences', description: 'Tab cleanup: one argument {ownerGeneration, expectedRevision, enabled, inactivityHours, spaceIds} from getOrganizationSettings.'},
  getKeyboardShortcuts: {api: 'preferences', description: 'Every command\'s keyboard shortcuts.'},
  setKeyboardShortcut: {api: 'preferences', description: 'Arguments: commandId, chord (e.g. "Cmd+Shift+K"), replace (true replaces the command\'s chords).'},
  resetKeyboardShortcut: {api: 'preferences', description: 'Argument: commandId. Back to Aux\'s default.'},
  getShortcutProfile: {api: 'preferences', description: 'The shortcut set in use.'},
  importShortcutProfile: {api: 'preferences', description: 'Takes another browser\'s shortcut set, as Settings › Shortcuts does.'},
  resetShortcutProfile: {api: 'preferences', description: 'Every shortcut back to Aux\'s.'},
  setShortcutAlwaysForAux: {api: 'preferences', description: 'Whether a shortcut is kept for Aux over pages.'},
  getProfileTheme: {api: 'preferences', description: 'The theme of this profile and Space.'},
  getThemeState: {api: 'preferences', description: 'The theme editor\'s state: {revision, tokens, presets, …}. The Aura themes and saved presets are here.'},
  applyTheme: {api: 'preferences', description: 'One argument {tokens, revision}: the tokens getThemeState gave with your changes (colors, mode, effect "aura" or "flat", aura).'},
  resetTheme: {api: 'preferences', description: 'One argument {revision}: back to Aux\'s default theme.'},
  getSupportedLanguages: {api: 'preferences', description: 'The languages Aux offers.'},
  getDefaultBrowserState: {api: 'preferences', description: 'Whether Aux is the Mac\'s default browser.'},
  setAsDefaultBrowser: {api: 'preferences', description: 'Asks macOS to make Aux the default browser.'},
  getBrowserVersion: {api: 'preferences', description: 'The running Aux browser version and Chromium version.'},
  checkForUpdates: {api: 'preferences', description: 'Trigger a Sparkle update check for Aux on this Mac. Takes optional boolean isUserInitiated.'},
  getSubscriptions: {api: 'adblock', description: 'The blocker\'s filter lists.'},
  setSubscriptionEnabled: {api: 'adblock', description: 'Arguments as Settings passes them: the list\'s id and whether it is on.'},
  getCustomRules: {api: 'adblock', description: 'The blocker\'s own rules.'},
  saveCustomRules: {api: 'adblock', description: 'One argument: the rules\' text.'},
  getPausedSites: {api: 'adblock', description: 'Sites the blocker is paused on.'},
};

/** A setting kept under a storage key rather than behind a getter and setter. */
export const isStored = (setting: BrowserSetting) => setting.api === 'storage' || setting.api === 'pageStorage';

/** Every browser method the agent may run, with its API: the settings' getters and setters and the calls above. */
export const BROWSER_METHODS: ReadonlyMap<string, BrowserSettingApi> = new Map([
  ...BROWSER_SETTINGS.filter(setting => !isStored(setting)).flatMap(setting => [[`${setting.api}.${setting.get}`, setting.api], ...setting.set ? [[`${setting.api}.${setting.set}`, setting.api]] : []] as [string, BrowserSettingApi][]),
  ...Object.entries(BROWSER_CALLS).map(([name, {api}]) => [`${api}.${name}`, api] as [string, BrowserSettingApi]),
]);
const keysIn = (api: BrowserSettingApi): ReadonlySet<string> => new Set(BROWSER_SETTINGS.filter(setting => setting.api === api).map(setting => setting.get));
/** The profile storage keys a setting is kept under. */
export const BROWSER_STORAGE_KEYS = keysIn('storage');
/** The extension's own `localStorage` keys a setting is kept under (shared/page-storage-keys.ts, which the offscreen page loads
 * alone): the list's `pageStorage` settings and that set must name the same keys. */
export {PAGE_STORAGE_KEYS};
const pageKeys = keysIn('pageStorage');
if (pageKeys.size !== PAGE_STORAGE_KEYS.size || [...pageKeys].some(key => !PAGE_STORAGE_KEYS.has(key)))
  throw new Error('shared/page-storage-keys.ts and the pageStorage settings name different keys');
