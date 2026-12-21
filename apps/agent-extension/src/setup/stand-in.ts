import {BOOKMARKS_FILE, type CompletedImport, type KindId} from './import.ts';
// A setup environment over a made-up browser and daemon, for the document test and the preview. Nothing
// here reaches the browser's settings, another browser's data, or the daemon.
import {nativeSessionsStandIn, type SessionsStandIn} from '../continue/stand-in.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {Api} from '../settings/env.ts';
import {createToaster} from '../settings/toasts.ts';
import type {SetupEnv} from './env.ts';
import type {CliRow} from './clis.ts';
import type {FirstRestore, RestoreAccount, SyncKeyStatus} from './steps.ts';

export type SetupStandIn = {
  path?: string;
  query?: Record<string, string>;
  storage?: Record<string, string>;
  session?: Record<string, string>;
  /** `sync.overview`'s first restore; chats under way, 12 of 40, by default. A list answers one per read, its last one from then on. */
  firstRestore?: FirstRestore | FirstRestore[];
  /** `accounts.auth.syncKeyStatus`: a new account's Mac that keeps its key, with no words saved, by default. A list answers
   * one per read, its last one from then on. */
  keyStatus?: SyncKeyStatus | SyncKeyStatus[];
  /** `accounts.get`: a signed-in cloud account by default; null for none. */
  account?: RestoreAccount | null;
  browsers?: 'none' | 'one' | 'many' | 'more' | 'unavailable';
  /** Safari's bookmarks are readable where Safari keeps them (Full Disk Access), so its import needs no file. */
  safariReadsBookmarks?: true;
  importResult?: ImportResult;
  /** `getOrganizationSettings`' Spaces: Home and Work by default. */
  spaces?: {id: string; name: string; icon?: string; order?: number; color?: string}[];
  /** `getCompletedImports`: the targets already imported; none by default. */
  completedImports?: (CompletedImport | string)[];
  /** `models.listAvailable`: two models by default; none for a person who connected nothing. */
  models?: 'none';
  /** Other tools' sessions (Bring your work). */
  sessions?: SessionsStandIn;
  /** `models.providerCliStatus`'s rows; a row not installed or signed out gets its install or sign-in (CLI_SETUP). */
  agents?: Record<string, CliRow>;
  /** Setup's terminal (`code.terminal*` in the account's own, `~`): what an agent's command prints, how it ends (`exitCode`,
   * null: still running), and how `models.providerCliCheck` finds the agent once it has. Each command connects by default. */
  cliRuns?: Record<string, {output?: string; exitCode?: number | null; after?: Partial<CliRow>}>;
  failing?: Record<string, string>;
  /** Daemon reads whose first ask finds the daemon not answering yet, as a fetch that fails. */
  unreachableOnce?: string[];
  go?: SetupEnv['go'];
  /** A bindable browser profile: the sign-in resolves its account and binds it. */
  profileContext?: Record<string, unknown>;
  /** The profile binds itself (Chromium watching the account registry) instead of through `bind`: only `profileContext`
   * is read, so it shows the sign-in only if that context does. */
  bindsItself?: true;
  /** The account's service session (`GET /auth/access-token`); none, as for a signed-out profile, by default. */
  accessToken?: string;
  /** The password managers found on this Mac (`onboarding.detectPasswordManagers`), Bitwarden in this profile by default. */
  passwordManagers?: {id: string; metadata: {currentProfileInstalled: boolean}}[];
};

