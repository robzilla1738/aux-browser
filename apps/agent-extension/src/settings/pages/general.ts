import {clearSearchVectors} from '../../search/semantic-cache.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const NEW_TAB_MODE_KEY = 'aux.new-tab.omnibox-mode.v2';
export const SCREENSHOT_KEY = 'aux.capture.enabled.v2';
export const SERVICE_LAG_KEY = 'aux.settings.backgroundServiceLag.v2';

export const ROWS = {
  searchEngine: {title: t('Default search engine'), description: t('Used for searches from the address bar'), terms: ['google', 'duckduckgo', 'search provider']},
  linkRouting: {title: t('Link routing'), description: t('Choose a Space for sites you open from other apps.'), terms: ['external links', 'open links in space', 'url rules']},
  tabCleanup: {title: t('Tab cleanup'), description: t('Choose whether inactive, unpinned tabs are cleaned up automatically.')},
  newTabMode: {title: t('New tab mode'), description: t('Open new tabs in Search or Aux')},
  resetSearchRanking: {title: t('Reset learned search ranking'), description: t('Clear the ranking signals learned on this Mac'), terms: ['launcher', 'search', 'ranking', 'reset']},
  confirmQuit: {title: t('Ask before quitting'), description: t('Hold ⌘Q to quit, so a stray press doesn’t close Aux.')},
  menuBarItem: {title: t('Show Aux in the menu bar'), description: t('Chats that need you and chats at work, a click away.'), terms: ['menu bar', 'menubar', 'status item', 'tray']},
  downloadFolder: {title: t('Download folder'), terms: ['location', 'save files', 'downloads directory']},
  askDownload: {title: t('Ask where to save each file'), terms: ['downloads', 'save as']},
  downloadNames: {
    title: t('Name downloads for me'),
    description: t('Let your selected model rename generic downloads from the filename and page.'),
    terms: ['rename files', 'download filenames', 'smart downloads'],
  },
  autoPip: {title: t('Auto Picture-in-Picture'), description: t('Show floating player when switching from a video tab')},
  liveCaption: {title: t('Live Caption'), description: t('Captions for speech in videos and audio, made on this Mac')},
  screenshot: {title: t('Screenshot'), description: t('Capture the current page from the right-click menu')},
  screenshotStyle: {title: t('Style'), description: t('How a screenshot looks when you copy, save or drag it. The card after a capture can change it for that one.'), terms: ['background', 'backdrop', 'frame', 'transparent']},
  screenshotColor: {title: t('Background color')},
  screenshotPadding: {title: t('Padding'), description: t('Room around the picture'), terms: ['margin', 'inset']},
  screenshotRadius: {title: t('Corner radius'), description: t('Rounds the picture’s corners'), terms: ['rounded', 'corners']},
  screenshotShadow: {title: t('Shadow'), description: t('A soft shadow under the picture when it has room around it')},
  languages: {title: t('Preferred languages')},
  spellCheck: {title: t('Spell check'), description: t('Check spelling as you type')},
  importBookmarks: {title: t('Import bookmarks'), description: t('Bring bookmarks from another browser into Aux.')},
  importBrowser: {title: t('Import from another browser'), description: t('Bring your bookmarks, history, and other supported browser data into Aux.')},
  setupAgain: {title: t('Run setup again'), description: t('Import from another browser, connect your password manager and models, and choose the finishing touches.')},
  browser: {title: t('Browser'), terms: ['update', 'updates', 'check for updates']},
  automaticUpdates: {title: t('Install updates automatically'), description: t('Download new versions in the background and install them when you quit Aux.')},
  agentClis: {title: t('Agent CLIs'), description: t('Check and update installed coding CLIs on this Mac.'), terms: ['cli', 'claude', 'codex', 'gemini', 'homebrew', 'update']},
  service: {title: t('Background service')},
  troubleshoot: {title: t('Troubleshoot Aux'), terms: ['diagnostics', 'help', 'support']},
} as const;

export const GENERAL: PageDefinition = {
  page: 'general',
  title: t('General'),
  terms: ['default browser', 'make default', 'set default browser'],
  sections: [
    {title: t('Search & tabs'), fields: [ROWS.searchEngine, ROWS.newTabMode, ROWS.resetSearchRanking, ROWS.linkRouting, ROWS.tabCleanup], terms: ['preferences']},
    {title: t('Browsing & media'), fields: [ROWS.confirmQuit, ROWS.menuBarItem, ROWS.downloadFolder, ROWS.askDownload, ROWS.downloadNames, ROWS.autoPip, ROWS.liveCaption]},
    {title: t('Language'), fields: [ROWS.languages, ROWS.spellCheck]},
    // A row per installed app: the section is found by what is done there.
    {title: t('Screenshots'), fields: [ROWS.screenshot, ROWS.screenshotStyle, ROWS.screenshotColor, ROWS.screenshotPadding, ROWS.screenshotRadius, ROWS.screenshotShadow], terms: ['capture', 'screen shot']},
    {title: t('Apps'), fields: [], terms: ['web apps', 'installed apps', 'install as app', 'open app', 'uninstall app', 'dock']},
    {title: t('Import'), fields: [ROWS.importBookmarks, ROWS.importBrowser, ROWS.setupAgain]},
    {title: t('About Aux'), fields: [ROWS.browser, ROWS.automaticUpdates, ROWS.agentClis, ROWS.service, ROWS.troubleshoot]},
  ],
};

/** A page installed as an app (`auxBrowserPreferences.listWebApps`): where it starts, and its icon as a PNG data URL, or
 * empty when it has none of the size. */
export type WebApp = {id: string; name: string; url: string; canUninstall: boolean; icon: string};

