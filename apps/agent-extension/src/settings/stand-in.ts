import type {CompiledPlaybook, RoutinePlaybookLink, TeachStatus} from '../platform/playbooks.ts';
import {nativeSessionsStandIn} from '../continue/stand-in.ts';
import type {CompletedImport} from '../setup/import.ts';
// A Settings environment over a made-up browser and daemon, for the component tests and the preview page.
// Every value lives in memory; nothing reaches the browser's preferences, the profile or the daemon.
import type {Daemon} from '../platform/daemon.ts';
import {DAEMON_ORIGIN} from '../platform/daemon-address.ts';
import {FIRST_LISTS} from '../platform/filter-lists.ts';
import {createDaemonSettings} from './daemon-settings.ts';
import type {Api, BrowserData, Env, Host} from './env.ts';
import type {OpenTab} from './pages/experimental.ts';
import type {Cli, ContinueTool, McpAgent, RemoteStatus} from './pages/developers.ts';
import type {Health, WebApp} from './pages/general.ts';
import type {AdblockState, Subscription} from './pages/privacy.ts';
import type {Cleanup} from './pages/routing.ts';
import type {Shades, Tokens} from './pages/theme.ts';
import type {IndexStatus} from './pages/memory.ts';
import type {Project} from './pages/projects.ts';
import type {Routine} from './pages/routines.ts';
import type {HistoryEntry, MemoryFile} from './pages/memory-files.ts';
import type {Binding} from './pages/shortcuts.ts';
import type {Skill} from './pages/skills.ts';
import type {PoolStatus} from './pages/cli-pool.ts';
import type {CustomTools} from './pages/custom-tools.ts';
import type {LocalAgent} from './pages/local-agent-form.ts';
import type {ListedSpace, MoveSpaceSignInsRequest, MoveSpaceSignInsResult} from './pages/spaces.ts';
import type {SpeechStatus} from './pages/voice.ts';
import {defaultTitle, sourceLabel, type LiveFolderList, type LiveFolderRow, type LiveSource} from '../../../shared/live-folder.ts';
import {NO_AGENT_FILES, type AgentFiles} from '../chat/composer/agents.ts';
import {STAND_IN_AGENT_FILES} from '../chat/session/stand-in.ts';
import {BOOKMARKS_SOURCE, IMPORT_SOURCES, standInImporter} from '../setup/stand-in.ts';
import {createToaster} from './toasts.ts';
import {siteAddress, type EngineCommand, type SiteEngineState} from './pages/site-engine.ts';
import {EXPERIMENT_CALLS, EXPERIMENTS, type Experiment} from '../platform/experiments.ts';

export type StandInOptions = {
  emptyWidgets?: boolean;
  /** Calls the browser lacks, by name; `'all'` is a browser without the API at all. */
  missingPrefs?: readonly string[] | 'all';
  memory?: 'empty' | 'daily';
  /** Active Teach live recording state for Playbooks preview. */
  teachActive?: boolean;
  /** Settings › Live folders with none yet, and GitHub not reached; or a browser whose other Spaces haven't loaded, so a
   * folder put in a Space waits for them (`waiting`). */
  liveFolders?: 'empty' | 'deferring';
  /** Settings › Spaces rows in place of the usual two. */
  spaces?: ListedSpace[];
  /** What `moveSpaceSignIns` answers instead of moving the Space in memory (for cancellation checks). */
  moveSpaceSignInsResult?: MoveSpaceSignInsResult;
  /** True when the window's Space has its own theme (`getProfileTheme`'s `spaceHasTheme`). */
  spaceHasTheme?: boolean;
  /** The default theme's tokens, where not Aux's own in the system mode. */
  themeTokens?: Tokens;
  hasImporter?: boolean;
  /** Safari's bookmarks are readable where Safari keeps them (Full Disk Access), so its import needs no file. */
  safariReadsBookmarks?: true;
  /** False for a build without the updater (a local build): `getAutomaticUpdates` says none is available. */
  hasUpdater?: boolean;
  /** The pages installed as apps (`listWebApps`), in place of two. */
  webApps?: WebApp[];
  /** `chrome.auxBrowserImport.getCompletedImports`: the targets already imported. */
  completedImports?: (CompletedImport | string)[];
  channels?: 'none';
  /** A daemon with routine triggers and the heartbeat; without it, as before them, they answer null. */
  proactive?: boolean;
  /** No agents or commands of the person's (Settings › Plugins & MCPs › Agents). */
  agentFiles?: 'none';
  experimental?: Record<string, unknown>;
  /** Settings › Experiments' switches the browser holds off; the rest are on, as in a new profile. */
  experimentsOff?: readonly Experiment[];
  contextAwareness?: Record<string, unknown>;
  /** The account's form: signed in (the default), local mode, or a revoked session. */
  account?: 'local' | 'paused';
  signInRequests?: number;
  /** The portable CLI's request too, sealed under the code it shows: confirming it also pairs (`pairing`). */
  cliPairing?: boolean;
  /** The service takes an approval but its answer is lost: the request is decided, and the call fails. */
  decisionLost?: boolean;
  sync?: 'syncing' | 'error' | 'off';
  /** `sync.overview`'s organization phase, in place of a synced one (organizationSync.mjs status). */
  organization?: {status: string; error: string};
  oversizedAgentFiles?: string[];
  agentFileLimit?: number;
  hasMiniPopup?: boolean;
  /** What macOS answers for Aux reading its calendars (web app previews), in place of allowed. */
  macCalendarAccess?: 'notDetermined' | 'denied' | 'restricted';
  isDefaultBrowser?: boolean;
  /** Settings › Models' connected providers in place of the usual four, to see a long list's marks. */
  providers?: {id: string; name: string; method: string; type?: string; driver?: string; verification?: string; estimated?: object[]; catalogError?: string}[];
  /** The agent CLIs' installed versions (`models.providerCliStatus`), by provider, in place of Claude Code's alone. */
  cliVersions?: Record<string, string>;
  /** Developers › CLI process pool (`models.providerCliPoolStatus`); without it the daemon predates the pool and answers null. */
  cliPool?: PoolStatus;
  /** Custom project tools (`code.customTools`); without it the daemon predates them and answers null. */
  customTools?: CustomTools;
  /** Calls that fail, by name or procedure, with this message. */
  failing?: Record<string, string>;
  /** Daemon procedures that refuse their input (BAD_REQUEST) in these words, as a provider that does not accept a key. */
  refusing?: Record<string, string>;
  /** How long a write takes, so pending states can be seen. */
  writeMs?: number;
  /** Writes wait until this settles, so a test decides when the browser answers instead of racing a timer. */
  writeGate?: Promise<void>;
  /** Daemon reads that never answer, so what a page shows while it waits can be seen. */
  unanswered?: string[];
  health?: Health | null;
  indexStatus?: IndexStatus;
  archivedChats?: number;
  notificationSites?: string[];
  hasAdblock?: boolean;
  adblockState?: Partial<AdblockState>;
  /** The blocker's lists, where not the usual two: none yet (and no rules), the first ones on their way, or ones that did not download. */
  filterLists?: 'none' | 'downloading' | 'failed';
  cookieControl?: string;
  cli?: Partial<Cli>;
  // ---- Enable Aux MCP server (Developers): the agent tools in place of Claude Code, Codex, Cursor and OpenCode without Aux.
  /** A tool given an `error` keeps it, and stays without Aux, whatever the switch does. */
  auxMcp?: McpAgent[];
  // ----
  remote?: RemoteStatus;
  pairedPhones?: {id: string; name: string; pairedAt: string}[];
  /** A device asks to pair as soon as the invitation opens, having come this way; `account`, a phone that isn't signed in
   * asks to sign in first, and pairs a second after it is allowed; `conflict`, two devices signed in with the code. */
  pairingFrom?: 'network' | 'relay' | 'account' | 'conflict';
  isSignedIn?: boolean;
  hasFullDiskAccess?: boolean;
  projects?: Project[];
  query?: URLSearchParams;
  host?: Host;
  navigate?: Env['navigate'];
  /** Open tabs for Experimental's live tab; without them the browser has no tabs or webview. Tab 9 is this page. */
  liveTabs?: OpenTab[];
  /** The webview's attachTab fails with this message. */
  attachFails?: string;
  /** Saved SSH hosts for Settings › Projects previews & tests. */
  sshHosts?: {id: string; name: string; host: string; user?: string; port?: number; defaultPath?: string; connected?: boolean}[];
  /** SSH Projects: a host that can't be reached, in ssh's words (`unreachable`, `auth`), or one whose folders are slow. */
  sshHost?: 'unreachable' | 'auth' | 'slow';
  /** SSH Projects: the keys in Aux a CLI on a saved host could use (daemon ssh/host-agents.ts), each off until turned on. */
  sshHostKeys?: {provider: string; name: string; product: string}[];
  /** Tailscale Serve status override for Settings › Developers previews & tests. */
  tailscale?: {installed: boolean; running?: boolean; dnsName?: string; httpsCap?: boolean; serveActive?: boolean; serveUrl?: string};
  /** Route failover status override for Settings › Developers previews & tests. */
  routeFailover?: {alwaysOn?: boolean; preferredRoute?: 'auto' | 'lan' | 'tailscale' | 'relay'; learnedRoute?: 'lan' | 'tailscale' | 'relay'; probed?: boolean};
  /** Speech / Voice status override for Settings › Voice previews & tests. */
  speech?: Partial<SpeechStatus>;
  /** Custom speech endpoint connection test error for Settings › Voice previews & tests. */
  speechTestError?: string;
};

const THEME_KEYS = ['version', 'scheme', 'tint', 'tintStrength', 'colors', 'modes', 'accent', 'background', 'material', 'grain', 'effect', 'aura'];

/** 3a's Aura themes as getProfileTheme answers them: each one's tokens, and the ground, halo and core it paints in each mode. */
const AURA_THEMES = ([
  ['Graphite', '#5B6270', ['#ECEDF0', '#C5C9D1', '#9AA1AD', '#4B5160'], ['#16181C', '#3E434C', '#7C8492', '#AEB6C4']],
  ['Orchid', '#FF2D8A', ['#F4E1F0', '#EC9ACB', '#F2509F', '#A8215F'], ['#1C0A17', '#8E2A6C', '#E0287C', '#FF7DB8']],
  ['Tide', '#1F62FF', ['#E1EDFB', '#8CCBF5', '#4C86FF', '#1F55D6'], ['#070E24', '#1C7DC0', '#2A5EF0', '#6FB2FF']],
  ['Fern', '#16C23C', ['#E3F3DA', '#A7E089', '#4FCB62', '#1F7A33'], ['#06170B', '#3F8F30', '#169E35', '#7FE08F']],
  ['Ember', '#FF4A1C', ['#FCE6DC', '#F6A0B8', '#FF7A4A', '#B4401A'], ['#1D0A06', '#A83A62', '#E04018', '#FF9A6E']],
  ['Iris', '#5B2DFF', ['#E9E2FC', '#C29BFA', '#8A66FF', '#5B3BC4'], ['#0E0826', '#6E40C8', '#5B2DFF', '#B9A2FF']],
  ['Amber', '#FF9200', ['#FBF0D6', '#F7CF6E', '#FFAA2E', '#8F5A00'], ['#1A1004', '#A8781E', '#D97A00', '#FFC260']],
  ['Glacier', '#6CC4FF', ['#E5F2F9', '#BFE3F5', '#8CCDF4', '#1B6E9E'], ['#081621', '#3E7FA6', '#4BA6DE', '#9AD8FF']],
] as const).map(([name, swatch, light, dark]) => {
  const shades: Shades = {light: light.slice(0, 3), dark: dark.slice(0, 3)};
  const tokens: Tokens = {version: 1, tint: swatch, tintStrength: 1, modes: {for: swatch, light: {colors: shades.light, accent: light[3]}, dark: {colors: shades.dark, accent: dark[3]}}};
  return {name, color: swatch, tokens, shades};
});
/** The default theme's light: Aux's own graphite. */
const DEFAULT_SHADES: Shades = {light: ['#F3F3F5', '#DCDDE2', '#B9BCC6'], dark: ['#141518', '#2C2F36', '#4F5462']};

const binding = (commandId: number, title: string, group: string, keys: string, more: Partial<Binding> = {}): Binding => ({
  commandId, title, group, shortcut: keys.replace('Command+', '⌘').replace('Shift+', '⇧').replace('Ctrl+', '⌃').replace('Alt+', '⌥'), defaultShortcut: keys.replace('Command+', '⌘').replace('Shift+', '⇧'), serializedShortcut: keys, defaultSerializedShortcut: keys, isCustomized: false, alwaysForAux: false, ...more,
});

const SHORTCUTS: Binding[] = [
  binding(34014, 'New tab', 'Tabs and windows', 'Command+T'),
  binding(34015, 'Close tab', 'Tabs and windows', 'Command+W'),
  binding(34028, 'Reopen closed tab', 'Tabs and windows', 'Command+Shift+Y', {isCustomized: true, defaultSerializedShortcut: 'Command+Shift+T'}),
  binding(33002, 'Reload', 'Browsing', 'Command+R'),
  binding(33000, 'Back', 'Browsing', 'Command+BracketLeft', {shortcut: '⌘['}),
  binding(34136, 'Take screenshot', 'Page', '', {shortcut: ''}),
  binding(34166, 'Smart copy', 'Page', 'Command+Shift+C'),
  binding(34132, 'Split (older)', 'Split view', 'Command+D'),
  binding(34123, 'Next Space', 'Spaces', 'Ctrl+Tab', {shortcut: '⌃⇥'}),
  binding(34068, 'Ask Aux', 'Agent', 'Ctrl+Command+E', {alwaysForAux: true}),
  binding(34069, 'Mini popup', 'Agent', 'Alt+Space', {shortcut: '⌥Space', alwaysForAux: undefined}),
  binding(40004, 'Developer tools', 'Developer', 'Alt+Command+I', {shortcut: '⌥⌘I'}),
  binding(99001, 'A command from a newer browser', 'Something new', 'Command+J'),
];

/** The signed-out phone's sign-in request, as the service names it. */
const SEALED_REQUEST = '22222222-2222-4222-8222-222222222222';

/** The stand-in's event stream: a test sends an event as the daemon would (`settings:changed` after another page's write). */
type Events = {subscribe: NonNullable<Env['subscribe']>; emit(name: string, data: Record<string, unknown>): void};
function events(): Events {
  const listeners = new Set<{patterns: readonly string[]; listener: (event: {name: string; data: Record<string, unknown>}) => void}>();
  return {
    subscribe: (patterns, listener) => {
      const entry = {patterns, listener};
      listeners.add(entry);
      return () => void listeners.delete(entry);
    },
    emit: (name, data) => [...listeners].filter(entry => entry.patterns.includes(name)).forEach(entry => entry.listener({name, data})),
  };
}