/** The install and sign-in the daemon offers each featured agent on a Mac with Homebrew (catalog.mjs). */
const CLI_SETUP: Record<string, {install: string; url: string; login: string}> = {
  'openai-codex': {install: 'brew install --cask codex', url: 'https://developers.openai.com/codex/cli', login: 'codex login'},
  'claude-code': {install: 'brew install --cask claude-code', url: 'https://docs.claude.com/en/docs/claude-code/setup', login: 'claude auth login'},
  'cursor-cli': {install: 'brew install --cask cursor-cli', url: 'https://cursor.com/cli', login: 'agent login'},
  'gemini-cli': {install: 'npm install -g @google/gemini-cli', url: 'https://github.com/google-gemini/gemini-cli', login: 'gemini'},
};
const withSetup = (row: CliRow): CliRow => {
  const known = CLI_SETUP[row.providerId];
  if (!known) return row;
  if (row.state === 'not-installed') return {install: {command: known.install, url: known.url}, ...row};
  return row.state === 'signed-out' ? {login: known.login, ...row} : row;
};
/** The commands an agent's row can run, to find whose a run is. */
const commandsOf = (row: CliRow) => [row.install?.command, row.install?.needs?.command, row.login, row.compatibility?.update];

/** Setup's terminal over the stand-in agents: a run prints its output after the typed line and ends as `cliRuns` says. */
function standInTerminal(rows: () => Record<string, CliRow>, runs: NonNullable<SetupStandIn['cliRuns']>) {
  const shells = new Map<string, {id: number; screen: string; providerId?: string; ended: boolean; exitCode: number | null}>();
  let nextId = 0;
  const shell = (slot: string) => {
    let term = shells.get(slot);
    if (!term) shells.set(slot, (term = {id: ++nextId, screen: 'Last login: today on ttys004\r\n~ % ', ended: true, exitCode: null}));
    return term;
  };
  const read = (slot: string, since: number) => {
    const term = shells.get(slot);
    if (!term) return {open: false, terminal: null, running: false, exitCode: null, data: '', offset: 0, reset: since > 0};
    return {open: true, terminal: term.id, running: true, exitCode: null, data: term.screen.slice(since), offset: term.screen.length, command: term.ended ? null : {label: term.screen.split('% ').at(-1)?.split('\r')[0]}, last: null};
  };
  return {
    terminalOpen: ({slot}: {slot: string}) => ({terminal: shell(slot).id, started: true}),
    // A long poll, as the daemon's: nothing new waits out `wait` (at most a second here) before it answers.
    terminalRead: async ({slot, since = 0, wait = 0}: {slot: string; since?: number; wait?: number}) => {
      if (since >= (shells.get(slot)?.screen.length ?? 0)) await new Promise(resolve => setTimeout(resolve, Math.min(wait, 1_000)));
      return read(slot, since);
    },
    terminalWrite: ({slot, data}: {slot: string; data: string}) => void (shell(slot).screen += String(data).replace(/\r/g, '\r\n')),
    terminalResize: () => ({resized: true}),
    terminalClose: ({slot}: {slot: string}) => ({closed: shells.delete(slot)}),
    terminalRun: ({slot, command}: {slot: string; command: string}) => {
      const term = shell(slot), providerId = Object.values(rows()).find(row => commandsOf(row).includes(command))?.providerId;
      const run = (providerId && runs[providerId]) || {};
      term.providerId = providerId;
      term.ended = run.exitCode !== null;
      term.exitCode = run.exitCode ?? 0;
      term.screen += `${command}\r\n${(run.output ?? '').replace(/\n/g, '\r\n')}${term.ended ? '~ % ' : ''}`;
      return {id: `run-${term.id}`};
    },
    // A long poll too: a command still running answers once `wait` (at most a second here) is out.
    terminalRunResult: async ({slot, id, wait = 0}: {slot: string; id: string; wait?: number}) => {
      if (shells.get(slot)?.ended === false) await new Promise(resolve => setTimeout(resolve, Math.min(wait, 1_000)));
      const term = shells.get(slot);
      return term && {id, done: term.ended, exitCode: term.ended ? term.exitCode : null};
    },
    /** The agent as it stands once its command has run: as `after` says, or connected. */
    check: (providerId: string) => {
      const ran = [...shells.values()].find(term => term.providerId === providerId);
      const row = rows()[providerId] ?? {providerId, state: 'not-installed'};
      if (!ran || (!ran.ended && !runs[providerId]?.after)) return row;
      return ran.ended && ran.exitCode !== 0 ? row : withSetup({...row, state: 'ready', version: '2.1.311', authVerified: true, ...runs[providerId]?.after});
    },
  };
}

