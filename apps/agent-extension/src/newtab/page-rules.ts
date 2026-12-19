
// ---- The hash route (2)

/** Whether a hash leaves the page here: its route (cut at the first `?` or `#`, a trailing `/` removed) is empty or `/new-tab`. */
export function staysHere(hash: string): boolean {
  const route = hash.replace(/^#/, '').split(/[?#]/)[0]!.replace(/\/$/, '');
  return route === '' || route === '/new-tab';
}

// ---- Aux 101 (view/Welcome.tsx)

/** chrome.storage.local: set by onboarding's finish, cleared when the first New Tab's 101 card is closed or finished. */
export const WELCOME_KEY = 'aux.ntp.welcome.v1';

// ---- What's new (view/WhatsNew.tsx)

/** chrome.storage.local: the Aux build this profile last saw What's new for, or started on. */
export const WHATS_NEW_KEY = 'aux.ntp.whats-new.v1';
export const RELEASE_NOTES_URL = 'https://withaux.com/download';

/** The build in the browser's version, "1.0.0 (765)". */
export function buildOf(version: string | undefined): number | undefined {
  const build = /\((\d+)\)\s*$/.exec(version ?? '')?.[1];
  return build ? Number(build) : undefined;
}

/** After an update, New Tab shows the card until it is put away: while this build is newer than the one seen. A new
 * profile (Aux 101 still due) starts on its build with Aux 101 instead; a profile from before the card has seen none. */
export function whatsNew(build: number | undefined, seen: unknown, isNewProfile: boolean): 'show' | 'start' | 'none' {
  if (build === undefined) return 'none';
  if (isNewProfile) return 'start';
  return typeof seen === 'number' && seen >= build ? 'none' : 'show';
}

/** The build's own notes on the download page (aux-web gives each build's section the id build-N). */
export const releaseNotesAddress = (build: number): string => `${RELEASE_NOTES_URL}#build-${build}`;

// ---- The agent status line (10)

const QUIET_MS = 1_500;
const GIVE_UP_MS = 60_000;
export const ACCOUNT_RETRY_MS = 2_000;

/** What the chips slot shows while the daemon has not answered. */
export function agentLine(state: {hasAccount: boolean; waitedMs: number; isSigningRefused: boolean}): 'chips' | 'nothing' | 'preparing' | 'failed' {
  if (state.hasAccount) return 'chips';
  if (state.isSigningRefused || state.waitedMs >= GIVE_UP_MS) return 'failed';
  return state.waitedMs < QUIET_MS ? 'nothing' : 'preparing';
}

// ---- Nudges (11)

export const NUDGE_KEYS = {codingAgent: 'nudge.codingAgentConnection.dismissedUntil', defaultBrowser: 'nudge.defaultBrowser.dismissedUntil'} as const;
const DAY_MS = 86_400_000;
export const FOR_GOOD = Number.MAX_SAFE_INTEGER;

/** The agent the nudge suggests, by the default model's provider; with no provider yet it is Codex. */
export function suggestedAgent(provider: string | undefined): 'codex' | 'claude-code' | undefined {
  if (provider === undefined || provider === 'aux' || provider === 'openai-codex') return 'codex';
  return provider === 'claude-code' ? 'claude-code' : undefined;
}

/** The browser refused to sign for this installation: the failure, or a cause up to five deep, says so. */
export function isSigningRefusal(error: unknown): boolean {
  for (let cause = error, depth = 0; cause !== undefined && cause !== null && depth <= 5; cause = (cause as {cause?: unknown}).cause, depth++) {
    if (/failed to sign daemon auth challenge|installation signing/i.test(cause instanceof Error ? cause.message : String(cause))) return true;
  }
  return false;
}

export type NudgeState = {
  now: number;
  codingAgentDismissedUntil: number;
  defaultBrowserDismissedUntil: number;
  /** The daemon's settings have answered; until then no nudge shows, so the second does not flash in first. */
  areSettingsLoaded: boolean;
  defaultProvider: string | undefined;
  defaultBrowser: {isDefault: boolean; canSet: boolean; policyDisabled: boolean} | undefined;
};

/** One nudge at a time: the coding-agent one, and only when it is not showing, the default-browser one. */
export function nudgeToShow(state: NudgeState): 'coding-agent' | 'default-browser' | undefined {
  if (!state.areSettingsLoaded) return undefined;
  if (state.now >= state.codingAgentDismissedUntil && suggestedAgent(state.defaultProvider)) return 'coding-agent';
  const browser = state.defaultBrowser;
  return browser && !browser.isDefault && !browser.policyDisabled && state.now >= state.defaultBrowserDismissedUntil ? 'default-browser' : undefined;
}

// ---- The update banner (12)

export const BANNER_KEY = 'aux.new-tab.update-banner.changelog.v2';
export const BANNER_REFETCH_MS = 3 * 3_600_000;
const BANNER_FRESH_MS = 7 * DAY_MS;
export const BANNER_DELAY_MS = 500;

export type ChangelogEntry = {version: string; minVersion?: string; minBackgroundServiceVersion?: string; date: string; coverImage?: string; content: {title: string; description: string; action?: string; actionHref?: string}};
export type StoredBanner = {requestedAt: number; dismissedVersion?: string; changelog?: ChangelogEntry};

const DOTTED = /^\d+(\.\d+)*$/;

/** Whether `wanted` is at most `have`, number by number. A version that is not dotted numbers matches only itself. */
export function isAtMost(wanted: string, have: string): boolean {
  if (!DOTTED.test(wanted) || !DOTTED.test(have)) return wanted === have;
  const [a, b] = [wanted, have].map(version => version.split('.').map(Number)) as [number[], number[]];
  for (let at = 0; at < Math.max(a.length, b.length); at++) if ((a[at] ?? 0) !== (b[at] ?? 0)) return (a[at] ?? 0) < (b[at] ?? 0);
  return true;
}

export const needsFetch = (stored: StoredBanner | undefined, now: number): boolean => !stored || now - stored.requestedAt >= BANNER_REFETCH_MS;

export function showsBanner(entry: ChangelogEntry | undefined, context: {browserVersion: string | undefined; manifestVersion: string; now: number; dismissedVersion: string | undefined}): boolean {
  if (!entry || context.browserVersion === undefined || entry.version === context.dismissedVersion) return false;
  const age = context.now - new Date(entry.date).getTime();
  return isAtMost(entry.minVersion ?? entry.version, context.browserVersion) && (entry.minBackgroundServiceVersion === undefined || isAtMost(entry.minBackgroundServiceVersion, context.manifestVersion)) && age >= 0 && age <= BANNER_FRESH_MS;
}

export const isVideo = (url: string): boolean => /\.(mp4|webm|mov|m4v|ogv)$/i.test(url.split(/[?#]/)[0]!);

export const actionAddress = (entry: ChangelogEntry, accountId: number, settingsAddress: string): string => (entry.content.actionHref ?? settingsAddress).replaceAll('{accountId}', String(accountId));

// ---- The chips (10)

export const CHIPS_HIDDEN_KEY = 'aux.new-tab.suggestions-hidden';