export function standInEnv(options: StandInOptions = {}): Env & {calls: unknown[][]; emit: Events['emit']} {
  const calls: unknown[][] = [];
  const wait = () => options.writeGate ?? (options.writeMs ? new Promise<void>(resolve => setTimeout(resolve, options.writeMs)) : Promise.resolve());
  const failIf = (name: string) => {
    if (options.failing && name in options.failing) throw new Error(options.failing[name]);
  };
  const state: Record<string, unknown> = {
    DefaultBrowserState: {isDefault: options.isDefaultBrowser ?? false, canSet: true, policyDisabled: false},
    AutomaticUpdates: {available: options.hasUpdater !== false, enabled: true}, ConfirmToQuitEnabled: true, MenuBarItemShown: true, CrashReports: true, AutoPipEnabled: true, LiveCaptionEnabled: false, DarkPages: 1, WindowStyle: 'standard', DefaultZoom: 1, AlwaysShowFullUrl: false, TabStyle: 'vertical',
    WindowBackgroundVibrancyEnabled: 'frosted', WindowBackgroundBlur: {value: 12, max: 40}, FrostedSidebarOpacity: 60, AppIcon: 0, HorizontalTabShrinkEnabled: true, VerticalTabInsertionPosition: 'top', VerticalTabsBookmarksSectionEnabled: true, VerticalTabsSpacesAtBottom: false, TabSwitcherSortByRecentlyUsed: true, AppPreviewsEnabled: true,
    LanguageSettings: {preferredLanguages: ['en-US', 'pt-PT', 'de'], spellCheckEnabled: true, spellCheckSupported: true},
    DeveloperSettings: {success: true, developerMode: false, canChange: true, managed: false},
    BrowserColorScheme: 'system',
    FramePresentation: {success: true, sidebarNavigation: true, minimal: false, peekLinks: false, peekShiftClick: true, peekOtherSites: true, pullToRefresh: true, littleAuxLinks: false, addressPosition: 'top'},
    ...Object.fromEntries(EXPERIMENTS.map(experiment => [EXPERIMENT_CALLS[experiment].get.slice(3), !options.experimentsOff?.includes(experiment)])),
  };
  let engines = {searchEngines: [{id: 'g', name: 'Google'}, {id: 'd', name: 'DuckDuckGo'}, {id: 'k', name: 'Kagi'}], defaultEngineId: 'd'};
  let shortcuts = SHORTCUTS;
  // The calendars web app previews read: the browser shows Settings their hosts and names only.
  let calendars = [{id: 'c1', host: 'calendar.google.com', name: 'Work'}];
  // macOS Calendar's, once Aux may read them: asking allows, as the person would.
  let macAccess: string = options.macCalendarAccess ?? 'granted';
  let macCalendars = [
    {id: 'm1', title: 'Work', account: 'Exchange', color: '#1d7afc', on: true},
    {id: 'm2', title: 'Family', account: 'iCloud', color: '#34c759', on: true},
    {id: 'm3', title: 'US Holidays', account: 'Subscribed', color: '#af52de', on: false},
  ];
  const macState = () => ({access: macAccess, calendars: macAccess === 'granted' ? macCalendars : []});
  let profileRevision = 1;
  // Settings › Mini popup's clipboard history and script folders, as the daemon's `mini` namespace keeps them.
  let miniClipboard = {enabled: true, retentionDays: 30, ignoredApps: ['com.agilebits.onepassword7', 'com.apple.keychainaccess']};
  let miniClipCount = 42;
  let miniScriptFolders = ['/Users/robin/Library/Application Support/Aux/Script Commands'];
  let routing = {
    ok: true,
    configuration: {revision: 3, rules: [{id: 'rule1', enabled: true, host: 'figma.com', path: '', subdomains: true, priority: 10, profileId: 'work', spaceId: 'design'}, {id: 'rule2', enabled: false, host: 'github.com', path: '/acme', subdomains: false, priority: 0, profileId: 'personal', spaceId: ''}]},
    profiles: [{id: 'personal', name: 'Personal', spaces: [{id: 'home', name: 'Home'}]}, {id: 'work', name: 'Work', spaces: [{id: 'design', name: 'Design'}, {id: 'eng', name: 'Engineering'}]}],
  };
  let organization = {success: true, ownerGeneration: 1, revision: 5, cleanup: {enabled: false, inactivityHours: 720, spaceIds: null as string[] | null}, spaces: [{id: 'home', name: 'Home', order: 0}, {id: 'design', name: 'Design', order: 1}]};
  let spacesList: ListedSpace[] = (options.spaces ?? [
    {spaceId: '00000000-0000-4000-8000-000000000001', groupKey: 'default', name: 'Home', icon: '', isolated: false, sync: true, complete: true, pins: 2, tabs: 5, bookmarks: 0},
    {spaceId: '00000000-0000-4000-8000-000000000002', groupKey: '00000000-0000-4000-8000-000000000090', name: 'Work', icon: '', isolated: true, sync: true, complete: false, pins: 0, tabs: 0, bookmarks: 0},
  ]).map(space => ({...space}));
  let theme: {revision: number; tokens: Tokens; presets: {id: string; name: string; tokens: Tokens}[]} = {revision: 1, tokens: options.themeTokens ?? {version: 1, scheme: 'system'}, presets: [{id: 'p1', name: 'Harbour', tokens: {version: 1, tint: '#2E6F95', tintStrength: 0.6, colors: ['#2E6F95', '#45A6C9', '#7FE0E8']}}]};
  const nativeScheme = () => ({system: 0, light: 1, dark: 2})[state.BrowserColorScheme as 'system' | 'light' | 'dark'] ?? 0;
  const themeState = () => ({success: true, ...theme, highContrast: false, reducedTransparency: false, nativeScheme: nativeScheme()});
  const stale = (input: unknown) => (input as {revision?: unknown} | undefined)?.revision !== theme.revision;
  const STALE = {success: false, error: 'Theme changed or another window is previewing. Reopen the editor.'};
  const refused = (tokens: Tokens) => Object.keys(tokens).find(key => !THEME_KEYS.includes(key));
  const written = (input: unknown, change: () => object) => {
    if (stale(input)) return STALE;
    const unknown = refused((input as {tokens?: Tokens}).tokens ?? {});
    if (unknown) return {success: false, error: `Unknown theme token: ${unknown}`};
    theme = {...theme, ...change(), revision: theme.revision + 1};
    return themeState();
  };
  const chosenColors = (preset: number): Tokens => {
    const kept = Object.fromEntries(Object.entries(theme.tokens).filter(([key]) => !['tint', 'tintStrength', 'colors', 'modes', 'accent'].includes(key)));
    return {...kept, ...(preset >= 0 ? AURA_THEMES[preset]!.tokens : {}), version: 1};
  };
  // The window's Space has its own theme until the page gives it up (`resetTheme` with `scope: 'space'`).
  let spaceHasTheme = options.spaceHasTheme ?? false;
  const profileTheme = () => {
    const {tint, modes} = theme.tokens;
    const selected = !tint ? -1 : AURA_THEMES.findIndex(preset => preset.tokens.tint === tint && JSON.stringify(preset.tokens.modes) === JSON.stringify(modes));
    return {success: true, scheme: theme.tokens.scheme ?? 'system', selected: !tint ? -1 : selected < 0 ? -2 : selected, presets: AURA_THEMES, defaultName: 'Default', defaultColor: '#4B5160', defaultShades: DEFAULT_SHADES, spaceHasTheme};
  };
  const webKit: SiteEngineState = {success: true, enabled: false, enabling: false, spaceId: 'home', spaceName: 'Home', streaming: false, rules: []};
  const setters: Record<string, (...parameters: unknown[]) => unknown> = {
    commitCommand: input => {
      const command = input as EngineCommand & {kind: string};
      if (command.kind !== 'site-engine') throw new Error('Unexpected settings command');
      if ('spaceId' in command && command.spaceId !== webKit.spaceId) return {success: false};
      if (command.operation === 'enable' || command.operation === 'disable') webKit.enabled = command.operation === 'enable';
      if (command.operation === 'set-streaming') {
        webKit.streaming = command.enabled;
        webKit.enabled ||= command.enabled;
      }
      if (command.operation === 'set-rule' || command.operation === 'remove-rule') {
        const site = siteAddress(command.url)?.site;
        if (!site) return {success: false};
        webKit.rules = webKit.rules.filter(rule => rule.site !== site);
        if (command.operation === 'set-rule') {
          webKit.rules.push({site, engine: command.engine});
          webKit.enabled ||= command.engine === 'webkit';
        }
      }
      return {...webKit};
    },
    setAsDefaultBrowser: () => (state.DefaultBrowserState = {isDefault: true, canSet: true, policyDisabled: false}),
    setDefaultSearchEngine: id => (engines = {...engines, defaultEngineId: id as string}),
    setProfileTheme: input => ((theme = {...theme, revision: theme.revision + 1, tokens: chosenColors((input as {preset: number}).preset)}), profileTheme()),
    openThemePicker: () => undefined,
    setPreferredLanguages: codes => (state.LanguageSettings = {...(state.LanguageSettings as object), preferredLanguages: codes}),
    setSpellCheckEnabled: isOn => (state.LanguageSettings = {...(state.LanguageSettings as object), spellCheckEnabled: isOn}),
    setDeveloperMode: input => (state.DeveloperSettings = {success: true, developerMode: (input as {enabled: boolean}).enabled, canChange: true, managed: false}),
    setFramePresentation: change => ((state.FramePresentation = {...(state.FramePresentation as object), ...(change as object)}), {success: true}),
    setRoutingRules: input => (routing = {...routing, configuration: {...(input as {configuration: typeof routing.configuration}).configuration, revision: Number(routing.configuration.revision) + 1}}),
    testRoutingUrl: input => ((input as {url: string}).url.includes('figma') ? {ok: true, handled: true, profileId: 'work', spaceId: 'design', ruleId: 'rule1'} : {ok: true, handled: false}),
    setOrganizationCleanupPolicy: input => ((organization = {...organization, revision: organization.revision + 1, cleanup: {enabled: (input as Cleanup).enabled, inactivityHours: (input as Cleanup).inactivityHours, spaceIds: (input as Cleanup).spaceIds ?? null}}), {success: true}),
    previewTheme: input => (stale(input) ? STALE : refused((input as {tokens: Tokens}).tokens) ? {success: false, error: 'Unknown theme token'} : {...themeState(), revision: ++theme.revision, effectiveTokens: (input as {tokens: Tokens}).tokens}),
    applyTheme: input => written(input, () => ({tokens: (input as {tokens: Tokens}).tokens})),
    resetTheme: input => ((input as {scope?: string}).scope === 'space' ? ((spaceHasTheme = false), themeState()) : written(input, () => ({tokens: {version: 1}}))),
    saveThemePreset: input =>
      written(input, () => {
        const req = input as {id?: string; index?: number; name: string; tokens: Tokens};
        if (req.id && theme.presets.some(p => p.id === req.id)) {
          return {presets: theme.presets.map(p => (p.id === req.id ? {...p, name: req.name, tokens: req.tokens} : p))};
        }
        if (req.id && typeof req.index === 'number') {
          const next = [...theme.presets];
          next.splice(Math.max(0, Math.min(req.index, next.length)), 0, {id: req.id, name: req.name, tokens: req.tokens});
          return {presets: next};
        }
        return {presets: [...theme.presets, {id: `p${theme.presets.length + 1}`, name: req.name, tokens: req.tokens}]};
      }),
    deleteThemePreset: input => written(input, () => ({presets: theme.presets.filter(preset => preset.id !== (input as {id: string}).id)})),
    exportThemePreset: input => ({success: true, preset: {format: 'aux-theme', version: 1, tokens: (input as {tokens: Tokens}).tokens}}),
    cancelTheme: () => themeState(),
    importShortcutProfile: input => ((shortcuts = shortcuts.map(each => ((input as {mappings: Record<string, string>}).mappings[each.commandId] !== undefined ? {...each, serializedShortcut: (input as {mappings: Record<string, string>}).mappings[each.commandId]!, shortcut: (input as {mappings: Record<string, string>}).mappings[each.commandId]!, isCustomized: true} : each))), {success: true, ownerGeneration: 1, revision: ++profileRevision, bindings: shortcuts}),
    resetShortcutProfile: () => ((shortcuts = shortcuts.map(each => ({...each, serializedShortcut: each.defaultSerializedShortcut, shortcut: each.defaultShortcut, isCustomized: false}))), {success: true, ownerGeneration: 1, revision: ++profileRevision, bindings: shortcuts}),
    setWindowBackgroundBlur: value => (state.WindowBackgroundBlur = {value, max: 40}),
    setKeyboardShortcut: (commandId, chord, replace) => {
      const other = shortcuts.find(each => each.commandId !== commandId && each.serializedShortcut === chord);
      if (other && !replace) throw new Error(`Command ${other.commandId} already uses this shortcut`);
      shortcuts = shortcuts.map(each => (each.commandId === commandId ? {...each, serializedShortcut: chord as string, shortcut: chord as string, isCustomized: true} : each === other ? {...each, serializedShortcut: '', shortcut: ''} : each));
    },
    resetKeyboardShortcut: commandId => (shortcuts = shortcuts.map(each => (each.commandId === commandId ? {...each, serializedShortcut: each.defaultSerializedShortcut, shortcut: each.defaultShortcut, isCustomized: false} : each))),
    setShortcutAlwaysForAux: (commandId, isOn) => (shortcuts = shortcuts.map(each => (each.commandId === commandId ? {...each, alwaysForAux: isOn as boolean} : each))),
    setShortcutHandlingSuspended: () => undefined,
    checkForUpdates: () => ({status: 'updated'}),
    setAutomaticUpdates: enabled => (state.AutomaticUpdates = {available: true, enabled}),
    openExtensionManager: () => undefined,
    openSetupWindow: () => undefined,
    addAppPreviewCalendar: address => {
      const url = new URL(String(address).replace(/^webcals?:/i, 'https:'));
      const id = `c${calendars.length + 1}`;
      calendars = [...calendars, {id, host: url.hostname, name: ''}];
      return id;
    },
    removeAppPreviewCalendar: id => void (calendars = calendars.filter(calendar => calendar.id !== id)),
    requestAppPreviewCalendarAccess: () => ((macAccess = macAccess === 'notDetermined' ? 'granted' : macAccess), macState()),
    setAppPreviewMacCalendarOn: (id, on) => void (macCalendars = macCalendars.map(calendar => (calendar.id === id ? {...calendar, on: on as boolean} : calendar))),
    openAppPreviewCalendarPrivacy: () => undefined,
    moveSpaceSignIns: request => {
      const {spaceId, targetGroupKey} = request as MoveSpaceSignInsRequest;
      if (options.moveSpaceSignInsResult) return options.moveSpaceSignInsResult;
      const nextGroupKey = targetGroupKey ?? `00000000-0000-4000-8000-${String(spacesList.length + 91).padStart(12, '0')}`;
      const newSpaceId = `${spaceId}-moved`;
      spacesList = spacesList.map(space => (space.spaceId === spaceId ? {...space, spaceId: newSpaceId, groupKey: nextGroupKey, isolated: nextGroupKey !== 'default'} : space));
      return {moved: true, newSpaceId};
    },
  };
  const getters: Record<string, () => unknown> = {
    getSearchEngines: () => engines,
    getAppPreviewCalendars: () => calendars,
    getAppPreviewMacCalendars: () => macState(),
    getRoutingState: () => routing,
    getOrganizationSettings: () => organization,
    getThemeState: () => themeState(),
    getShortcutProfile: () => ({success: true, ownerGeneration: 1, revision: profileRevision, bindings: shortcuts}),
    exportShortcutProfile: () => ({success: true, ownerGeneration: 1, revision: profileRevision, configuration: {format: 'aux-shortcuts', version: 1, platform: 'mac', mappings: Object.fromEntries(shortcuts.filter(each => each.commandId !== 34069).map(each => [String(each.commandId), each.serializedShortcut]))}}),
    getKeyboardShortcuts: () => shortcuts,
    getProfileTheme: () => profileTheme(),
    // The Space the window showing Settings is in: Work, second in the lists, so a choice that starts from it is told apart.
    getOrganizationSnapshot: () => ({success: true, accountId: 4, windowId: 1, spaceId: '00000000-0000-4000-8000-000000000002', tabs: [], folders: []}),
    getBrowserVersion: () => '1.0.0',
    getSupportedLanguages: () => ({languages: [{code: 'en-US', displayName: 'English (United States)'}, {code: 'pt-PT', displayName: 'Portuguese (Portugal)'}, {code: 'de', displayName: 'German'}, {code: 'ja', displayName: 'Japanese'}, {code: 'fr', displayName: 'French'}]}),
  };
  const names = [...Object.keys(setters), ...Object.keys(getters), ...Object.keys(state).flatMap(key => [`get${key}`, `set${key}`])];
  const missing = options.missingPrefs === 'all' ? names : (options.missingPrefs ?? []);
  const prefs: Api = Object.fromEntries(
    [...new Set(names)]
      .filter(name => !missing.includes(name))
      .map(name => [
        name,
        async (...parameters: unknown[]) => {
          const isWrite = !name.startsWith('get');
          if (isWrite) {
            calls.push([name, ...parameters]);
            await wait();
          }
          failIf(name);
          if (name in setters) return setters[name]!(...parameters);
          if (name in getters) return getters[name]!();
          const key = name.slice(3);
          return name.startsWith('get') ? state[key] : void (state[key] = parameters[0]);
        },
      ]),
  );

  // The pages installed as apps: listing them is a read; opening and uninstalling are the person's, and an uninstall
  // tells the page its list changed, as the browser's onWebAppsChanged does.
  if (!missing.includes('listWebApps')) {
    let apps: WebApp[] = options.webApps ?? [
      {id: 'app-notes', name: 'Notes', url: 'https://notes.example/app', canUninstall: true, icon: ''},
      {id: 'app-board', name: 'Board', url: 'https://www.board.example/', canUninstall: true, icon: ''},
    ];
    const heard = new Set<() => void>();
    const acted = (name: string) => async (request: {id: string}) => {
      calls.push([name, request]);
      await wait();
      failIf(name);
      if (name !== 'uninstallWebApp') return undefined;
      apps = apps.filter(app => app.id !== request.id);
      heard.forEach(listener => listener());
      return {uninstalled: true};
    };
    Object.assign(prefs, {
      listWebApps: async () => (failIf('listWebApps'), {apps}),
      openWebApp: acted('openWebApp'),
      uninstallWebApp: acted('uninstallWebApp'),
      onWebAppsChanged: {addListener: (listener: () => void) => heard.add(listener), removeListener: (listener: () => void) => heard.delete(listener)},
    });
  }

  let cookiesAllowed = true;
  let blocker: AdblockState = {available: true, stateLoaded: true, enabled: true, compiling: false, activeUpdateJobIds: [], overLimitCount: 0, ...options.adblockState};
  const firstAs = (statuses: (string | undefined)[]): Subscription[] => FIRST_LISTS.map((list, index) => ({id: `l${index + 1}`, url: list.url, name: list.title, enabled: true, status: statuses[index] ?? statuses.at(-1)!, ...(statuses[index] === 'idle' ? {lastSuccessfulCheckMs: Date.now()} : {})}));
  let lists: Subscription[] =
    options.filterLists === 'none' ? []
    : options.filterLists === 'downloading' ? firstAs(['idle', 'idle', 'downloading', 'queued'])
    : options.filterLists === 'failed' ? firstAs(['error'])
    : [
        {id: 'l1', url: FIRST_LISTS[0]!.url, name: 'EasyList', enabled: true, lastSuccessfulCheckMs: Date.now() - 7_200_000},
        {id: 'l2', url: FIRST_LISTS[3]!.url, name: 'EasyPrivacy', enabled: false, lastSuccessfulCheckMs: Date.now() - 90_000_000},
      ];
  let customRules = options.filterLists ? '' : '! Title: My rules\n||ads.example^\n##.sponsored';
  let paused = ['news.example'];
  const blockerCall = (name: string, run: (...parameters: never[]) => unknown) => async (...parameters: never[]) => {
    if (!name.startsWith('get')) {
      calls.push([`adblock.${name}`, ...parameters]);
      await wait();
    }
    failIf(`adblock.${name}`);
    return run(...parameters);
  };
  const adblock: Api = Object.fromEntries(
    Object.entries({
      getState: () => blocker,
      getSubscriptions: () => lists,
      getCustomRules: () => ({rules: customRules}),
      getPausedSites: () => paused,
      setEnabled: (isOn: boolean) => void (blocker = {...blocker, enabled: isOn}),
      // As the browser: one of each address, and an update job for the new list (here over at once).
      addSubscription: (list: {url: string; name: string}) => {
        if (lists.some(each => each.url === list.url)) throw new Error('Subscription already exists');
        const subscription = {id: `l${lists.length + 1}`, enabled: true, status: 'idle', lastSuccessfulCheckMs: Date.now(), ...list};
        lists = [...lists, subscription];
        return {subscription, updateJobId: 'job1'};
      },
      removeSubscription: (id: string) => void (lists = lists.filter(list => list.id !== id)),
      setSubscriptionEnabled: (id: string, enabled: boolean) => void (lists = lists.map(list => (list.id === id ? {...list, enabled} : list))),
      saveCustomRules: ({rules}: {rules: string}) => void (customRules = rules),
      startSubscriptionUpdate: (which?: {ids?: string[]}) => {
        lists = lists.map(list => (which?.ids && !which.ids.includes(list.id) ? list : {...list, status: 'idle', lastSuccessfulCheckMs: Date.now()}));
        return {jobId: 'job1'};
      },
      getSubscriptionUpdateProgress: () => ({status: 'succeeded'}),
      clearEngineCache: () => undefined,
      resumeSite: (host: string) => void (paused = paused.filter(site => site !== host)),
    }).map(([name, run]) => [name, blockerCall(name, run as (...parameters: never[]) => unknown)]),
  );
  // `/aux` in each agent tool, in each of the row's states.
  let continueTools: ContinueTool[] = [
    {id: 'claude-code', name: 'Claude Code', found: true, state: 'installed', paths: ['~/.claude/commands/aux.md', '~/.claude/settings.json']},
    {id: 'codex', name: 'Codex', found: true, state: 'outdated', paths: ['~/.codex/skills/aux/SKILL.md']},
    {id: 'opencode', name: 'OpenCode', found: true, state: 'missing', paths: ['~/.config/opencode/commands/aux.md']},
    {id: 'grok', name: 'Grok', found: false, state: 'missing', paths: ['~/.grok/skills/aux/SKILL.md']},
    {id: 'cursor', name: 'Cursor', found: true, state: 'missing', paths: ['~/.cursor/commands/aux.md', '~/.cursor/hooks.json'], error: '~/.cursor/hooks.json isn’t valid JSON. Aux left it unchanged'},
    {id: 'droid', name: 'Droid', found: true, state: 'installed', paths: ['~/.factory/commands/aux.sh']},
  ];
  let cliState: Cli = {installed: true, updateAvailable: true, currentVersion: '1.2.0', latestVersion: '1.3.0', platform: 'darwin-arm64', commandPath: '/Applications/Aux.app/Contents/Resources/aux', ...options.cli};
  // ---- Enable Aux MCP server
  const tool = (id: string, label: string, where: string, installed = true): McpAgent => ({id, label, installed, registered: false, where});
  let mcpAgents: McpAgent[] = options.auxMcp ?? [tool('claude-code', 'Claude Code', '~/.claude.json'), tool('codex', 'Codex', '~/.codex/config.toml'), tool('cursor', 'Cursor', '~/.cursor/mcp.json'),
    tool('opencode', 'OpenCode', '~/.config/opencode/opencode.json'), tool('gemini', 'Gemini CLI', '~/.gemini/settings.json', false)];
  // ----
  // Signed out (or paused) there is no relay link: the switch starts off, and on it pairs with this Mac alone (`local`).
  const isSignedOut = options.isSignedIn === false || options.account === 'local' || options.account === 'paused';
  let remote: RemoteStatus = options.remote ?? (isSignedOut ? {status: 'disabled', deviceName: 'Alexs-Mac', direct: {available: true, enrolled: false, local: false, listening: false}}
    : {status: 'connected', deviceName: 'Alexs-Mac', direct: {available: true, enrolled: true, listening: true}});
  let pairedPhones: {id: string; name: string; pairedAt: string}[] = options.pairedPhones ?? [];
  let pairingPending: {deviceId?: string; name?: string; route: 'network' | 'relay' | 'account'; requestId?: string; signIn?: true; conflict?: true} | null = null;
  let sshHosts = (options.sshHosts ?? []).map(({connected: _c, ...host}) => ({...host, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z'}));
  const sentKeys = new Map<string, Set<string>>();
  let sshConnected = (options.sshHosts ?? []).filter(h => h.connected).map(h => h.id);
  let sshBindings: Record<string, {projectId: string; hostId: string; remotePath: string}> = {};
  // ── SSH Projects: a host's folders and ssh's own failures, for the Project dialog: begin ──
  const sshFolders: Record<string, {name: string; git: boolean}[]> = {
    '/': [{name: 'home', git: false}, {name: 'srv', git: false}],
    '/home': [{name: 'dev', git: false}],
    '/home/dev': [{name: 'code', git: false}, {name: 'datasets', git: false}, {name: 'notes', git: false}, {name: 'work', git: false}],
    '/home/dev/work': [{name: 'aux', git: true}], '/home/dev/work/aux': [],
    '/home/dev/code': [{name: 'aux-eval', git: true}, {name: 'scratch', git: false}, {name: 'trainer', git: true}, {name: 'vision-transformer-experiments-2026', git: true}],
    '/home/dev/code/trainer': [{name: 'configs', git: false}, {name: 'scripts', git: false}, {name: 'src', git: false}],
    '/home/dev/code/aux-eval': [], '/home/dev/code/scratch': [], '/home/dev/code/vision-transformer-experiments-2026': [], '/home/dev/datasets': [], '/home/dev/notes': [],
    '/srv': [], '/home/dev/code/trainer/configs': [], '/home/dev/code/trainer/scripts': [], '/home/dev/code/trainer/src': [],
  };
  const sshFailures = {
    unreachable: 'ssh: connect to host 100.64.0.42 port 22: Operation timed out',
    auth: 'dev@100.64.0.42: Permission denied (publickey,password).',
  };
  // ── SSH Projects: end ──
  let tailscaleState = {
    installed: options.tailscale?.installed ?? false,
    running: options.tailscale?.running ?? true,
    dnsName: options.tailscale?.dnsName ?? 'studio.tailnet.ts.net',
    httpsCap: options.tailscale?.httpsCap ?? true,
    serveActive: options.tailscale?.serveActive ?? false,
    serveUrl: options.tailscale?.serveUrl ?? (options.tailscale?.serveActive ? `https://${options.tailscale?.dnsName ?? 'studio.tailnet.ts.net'}:8443` : undefined),
  };
  let routeState = {
    activeRoute: (options.routeFailover?.probed ? 'lan' : 'none') as 'lan' | 'tailscale' | 'relay' | 'none',
    order: ['lan', 'tailscale', 'relay'] as ('lan' | 'tailscale' | 'relay')[],
    alwaysOn: options.routeFailover?.alwaysOn ?? false,
    preferredRoute: options.routeFailover?.preferredRoute ?? 'auto' as 'auto' | 'lan' | 'tailscale' | 'relay',
    ...(options.routeFailover?.learnedRoute ? {learnedRoute: options.routeFailover.learnedRoute} : {}),
    routes: [
      {route: 'lan' as const, available: true, reachable: !!options.routeFailover?.probed, ...(options.routeFailover?.probed ? {latencyMs: 2, lastCheckedAt: '2026-12-08T12:00:00Z'} : {}), endpoint: '192.168.1.20:21530'},
      {route: 'tailscale' as const, available: tailscaleState.installed, reachable: !!options.routeFailover?.probed && tailscaleState.running, ...(options.routeFailover?.probed && tailscaleState.running ? {latencyMs: 14, lastCheckedAt: '2026-12-08T12:00:00Z'} : {}), endpoint: tailscaleState.serveUrl ?? '100.64.0.12:21530'},
      {route: 'relay' as const, available: true, reachable: !!options.routeFailover?.probed, ...(options.routeFailover?.probed ? {latencyMs: 39, lastCheckedAt: '2026-12-08T12:00:00Z'} : {}), endpoint: 'https://relay.withaux.com'},
    ],
    failoverCount: 0,
  };
  // The account's form, which signing out or deleting the account changes.
  let accountForm: 'local' | 'paused' | 'signed-in' = options.isSignedIn === false || options.account === 'local' ? 'local' : (options.account ?? 'signed-in');
  let popupEnabled = true;
  let popupKeys = 'Alt+Space';
  let slipstream = false, shortcut = 'Ctrl+Shift+S';
  const popup: Api = {
    getShortcut: async () => popupKeys,
    setShortcut: async (chord: string) => (calls.push(['popup.setShortcut', chord]), void (popupKeys = chord)),
    getEnabled: async () => popupEnabled,
    setEnabled: async (isOn: boolean) => (calls.push(['popup.setEnabled', isOn]), await wait(), failIf('popup.setEnabled'), void (popupEnabled = isOn)),
    getSlipstreamEnabled: async () => slipstream,
    setSlipstreamEnabled: async (isOn: boolean) => {
      calls.push(['popup.setSlipstreamEnabled', isOn]);
      failIf('popup.setSlipstreamEnabled');
      slipstream = isOn;
    },
    getSlipstreamShortcut: async () => shortcut,
    setSlipstreamShortcut: async (chord: string) => {
      calls.push(['popup.setSlipstreamShortcut', chord]);
      failIf('popup.setSlipstreamShortcut');
      shortcut = chord;
    },
  };

  const profileValues: Record<string, unknown> = {};
  const local: Record<string, string> = {};
  let record: Record<string, unknown> = {
    // A chat shortcut the person changed (Settings › Shortcuts › Coding): Commit on ⇧⌘↩.
    codingShortcuts: {commit: 'Command+Shift+Enter'},
    mcp: {
      servers: {
        granola: {enabled: true, transport: 'streamable-http', url: 'https://mcp.granola.example/mcp', auth: {type: 'auto'}},
        linear: {enabled: true, transport: 'streamable-http', url: 'https://mcp.linear.example/mcp', auth: {type: 'auto'}},
        files: {enabled: false, transport: 'stdio', command: 'npx', args: ['-y', '@example/files-mcp', '/Users/me/My Documents'], env: {TOKEN: ''}},
      },
      inventories: {granola: {tools: [{name: 'search_notes', description: 'Search meeting notes.'}, {name: 'get_note'}], refreshedAt: Date.now() - 3_600_000}},
    },
    experimental: {sync: true, onboarding: false, somethingNewer: 'kept', ...options.experimental},
    followUpBehavior: 'queue',
    agentTaskNotifications: {needsAttention: true, taskCompletions: true, routineCompletions: false},
    completionSound: {enabled: true},
    defaultPermissionMode: 'guard',
    routineDeviceId: 'mac-1',
    defaultModel: {provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: 'high', fastMode: false},
    compaction: {enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, thresholdPercent: 85, modelThresholdTokens: {'openai/gpt-6.1-sol': 200_000, 'gone/old-model': 50_000}},
    agentTabs: {closeAfterIdleMinutes: 15},
    permission: {sandbox: {enabled: true}, files: {readableRoots: ['/Users/someone/Documents'], writableRoots: [], outsideRead: 'ask', outsideWrite: 'ask'}, rules: {allow: [{type: 'tool', tool: 'read'}], ask: [{type: 'browser', action: 'download', url: 'https://example.com/*'}], deny: [], approved: [{type: 'tool', tool: 'browser_act', args: {risk: {$: 'eq', value: 'consequential'}, site: {$: 'eq', value: 'https://mail.example.com'}}}, {type: 'tool', tool: 'browser_act', args: {risk: {$: 'eq', value: 'credential'}, site: {$: 'eq', value: 'https://accounts.example.com'}}},
      // Exact commands kept for a Project.
      {type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: 'git push origin main'}, project: {$: 'eq', value: 'p1'}}},
      {type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: 'pnpm --filter @atlas/web exec playwright test tests/checkout/payment-flow.spec.ts --project=chromium --reporter=line --retries=2'}, project: {$: 'eq', value: 'p1'}}},
      {type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: 'swift build -c release'}, project: {$: 'eq', value: 'p1'}, outsideSandbox: {$: 'eq', value: true}}},
      {type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: 'npm ci && npm test'}, project: {$: 'eq', value: 'p2'}}}], default: 'ask'}},
    communication: {enabled: true, beforeSending: 'ask', apps: {gmail: true, imessage: true, slack: false, linkedin: true, x: true, discord: false, telegram: true, whatsapp: true}, watchReplies: {enabled: true, duration: '3d'}, matchTone: {enabled: true, customInstructions: 'Short, friendly.'}, identities: {agentMail: {enabled: false}}},
    memory: {enabled: true, episodicRetentionDays: 30, dreamingMinHours: 24, dreamingMinSessions: 5, nightly: true, nightlyHour: 3, model: 'auto'}, timezone: 'Europe/Lisbon',
    contextAwareness: {enabled: true, pausedUntil: null, rules: [{scope: 'app', behavior: 'do_not_observe', bundleId: 'com.example.Passwords'}, {scope: 'url', behavior: 'do_not_observe', urlDomain: 'bank.example'}], retentionDays: 14, captureTypedText: true, screenOcr: true, ...options.contextAwareness}};
  let projects = options.projects ?? [
    {id: 'p1', name: 'Atlas', color: 'oklch(62% 0.19 260)', lastActiveAt: '2026-11-10T09:00:00Z'},
    {id: 'p2', name: 'Harbour notes', lastActiveAt: '2026-10-02T09:00:00Z'},
    {id: 'p3', name: 'Old site', updatedAt: '2026-03-14T09:00:00Z', archivedAt: '2026-04-01T09:00:00Z'},
  ];
  let routines: Routine[] = [
    {id: 'r1', name: 'Morning brief', environment: 'device', status: 'active', revision: 4, appliedRevision: 4, parentSessionId: 'c1', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8;BYMINUTE=30'},
    {id: 'r2', name: 'Check the build', environment: 'device', status: 'paused', revision: 2, appliedRevision: 1, parentSessionId: 'c2', rrule: 'FREQ=MINUTELY;INTERVAL=30'},
    {id: 'r3', name: 'Old cloud digest', environment: 'cloud', status: 'active', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'},
    {id: 'r4', name: 'One-time reminder', environment: 'device', status: 'completed', revision: 1, appliedRevision: 1, rrule: 'DTSTART:20261101T090000Z\nRRULE:FREQ=DAILY;COUNT=1'},
    {id: 'r5', name: 'Memory upkeep', type: 'internal', environment: 'device', status: 'active'},
    {id: 'r6', name: 'Studio backup check', readOnly: true, environment: 'device', status: 'active', runsOn: {deviceName: 'Studio'}, rrule: 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=20;BYMINUTE=0'},
  ];
  let agentFiles: AgentFiles = options.agentFiles === 'none' ? NO_AGENT_FILES : STAND_IN_AGENT_FILES;
  let skills: Skill[] = [
    {path: 'user/weekly', name: 'Weekly review', description: 'Review the week’s numbers', group: 'user', creator: 'user', enabled: true, files: ['SKILL.md', 'scripts/pull.sh', 'notes.md']},
    {path: 'builtin/research', name: 'research', description: 'Deep research across sources', group: 'builtin', creator: 'builtin', enabled: true},
    {path: 'builtin/visualize', name: 'visualize', description: 'Charts and diagrams', group: 'builtin', creator: 'builtin', enabled: true},
    {path: 'builtin/aux', name: 'aux', description: 'How Aux itself works', group: 'builtin', creator: 'builtin', enabled: true},
    {path: 'builtin/bitwarden', name: 'bitwarden', description: 'Fill from Bitwarden', group: 'builtin', creator: 'builtin', enabled: false},
    {path: 'builtin/linkedin', name: 'linkedin', group: 'builtin', creator: 'builtin'},
  ];
  let grants = options.notificationSites ?? ['https://www.shop.example', 'https://mail.example'];
  let chats = Array.from({length: options.archivedChats ?? 23}, (_, at) => ({id: `c${at}`, title: `Archived chat ${at + 1}`, previewText: `**Summary** of chat ${at + 1}: the plan, the [links](https://example.com) and what was decided.`, updatedAt: new Date(Date.UTC(2026, 9, 28 - (at % 27))).toISOString(), status: 'idle', unread: false}));
  let memoryFiles: (Omit<MemoryFile, 'sizeBytes'> & {content: string; sizeBytes?: number})[] = options.memory === 'empty' ? [] : [
    {path: 'MEMORY.md', absolutePath: '/m/MEMORY.md', lastUpdatedAt: '2026-11-11T18:20:00Z', content: '# Memory\n\n<!-- index: v2 -->\n* [Jane](people/jane.md): a colleague\n* [Trip to Lisbon](projects/lisbon.md)\n\nThings worth keeping across chats.\n'},
    {path: 'user.md', absolutePath: '/m/user.md', lastUpdatedAt: '2026-11-10T09:00:00Z', content: '# About you\n\n- Prefers short answers\n- Works in Central time\n'},
    {path: 'people/jane.md', absolutePath: '/m/people/jane.md', lastUpdatedAt: '2026-11-12T03:00:00Z', content: '# Jane\n<!-- id: 7 -->\n- Works at Globex\n- Likes tea\n'},
    {path: 'projects/lisbon.md', absolutePath: '/m/projects/lisbon.md', lastUpdatedAt: '2026-11-02T12:00:00Z', content: '# Trip to Lisbon\n\nFlights are booked for March.\n'},
    {path: 'daily/2026-11-12.md', absolutePath: '/m/daily/2026-11-12.md', lastUpdatedAt: '2026-11-12T03:00:00Z', sizeBytes: 400 * 1024, content: '# 2026-11-12\n\nA long day.\n'},
  ];
  if (options.memory === 'daily') {
    memoryFiles = Array.from({length: 35}, (_, index) => {
      const day = new Date(Date.UTC(2026, 11, 13 - index)).toISOString().slice(0, 10);
      const path = `episodic/${day}.md`;
      const content = `# ${day}\n\n## 08:50 — Lisbon itinerary\n\nThe team will meet near the river at noon.\n\nReference: sessions.get("trip")\n\n## 09:20 — Design review\n\nBring the revised diagrams to the review on Friday.\n\n## 10:15 — Reading list\n\nSet aside the first two books for the weekend.`;
      return {path, absolutePath: '/m/' + path, lastUpdatedAt: day, content};
    });
  }
  let computerPlaybooks: CompiledPlaybook[] = options.memory === 'empty' ? [] : [
    {
      id: 'monthly-report',
      slug: 'run-the-monthly-report',
      name: 'Run the monthly report',
      description: 'Export the monthly revenue CSV and save it in Reports',
      kind: 'browser',
      space: 'home',
      target: 'https://reports.example',
      params: [{name: 'month', label: 'Month', type: 'string', kind: 'date', defaultValue: '2026-12', required: false}],
      steps: [
        {domain: 'browser', action: 'open', url: 'https://reports.example/billing', intent: 'Open https://reports.example/billing'},
        {domain: 'browser', action: 'click', target: {role: 'button', name: 'Accept cookies'}, optional: true, intent: 'Dismiss cookie banner'},
        {domain: 'browser', action: 'type', target: {role: 'textbox', name: 'Month'}, text: '{{month}}', intent: 'Type {{month}} into Month'},
        {domain: 'browser', action: 'click', target: {role: 'button', name: 'Download CSV'}, intent: 'Click Download CSV'},
      ],
      repairs: [
        {
          id: 'rep-1',
          repairedAt: Date.now() - 2 * 3_600_000,
          stepIndex: 2,
          reason: 'Cookie banner blocked export button; renamed Export to Download CSV',
          summary: 'Dismissed cookie modal and updated Download CSV button',
          insertedCount: 1,
        },
      ],
      stats: {runs: 14, lastRunAt: Date.now() - 3_600_000, lastDurationMs: 840, lastLlmCalls: 0, lastStatus: 'ok'},
    },
    {
      id: 'format-letter',
      slug: 'format-a-letter',
      name: 'Format a letter',
      description: 'Apply standard margins and heading style in TextEdit',
      kind: 'mac',
      space: 'home',
      target: 'com.apple.TextEdit',
      params: [],
      steps: [
        {domain: 'mac', op: 'open', bundleId: 'com.apple.TextEdit', intent: 'Open TextEdit'},
        {domain: 'mac', op: 'act', bundleId: 'com.apple.TextEdit', elementId: 'u42', role: 'AXMenuItem', name: 'Make Rich Text', intent: 'Switch to Rich Text'},
        {domain: 'mac', op: 'keys', bundleId: 'com.apple.TextEdit', intent: 'Apply heading formatting'},
      ],
      stats: {runs: 6, lastRunAt: Date.now() - 86_400_000, lastDurationMs: 420, lastLlmCalls: 0, lastStatus: 'ok'},
    },
  ];
  let teachStatus: TeachStatus = options.teachActive
    ? {
        active: true,
        sessionId: 'teach-preview',
        startedAt: Date.now() - 18_000,
        space: 'home',
        stepCount: 3,
        steps: [
          {domain: 'browser', action: 'open', url: 'https://reports.example', intent: 'Open reports.example'},
          {domain: 'browser', action: 'type', target: {role: 'searchbox', name: 'Filter'}, text: '2026-12', intent: 'Filter by 2026-12'},
          {domain: 'browser', action: 'click', target: {role: 'button', name: 'Download CSV'}, intent: 'Click Download CSV'},
        ],
      }
    : {active: false, stepCount: 0, steps: []};
  const routinePlaybookLinks = new Map<string, RoutinePlaybookLink>();
  const triggers = new Map<string, Record<string, unknown>>();
  let heartbeat: Record<string, unknown> = {filePath: '/Users/alex/.aux/HEARTBEAT.md', exists: true, content: '- [ ] The main build is green\n- [ ] No unread messages from the team channel', enabled: true, intervalMs: 1_800_000,
    activeHours: {start: '08:00', end: '18:00'}, channelDelivery: null, lastRunAt: Date.now() - 1_200_000, lastStatus: 'ok', lastSummary: 'All checks clear.'};
  let memoryHistory: HistoryEntry[] = options.memory === 'empty' ? [] : [
    {id: 'h3', type: 'dreaming', trigger: 'nightly', status: 'success', startedAt: '2026-11-12T03:00:00Z', elapsedMs: 83_400, model: {provider: 'aux', modelId: 'aux-small'}, usage: {input: 5200, output: 640, cacheRead: 12000, cacheWrite: 800, totalTokens: 18640, costUsd: 0.0123}, result: {summary: 'Jane moved to Globex. Removed 1 daily page older than 30 days.'}, changes: [{path: 'people/jane.md', beforeContent: '# Jane\n- Works at Initech\n- Likes tea\n', afterContent: '# Jane\n- Works at Globex\n- Likes tea\n'}, {path: 'daily/2026-10-01.md', status: 'deleted', beforeContent: '# 2026-10-01\n\nNothing much.\n', afterContent: null}], messages: [{role: 'user', content: 'Review what changed today.'}, {role: 'assistant', content: 'Jane now works at **Globex**; the old daily page is past thirty days.'}, {role: 'assistant', content: 'DONE'}]},
    {id: 'h2', type: 'extraction', trigger: 'session_completed', status: 'failed', sessionId: 'c7', sessionTitle: 'Planning the Lisbon trip', startedAt: '2026-11-12T01:10:00Z', elapsedMs: 900, result: {errorMessage: 'The model did not answer in time.'}, changes: []},
    {id: 'h1', type: 'extraction', trigger: 'session_completed', status: 'success', sessionId: 'c3', sessionTitle: 'A question about tea', startedAt: '2026-11-10T16:45:00Z', elapsedMs: 2_300, model: {provider: 'aux', modelId: 'aux-small'}, usage: {input: 900, output: 80, totalTokens: 980, costUsd: 0.0011}, result: {summary: 'Saved: Jane likes tea'}, changes: [{path: 'people/jane.md', addedLines: 1, removedLines: 0}]},
  ];
  let agent: Record<string, unknown> = {replyStyle: 'balanced', cookieBanners: 'reject', setupCompleted: true};
  let agentRules = '# Agent Rules\n\n<!-- Anything here is read before every conversation. -->\n\nShow prices in USD.\n';
  let gatewayModels = ['anthropic/claude-sonnet-5'];
  let localAgents: LocalAgent[] = [];
  let cliPool = options.cliPool;
  let customTools = options.customTools;
  let claudeLogins: {id: string; state: string; inUse: boolean; email?: string; plan?: string; signIn?: string}[] = [
    {id: 'default', state: 'ready', inUse: true, email: 's…@example.com', plan: 'max'},
    {id: 'login-1', state: 'signed-out', inUse: false, signIn: 'env \'CLAUDE_CONFIG_DIR=/Users/sam/Library/Application Support/dev.aux.agent-cli/claude-logins/login-1\' claude auth login'},
  ];
  let credentials: {id: string; name: string; method: string; type?: string; custom?: boolean; state?: string; driver?: string; verification?: string; estimated?: object[]; catalogError?: string}[] = options.providers ?? [
    {id: 'claude-code', name: 'Claude Code', method: 'oauth', type: 'subscription'},
    {id: 'openai', name: 'OpenAI', method: 'api_key', estimated: [{name: 'GPT-6 Luna', contextWindow: 128_000}]},
    {id: 'openrouter', name: 'OpenRouter', method: 'api_key'},
    {id: 'my-server', name: 'My server', method: 'models_json', custom: true, state: 'auth-expired'},
  ];
  const customProviders = new Map<string, {name?: string; api?: string; driver?: string; baseUrl?: string; models?: {id: string}[]}>([
    ['my-server', {name: 'My server', api: 'openai-completions', baseUrl: 'http://localhost:8000/v1', models: [{id: 'model-a'}]}],
  ]);
  let connections = options.channels === 'none' ? [] : [{id: 'ch1', displayName: 'Team bot', platform: 'slack', enabled: true, projectId: 'p1' as string | null, lastUsedAt: '2026-11-11T10:00:00Z' as string | null}];
  let policy = {dm: {access: 'pairing'}, group: {access: 'pairing', requireMention: true}, delivery: {whileRunning: 'follow_up', interruptCommands: ['/stop'], debounceMs: 800}};
  let pairing = [{id: 'pr1', connectionId: 'ch1', senderId: 'U024BE7LH', senderName: 'Jo Rivera', createdAt: '2026-11-12T14:00:00Z', expiresAt: '2099-01-01T00:00:00Z'}];
  let principals = [{senderId: 'U01ABCDEF', displayName: 'Sam Person', canApprovePairing: true, pairedAt: Date.UTC(2026, 10, 1)}, {senderId: 'U02GHIJKL', displayName: null, canApprovePairing: false, pairedAt: Date.UTC(2026, 10, 5)}];
  let profileName = 'Sam Person';
  // The photo the service holds: `auth.me` answers with it, as the daemon does, so an upload is still there on the next visit.
  let profileUrl = '';
  let signInRequests: {requestId: string; deviceName: string; createdAt: string; expiresAt: string; pairing?: true}[] = [
    ...Array.from({length: options.signInRequests ?? 0}, (_, at) => ({requestId: `r${at + 1}`, deviceName: at ? 'Studio' : 'Sam’s MacBook Air', createdAt: '2026-11-12T15:00:00Z', expiresAt: '2099-01-01T00:00:00Z'})),
    ...options.cliPairing ? [{requestId: 'cli', deviceName: 'Grok Bot', createdAt: '2026-11-12T15:00:00Z', expiresAt: '2099-01-01T00:00:00Z', pairing: true as const}] : []];
  let devices = [
    {id: 'd1', deviceName: 'Sam’s Mac mini', platform: 'macos', lastUsedAt: '2026-11-12T15:00:00Z', appVersion: '1.0.0', isCurrent: true},
    {id: 'd2', platform: 'cli', lastUsedAt: '2026-11-01T09:00:00Z', isCurrent: false},
  ];
  // Signed out (local mode), as the daemon answers: nothing shared, and what this Mac follows still listed.
  const isSignedIn = options.account !== 'local';
  let collections = {signedIn: isSignedIn,
    shared: !isSignedIn ? [] : [{id: 'AbCdEfGhIjKlMnOpQrStUv_-', url: 'https://share.withaux.com/c/AbCdEfGhIjKlMnOpQrStUv_-', kind: 'space', title: 'Lisbon trip', icon: '🏝️', itemCount: 14, updatedAt: '2026-12-03T09:00:00Z', live: true, sourceHere: true, held: null, keptBy: {name: 'Studio'}, followers: 3, opens: 1284, recentOpens: 41},
      {id: 'PlKoJiHuGyFtDrSeAwQ_1234', url: 'https://share.withaux.com/c/PlKoJiHuGyFtDrSeAwQ_1234', kind: 'folder', title: 'Recipes', icon: '', itemCount: 4980, updatedAt: '2026-12-01T09:00:00Z', live: true, sourceHere: true, held: 'A collection holds at most 5000 links and folders.', keptBy: null, followers: 1, opens: 1, recentOpens: 0},
      {id: 'ZyXwVuTsRqPoNmLkJiHgFeDc', url: 'https://share.withaux.com/c/ZyXwVuTsRqPoNmLkJiHgFeDc', kind: 'tabs', title: 'Reading for the quarterly planning review with the design and engineering teams', icon: '', itemCount: 3, updatedAt: '2026-11-30T09:00:00Z', live: false, sourceHere: null, held: null, keptBy: null, followers: 0, opens: 0, recentOpens: 0}],
    following: [{id: '00000000-0000-4000-9000-000000000001', collectionId: 'QwErTyUiOpAsDfGhJkLzXcVb', url: 'https://share.withaux.com/c/QwErTyUiOpAsDfGhJkLzXcVb', title: 'Design references', icon: '', kind: 'folder', target: {kind: 'folder', spaceName: 'Work'}, updatedAt: '2026-12-02T18:00:00Z', state: 'following'},
      {id: '00000000-0000-4000-9000-000000000002', collectionId: 'MnBvCxZlKjHgFdSaPoIuYtRe', url: 'https://share.withaux.com/c/MnBvCxZlKjHgFdSaPoIuYtRe', title: 'Conference talks', icon: '🎤', kind: 'space', target: {kind: 'space', spaceName: 'Conference talks'}, updatedAt: '2026-11-20T18:00:00Z', state: 'stopped'}]};
  // Settings › Live folders: a feed, a GitHub list, one that failed its last check and one that isn't in this Mac's sidebar.
  const home = '00000000-0000-4000-8000-000000000001', work = '00000000-0000-4000-8000-000000000002';
  const liveRow = (row: Partial<LiveFolderRow> & Pick<LiveFolderRow, 'id' | 'title' | 'source'>): LiveFolderRow =>
    ({entryId: `e-${row.id}`, spaceId: home, spaceName: 'Home', label: sourceLabel(row.source), state: 'ready', checkedAt: Date.now() - 3 * 60_000, items: 12, unread: 0, present: true, ...row});
  let liveFolders: LiveFolderList = options.liveFolders === 'empty' ? {folders: [], github: {via: 'none', tokenSaved: false}, spaces: [{spaceId: home, name: 'Home'}, {spaceId: work, name: 'Work'}]} : {
    folders: [liveRow({id: 'l1', title: 'The Verge', source: {kind: 'feed', url: 'https://www.theverge.com/rss/index.xml'}, unread: 4}),
      liveRow({id: 'l2', title: 'Review requests', source: {kind: 'github', filter: 'review-requested'}, spaceId: work, spaceName: 'Work', items: 3, unread: 1}),
      liveRow({id: 'l3', title: 'A blog whose name is long enough to be cut with an ellipsis in the list of live folders', source: {kind: 'feed', url: 'https://blog.example/'}, state: 'error', message: 'The site answered 404 Not Found.'}),
      liveRow({id: 'l4', title: 'Bugs in aux', source: {kind: 'github', filter: 'search', search: 'is:issue label:bug', repo: 'octocat/Aux'}, spaceId: '', spaceName: '', state: 'waiting', present: false, checkedAt: undefined, items: 0})],
    github: {via: 'cli', login: 'octocat', tokenSaved: false},
    spaces: [{spaceId: home, name: 'Home'}, {spaceId: work, name: 'Work'}]};
  let neuralFilterState = {
    enabled: true,
    sensitivity: 'balanced' as 'relaxed' | 'balanced' | 'strict',
    rules: [
      {id: 'nf-1', text: 'Mute spoilers for Dune', label: 'spoilers for Dune', scope: 'global' as const, enabled: true, hasEmbedding: true},
      {id: 'nf-2', text: 'Hide LinkedIn engagement bait', label: 'LinkedIn engagement bait', scope: 'space' as const, spaceId: work, enabled: true, hasEmbedding: true},
    ] as Array<{id: string; text: string; label: string; scope: 'global' | 'space'; spaceId?: string; enabled: boolean; hasEmbedding: boolean}>,
    engineAvailable: true,
  };
  let speechState: SpeechStatus = {
    ttsEngines: ['macos-say'],
    defaultVoice: 'Samantha',
    voices: [
      {id: 'af_heart', name: 'Heart', locale: 'en-US', engine: 'kokoro', quality: 'neural'},
      {id: 'af_bella', name: 'Bella', locale: 'en-US', engine: 'kokoro', quality: 'neural'},
      {id: 'bf_emma', name: 'Emma', locale: 'en-GB', engine: 'kokoro', quality: 'neural'},
      {id: 'jf_alpha', name: 'Alpha', locale: 'ja-JP', engine: 'kokoro', quality: 'neural'},
      {id: 'Samantha', name: 'Samantha', locale: 'en-US', engine: 'macos-say', quality: 'enhanced'},
      {id: 'Daniel', name: 'Daniel', locale: 'en-GB', engine: 'macos-say', quality: 'enhanced'},
    ],
    sttEngines: ['macos-native'],
    detectedCliStt: null,
    hasLocalWhisper: false,
    hasLocalTts: false,
    hasLocalStt: false,
    runtime: {installed: false, version: '2.0.4', sizeBytes: 32_212_661, license: 'Apache-2.0'},
    catalog: {
      tts: [
        {id: 'kokoro-v1-int8', kind: 'tts', architecture: 'kokoro', name: 'Kokoro 82M', shortName: 'Kokoro 82M', license: 'Apache-2.0', sizeBytes: 132_353_410, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 9},
      ],
      stt: [
        {id: 'parakeet-tdt-0.6b-v3', kind: 'stt', architecture: 'nemo-transducer', name: 'Parakeet TDT 0.6B v3', shortName: 'Parakeet v3', license: 'CC-BY-4.0', sizeBytes: 487_211_443, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 25},
        {id: 'whisper-large-v3-turbo', kind: 'stt', architecture: 'whisper', name: 'Whisper Large v3 Turbo', shortName: 'Whisper Turbo', license: 'MIT', sizeBytes: 563_790_207, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 99},
        {id: 'whisper-base', kind: 'stt', architecture: 'whisper', name: 'Whisper Base', shortName: 'Whisper Base', license: 'MIT', sizeBytes: 207_557_382, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 99},
      ],
    },
    downloads: {},
    config: {
      version: 1,
      tts: {mode: 'system', modelId: 'kokoro-v1-int8', voice: '', rate: 1, skipCodeBlocks: true, selectionRevision: 0, custom: {baseUrl: '', model: 'gpt-4o-mini-tts', voice: 'alloy', responseFormat: 'mp3'}},
      stt: {mode: 'system', modelId: 'parakeet-tdt-0.6b-v3', language: '', stripFillers: true, applyCorrections: true, selectionRevision: 0, custom: {baseUrl: '', model: 'whisper-1', language: ''}},
    },
    credentials: {ttsHasKey: false, ttsKeyIsReference: false, sttHasKey: false, sttKeyIsReference: false},
    ...options.speech,
  };
  const recording = {
    id: 'rec-demo', title: 'Design review', spaceName: 'Work', tags: [], kind: 'meeting', status: 'completed', pinned: false,
    startedAt: Date.now() - 5400000, durationMs: 1560000, notesMarkdown: 'Share the revised designs before Friday.', summary: null,
    attendees: [], speakerLabels: {tab: 'Call', mic: 'You'}, partials: [], bookmarks: [],
    segments: [{id: 'segment-1', source: 'tab', speaker: 'Call', elapsedMs: 3000, mediaTimeSec: null, text: 'Can we review the final designs on Friday?'}],
  };
  const sessions = nativeSessionsStandIn();
  let widgets: ReturnType<typeof import('./preview/widgets.ts').widgetStandIn> | undefined;
  const answer = async (path: string, input: Record<string, unknown> = {}) => {
    if (!path.startsWith('memory.get') && !path.startsWith('memory.list') && !path.startsWith('memory.read') && !path.endsWith('.list') && !path.endsWith('getAll') && !path.endsWith('Status') && !path.endsWith('PreviewItems') && !['inbox.overview', 'projects.listSkillsForSettings', 'projects.listAgentFiles', 'projects.listSkills', 'projects.readSkillFile', 'mcp.connectionStatus', 'developers.checkCliInstallation', 'developers.checkAgentInstallations', 'developers.checkContinueCommands', 'developers.getAuxBrowserSkill', 'accounts.get', 'projects.defaultWorkspacePath', 'onboarding.detectBrowsers', 'channels.connections.list', 'channels.policies.get', 'channels.pairing.list', 'channels.principals.list', 'accounts.auth.me', 'accounts.auth.devices', 'accounts.auth.syncKeyStatus', 'accounts.deviceCodePending', 'sync.overview', 'models.listCredentials', 'models.listSettingsInventory', 'models.providerCliAgents', 'models.providerCliFoundAgents', 'models.providerCliPoolStatus', 'code.customTools', 'models.listOpenRouterModelIds', 'models.searchOpenRouterModels', 'models.discoverCustomProviderModels', 'models.getCustomProviderConfig', 'models.listAvailable', 'models.listAvailableImages', 'models.getSubscriptionUsage', 'models.usageReport', 'settings.agentGet', 'settings.readContextFile', 'models.getCredentialStatus', 'models.providerCliGrants', 'chats.macAccess', 'agentRuntime.status', 'agentRuntime.job', 'projects.getSkillsDirectory', 'remoteControl.status', 'remoteControl.pairedDevices', 'remoteControl.pendingPairing', 'remoteControl.tailscaleStatus', 'remoteControl.routeStatus', 'code.sshHosts', 'code.sshDetectProjects', 'code.sshRemoteServers', 'chats.handoffTargets', 'chats.prepareHandoff', 'routines.get', 'routines.list', 'routines.playbookLink', 'routines.getTriggers', 'routines.getHeartbeat', 'playbooks.get', 'sessions.list', 'onboarding.analyzeUserApps', 'fullDiskAccess.check', 'speech.status', 'neuralFilter.getState', 'mcp.discoverCliServers', 'sessions.getHooks', 'sessions.getModelFallbacks'].includes(path)) {
      calls.push([path, input]);
      await wait();
    }
    failIf(path);
    if (options.unanswered?.includes(path)) return new Promise<never>(() => {});
    if (options.refusing && path in options.refusing) throw Object.assign(new Error(options.refusing[path]), {code: 'BAD_REQUEST'});
    if (path.startsWith('widgets.')) {
      widgets ??= (await import('./preview/widgets.ts')).widgetStandIn(options.emptyWidgets);
      return widgets(path, input);
    }
    if (path.startsWith('nativeSessions.')) return sessions(path, input);
    switch (path) {
      case 'updates.status':
        return {
          clis: [{id: 'codex', product: 'Codex', label: 'Codex', version: '1.2.3', needsUpdate: true, updateCommand: 'brew upgrade codex', updating: false}],
          homebrew: {brewInstalled: true, auxInstalledViaHomebrew: false},
          summary: {installedCliCount: 1, outdatedCliCount: 1, updatableCliCount: 1},
        };
      case 'updates.updateCli':
        return {ok: true, newVersion: '1.3.0'};
      case 'updates.updateAllClis':
        return {ok: true, updated: 1, failed: 0};
      case 'speech.status':
        return structuredClone(speechState);
      case 'speech.updateConfig': {
        const patchTts = input.tts as Record<string, unknown> | undefined;
        const patchStt = input.stt as Record<string, unknown> | undefined;
        speechState = {
          ...speechState,
          config: {
            ...speechState.config,
            tts: patchTts ? {
              ...speechState.config.tts,
              ...patchTts,
              custom: {...speechState.config.tts.custom, ...((patchTts.custom as Record<string, unknown> | undefined) ?? {})},
            } as SpeechStatus['config']['tts'] : speechState.config.tts,
            stt: patchStt ? {
              ...speechState.config.stt,
              ...patchStt,
              custom: {...speechState.config.stt.custom, ...((patchStt.custom as Record<string, unknown> | undefined) ?? {})},
            } as SpeechStatus['config']['stt'] : speechState.config.stt,
          },
        };
        return {config: structuredClone(speechState.config)};
      }
      case 'speech.setApiKey': {
        const target = input.target === 'stt' ? 'stt' : 'tts';
        const raw = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
        const isRef = raw.startsWith('op://');
        speechState = {
          ...speechState,
          credentials: target === 'tts'
            ? {...speechState.credentials, ttsHasKey: Boolean(raw), ttsKeyIsReference: isRef}
            : {...speechState.credentials, sttHasKey: Boolean(raw), sttKeyIsReference: isRef},
        };
        return {credentials: structuredClone(speechState.credentials)};
      }
      case 'speech.downloadModel': {
        const modelId = String(input.modelId ?? '');
        const entry = [...speechState.catalog.tts, ...speechState.catalog.stt].find(item => item.id === modelId);
        if (entry) {
          entry.installed = true;
          entry.installedBytes = entry.sizeBytes;
          entry.updateAvailable = false;
          delete entry.download;
          speechState.runtime.installed = true;
          if (input.activateOnComplete !== false) {
            if (entry.kind === 'tts') speechState.config.tts = {...speechState.config.tts, mode: 'local', modelId: entry.id, voice: 'af_heart'};
            else speechState.config.stt = {...speechState.config.stt, mode: 'local', modelId: entry.id};
          }
        }
        return {download: {modelId, phase: 'ready', downloadedBytes: entry?.sizeBytes ?? 0, totalBytes: entry?.sizeBytes ?? 0, percent: 100, speedBytesPerSec: 0}};
      }
      case 'speech.cancelDownload': {
        const modelId = String(input.modelId ?? '');
        const entry = [...speechState.catalog.tts, ...speechState.catalog.stt].find(item => item.id === modelId);
        if (entry) delete entry.download;
        return {cancelled: true};
      }
      case 'speech.deleteModel': {
        const modelId = String(input.modelId ?? '');
        const entry = [...speechState.catalog.tts, ...speechState.catalog.stt].find(item => item.id === modelId);
        let wasActive = false;
        if (entry) {
          wasActive = entry.kind === 'tts'
            ? speechState.config.tts.mode === 'local' && speechState.config.tts.modelId === entry.id
            : speechState.config.stt.mode === 'local' && speechState.config.stt.modelId === entry.id;
          entry.installed = false;
          entry.installedBytes = 0;
          delete entry.download;
          if (wasActive) {
            if (entry.kind === 'tts') speechState.config.tts = {...speechState.config.tts, mode: 'system', voice: ''};
            else speechState.config.stt = {...speechState.config.stt, mode: 'system'};
          }
        }
        return {deleted: true, wasActive, status: structuredClone(speechState)};
      }
      case 'speech.testCustomEndpoint':
        return options.speechTestError
          ? {ok: false, error: options.speechTestError}
          : {ok: true, latencyMs: 42};
      case 'speech.synthesize':
        return {engine: 'macos-say', voice: String(input.voice || 'Samantha'), mimeType: 'audio/wav', audioBase64: '', durationMs: 600, words: [], skippedCodeBlocks: 0, spokenText: String(input.text ?? '')};
      case 'models.listCredentials':
        return credentials;
      // The daemon's own shape: no names; an agent CLI is `cli`, a custom provider `models_json`.
      case 'models.listSettingsInventory':
        return {subscriptionPlan: 'free', connectedProviders: credentials.map(each => ({providerId: each.id, type: each.type === 'subscription' ? 'cli' : each.method,
          ...(each.method === 'models_json' ? {name: each.name} : {}), ...(each.driver ? {driver: each.driver} : {}), ...(each.state ? {state: each.state} : {}),
          ...(each.verification ? {verification: each.verification} : {}), ...(each.estimated ? {estimated: each.estimated} : {}), ...(each.catalogError ? {catalogError: each.catalogError} : {}),
          capabilities: {modelSelection: true, modelRefresh: each.method !== 'models_json' && each.id !== 'aux', localModelDiscovery: !!each.driver,
            nativeSessionList: each.driver === 'acp' ? 'unknown' : 'unsupported'}}))};
      case 'models.providerCliStatus':
        return {checkedAt: 0, checking: false, rows: {'claude-code': {providerId: 'claude-code', label: 'Claude', version: '2.1.311', compatibility: {status: 'supported', tested: '2.1.311'}, actions: [{kind: 'explain', label: 'Disconnect', text: 'Sign out in Claude Code: run claude auth logout.'}]},
          ...Object.fromEntries(Object.entries(options.cliVersions ?? {}).map(([providerId, version]) => [providerId, {providerId, version, compatibility: {status: 'supported', tested: version}}]))}};
      case 'models.removeCredential':
      case 'models.removeCustomProviderConfig':
        customProviders.delete(String(input.providerId));
        return void (credentials = credentials.filter(each => each.id !== input.providerId));
      case 'models.setCredential':
        credentials = [...credentials.filter(each => each.id !== input.providerId), {id: input.providerId as string, name: input.providerId as string, method: 'api_key'}];
        return undefined;
      case 'models.setCustomProvidersConfig': {
        const nextProviders = input.providers as Record<string, {name?: string; driver?: string; baseUrl?: string; apiKey?: string; models?: {id: string}[]}>;
        const replaceId = typeof input.replaceProviderId === 'string' ? input.replaceProviderId : undefined;
        const allowOverwrite = input.allowOverwrite !== false;
        const ids = Object.keys(nextProviders);
        if (!allowOverwrite) {
          const clash = ids.find(id => id !== replaceId && (customProviders.has(id) || credentials.some(each => each.id === id)));
          if (clash) throw Object.assign(new Error(`A provider with ID “${clash}” already exists.`), {code: 'CONFLICT'});
        }
        if (replaceId && !(replaceId in nextProviders)) {
          if (ids.length !== 1) throw Object.assign(new Error(`Rename one provider at a time, or keep “${replaceId}” in the JSON.`), {code: 'BAD_REQUEST'});
          customProviders.delete(replaceId);
          credentials = credentials.filter(each => each.id !== replaceId);
        }
        for (const [id, config] of Object.entries(nextProviders)) {
          const {apiKey: _secret, ...shown} = config;
          customProviders.set(id, shown);
          credentials = [...credentials.filter(each => each.id !== id), {id, name: config.name ?? id, method: 'models_json', driver: config.driver, custom: true}];
        }
        return undefined;
      }
      case 'models.getCustomProviderConfig':
        return {providerConfig: customProviders.get(String(input.providerId)) ?? {api: 'openai-completions', baseUrl: 'http://localhost:8000/v1', models: [{id: 'model-a'}]}};
      case 'models.checkLocalProviderModels':
      case 'models.discoverCustomProviderModels':
        return {models: ['llama4:8b', 'qwen4-coder', 'gemma4']};
      case 'models.searchOpenRouterModels':
        return [{id: 'anthropic/claude-sonnet-5', name: 'Claude Sonnet 5'}, {id: 'openai/gpt-6.1-sol', name: 'GPT-6.1 Sol'}, {id: 'workers-ai/meta/llama-4', name: 'Llama 4'}].filter(model => model.name.toLowerCase().includes(String(input.query ?? '').toLowerCase()));
      case 'models.listOpenRouterModelIds':
        return gatewayModels;
      case 'models.setOpenRouterModelIds':
        return void (gatewayModels = input.modelIds as string[]);
      case 'models.providerCliAgents':
        return localAgents;
      case 'models.providerCliFoundAgents':
        return localAgents.length ? [] : [{name: 'Gemini CLI', command: 'gemini --experimental-acp'}];
      case 'models.providerCliCheckAgent':
        return {command: `/usr/local/bin/${input.command}`};
      case 'models.providerCliAddAgent': {
        const {accountId: _account, ...fields} = input as Partial<LocalAgent> & {accountId?: unknown};
        return {agents: (localAgents = [...localAgents, {...fields, id: `a${localAgents.length + 1}`, name: fields.name || 'Agent', command: fields.command!}])};
      }
      // A null clears the field, as the daemon's update does.
      case 'models.providerCliUpdateAgent': {
        const {accountId: _account, id, ...changes} = input;
        localAgents = localAgents.map(agent => (agent.id !== id ? agent : Object.fromEntries(Object.entries({...agent, ...changes}).filter(([, value]) => value !== null && value !== undefined)) as LocalAgent));
        return {agents: localAgents};
      }
      case 'models.providerCliPoolStatus':
        return cliPool ?? null;
      case 'models.providerCliRecycleWarm': {
        if (!cliPool) return null;
        const pids = cliPool.processes.filter(each => input.all || each.pid === input.pid || each.provider === input.provider).map(each => each.pid);
        const processes = cliPool.processes.filter(each => !pids.includes(each.pid));
        cliPool = {processes, summary: {total: processes.length, busy: processes.filter(each => each.state === 'busy').length, idle: processes.filter(each => each.state === 'idle').length, totalRssBytes: processes.reduce((sum, each) => sum + (each.rssBytes ?? 0), 0)}};
        return {recycled: pids.length, pids};
      }
      case 'code.customTools':
        return customTools && (input.cwd ? {...customTools, cwd: input.cwd} : {...customTools, cwd: null, tools: customTools.tools.filter(tool => tool.source === 'global')});
      case 'code.setCustomToolsTrust':
        if (!customTools) return null;
        customTools = {...customTools, trustStatus: input.trusted ? 'trusted' : 'untrusted', tools: customTools.tools.map(tool => (tool.source === 'project' ? {...tool, trusted: input.trusted as boolean} : tool))};
        return {cwd: input.cwd, trusted: input.trusted, fingerprint: customTools.fingerprint};
      case 'models.providerCliRemoveAgent':
        return {agents: (localAgents = localAgents.filter(each => each.id !== input.id))};
      case 'models.providerCliRegistry':
        return {fetchedAt: Date.parse('2026-11-20T12:00:00Z'), offline: false, agents: [
          {id: 'goose', name: 'goose', version: '1.60.2', description: 'A local, extensible, open source AI agent that automates engineering tasks', website: 'https://block.github.io/goose/', kind: 'binary', command: 'goose acp', installed: true, added: false},
          {id: 'qwen-code', name: 'Qwen Code', version: '0.28.0', description: 'Alibaba’s Qwen coding assistant', kind: 'npx', command: 'npx -y @qwen-code/qwen-code@0.28.0 --acp --experimental-skills', package: '@qwen-code/qwen-code@0.28.0', installed: true, added: false},
          {id: 'fast-agent', name: 'fast-agent', version: '0.10.1', description: 'Code and build agents with comprehensive multi-provider support', kind: 'uvx', command: 'uvx fast-agent-acp==0.10.1 -x', package: 'fast-agent-acp==0.10.1', installed: false, added: false, runner: {name: 'uv', url: 'https://docs.astral.sh/uv/getting-started/installation/'}},
          {id: 'kilo', name: 'Kilo', version: '7.8.27', description: 'The open source coding agent', website: 'https://kilo.ai/', kind: 'binary', command: 'kilo acp', installed: false, added: false},
        ]};
      case 'models.providerCliClaudeLogins':
        return {logins: claudeLogins};
      case 'models.providerCliAddClaudeLogin':
        return {logins: (claudeLogins = [...claudeLogins, {id: `login-${claudeLogins.length}`, state: 'signed-out', inUse: false, signIn: `env 'CLAUDE_CONFIG_DIR=/Users/sam/Library/Application Support/dev.aux.agent-cli/claude-logins/login-${claudeLogins.length}' claude auth login`}])};
      case 'models.providerCliRemoveClaudeLogin':
        return {logins: (claudeLogins = claudeLogins.filter(each => each.id !== input.id))};
      case 'models.refreshProvider':
        return undefined;
      case 'models.getSubscriptionUsage':
        return {fiveHour: {usedPercent: 35}, weekly: {usedPercent: 62}};
      // As the daemon's report (data/model-usage.ts): a turn from before usage was kept by model has neither provider nor model.
      case 'models.usageReport': {
        const usage = (provider: string | null, modelId: string | null, projectId: string | null, [input, output, cacheRead, cacheWrite]: number[], costs: {reportedUsd?: number; estimatedUsd?: number; equivalentUsd?: number}, unknownPrices = 0) =>
          ({provider, modelId, projectId, projectName: projectId === 'p1' ? 'Snappy QA Project' : null, input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite!,
            totalTokens: input! + output! + cacheRead! + cacheWrite!, reportedUsd: costs.reportedUsd ?? null, estimatedUsd: costs.estimatedUsd ?? null, equivalentUsd: costs.equivalentUsd ?? null, unknownPrices});
        const groups = [
          usage(null, null, null, [8_699_662, 427_100, 36_152_179, 708_714], {}, 413),
          usage('claude-code', 'claude-opus-5-5', 'p1', [298_736, 17_207, 3_874_800, 0], {equivalentUsd: 4.218_75}),
          usage('openai', 'gpt-6-luna', null, [227_855, 8_456, 628_560, 0], {reportedUsd: 0.412_6}),
          usage('meta', 'muse-ember-1.0', null, [102_442, 4_908, 420_156, 0], {estimatedUsd: 0.029_528}, 2),
          usage('opencode-cli', 'opencode-go/beam-free', 'p1', [40_210, 6_097, 0, 0], {}, 1),
        ].filter(row => input.projectId === undefined || row.projectId === input.projectId);
        return {days: input.days, projects: [{id: 'p1', name: 'Snappy QA Project'}], groups,
          windows: [{provider: 'claude-code', observedAt: '2026-11-28T18:40:00Z', limits: [{id: 'five-hour', label: 'Five-hour limit', usedPercent: 35, resetsAt: '2099-01-01T00:00:00Z'}, {id: 'weekly', label: 'Weekly limit', usedPercent: 62}]}]};
      }
      case 'models.listAvailable':
        // As the daemon replies: one flat list of its catalog's model info, each provider's newest first.
        return credentials.length
          ? [
              {id: 'claude-opus-5-5', name: 'Opus 5.5', provider: 'claude-code', reasoning: true, contextWindow: 400_000, maxTokens: 64_000, availableThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], supportsFastMode: true, supportsVision: true, isCustom: false},
              {id: 'claude-sonnet-5', name: 'Sonnet 5', provider: 'claude-code', reasoning: true, contextWindow: 400_000, maxTokens: 64_000, availableThinkingLevels: ['off', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true, isCustom: false},
              {id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'openai', reasoning: true, contextWindow: 272_000, maxTokens: 128_000, availableThinkingLevels: ['minimal', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true, isCustom: false},
              {id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', reasoning: false, contextWindow: 128_000, maxTokens: 32_000, availableThinkingLevels: ['off'], supportsFastMode: false, supportsVision: false, isCustom: false,
                provenance: {availability: 'provider', source: 'related-model', estimatedContextWindow: 128_000}},
            ]
          : [];
      case 'models.listAvailableImages':
        return credentials.some(each => each.id === 'openai') ? [{id: 'gpt-image-2', name: 'GPT Image 2', provider: 'openai', availableThinkingLevels: ['off'], supportsFastMode: false, supportsVision: true, isCustom: false}] : [];
      case 'channels.connections.list':
        return connections;
      case 'channels.connections.create':
        connections = [...connections, {id: `ch${connections.length + 1}`, displayName: `${input.platform} bot`, platform: input.platform as string, enabled: true, projectId: (input.projectId as string | null) ?? null, lastUsedAt: null}];
        return connections.at(-1);
      case 'channels.connections.update':
        return void (connections = connections.map(each => (each.id === input.connectionId ? {...each, ...(input.enabled === undefined ? {} : {enabled: input.enabled as boolean})} : each)));
      case 'channels.connections.remove':
        return void (connections = connections.filter(each => each.id !== input.connectionId));
      case 'channels.connections.restart':
        return {success: true};
      case 'channels.policies.get':
        return policy;
      case 'channels.policies.update':
        return (policy = input.policy as typeof policy);
      case 'channels.pairing.list':
        return pairing;
      case 'channels.pairing.approve':
      case 'channels.pairing.reject':
        pairing = pairing.filter(each => each.id !== input.requestId);
        return {approved: true};
      case 'channels.principals.list':
        return principals;
      case 'channels.principals.update':
        return void (principals = principals.map(each => (each.senderId === input.senderId ? {...each, canApprovePairing: input.canApprovePairing as boolean} : each)));
      case 'channels.principals.remove':
        return void (principals = principals.filter(each => each.senderId !== input.senderId));
      case 'sessions.createAndPrompt':
        return {id: 'chat-new'};
      case 'onboarding.detectBrowsers':
        return [{name: 'Google Chrome', profiles: [{id: 'Default', name: 'Personal', visitsLast7Days: 4, lastUsedAt: 50}, {id: 'Profile 1', name: 'Work', visitsLast7Days: 1, lastUsedAt: 40}]}];
      case 'settings.agentGet':
        return agent;
      case 'settings.agentUpdate':
        return (agent = {...agent, ...Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'accountId'))});
      case 'settings.readContextFile':
        return {content: agentRules};
      case 'settings.writeContextFile':
        return void (agentRules = input.content as string);
      case 'models.getCredentialStatus':
        return {exists: false};
      case 'models.providerCliGrants':
        return [
          {id: 'g1', sessionId: 'c1', title: 'Fix the build', kind: 'command', what: 'pnpm test', product: 'Codex', cwd: '~/Code/site'},
          {id: 'g2', sessionId: 'c1', title: 'Fix the build', kind: 'write', what: 'src/**', product: 'Codex'},
        ];
      case 'models.providerCliRevokeGrant':
        return undefined;
      case 'chats.macAccess':
        return {available: true, accessibility: true, screenRecording: false};
      case 'agentRuntime.status':
        return {installed: true, version: '24.3.0', latestVersion: '24.4.0', updateAvailable: true};
      case 'agentRuntime.job':
        return {state: 'idle'};
      case 'projects.getSkillsDirectory':
        return '/Users/someone/Library/Application Support/Aux/agent';
      case 'memory.getDirectory':
        return '/Users/someone/Library/Application Support/Aux/memory';
      case 'memory.listFiles':
        return memoryFiles.map(({content, ...file}) => ({...file, sizeBytes: file.sizeBytes ?? content.length}));
      case 'memory.readFile':
        return {content: memoryFiles.find(file => file.path === input.filePath)?.content ?? '', lastUpdatedAt: memoryFiles.find(file => file.path === input.filePath)?.lastUpdatedAt ?? null};
      case 'memory.writeFile':
        memoryFiles = memoryFiles.map(file => (file.path === input.filePath ? {...file, content: input.content as string, lastUpdatedAt: new Date().toISOString()} : file));
        return {content: input.content, lastUpdatedAt: new Date().toISOString()};
      case 'memory.listHistory':
        return {entries: input.cursor ? [] : memoryHistory, nextCursor: null};
      case 'memory.getHistoryEntry':
        return memoryHistory.find(entry => entry.id === input.historyEntryId) ?? Promise.reject(new Error('History entry not found'));
      case 'memory.runDreaming':
      case 'memory.revertHistoryEntry':
        memoryHistory = [{id: `h${memoryHistory.length + 1}`, type: 'dreaming', trigger: path === 'memory.runDreaming' ? 'manual_dreaming' : 'manual_revert', status: 'success', startedAt: new Date().toISOString(), elapsedMs: 4_200, changes: [{path: 'people/jane.md', beforeContent: '# Jane\n- Works at Globex\n', afterContent: '# Jane\n- Works at Initech\n'}], result: {summary: path === 'memory.runDreaming' ? 'Nothing needed changing.' : 'Reverted 1 file.'}}, ...memoryHistory];
        return memoryHistory[0];
      case 'contextAwareness.historyStatus':
        return {state: (record.contextAwareness as {enabled?: boolean}).enabled ? 'running' : 'stopped', healthy: true, accessibilityTrusted: true, inputMonitoringTrusted: true, screenRecordingTrusted: false, backlog: 2, storageBytes: 18 * 1024 * 1024, summaryCount: 42, lastEventAt: Date.now()};
      case 'contextAwareness.permissions':
        return {supported: true, platform: 'darwin', built: true, accessibility: true, inputMonitoring: true, secureInput: false, screenRecording: false};
      case 'contextAwareness.listApplications':
        return [
          {name: 'Finder', bundleId: 'com.apple.finder', icon: null},
          {name: 'Notes', bundleId: 'com.apple.Notes', icon: null},
          {name: 'Passwords', bundleId: 'com.example.Passwords', icon: null},
        ];
      case 'contextAwareness.pause': {
        const ca = record.contextAwareness as {pausedUntil: number | null};
        ca.pausedUntil = typeof input.until === 'number' ? input.until : typeof input.durationMs === 'number' ? Date.now() + input.durationMs : Number.MAX_SAFE_INTEGER;
        return record.contextAwareness;
      }
      case 'contextAwareness.resume':
        (record.contextAwareness as {pausedUntil: number | null}).pausedUntil = null;
        return record.contextAwareness;
      case 'contextAwareness.requestPermissions':
        return {requested: true};
      case 'contextAwareness.clear':
        return {events: 12, blobs: 6, sessions: 2, summaries: 3, days: ['2026-11-24']};
      case 'settings.getAll':
        return record;
      case 'settings.set':
        return {settings: (record = {...record, [input.key as string]: input.value}), warnings: []};
      case 'settings.removeMacApp': {
        const experimental = record.experimental as {computerUseAllowedApps?: {bundleId: string}[]} | undefined;
        return {settings: (record = {...record, experimental: {...experimental, computerUseAllowedApps: (experimental?.computerUseAllowedApps ?? []).filter(entry => entry.bundleId !== input.bundleId)}}), warnings: []};
      }
      // As the daemon: the named fields over what is stored now.
      case 'settings.patch':
        return {settings: (record = {...record, [input.key as string]: {...(record[input.key as string] as object | undefined), ...(input.patch as object)}}), warnings: []};
      case 'projects.listSkills':
        return [{name: 'onboarding'}, {name: 'weekly'}];
      case 'projects.listSkillsForSettings':
        return skills;
      case 'projects.listAgentFiles':
        return agentFiles;
      case 'projects.setAgentFileEnabled':
        return void (agentFiles = {...agentFiles, [input.kind === 'agent' ? 'agents' : 'commands']: (input.kind === 'agent' ? agentFiles.agents : agentFiles.commands).map(each => (each.name === input.name ? {...each, enabled: input.enabled as boolean} : each))});
      case 'projects.saveAgentFile':
      case 'projects.deleteAgentFile':
        return {ok: true};
      case 'projects.readSkillFile':
        return {content: '---\nname: weekly\ndescription: Review the week\nkeywords: [metrics, review]\n---\n# Weekly review\n\nCollect the **numbers**, then write the summary.\n\n- Pull the dashboard\n- Compare with last week\n\n```js\nconst tabs = await chrome.tabs.query({});\nconst sheet = await open(\"dashboard\");\n```\n\nThen `send` it.'};
      case 'projects.createSkill':
        skills = [...skills, {path: `user/${String(input.name).toLowerCase().replaceAll(' ', '-')}`, name: input.name as string, description: input.description as string, group: 'user', creator: 'user', enabled: true}];
        return skills.at(-1);
      case 'projects.deleteSkill':
        return void (skills = skills.filter(skill => skill.path !== input.skillPath));
      case 'projects.setSkillEnabled':
        return void (skills = skills.map(skill => (skill.path === input.skillPath ? {...skill, enabled: input.enabled as boolean} : skill)));
      case 'projects.copySkillForCustomization':
        return {path: 'user/copy', name: 'copy', group: 'user'};
      case 'mcp.connectionStatus':
        return input.name === 'linear' ? {status: 'connected', authStatus: 'required'} : {status: 'connected'};
      case 'mcp.setEnabled':
      case 'mcp.saveServer':
      case 'mcp.deleteServer': {
        const mcp = record.mcp as {servers: Record<string, Record<string, unknown>>};
        const servers = {...mcp.servers};
        if (path === 'mcp.deleteServer') delete servers[input.name as string];
        else if (path === 'mcp.setEnabled') servers[input.name as string] = {...servers[input.name as string], enabled: input.enabled};
        else {
          if (input.previousName) delete servers[input.previousName as string];
          servers[input.name as string] = input.server as Record<string, unknown>;
        }
        record = {...record, mcp: {...mcp, servers}};
        return path === 'mcp.setEnabled' ? record : {settings: record};
      }
      case 'mcp.connect':
        return {connection: {status: 'connected'}, settings: record};
      case 'developers.checkCliInstallation':
        return cliState;
      case 'developers.installCli':
        return (cliState = {...cliState, installed: true, updateAvailable: false, currentVersion: cliState.latestVersion ?? '1.3.0'});
      case 'developers.checkAgentInstallations':
        return {agents: ['codex', 'claude-code', 'cursor', 'opencode'].map(id => ({id, installed: id === 'codex' || id === 'claude-code', dir: {config: null, skills: null}, skill: {installed: false, path: ''}})), general: {id: 'general', installed: true, dir: {config: null, skills: null}, skill: {installed: false, path: ''}}};
      case 'developers.installAuxBrowserSkill':
        return {paths: [], version: 3, results: [], toast: {kind: 'success', title: input.id === 'general' ? 'Skill installed to Codex and Claude Code.' : 'Skill installed to Claude Code.'}};
      case 'developers.checkContinueCommands':
        return {tools: continueTools};
      case 'developers.installContinueCommand': {
        const ids = input.id === 'all' ? continueTools.filter(tool => tool.found).map(tool => tool.id) : [input.id as string];
        continueTools = continueTools.map(tool => (ids.includes(tool.id) ? {id: tool.id, name: tool.name, found: tool.found, state: 'installed' as const, paths: tool.paths} : tool));
        return {tools: continueTools, results: continueTools.filter(tool => ids.includes(tool.id)).map(tool => ({id: tool.id, name: tool.name, outcome: 'installed', backups: []}))};
      }
      case 'developers.removeContinueCommand':
        continueTools = continueTools.map(tool => (tool.id === input.id ? {...tool, state: 'missing' as const} : tool));
        return {tools: continueTools};
      case 'developers.getAuxBrowserSkill':
        return {filename: 'aux-browser.md', content: '# Aux browser skill'};
      // ---- Enable Aux MCP server: on installs the CLI first, as the daemon does.
      case 'developers.auxMcpStatus':
        return {agents: structuredClone(mcpAgents)};
      case 'developers.setAuxMcp':
        if (input.enabled && !cliState.installed) cliState = {...cliState, installed: true, updateAvailable: false, currentVersion: cliState.latestVersion ?? '1.3.0'};
        mcpAgents = mcpAgents.map(agent => (agent.installed && !agent.error ? {...agent, registered: input.enabled === true} : agent));
        return {cli: cliState, agents: structuredClone(mcpAgents)};
      // ----
      case 'accounts.get':
        if (accountForm === 'local') return {id: 4, mode: 'local'};
        return {id: 4, mode: 'cloud', authStatus: accountForm === 'paused' ? 'paused' : 'active', userId: 'u1', profileId: 'Default', email: 'person@example.com', name: profileName};
      // As the daemon: no user for an account that is not signed in.
      case 'accounts.auth.me':
        if (accountForm === 'local') return null;
        return {userId: 'u1', email: 'person@example.com', name: profileName, profileUrl, memberNumber: 42, memberSince: '2026-11-30T15:00:00.000Z'};
      case 'accounts.auth.updateProfile':
        return {userId: 'u1', email: 'person@example.com', name: (profileName = input.name as string), profileUrl};
      case 'accounts.deviceCodePending':
        // A signed-out phone's sealed request is listed too, marked as the pairing dialog's, which answers it.
        return {requests: options.pairingFrom === 'account' ? [...signInRequests, {requestId: SEALED_REQUEST, deviceName: 'Alex’s iPhone', createdAt: '2026-11-12T15:00:00Z', expiresAt: '2099-01-01T00:00:00Z', inPairing: true}] : signInRequests};
      case 'accounts.deviceCodeLookup':
        // The CLI's request is opened on the Mac, which shows the name from inside it.
        if (input.id === 'cli') return input.userCode === '0ABCD12345' ? {requestId: input.id, userId: 'u1', deviceName: 'Grok Bot (sandbox 7f3a)', pairing: true} : null;
        // A request listed as a plain sign-in that a pairing code opens anyway: the list and the lookup disagree.
        if (input.userCode === '0ABCD12345') return {requestId: input.id, userId: 'u1', pairing: true};
        return input.userCode === 'ABCD1234' ? {requestId: input.id, userId: 'u1'} : null;
      case 'accounts.deviceCodeDecide':
        signInRequests = signInRequests.filter(request => request.requestId !== input.id);
        if (options.decisionLost) throw new Error('The service didn’t answer.');
        return undefined;
      case 'accounts.auth.devices':
        return devices;
      case 'accounts.auth.signOutDevice':
        return void (devices = devices.filter(device => device.id !== input.deviceId));
      case 'accounts.auth.syncKeyStatus':
        return {state: 'ready', localKeyStatus: 'usable_owned', canEnroll: true, recoveryConfigured: false, syncGeneration: 3};
      // Both leave the account on this Mac in local mode, as the daemon does.
      case 'accounts.auth.signOut':
      case 'accounts.auth.deleteAccount':
        return void (accountForm = 'local');
      case 'accounts.auth.enrollSyncKeyRecovery':
      case 'sync.trigger':
        return undefined;
      case 'sync.removeSyncedApiKeys':
        return {removed: 2};
      case 'sync.overview': {
        const phase = options.sync === 'error' ? {status: 'error', error: 'The server did not answer.'} : options.sync === 'syncing' ? {status: 'syncing', restore: {completed: 12, total: 40}} : {status: 'done', lastSynced: '2026-11-12T15:04:00Z', restore: {completed: 229, total: 229}};
        const enabled = options.sync !== 'off' && (record.experimental as {sync?: boolean} | undefined)?.sync !== false;
        return {enabled, ...enabled && options.oversizedAgentFiles ? {oversizedAgentFiles: options.oversizedAgentFiles, agentFileLimit: options.agentFileLimit} : {},
          organization: {status: 'done', lastSynced: '2026-11-12T15:10:00Z', ...options.organization}, progress: {chats: phase, memory: {status: 'off'}}};
      }
      case 'remoteControl.status':
        return remote;
      case 'remoteControl.enable':
        // Signed out, it serves devices paired with this Mac alone at once (`local`).
        if (isSignedOut) return (remote = {...remote, status: 'local', ...remote.direct ? {direct: {...remote.direct, local: true, listening: true}} : {}});
        // Signed in, turning it on connects this Mac to the account (its host on the relay), which pairing needs. As the
        // daemon's, it answers while the link still connects; the next status finds it connected.
        remote = {...remote, status: 'connected', ...remote.direct ? {direct: {...remote.direct, enrolled: true}} : {}};
        return {...remote, status: 'connecting'};
      case 'remoteControl.disable':
        return (remote = {...remote, status: 'disabled'});
      case 'remoteControl.pairingInvitation':
        // The preview's phone asks two seconds in, over the network; a state or a test names the route and is asked at once.
        if (options.pairingFrom === 'conflict') pairingPending = {route: 'account', conflict: true};
        else if (options.pairingFrom) pairingPending = {deviceId: '11111111-1111-4111-8111-111111111111', name: 'Alex’s iPhone', route: options.pairingFrom, ...(options.pairingFrom === 'account' ? {requestId: SEALED_REQUEST, signIn: true as const} : {})};
        else setTimeout(() => { pairingPending = {deviceId: '11111111-1111-4111-8111-111111111111', name: 'Alex’s iPhone', route: 'network'}; }, 2_000);
        return {url: 'auxremote://pair?v=2&id=preview-mac&name=Studio&account=1&pk=preview&s=preview&h=192.168.1.20&p=21530', expiresAt: Date.now() + 600_000};
      case 'remoteControl.closePairingInvitation':
        return void (pairingPending = null);
      case 'remoteControl.pendingPairing':
        return pairingPending;
      case 'remoteControl.respondPairing': {
        const answered = pairingPending;
        pairingPending = null;
        const pair = () => void (answered && (pairedPhones = [...pairedPhones, {id: answered.deviceId!, name: answered.name!, pairedAt: new Date().toISOString()}]));
        // A phone allowed to sign in pairs with the same invitation a moment later.
        if (input.allow && answered?.signIn) setTimeout(pair, 1_000);
        else if (input.allow) pair();
        return {answered: true, ...(answered?.signIn ? {signIn: true} : {})};
      }
      case 'remoteControl.pairedDevices':
        return pairedPhones;
      case 'remoteControl.revokeDevice':
        pairedPhones = pairedPhones.filter(phone => phone.id !== input.deviceId);
        return {revoked: true};
      case 'remoteControl.tailscaleStatus': {
        const ts = tailscaleState;
        return {
          installed: ts.installed,
          ...(ts.installed ? {binaryPath: '/opt/homebrew/bin/tailscale'} : {}),
          backendState: ts.installed ? (ts.running ? 'Running' : 'Stopped') : null,
          running: ts.installed && ts.running,
          ...(ts.dnsName ? {dnsName: ts.dnsName} : {}),
          tailscaleIPs: ts.installed && ts.running ? ['100.64.0.12'] : [],
          capMap: {https: ts.httpsCap, serve: ts.running && ts.httpsCap, funnel: false, rawKeys: ts.httpsCap ? ['https'] : []},
          serve: {
            active: ts.serveActive,
            ...(ts.serveActive ? {url: ts.serveUrl, httpsPort: 8443, localPort: 21531} : {}),
            routes: ts.serveActive && ts.serveUrl ? [{port: 8443, url: ts.serveUrl, target: 'http://127.0.0.1:21531'}] : [],
          },
        };
      }
      case 'remoteControl.tailscaleServe': {
        const enable = input.action === 'enable';
        tailscaleState = {...tailscaleState, serveActive: enable, serveUrl: enable ? `https://${tailscaleState.dnsName ?? 'studio.tailnet.ts.net'}:8443` : undefined};
        return {
          installed: tailscaleState.installed,
          binaryPath: '/opt/homebrew/bin/tailscale',
          backendState: 'Running',
          running: true,
          dnsName: tailscaleState.dnsName ?? 'studio.tailnet.ts.net',
          tailscaleIPs: ['100.64.0.12'],
          capMap: {https: true, serve: true, funnel: false, rawKeys: ['https']},
          serve: {
            active: enable,
            ...(enable && tailscaleState.serveUrl ? {url: tailscaleState.serveUrl, httpsPort: 8443, localPort: 21531} : {}),
            routes: enable && tailscaleState.serveUrl ? [{port: 8443, url: tailscaleState.serveUrl, target: 'http://127.0.0.1:21531'}] : [],
          },
        };
      }
      case 'remoteControl.routeStatus':
        return routeState;
      case 'remoteControl.probeRoutes':
        routeState = {
          ...routeState,
          activeRoute: 'lan',
          routes: [
            {route: 'lan', available: true, reachable: true, latencyMs: 2, endpoint: '192.168.1.20:21530', lastCheckedAt: new Date().toISOString()},
            {route: 'tailscale', available: tailscaleState.installed, reachable: tailscaleState.running, ...(tailscaleState.running ? {latencyMs: 14} : {}), endpoint: tailscaleState.serveUrl ?? '100.64.0.12:21530', lastCheckedAt: new Date().toISOString()},
            {route: 'relay', available: true, reachable: true, latencyMs: 39, endpoint: 'https://relay.withaux.com', lastCheckedAt: new Date().toISOString()},
          ],
        };
        return routeState;
      case 'remoteControl.setRoutePolicy': {
        const preferred = (input.preferredRoute as 'auto' | 'lan' | 'tailscale' | 'relay' | undefined) ?? routeState.preferredRoute;
        const alwaysOn = (input.alwaysOn as boolean | undefined) ?? routeState.alwaysOn;
        const base: ('lan' | 'tailscale' | 'relay')[] = ['lan', 'tailscale', 'relay'];
        const order = preferred === 'auto' ? base : [preferred, ...base.filter(r => r !== preferred)];
        routeState = {...routeState, alwaysOn, preferredRoute: preferred, order, ...(alwaysOn && !routeState.learnedRoute ? {learnedRoute: 'lan'} : {})};
        return routeState;
      }
      case 'code.sshHosts':
        return {
          hosts: sshHosts,
          bindings: sshBindings,
          forwards: [],
          connectedHostIds: sshConnected,
          configHosts: [{alias: 'gpu-box', hostName: '100.64.0.42', user: 'dev', source: 'ssh-config'}],
        };
      case 'code.sshHostKeys':
        return {keys: (options.sshHostKeys ?? []).map(key => ({...key, on: !!sentKeys.get(input.hostId as string)?.has(key.provider)}))};
      case 'code.sshSetHostKey': {
        const sent = sentKeys.get(input.hostId as string) ?? new Set<string>();
        if (input.on) sent.add(input.provider as string); else sent.delete(input.provider as string);
        sentKeys.set(input.hostId as string, sent);
        return {sendKeys: [...sent]};
      }
      case 'code.sshSaveHost': {
        const id = (input.id as string | undefined) ?? `ssh-${sshHosts.length + 1}`;
        const saved = {
          id,
          name: String(input.name),
          host: String(input.host),
          ...(input.user ? {user: String(input.user)} : {}),
          ...(input.port ? {port: Number(input.port)} : {}),
          ...(input.defaultPath ? {defaultPath: String(input.defaultPath)} : {}),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const exists = sshHosts.some(h => h.id === id);
        sshHosts = exists ? sshHosts.map(h => h.id === id ? saved : h) : [...sshHosts, saved];
        return {host: saved};
      }
      case 'code.sshDeleteHost':
        sshHosts = sshHosts.filter(h => h.id !== input.hostId);
        sshConnected = sshConnected.filter(id => id !== input.hostId);
        return {deleted: true};
      // ── SSH Projects: begin ──
      case 'code.sshBrowseFolders': {
        if (options.sshHost === 'slow') return new Promise(() => {});
        const folder = String(input.path ?? '~').replace(/^~(?=\/|$)/, '/home/dev').replace(/\/+$/, '') || '/';
        if (!(folder in sshFolders)) throw new Error(`${folder} isn’t a folder on ${sshHosts.find(h => h.id === input.hostId)?.name ?? 'the host'}.`);
        return {path: folder, home: '/home/dev', parent: folder === '/' ? null : folder.slice(0, folder.lastIndexOf('/')) || '/', folders: sshFolders[folder]};
      }
      // ── SSH Projects: end ──
      case 'code.sshTestHost': {
        if (options.sshHost === 'unreachable') return {ok: false, latencyMs: 10_004, socketPath: '', error: sshFailures.unreachable, failure: {kind: 'unreachable', message: sshFailures.unreachable}};
        if (options.sshHost === 'auth') return {ok: false, latencyMs: 212, socketPath: '', error: sshFailures.auth, failure: {kind: 'auth', message: sshFailures.auth}};
        const id = String(input.hostId);
        if (!sshConnected.includes(id)) sshConnected = [...sshConnected, id];
        return {ok: true, latencyMs: 18, socketPath: `/tmp/aux-ssh-501/c-${id}.sock`, os: 'Linux', arch: 'x86_64', hostname: 'gpu-box'};
      }
      case 'code.sshDisconnect':
        sshConnected = sshConnected.filter(id => id !== input.hostId);
        return {closed: true};
      case 'code.sshDetectProjects':
        return {projects: [{path: '/home/dev/code/aux-eval', name: 'aux-eval', isGit: true, branch: 'main'}, {path: '/home/dev/code/trainer', name: 'trainer', isGit: true, branch: 'feat/v2'}]};
      case 'code.sshCreateProject': {
        const id = String(input.id || input.name).toLowerCase();
        const made = {id, name: String(input.name), color: String(input.color || 'mono'), workspacePath: `ssh://${encodeURIComponent(String(input.hostId))}${String(input.remotePath)}`, lastActiveAt: new Date().toISOString()};
        projects = [...projects, made];
        sshBindings = {...sshBindings, [id]: {projectId: id, hostId: String(input.hostId), remotePath: String(input.remotePath)}};
        return {project: made, binding: sshBindings[id]};
      }
      // SSH Projects: a Project's folder changed to another on a host.
      case 'code.sshMoveProject': {
        const id = String(input.projectId), workspacePath = `ssh://${encodeURIComponent(String(input.hostId))}${String(input.remotePath)}`;
        projects = projects.map(project => project.id === id ? {...project, workspacePath} : project);
        sshBindings = {...sshBindings, [id]: {projectId: id, hostId: String(input.hostId), remotePath: String(input.remotePath)}};
        return {project: projects.find(project => project.id === id), binding: sshBindings[id]};
      }
      case 'routines.list':
        return routines;
      case 'routines.get':
        return {...routines.find(routine => routine.id === input.routineId), prompt: 'Summarize what changed overnight.', deviceId: 'mac-1'};
      case 'routines.create':
        routines = [...routines, {id: `r${routines.length + 1}`, name: input.name as string, environment: 'device', status: 'active', revision: 1, appliedRevision: 1, rrule: input.rrule as string}];
        return routines.at(-1);
      case 'routines.update':
        return void (routines = routines.map(routine => (routine.id === input.routineId ? {...routine, ...(input.status ? {status: input.status as Routine['status']} : {}), ...(input.name ? {name: input.name as string} : {})} : routine)));
      case 'routines.delete':
        return void (routines = routines.filter(routine => routine.id !== input.routineId));
      case 'routines.getTriggers':
      case 'routines.setTriggers': {
        if (!options.proactive) return null;
        const id = String(input.routineId);
        const current = triggers.get(id) ?? {routineId: id, webhook: {enabled: false, secret: 'preview-webhook-placeholder', url: `${DAEMON_ORIGIN}/routines/${id}/webhook`}, fileWatch: null, gitEvent: null, channelDelivery: null};
        if (path === 'routines.getTriggers') return current;
        const {accountId: _, routineId: __, webhook, fileWatch, gitEvent, ...rest} = input as {accountId: unknown; routineId: unknown; webhook?: {enabled: boolean; rotateSecret?: boolean}; fileWatch?: object | null; gitEvent?: object | null};
        // The daemon fills the defaults it was not sent.
        const next = {...current, ...rest, ...(fileWatch === undefined ? {} : {fileWatch: fileWatch && {debounceMs: 1500, ...fileWatch}}), ...(gitEvent === undefined ? {} : {gitEvent: gitEvent && {pollIntervalMs: 60_000, ...gitEvent}}), ...(webhook ? {webhook: {...(current.webhook as object), enabled: webhook.enabled, ...(webhook.rotateSecret ? {secret: `preview-rotated-${Date.now().toString(16)}`} : {})}} : {})};
        triggers.set(id, next);
        return next;
      }
      case 'routines.getHeartbeat':
        return options.proactive ? heartbeat : null;
      case 'routines.setHeartbeat': {
        if (!options.proactive) return null;
        const {accountId: _, projectId: __, cwd: ___, ...change} = input;
        return (heartbeat = {...heartbeat, ...change});
      }
      case 'routines.runHeartbeatNow':
        if (!options.proactive) return null;
        heartbeat = {...heartbeat, lastRunAt: Date.now(), lastStatus: 'alert', lastSummary: 'The main build failed on lint.'};
        return {ran: true, status: 'alert', summary: 'The main build failed on lint.', sessionId: null, ranAt: Date.now()};
      case 'routines.playbookLink':
        return routinePlaybookLinks.get(String(input.routineId)) ?? null;
      case 'routines.setPlaybookLink': {
        const rid = String(input.routineId);
        const given = input.link as RoutinePlaybookLink | null | undefined;
        if (!given?.playbookId) {
          routinePlaybookLinks.delete(rid);
          return null;
        }
        const pb = computerPlaybooks.find(item => item.id === given.playbookId);
        const link: RoutinePlaybookLink = {
          playbookId: given.playbookId,
          playbookName: pb?.name,
          ...(given.params ? {params: given.params} : {}),
          selfHeal: given.selfHeal !== false,
        };
        routinePlaybookLinks.set(rid, link);
        return link;
      }
      case 'inbox.overview':
        return {
          notificationGrants: grants.map(origin => ({origin, grantedAt: Date.now() - 3 * 86_400_000})),
          messages: [
            {content: 'Your order has shipped.\nTrack it from your account page whenever you like, and tell us if anything looks wrong with the delivery window we gave you at checkout.', from: {name: 'Shop'}, source: 'web-push', receivedAt: Date.now() - 600_000, deliveryState: 'delivered'},
            {content: 'New sign-in from a Mac', from: {name: 'Mail'}, source: 'web-push', receivedAt: Date.now() - 7_200_000, deliveryState: 'pending'},
            {content: 'Build failed on main', source: 'web-push', receivedAt: Date.now() - 86_400_000, deliveryState: 'failed'},
            {content: 'From Aux itself', from: {id: 'aux-extension-id'}, source: 'web-push', receivedAt: Date.now(), deliveryState: 'delivered'},
          ],
        };
      case 'inbox.revokeNotificationGrant':
        return void (grants = grants.filter(origin => origin !== input.origin));
      case 'audioBrain.list': return {sessions: [recording], total: 1};
      case 'audioBrain.tags': return {tags: [], series: []};
      case 'audioBrain.get': return {...recording};
      case 'audioBrain.search': return {hits: []};
      case 'audioBrain.updateSession': return {session: {...Object.assign(recording, input)}};
      case 'sessions.list':
        return Array.from({length: 60}, (_, at) => ({id: `s${at}`, createdAt: Date.now() - ((at * at * 7) % 130) * 86_400_000}));
      case 'onboarding.analyzeUserApps':
        return {apps: ['github.com', 'mail.google.com', 'linear.app', 'figma.com', 'notion.so', 'docs.google.com', 'calendar.google.com'].map((host, at) => ({host, score: 90 - at * 9, activeDays: 28 - at * 3})), scannedVisits: 18_422, window: {days: 30}, droppedHosts: 311};
      case 'fullDiskAccess.check':
        return {status: options.hasFullDiskAccess ? 'granted' : 'not_detected'};
      case 'fullDiskAccess.request':
        return {completed: options.hasFullDiskAccess === true};
      case 'chats.computerPlaybooks':
        return computerPlaybooks;
      case 'chats.forgetComputerPlaybook':
        computerPlaybooks = computerPlaybooks.filter(playbook => playbook.id !== (input as {id: string}).id);
        return {ok: true};
      case 'playbooks.list':
        return computerPlaybooks;
      case 'playbooks.get':
        return computerPlaybooks.find(playbook => playbook.id === input.id || playbook.slug === input.id) ?? null;
      case 'playbooks.delete':
        computerPlaybooks = computerPlaybooks.filter(playbook => playbook.id !== (input as {id: string}).id);
        return {ok: true};
      case 'playbooks.run': {
        const target = computerPlaybooks.find(playbook => playbook.id === input.id || playbook.slug === input.id);
        if (!target) throw new Error('Playbook not found');
        return {
          ok: true,
          runId: 'run-stand-in',
          playbookId: target.id,
          playbookName: target.name,
          status: 'ok',
          durationMs: target.stats?.lastDurationMs ?? 620,
          llmCalls: 0,
          repaired: false,
          steps: target.steps.map((step, index) => ({index, domain: step.domain, intent: step.intent, status: 'ok', durationMs: 120})),
        };
      }
      case 'playbooks.revertRepair': {
        computerPlaybooks = computerPlaybooks.map(playbook =>
          playbook.id === input.id ? {...playbook, repairs: (playbook.repairs ?? []).slice(0, -1)} : playbook,
        );
        return computerPlaybooks.find(playbook => playbook.id === input.id) ?? null;
      }
      case 'playbooks.teachStatus':
        return teachStatus;
      case 'playbooks.teachStart':
        teachStatus = {active: true, sessionId: 'teach-stand-in', startedAt: Date.now(), space: 'home', stepCount: 0, steps: []};
        return teachStatus;
      case 'playbooks.teachStop': {
        const captured = teachStatus.steps;
        teachStatus = {active: false, stepCount: 0, steps: []};
        if (!captured.length) return {saved: false};
        const created: CompiledPlaybook = {
          id: `taught-${Date.now()}`,
          slug: 'recorded-fast-action',
          name: 'Recorded fast action',
          kind: 'browser',
          space: 'home',
          target: 'https://reports.example',
          params: [],
          steps: captured,
          stats: {runs: 0},
        };
        computerPlaybooks = [created, ...computerPlaybooks];
        return {saved: true, playbook: created};
      }
      case 'playbooks.teachCancel':
        teachStatus = {active: false, stepCount: 0, steps: []};
        return {ok: true};
      case 'memory.indexStatus':
        return options.indexStatus ?? {phase: 'ready', updatedAt: Date.now() - 300_000, indexedChunks: 12_345};
      case 'projects.list':
        return projects;
      case 'projects.defaultWorkspacePath':
        return {projectId: input.projectId, projectsDir: '/Users/someone/Aux/projects', workspacePath: `/Users/someone/Aux/projects/${input.projectId as string}`, defaultWorkspacePath: `/Users/someone/Aux/projects/${input.projectId as string}`};
      case 'projects.create':
        projects = [...projects, {id: String(input.name).toLowerCase(), name: input.name as string, lastActiveAt: new Date().toISOString()}];
        return projects.at(-1);
      case 'projects.archive':
        return void (projects = projects.map(project => (project.id === input.projectId ? {...project, archivedAt: new Date().toISOString()} : project)));
      case 'projects.unarchive':
        return void (projects = projects.map(project => (project.id === input.projectId ? {...project, archivedAt: null} : project)));
      case 'projects.delete':
        return void (projects = projects.filter(project => project.id !== input.projectId));
      case 'sessions.listPreviewItems':
        return chats.slice(input.cursor as number, (input.cursor as number) + (input.limit as number));
      case 'sessions.unarchive':
      case 'sessions.delete':
        return void (chats = chats.filter(chat => chat.id !== input.sessionId));
      case 'collections.list':
        return collections;
      // The sidebar's Share of a set of tabs, as the daemon keeps it: a new link, newest first.
      case 'collections.share': {
        const source = input.source as {kind: 'tabs'; title: string; tabs: unknown[]};
        const id = 'NeWlYsHaReDfRoMtHeSiDe01';
        collections = {...collections, shared: [{id, url: `https://share.withaux.com/c/${id}`, kind: 'tabs', title: source.title, icon: '', itemCount: source.tabs.length, updatedAt: '2026-12-03T10:00:00Z', live: false, sourceHere: null, held: null, keptBy: null, followers: 0, opens: 0, recentOpens: 0}, ...collections.shared]};
        return {ok: true, id, url: `https://share.withaux.com/c/${id}`, title: source.title, kind: 'tabs', itemCount: source.tabs.length, created: true};
      }
      case 'collections.stop':
        collections = {...collections, shared: collections.shared.filter(row => row.id !== input.id)};
        return {ok: true};
      case 'collections.unfollow':
        collections = {...collections, following: collections.following.filter(row => row.id !== input.id)};
        return {ok: true};
      case 'collections.refresh':
        return {updated: 0};
      case 'collections.preview':
        if (input.id === 'stopped') throw Object.assign(new Error('This collection is no longer shared.'), {code: 'PRECONDITION_FAILED'});
        return {id: input.id, url: `https://share.withaux.com/c/${String(input.id)}`, revision: 3, updatedAt: '2026-12-03T09:00:00Z', itemCount: 14, following: null, document: {format: 'aux.collection', version: 1, kind: 'space', title: 'Lisbon trip', icon: '🏝️',
          pinned: [{key: 'p1', type: 'link', title: 'Flights', url: 'https://www.google.com/travel/flights'}],
          items: [{key: 'f1', type: 'folder', title: 'Places to stay', children: [{key: 'l1', type: 'link', title: 'Memmo Alfama Hotel, a quiet terrace over the river with a very long name', url: 'https://www.memmohotels.com/alfama'}, {key: 'l2', type: 'link', title: 'Airbnb', url: 'https://www.airbnb.com/s/Lisbon'}]},
            ...Array.from({length: 11}, (_, at) => ({key: `x${at}`, type: 'link', title: `Restaurant ${at + 1}`, url: `https://restaurant${at + 1}.example/`}))]}};
      case 'collections.add':
        return {spaceId: 'home'};
      case 'mini.clipboardStatus':
        return {available: true, watching: miniClipboard.enabled, config: miniClipboard, count: miniClipCount, retentionChoices: [1, 7, 30, 90, 365]};
      case 'mini.clipboardConfigure':
        calls.push([path, input]);
        miniClipboard = {...miniClipboard, ...(input as Partial<typeof miniClipboard>)};
        return {config: miniClipboard};
      case 'mini.clipboardClear':
        calls.push([path, input]);
        miniClipCount = 2;
        return {removed: 40};
      case 'mini.scripts':
        return {folders: miniScriptFolders, defaultFolder: '/Users/robin/Library/Application Support/Aux/Script Commands',
          commands: miniScriptFolders.length ? [{path: miniScriptFolders[0] + '/say-hello.sh', title: 'Say Hello', mode: 'compact', needsConfirmation: false, arguments: []}] : []};
      case 'mini.setScriptFolders':
        calls.push([path, input]);
        miniScriptFolders = [...(input as {folders: string[]}).folders];
        return {folders: miniScriptFolders};
      case 'mini.revealScriptFolder':
        calls.push([path, input]);
        return {ok: true};
      case 'liveFolders.list':
        // Recorded, unlike other lists: whether it asks how GitHub is reached afresh matters.
        calls.push([path, input]);
        return liveFolders;
      case 'liveFolders.preview': {
        const source = input.source as LiveSource;
        if (source.kind === 'feed' && source.url.includes('missing')) throw new Error('No feed was found at this address.');
        const items = Array.from({length: 8}, (_, at) => ({key: `i${at}`, title: at === 1 ? 'A headline long enough to be cut with an ellipsis in the dialog’s short list of what the feed holds' : `Story ${at + 1}`, url: `https://news.example/${at + 1}`}));
        return source.kind === 'feed' && !source.url.endsWith('.xml')
          ? {source: {kind: 'feed', url: `${source.url.replace(/\/$/, '')}/feed.xml`}, title: 'Example News', items, feeds: [{url: `${source.url.replace(/\/$/, '')}/feed.xml`, title: 'Example News', type: 'rss'}, {url: `${source.url.replace(/\/$/, '')}/comments.xml`, title: 'Comments', type: 'atom'}]}
          : {source, title: source.kind === 'feed' ? 'Example News' : defaultTitle(source), items, feeds: []};
      }
      case 'liveFolders.create': {
        const source = input.source as LiveSource, space = liveFolders.spaces.find(each => each.spaceId === input.spaceId);
        liveFolders = {...liveFolders, folders: [...liveFolders.folders, liveRow({id: `l${liveFolders.folders.length + 1}`, title: (input.title as string | undefined) ?? defaultTitle(source), source, spaceId: space?.spaceId, spaceName: space?.name, state: 'checking', checkedAt: undefined, items: 0})]};
        return {id: liveFolders.folders.at(-1)!.id, entryId: liveFolders.folders.at(-1)!.entryId, waiting: options.liveFolders === 'deferring'};
      }
      case 'liveFolders.place': {
        const space = liveFolders.spaces.find(each => each.spaceId === input.spaceId), waiting = options.liveFolders === 'deferring';
        if (!waiting) liveFolders = {...liveFolders, folders: liveFolders.folders.map(row => (row.id === input.id ? {...row, spaceId: space!.spaceId, spaceName: space!.name, present: true, state: 'checking'} : row))};
        return {waiting};
      }
      case 'liveFolders.update':
        return void (liveFolders = {...liveFolders, folders: liveFolders.folders.map(row => (row.id === input.id ? {...row, source: input.source as LiveSource, label: sourceLabel(input.source as LiveSource)} : row))});
      case 'liveFolders.remove':
        return void (liveFolders = {...liveFolders, folders: liveFolders.folders.filter(row => row.id !== input.id)});
      case 'liveFolders.markRead':
        return void (liveFolders = {...liveFolders, folders: liveFolders.folders.map(row => (row.id === input.id ? {...row, unread: 0} : row))});
      case 'liveFolders.refresh':
        return undefined;
      case 'liveFolders.setGithubToken':
        liveFolders = {...liveFolders, github: input.token === null ? {via: 'none', tokenSaved: false} : {via: 'token', login: 'octocat', tokenSaved: true}};
        return liveFolders.github;
      case 'spaces.export':
        return input.format === 'bookmarks' ? {fileName: 'Aux Spaces bookmarks.html', mimeType: 'text/html', text: '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n'} : {fileName: 'Aux Spaces.auxspaces', mimeType: 'application/json', text: '{"format":"aux.spaces"}\n'};
      case 'spaces.import':
        return {spaces: (input.indexes as number[]).map(index => ({spaceId: `imported-${index}`, name: `Imported ${index + 1}`, sync: true})), deferred: 0, refused: 0, linksLeftOut: 0};
      case 'spaces.list':
        return {syncing: true, spaces: spacesList};
      case 'neuralFilter.getState':
        return {...neuralFilterState, totalRules: neuralFilterState.rules.length};
      case 'neuralFilter.setEnabled':
        neuralFilterState = {...neuralFilterState, enabled: Boolean(input.enabled)};
        return {...neuralFilterState, totalRules: neuralFilterState.rules.length};
      case 'neuralFilter.setSensitivity':
        neuralFilterState = {...neuralFilterState, sensitivity: input.sensitivity as 'relaxed' | 'balanced' | 'strict'};
        return {...neuralFilterState, totalRules: neuralFilterState.rules.length};
      case 'neuralFilter.addRule': {
        const text = String(input.text ?? '').trim();
        const rule = {
          id: `nf-${neuralFilterState.rules.length + 1}`,
          text,
          label: text.replace(/^(?:mute|hide|filter)\s+/i, ''),
          scope: input.scope === 'space' ? 'space' as const : 'global' as const,
          ...(typeof input.spaceId === 'string' ? {spaceId: input.spaceId} : {}),
          enabled: true,
          hasEmbedding: true,
        };
        neuralFilterState = {...neuralFilterState, rules: [...neuralFilterState.rules, rule]};
        return {rule, state: {...neuralFilterState, totalRules: neuralFilterState.rules.length}};
      }
      case 'neuralFilter.updateRule':
        neuralFilterState = {
          ...neuralFilterState,
          rules: neuralFilterState.rules.map(rule => (rule.id === input.id ? {...rule, ...(typeof input.enabled === 'boolean' ? {enabled: input.enabled} : {})} : rule)),
        };
        return {rule: neuralFilterState.rules.find(rule => rule.id === input.id), state: {...neuralFilterState, totalRules: neuralFilterState.rules.length}};
      case 'neuralFilter.removeRule':
        neuralFilterState = {...neuralFilterState, rules: neuralFilterState.rules.filter(rule => rule.id !== input.id)};
        return {removed: true, state: {...neuralFilterState, totalRules: neuralFilterState.rules.length}};
      default:
        return null;
    }
  };
  const get = async (path: string) => (calls.push(['daemon.get', path]), null);
  // The avatar upload answers with the profile, as the daemon's /auth/me/avatar does.
  const upload = async (path: string) => (calls.push(['daemon.upload', path]), (profileUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), new Response(JSON.stringify(await answer('accounts.auth.me', {})), {status: 200}));
  const daemon = {binding: async () => ({accountId: 4, browserProfile: null}), query: answer, mutate: answer, get, upload} as unknown as Daemon;
  const toaster = createToaster();
  const {subscribe, emit} = events();
  return {
    calls,
    emit,
    accountId: '4',
    daemon,
    subscribe,
    settings: createDaemonSettings(daemon, toaster, undefined, subscribe),
    toaster,
    prefs: options.missingPrefs === 'all' ? undefined : prefs,
    popup: options.hasMiniPopup === false ? undefined : popup,
    importer: options.hasImporter ? standInImporter([IMPORT_SOURCES.chrome, options.safariReadsBookmarks ? {...IMPORT_SOURCES.safari, readsBookmarks: true} : IMPORT_SOURCES.safari, BOOKMARKS_SOURCE], calls, undefined, [...(options.completedImports ?? [])]) : undefined,
    profile: {get: async key => profileValues[key], set: async (key, value) => (calls.push(['profile.set', key, value]), await wait(), failIf('profile.set'), void (profileValues[key] = value)), resetRanking: async () => {}},
    localStorage: {getItem: key => local[key] ?? null, setItem: (key, value) => void (local[key] = value), removeItem: key => void delete local[key]},
    manifestVersion: '2.0.0',
    isMac: true,
    health: async () => (options.health === undefined ? {version: '2.0.0', startedAt: 1} : options.health),
    query: options.query ?? new URLSearchParams(),
    navigate: options.navigate ?? (() => {}),
    open: address => void calls.push(['open', address]),
    replaceWith: address => void calls.push(['replaceWith', address]),
    openPopup: async address => void calls.push(['openPopup', address]),
    fetchHelp: async name => `# ${name}\n\nSend this to your assistant:\n\n\`\`\`text\nConnect to the Aux browser of {{email}} on {{deviceName}} through Remote Control.\n\`\`\`\n`,
    copy: async text => void calls.push(['copy', text]),
    saveFile: (filename, content) => void calls.push(['saveFile', filename, content.length]),
    adblock: options.hasAdblock === false ? undefined : adblock,
    browser: {
      removeData: async (removeOptions, kinds) => (calls.push(['browsingData.remove', removeOptions, kinds]), await wait(), failIf('browsingData.remove')),
      historyUrls: async () => ['https://www.example.com/a', 'https://news.example/b', 'https://example.com/c'],
      cookieDomains: async () => ['.example.com', 'news.example', 'shop.example'],
      downloadsSince: async () => 4,
      thirdPartyCookies: {get: async () => ({value: cookiesAllowed, levelOfControl: options.cookieControl ?? 'controllable_by_this_extension'}), set: async value => (calls.push(['thirdPartyCookies.set', value]), failIf('thirdPartyCookies.set'), void (cookiesAllowed = value))},
      ...(options.liveTabs ? liveTabs(options.liveTabs, options.attachFails, calls) : {}),
    },
    extensionId: 'aux-extension-id',
    favicon: () => 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 8 8%22%3E%3Crect width=%228%22 height=%228%22 rx=%222%22 fill=%22%23888%22/%3E%3C/svg%3E',
    bridge: async (command, parameters) => (calls.push([command, parameters]), failIf(command), {revoked: true}),
    host: options.host ?? {},
    experimentChanged: () => void calls.push(['experimentChanged']),
  };
}

/** chrome.tabs over a fixed list, and a webview that notes what it attached. */
function liveTabs(open: OpenTab[], attachFails: string | undefined, calls: unknown[][]): Pick<BrowserData, 'tabs' | 'webview'> {
  return {
    tabs: {list: async () => (calls.push(['tabs.query']), open), current: async () => 9, onChange: () => () => {}},
    webview: () =>
      Object.assign(document.createElement('div'), {
        attachTab: async (tabId: number) => {
          calls.push(['webview.attachTab', tabId]);
          if (attachFails) throw new Error(attachFails);
        },
      }),
  };
}