const store = (values: Record<string, string>) => ({getItem: (key: string) => values[key] ?? null, setItem: (key: string, value: string) => void (values[key] = value), removeItem: (key: string) => void delete values[key]});

// ---- chrome.auxBrowserImport, as the browser serves it (chromium, aux_browser_import/import_service.cc)

type ImportSource = {id: string; name: string; installed: boolean; profiles: {id: string; name: string; subtitle?: string; encryptedBookmarks?: boolean}[]; categories: string[]; supportedDataKinds: string[]; requiresFileImport?: true; readsBookmarks?: true};
const chromium = (id: string, name: string, profiles: ImportSource['profiles'], more: string[] = []): ImportSource =>
  ({id, name, installed: true, profiles, categories: ['bookmarks', 'history', 'preferences', 'searchEngine', 'passwords', 'cookies'], supportedDataKinds: ['history', 'bookmarks', 'cookies', 'passwords', 'extensions', 'tabs', ...more, 'searchEngine']});
/** The rows in the importer's own order. Safari is its export file and has no profiles; a Firefox profile's id is its folder.
 * The browser lists a bookmarks file after every browser it finds (`BOOKMARKS_SOURCE`). */
export const IMPORT_SOURCES: Record<'chrome' | 'safari' | 'firefox' | 'arc' | 'edge', ImportSource> = {
  chrome: chromium('chrome', 'Google Chrome', [{id: 'Default', name: 'Personal', subtitle: 'person@example.com'}, {id: 'Profile 1', name: 'Work', subtitle: 'Profile 1'}]),
  safari: {id: 'safari', name: 'Safari', installed: true, profiles: [], categories: ['bookmarks', 'history', 'passwords'], supportedDataKinds: ['history', 'bookmarks', 'passwords'], requiresFileImport: true},
  firefox: {id: 'firefox', name: 'Firefox', installed: true, profiles: [{id: '/Users/person/Library/Application Support/Firefox/Profiles/a1b2c3.default-release', name: 'default-release'}], categories: ['bookmarks', 'history', 'cookies', 'passwords'], supportedDataKinds: ['history', 'bookmarks', 'cookies', 'passwords', 'searchEngine']},
  arc: chromium('arc', 'Arc', [{id: 'Default', name: 'Default'}], ['spaces']),
  edge: chromium('edge', 'Microsoft Edge', [{id: 'Default', name: 'Default'}]),
};
/** Any browser's bookmarks as an HTML file, the last row the browser always lists. */
export const BOOKMARKS_SOURCE: ImportSource = {id: BOOKMARKS_FILE, name: 'Bookmarks file (HTML)', installed: true, profiles: [], categories: ['bookmarks'], supportedDataKinds: ['bookmarks'], requiresFileImport: true};
/** Other browsers the importer finds, for looking at each one's picture. */
const MORE_SOURCES = [chromium('aside', 'Aside', [{id: 'Default', name: 'Default', encryptedBookmarks: true}, {id: 'Profile 1', name: 'Work', encryptedBookmarks: true}], ['spaces']), chromium('chatgpt-atlas', 'ChatGPT Atlas', [{id: 'Default', name: 'Default'}]), chromium('comet', 'Comet', [{id: 'Default', name: 'Default'}]), chromium('dia', 'Dia', [{id: 'Default', name: 'Default', encryptedBookmarks: true}]), {id: 'zen', name: 'Zen', installed: true, profiles: [{id: '/Users/person/Library/Application Support/zen/Profiles/z1y2x3.Default (release)', name: 'Default (release)'}], categories: ['bookmarks', 'history', 'cookies', 'passwords'], supportedDataKinds: ['history', 'bookmarks', 'cookies', 'passwords', 'tabs', 'spaces', 'searchEngine']}];
const DATA_KINDS = ['bookmarks', 'history', 'cookies', 'passwords', 'extensions', 'spaces', 'searchEngine', 'tabs'];
const hasBytes = (file: unknown) => (file as {data?: unknown} | undefined)?.data instanceof ArrayBuffer && (file as {data: ArrayBuffer}).data.byteLength > 0;
/** Why the browser refuses these `startImport` options, in its words; nothing when it starts the import. */
function importRefusal(sources: readonly ImportSource[], options: Record<string, unknown>): string | undefined {
  const {sourceId, sourceProfileId, dataKinds, destination} = options;
  const kindsAreValid = Array.isArray(dataKinds) && dataKinds.length > 0 && new Set(dataKinds).size === dataKinds.length && dataKinds.every(kind => DATA_KINDS.includes(kind as string));
  if (typeof sourceId !== 'string' || 'categories' in options || ('dataKinds' in options && !kindsAreValid) || (destination !== undefined && destination !== 'merge' && destination !== 'group')) return 'Invalid import options';
  const source = sources.find(each => each.id === sourceId);
  const profileId = sourceProfileId ?? (source?.profiles.length === 1 ? source.profiles[0]!.id : undefined);
  if (profileId === undefined && !source?.requiresFileImport) return 'Choose a source profile before importing';
  if (!source?.installed || (!source.requiresFileImport && !source.profiles.some(profile => profile.id === profileId))) return 'Selected source profile is unavailable';
  // A bookmarks file, and Safari read where it keeps its bookmarks, bring bookmarks alone.
  const isBookmarksOnly = !('dataKinds' in options) || (dataKinds as string[]).join() === 'bookmarks';
  if ('bookmarksFile' in options) {
    if (!source.requiresFileImport || 'safariArchive' in options) return 'A bookmarks file is only valid for a file import';
    if (!hasBytes(options.bookmarksFile)) return 'Choose a bookmarks file to import';
    return isBookmarksOnly ? undefined : 'A bookmarks file brings over bookmarks only';
  }
  if (sourceId === 'safari' && !('safariArchive' in options) && source.readsBookmarks) return isBookmarksOnly ? undefined : 'Without its export file, only Safari\'s bookmarks come over';
  if (sourceId === 'orion' || sourceId === BOOKMARKS_FILE) return 'Choose a bookmarks file to import';
  if (sourceId === 'safari') return hasBytes(options.safariArchive) ? undefined : 'Safari import requires safariArchive.data';
  return 'safariArchive' in options ? 'Archive data is only valid for Safari import' : undefined;
}
export type ImportResult = 'succeeded' | 'partial' | 'failed' | 'running';
/** The importer over these sources: `startImport` checks its options as the browser does and answers the job's id alone;
 * `getImportProgress` answers the job as the browser shows it, here already at `result`. `completed` is what
 * `getCompletedImports` answers: the targets imported before, and each one an import here finishes from. */