/** By name, as Finder lists ~/Applications. */
export const sortedApps = (apps: readonly WebApp[]): WebApp[] => [...apps].sort((a, b) => a.name.localeCompare(b.name, undefined, {sensitivity: 'base'}) || a.id.localeCompare(b.id));

/** The site an app is from, as its row says it: the host it starts on, without a leading www. */
export const appSite = (url: string) => new URL(url).host.replace(/^www\./, '');

export type DefaultBrowserState = {isDefault: boolean; canSet: boolean; policyDisabled: boolean};

/** The banner's line, or nothing when there is no banner to show. */
export const bannerText = (state: DefaultBrowserState | undefined): string | undefined =>
  !state || state.isDefault ? undefined : state.policyDisabled ? t('Default browser is managed by your organization') : t('Aux works best as your default browser');

export type Language = {code: string; displayName: string};

/** The first two languages' names, then how many more. */
export function languageSummary(codes: readonly string[], supported: readonly Language[]): string {
  if (!codes.length) return t('No preferred languages');
  const names = codes.map(code => supported.find(language => language.code === code)?.displayName ?? code);
  return `${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2} more` : ''}`;
}

/** What Save sends: no duplicates, and nothing the browser does not support. */
export const languagesToSave = (chosen: readonly string[], supported: readonly Language[]): string[] => [...new Set(chosen)].filter(code => supported.some(language => language.code === code));

export const canSaveLanguages = (chosen: readonly string[], saved: readonly string[], isSaving: boolean): boolean => !isSaving && chosen.length > 0 && (chosen.length !== saved.length || chosen.some((code, index) => code !== saved[index]));

/** An agent CLI's row in Agent CLIs: its version, and the upstream release when the daemon knows a newer one. */
export type CliVersion = {version: string | null; needsUpdate: boolean; latestVersion?: string | null; latestSource?: string | null; updateAvailable?: boolean};
const shownVersion = (version: string) => `v${version.replace(/^v/, '')}`;
export function cliVersionLine(cli: CliVersion): {line: string; hint?: string} {
  const current = cli.version ? shownVersion(cli.version) : t('Version unknown');
  const latest = cli.latestVersion ? shownVersion(cli.latestVersion) : undefined;
  if (cli.updateAvailable && latest && latest !== current) return {line: `${current} → ${latest} · ${t('Update available')}`, ...(cli.latestSource ? {hint: t('Latest version from {1}', cli.latestSource)} : {})};
  return {line: [current, cli.needsUpdate ? t('Update recommended') : t('Up to date')].join(' · ')};
}

export type UpdateCheck = {status?: string; message?: string};
/** Sparkle's automatic installs as the browser reports them; a build without the updater has none (`available: false`). */
export type AutomaticUpdates = {available: boolean; enabled: boolean};

const AFTER_BASE: Record<string, string> = {
  updated: t('Aux is up to date.'),
  nearly_updated: t('Restart to finish updating.'),
  deferred: t('Update is deferred.'),
  need_permission_to_update: t('Update requires permission.'),
  checking: t('Checking for updates.'),
  updating: t('Checking for updates.'),
  ...Object.fromEntries(['failed', 'failed_connection_type_disallowed', 'failed_download', 'failed_http', 'failed_offline', 'update_to_rollback_version_disallowed'].map(status => [status, t('Update check failed.')])),
};

/** The Browser row's description (section 6's table). */
export function updateDescription(version: string | undefined, check: UpdateCheck | undefined, hasApi: boolean): string {
  if (!hasApi) return t('Browser update controls unavailable');
  if (check?.message) return check.message;
  if (check?.status === 'disabled_by_admin') return t('Updates are disabled by your administrator.');
  if (check?.status === 'disabled') return t('Aux {1} · local build', version ?? '');
  const base = version ? t('Current version is v{1}', version) : t('Current version unavailable');
  const after = check?.status ? AFTER_BASE[check.status] : undefined;
  return after ? `${base}. ${after}` : base;
}

/** A status that is still moving is asked about again every five seconds. */
export const isMovingStatus = (status: string | undefined): boolean => status === 'checking' || status === 'updating' || status === 'deferred';
export const UPDATE_RECHECK_MS = 5_000;

export type Health = {version: string; startedAt: string | number};
export type RememberedLag = {lag: string; startedAt: string | number};
/** `undefined` while the first answer is pending; `null` when the daemon does not answer. */
export type HealthAnswer = Health | null | undefined;

export const healthPollMs = (answer: HealthAnswer): number => (answer ? 30_000 : 2_000);

/**
 * The Background service row's description, and what to remember. A version mismatch asks for a restart
 * only when it is new, or the daemon is still the process that was running when it was first seen: one that
 * restarted and still differs does not keep asking.
 */
export function serviceDescription(answer: HealthAnswer, manifestVersion: string, browserVersion: string | undefined, remembered: RememberedLag | undefined): {description: string; remember?: RememberedLag} {
  if (answer === undefined) return {description: t('Checking background service version.')};
  if (answer === null) return {description: t('Background service is not responding. Restart Aux.')};
  const running = {description: browserVersion ? t('Aux {1}. Running normally.', browserVersion) : t('Running normally.')};
  if (answer.version === manifestVersion) return running;
  const lag = `${answer.version}→${manifestVersion}`;
  const restart = t('Restart Aux to finish updating the background service.');
  if (remembered?.lag !== lag) return {description: restart, remember: {lag, startedAt: answer.startedAt}};
  return remembered.startedAt === answer.startedAt ? {description: restart} : running;
}


export async function resetSearchRanking(profile: {resetRanking?(): Promise<void>} | undefined): Promise<void> {
  await profile?.resetRanking?.();
  await clearSearchVectors();
}