export function standInImporter(sources: readonly ImportSource[], calls: unknown[][], result: () => ImportResult = () => 'succeeded', completed: (CompletedImport | string)[] = []): Api {
  let job = {jobId: 'job1', sourceId: ''};
  return {
    getImportSources: async () => sources,
    getCompletedImports: async () => [...completed],
    startImport: async (options: Record<string, unknown>) => {
      calls.push(['startImport', options]);
      const refusal = importRefusal(sources, options);
      if (refusal) throw new Error(refusal);
      job = {jobId: 'job1', sourceId: options.sourceId as string};
      // The browser records a finished import by its source and, where the source has profiles, the profile.
      const profileId = options.sourceProfileId ?? sources.find(each => each.id === job.sourceId)?.profiles[0]?.id;
      const target = profileId === undefined ? job.sourceId : `${job.sourceId}:${profileId as string}`;
      if (result() === 'succeeded' || result() === 'partial') {
        const dataKinds = (options.dataKinds ?? sources.find(each => each.id === job.sourceId)?.supportedDataKinds ?? []) as KindId[];
        const imported = result() === 'partial' ? dataKinds.filter(kind => kind !== 'cookies' && kind !== 'passwords') : dataKinds;
        const at = completed.findIndex(each => typeof each !== 'string' && each.targetId === target);
        const previous = completed[at];
        const receipt = {targetId: target, dataKinds: [...new Set([...(typeof previous === 'object' ? previous.dataKinds : []), ...imported])]};
        if (at === -1) completed.push(receipt);
        else completed[at] = receipt;
      }
      return {jobId: job.jobId};
    },
    cancelImport: async (jobId: string) => void calls.push(['cancelImport', jobId]),
    getImportProgress: async () =>
      result() === 'running' ? {...job, state: 'running', progress: 0.1}
      : result() === 'partial' ? {...job, state: 'succeeded', progress: 1, leftOutBookmarkCount: 12, skippedDataKinds: ['cookies', 'passwords'], skippedMessage: 'macOS didn\'t let Aux read this browser\'s sign-ins. Try again and choose Always Allow.'}
      : result() === 'failed' ? {...job, state: 'failed', progress: 0.1, errorMessage: 'Aux couldn\'t read everything from this browser. Quit it and try again.'}
      : {...job, state: 'succeeded', progress: 1},
  };
}

export function standInSetup(options: SetupStandIn = {}): SetupEnv & {calls: unknown[][]; left: number; stored: Record<string, string>; extensionStored: Record<string, unknown>} {
  const calls: unknown[][] = [];
  const stored = {...options.storage};
  const extensionStored: Record<string, unknown> = {};
  const unreachable = new Set(options.unreachableOnce);
  const failIf = (name: string) => {
    if (options.failing && name in options.failing) throw Object.assign(new Error(options.failing[name]), {appCode: options.failing[`${name}:code`]});
  };
  const found = options.browsers === 'none' ? [] : options.browsers === 'one' ? [IMPORT_SOURCES.arc] : options.browsers === 'more' ? [...Object.values(IMPORT_SOURCES), ...MORE_SOURCES] : Object.values(IMPORT_SOURCES);
  const sources = [...found.map(source => (source.id === 'safari' && options.safariReadsBookmarks ? {...source, readsBookmarks: true as const} : source)), BOOKMARKS_SOURCE];
  const importer = standInImporter(sources, calls, () => options.importResult ?? 'succeeded', [...(options.completedImports ?? [])]);
  const replies: Record<string, () => unknown> = {getSystemNotificationStatus: () => 'default', requestSystemNotifications: () => 'granted', getProfileTheme: () => ({mode: 'auto'}), getBrowserColorScheme: () => 'system', setBrowserColorScheme: () => undefined, setProfileTheme: () => undefined, getAppIcon: () => 0, setAppIcon: () => undefined, openThemePicker: () => undefined, setAsDefaultBrowser: () => ({isDefault: false, known: true, policyDisabled: false, canSet: true}), addToDock: () => undefined, setCrashReports: () => undefined, setOnboardingCompleted: () => undefined, setShortcutHandlingSuspended: () => undefined, getOrganizationSettings: () => ({ownerGeneration: 1, revision: 1, cleanup: {spaceIds: null}, spaces: options.spaces ?? [{id: 'work', name: 'Work', icon: 'glyph:work', order: 1, color: '#abcdef'}, {id: 'home', name: 'Home', icon: '🏡', order: 0}]}), setOrganizationCleanupPolicy: () => undefined};
  const prefs: Api = Object.fromEntries(
    Object.entries(replies).map(([name, run]) => [name, async (...parameters: unknown[]) => ((name.startsWith('get') ? undefined : calls.push([name, ...parameters])), failIf(name), run())]),
  );
  // The Mini popup's own API, as an older browser offers it (Done's Customize appearance).
  let popupEnabled = true, popupKeys = 'Alt+Space';
  const popup: Api = {getEnabled: async () => popupEnabled, setEnabled: async (isOn: boolean) => (calls.push(['popup.setEnabled', isOn]), void (popupEnabled = isOn)), getShortcut: async () => popupKeys, setShortcut: async (chord: string) => (calls.push(['popup.setShortcut', chord]), void (popupKeys = chord))};
  let restoreReads = 0, keyReads = 0;
  const connections: {connectionId: string; provider: string; hasUnlockPassword: false; storageError: boolean}[] = [];
  const agents = () => Object.fromEntries(Object.entries(options.agents ?? {'claude-code': {providerId: 'claude-code', name: 'Claude Code', state: 'ready', version: '2.1.311', authVerified: true}, 'openai-codex': {providerId: 'openai-codex', name: 'Codex', state: 'signed-out'}, gemini: {providerId: 'gemini', name: 'Gemini CLI', state: 'not-installed'}}).map(([id, row]) => [id, withSetup(row)]));
  const terminal = standInTerminal(agents, options.cliRuns ?? {});
  const sessions = nativeSessionsStandIn(options.sessions, calls as [string, unknown][]);
  const answer = async (path: string, input: object = {}) => {
    if (!['sync.overview', 'accounts.auth.syncKeyStatus', 'accounts.auth.me', 'onboarding.detectBrowsers', 'onboarding.signedInEmails', 'onboarding.detectPasswordManagers', 'externalPasswordManagers.list', 'models.providerCliStatus', 'models.listAvailable', 'models.listSettingsInventory', 'settings.agentGet', 'chats.macAccess', 'accounts.get', 'code.terminalOpen', 'code.terminalRead', 'code.terminalResize', 'code.terminalRunResult'].includes(path)) calls.push([path, input]);
    failIf(path);
    if (unreachable.delete(path)) throw new TypeError('Failed to fetch');
    if (path.startsWith('nativeSessions.')) return sessions(path, input as Record<string, unknown>);
    switch (path) {
      case 'sync.overview':
        return {firstRestore: (Array.isArray(options.firstRestore) ? options.firstRestore[Math.min(restoreReads++, options.firstRestore.length - 1)] : options.firstRestore) ?? {active: true, status: 'syncing', hasRemoteData: true, remaining: ['chats', 'spaces', 'settings'], phases: {chats: {restore: {completed: 12, total: 40}}}}};
      case 'accounts.get':
        return options.account === undefined ? {mode: 'cloud', userId: 'u1'} : options.account;
      case 'accounts.auth.me':
        return {userId: 'u1'};
      case 'accounts.auth.syncKeyStatus':
        return (Array.isArray(options.keyStatus) ? options.keyStatus[Math.min(keyReads++, options.keyStatus.length - 1)] : options.keyStatus) ?? {state: 'ready', canEnroll: true, recoveryConfigured: false, syncGeneration: 1, custodyMode: 'device_only', localKeyStatus: 'usable_owned'};
      case 'onboarding.detectBrowsers':
        return [{name: 'Google Chrome', profiles: [{id: 'Default', name: 'Personal', visitsLast7Days: 12, lastUsedAt: 50}, {id: 'Profile 1', name: 'Work', visitsLast7Days: 3, lastUsedAt: 20}]}, {name: 'Arc', profiles: [{id: 'Default', name: 'Default', visitsLast7Days: 1, lastUsedAt: 10}]}, {name: 'Microsoft Edge', profiles: [{id: 'Default', name: 'Default', visitsLast7Days: 0, lastUsedAt: 30}]}];
      case 'onboarding.signedInEmails':
        return ['john@example.com', 'john@work.example.com'];
      case 'onboarding.detectPasswordManagers':
        return options.passwordManagers ?? [{id: 'bitwarden', metadata: {currentProfileInstalled: true}}];
      case 'externalPasswordManagers.list':
        return connections;
      case 'externalPasswordManagers.connect': {
        const {provider} = input as {provider: string};
        if ('password' in input) throw new Error('The password manager did not finish. Your saved data is safe. Try the action again.');
        if (!connections.some(connection => connection.provider === provider)) connections.push({connectionId: `c${connections.length + 1}`, provider, hasUnlockPassword: false, storageError: false});
        return {success: true};
      }
      case 'models.providerCliStatus':
        return {checkedAt: 1, checking: false, rows: agents()};
      case 'models.providerCliCheck':
        return {checkedAt: 2, row: terminal.check((input as {providerId: string}).providerId)};
      case 'code.terminalOpen':
      case 'code.terminalRead':
      case 'code.terminalWrite':
      case 'code.terminalResize':
      case 'code.terminalClose':
      case 'code.terminalRun':
      case 'code.terminalRunResult':
        return terminal[path.slice('code.'.length) as 'terminalOpen'](input as never);
      case 'models.listAvailable':
        return options.models === 'none' ? [] : [{id: 'claude-opus-5-5', name: 'Opus 5.5', provider: 'claude-code', availableThinkingLevels: ['off', 'low', 'medium', 'high'], supportsFastMode: true, supportsVision: true}, {id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'openai', availableThinkingLevels: ['minimal', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true}];
      case 'models.listSettingsInventory':
        return {availableModels: [{id: 'claude-opus-5-5', name: 'Opus 5.5', provider: 'claude-code', availableThinkingLevels: ['off', 'low', 'medium', 'high'], supportsFastMode: true, supportsVision: true}, {id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'openai', availableThinkingLevels: ['minimal', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true}], visibleModelIdsByProvider: {}};
      case 'settings.agentGet':
        return {setupCompleted: false};
      case 'settings.agentUpdate':
        return {setupCompleted: true};
      case 'chats.macAccess':
        return {available: true, accessibility: false, screenRecording: true, added: [], names: {accessibility: 'Accessibility', screenRecording: 'Screen Recording'}};
      case 'chats.macAllow':
        return {available: true, accessibility: true, screenRecording: true, added: [], names: {accessibility: 'Accessibility', screenRecording: 'Screen Recording'}};
      case 'accounts.auth.prepareSignIn':
        return {accountId: 7};
      case 'accounts.auth.verifyEmailCode':
        return {id: (input as {accountId: number}).accountId, mode: 'cloud', onboardingCompletedAt: null};
      case 'accounts.auth.startEmailAuth':
        return {email: (input as {email: string}).email, signInAttemptId: 'att1'};
      default:
        return {};
    }
  };
  const env = {
    calls,
    left: 0,
    stored,
    extensionStored,
    daemon: {binding: async () => ({accountId: 4, browserProfile: null}), query: answer, mutate: answer,
      get: async (path: string) => {
        if (path !== '/auth/access-token' || !options.accessToken) throw new Error('Sign in to continue.');
        return {accountId: 4, accessToken: options.accessToken};
      }} as unknown as Daemon,
    toaster: createToaster(),
    prefs,
    popup,
    importer: options.browsers === 'unavailable' ? undefined : importer,
    storage: store(stored),
    extensionStorage: {get: async (key: string) => extensionStored[key], set: async (key: string, value: unknown) => void (extensionStored[key] = value)},
    session: store({...options.session}),
    isMac: true,
    isWindows: false,
    path: options.path ?? '/onboarding/glance',
    query: new URLSearchParams(options.query),
    go: options.go ?? (() => {}),
    open: (address: string) => void calls.push(['open', address]),
    leave: () => void env.left++,
    openInPlace: (address: string) => void calls.push(['in place', address]),
    ...(options.profileContext ? {profile: {context: async () => options.profileContext!, ...options.bindsItself ? {} : {bind: async (accountId: number) => void calls.push(['bind', accountId])}}} : {}),
  };
  return env;
}
