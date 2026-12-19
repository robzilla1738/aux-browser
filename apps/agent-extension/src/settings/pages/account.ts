import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const ACCOUNT: PageDefinition = {
  page: 'account',
  title: t('Account'),
  sections: [
    {title: t('Profile'), fields: [{title: t('Your name')}, {title: t('Email')}, {title: t('Member number'), description: t('See your Aux badge and share it.')}]},
    {title: t('Sign-in requests'), fields: []},
    {title: t('Devices'), fields: []},
    {title: t('Sync'), fields: [{title: t('Sync'), description: t('Sync your Spaces, pins and agent data across devices.')}, {title: t('Sync status')}, {title: t('Browser data recovery')}]},
    {
      title: t('What syncs'),
      fields: [
        {title: t('Chats'), description: t('Chat history and attachments.')},
        {title: t('Memory and skills'), description: t('Agent instructions, memory and skills.')},
        {title: t('Spaces and pins'), description: t('Spaces, pins and Space bookmarks.')},
        {title: t('Settings'), description: t('Browser preferences, shortcuts and routines.')},
        {title: t('API keys'), description: t('Include provider API keys in encrypted sync.')},
      ],
    },
    {title: t('Danger zone'), fields: [{title: t('Delete account'), description: t('Deactivate your account and remove synced cloud objects. This Mac keeps your data.')}]},
  ],
};

export type Account = {id?: number; mode: 'local' | 'cloud'; authStatus?: string; authPausedReason?: string; userId?: string; email?: string; name?: string; profileUrl?: string; profileId?: string; memberNumber?: number | null; memberSince?: string | null};
export type Profile = {userId: string; email: string; name?: string; profileUrl?: string; memberNumber?: number | null; memberSince?: string | null};

/** Which of the three forms the page takes. */
/** Where signing in starts, from any of the extension's pages. */
export const SIGN_IN = 'aux-setup.html#/auth/sign-in';
export const formOf = (account: Account): 'local' | 'paused' | 'signed-in' => (account.mode === 'local' ? 'local' : account.authStatus === 'paused' ? 'paused' : 'signed-in');

/** An email used as the name counts as no name. */
export const shownName = (profile: Pick<Account, 'name' | 'email'>): string => (profile.name && profile.name !== profile.email ? profile.name : '');
export const displayName = (profile: Pick<Account, 'name' | 'email'>): string => shownName(profile) || profile.email || t('Aux Account');
export const initials = (profile: Pick<Account, 'name' | 'email'>): string => (shownName(profile) || profile.email || 'A').trim().charAt(0).toUpperCase();
/** The default picture's halftone, as the sidebar's profile button paints it (profile_monogram_avatar_view.cc): a screen of
 * dots on a fixed 2 px pitch, rows half a pitch apart, each dot growing with its distance from the middle, the inner 45% of
 * the radius left clear for the initial, and every dot whole inside the disc. One SVG path of circles, centred on 0,0. */
export function halftoneDots(diameter: number): string {
  const radius = diameter / 2, pitch = 2, rowStep = pitch * 0.866, maxDot = pitch * 0.3, clear = 0.45;
  const rows = Math.ceil(radius / rowStep), cols = Math.ceil(radius / pitch) + 1, dots: string[] = [];
  for (let row = -rows; row <= rows; row++) {
    const y = row * rowStep, shift = row & 1 ? pitch / 2 : 0;
    for (let col = -cols; col <= cols; col++) {
      const x = col * pitch + shift, distance = Math.hypot(x, y), reach = distance / radius;
      if (reach <= clear) continue;
      const dot = maxDot * Math.min(1, (reach - clear) / (0.9 - clear));
      if (dot < 0.15 || distance + dot > radius - 0.5) continue;
      const round = (n: number) => +n.toFixed(3);
      dots.push(`M${round(x - dot)} ${round(y)}a${round(dot)} ${round(dot)} 0 1 0 ${round(dot * 2)} 0a${round(dot)} ${round(dot)} 0 1 0 ${round(-dot * 2)} 0`);
    }
  }
  return dots.join('');
}
/** The name to save when focus leaves the field: trimmed, and only when it differs from the one shown. */
export function nameToSave(typed: string, profile: Pick<Account, 'name' | 'email'>): {save: string} | {error: string} | undefined {
  const name = typed.trim();
  if (name === shownName(profile)) return undefined;
  return name ? {save: name} : {error: t('Please enter your name')};
}

// ---- Approving a sign-in from another device (6)

/** `inPairing`: a phone's sealed request the open pairing dialog answers, rather than a code. `pairing`: a request sealed under
 * the code its device shows (the portable CLI's): confirmed with that code, it also lets the device control this Mac. */
export type SignInRequest = {requestId: string; deviceName: string; createdAt: string | number; expiresAt: string | number; inPairing?: true; pairing?: true};
export const PENDING_POLL_MS = 5_000;
export const USER_CODE_LENGTH = 8;
/** A pairing code (the portable CLI's) is a zero, which the service's codes never have, then nine characters. */
export const PAIRING_CODE_LENGTH = 10;
/** How long a code is, from what was typed so far: a pairing code once it starts with a zero. */
export const codeLength = (code: string, isPairing = false): number => (isPairing || code.startsWith('0') ? PAIRING_CODE_LENGTH : USER_CODE_LENGTH);
/** What is kept of what was typed: A to Z and 0 to 9, in capitals, a letter O read as the zero (the service's codes have
 * neither), at most eight, or ten for a pairing code. */
export const typedCode = (typed: string, isPairing = false): string => {
  const code = typed.toUpperCase().replace(/O/g, '0').replace(/[^A-Z0-9]/g, '');
  return code.slice(0, codeLength(code, isPairing));
};
export const isServiceCode = (code: string): boolean => /^[A-Z1-9][A-Z0-9]{7}$/.test(code);
export const isPairingCode = (code: string): boolean => /^0[A-Z0-9]{9}$/.test(code);
export const isCode = (code: string): boolean => isServiceCode(code) || isPairingCode(code);
export const CODE_REFUSALS = {
  invalid: t('Enter the eight-character code shown on the device you’re signing in.'),
  profile: t('Use the regular browser profile for this account.'),
  expired: t('This request has expired. Refresh the list.'),
  mismatch: t('This code does not match the selected request and account.'),
  changed: t('Account changed. Close this dialog and try again.'),
} as const;

// ---- Devices (7)

export type Device = {id: string; deviceName?: string; platform: string; lastUsedAt?: string | number; lastSeenAt?: string | number; appVersion?: string; isCurrent: boolean};
const PLATFORMS: Record<string, string> = {windows: t('Windows'), win32: t('Windows'), macos: 'macOS', darwin: 'macOS', ios: 'iOS', android: t('Android'), cli: t('Aux CLI')};
export const platformName = (platform: string): string => PLATFORMS[platform.toLowerCase()] ?? platform;
export const deviceName = (device: Device): string => device.deviceName || platformName(device.platform);
/** The platform, when it was last active and its version, each when known. */
export const deviceLine = (device: Device, ago: (at: string | number) => string): string => {
  const last = device.lastUsedAt ?? device.lastSeenAt;
  return [platformName(device.platform), last !== undefined ? t('Last active {1}', ago(last)) : undefined, device.appVersion ? t('Aux {1}', device.appVersion) : undefined].filter(Boolean).join(' • ');
};

// ---- Sync (8)

/** A sync pass, as Aux's sync namespace reports it (vendor/aux-daemon/namespaces/sync.mjs); `restore` counts what it
 * brought back, its total unknown until the cloud's chats are listed. */
export type Phase = {status: string; lastSynced?: string | number; error?: string; restore?: {completed: number; total: number | null}};
export type Overview = {enabled: boolean; oversizedAgentFiles?: string[]; agentFileLimit?: number; error?: string; organization?: Phase; progress?: Record<string, Phase>};

/** The Chat restore row's numbers: the chats pass's restore once its total is known; it stays after the pass is synced. */
export const chatRestore = (overview: Overview | undefined): {completed: number; total: number} | undefined => {
  const restore = overview?.progress?.chats?.restore;
  return restore && typeof restore.total === 'number' ? {completed: restore.completed, total: restore.total} : undefined;
};
export type SyncState = 'loading' | 'off' | 'error' | 'pending' | 'syncing' | 'idle' | 'synced';

const phasesOn = (overview: Overview): Phase[] => [overview.organization, ...Object.values(overview.progress ?? {})].filter((phase): phase is Phase => phase !== undefined && phase.status !== 'off');
/** Loading until the overview arrives; off when not enabled; else the first of error, pending, syncing, idle that a phase that is on has; else synced. */
export function syncState(overview: Overview | undefined): SyncState {
  if (!overview) return 'loading';
  if (!overview.enabled) return 'off';
  const statuses = phasesOn(overview).map(phase => phase.status);
  return (['error', 'pending', 'syncing', 'idle'] as const).find(status => statuses.includes(status)) ?? 'synced';
}
const STATE_TEXTS: Record<SyncState, string> = {
  loading: t('Loading…'),
  off: t('Sync is paused.'),
  idle: t('Waiting to sync.'),
  syncing: t('Syncing…'),
  pending: t('Some changes are waiting to sync.'),
  error: t('Sync couldn’t finish. It tries again on its own.'),
  synced: t('Up to date'),
};
/** An error written for a person: words, in any language and with or without a closing stop ("Agent storage is full",
 * "Échec de la synchronisation."). A service code ("BROWSER_NOT_READY"), a request's failure with its status ("Drive head
 * failed: 400") or an exception's name ("TypeError: …") is not, and the state's own words are shown instead; the daemon's
 * log keeps the detail. */
const isForPerson = (error: string | undefined): error is string => {
  const text = error?.trim() ?? '';
  return /\p{L}\s+\p{L}/u.test(text) && !/^[A-Z0-9_.:-]+$/.test(text) && !/:\s*\d{3}\b/.test(text) && !/^[A-Za-z]*Error\b/.test(text);
};
export const syncText = (overview: Overview | undefined): string =>
  [overview?.error, ...(overview ? phasesOn(overview).map(phase => phase.error) : [])].find(isForPerson) ?? STATE_TEXTS[syncState(overview)];
export const syncPollMs = (overview: Overview | undefined): number => ({loading: 2_000, syncing: 2_000, idle: 10_000, pending: 10_000, off: 30_000, error: 30_000, synced: 30_000})[syncState(overview)];
/** The oldest of the phases' last-synced times, only when every phase that is on has one. */
export function lastSynced(overview: Overview | undefined): number | undefined {
  // A phase that never synced reports nothing, or 0 ("12/31/1969" if it were shown): neither is a time.
  const times = overview ? phasesOn(overview).map(phase => (phase.lastSynced ? new Date(phase.lastSynced).getTime() : Number.NaN)) : [];
  return times.length && times.every(time => time > 0) ? Math.min(...times) : undefined;
}

export const SYNC_KINDS = [
  {flag: 'syncChats', title: t('Chats'), description: t('Chat history and attachments.')},
  {flag: 'syncMemory', title: t('Memory and skills'), description: t('Agent instructions, memory and skills.')},
  {flag: 'syncSpaces', title: t('Spaces and pins'), description: t('Spaces, pins and Space bookmarks.')},
  {flag: 'syncSettings', title: t('Settings'), description: t('Browser preferences, shortcuts and routines.')},
  {flag: 'syncApiKeys', title: t('API keys'), description: t('Include provider API keys in encrypted sync.')},
] as const;
/** The whole `experimental` object with one flag changed; the main switch also marks the preferences' version. */
/** The `experimental` fields a sync switch writes: the switch, and for Sync itself the mark that the person chose (sync-preferences). */
export const syncFlagPatch = (flag: string, isOn: boolean): Record<string, unknown> => ({[flag]: isOn, ...(flag === 'sync' ? {syncPreferencesVersion: 1} : {})});

// ---- Browser data recovery (9)

export type KeyStatus = {state: string; localKeyStatus?: string; canEnroll?: boolean; recoveryConfigured?: boolean; syncGeneration?: number; custodyMode?: string};
export const canSaveRecovery = (status: KeyStatus | undefined): boolean => status?.state === 'ready' || status?.canEnroll === true;
/** A Mac whose slot keeps some other key, which Aux cannot replace on this Mac (the native store never does): no control
 * can help there, so none is shown, and the text says so. */
const STUCK_TEXTS: Record<string, string> = {
  mismatched: t('This Mac keeps another account’s sync key in this account’s place, and Aux can’t replace it, so your synced data can’t be opened here.'),
  usable_owned: t('This Mac keeps a different sync key for this account, and Aux can’t replace it, so your synced data can’t be opened here. Your other Macs aren’t affected.'),
  usable_ownerless: t('Couldn’t read the sync key on this Mac. Restart Aux. If that doesn’t help, Aux can’t replace the key this Mac keeps, and your synced data can’t be opened here.'),
};
const isEscrow = (status: KeyStatus) => status.custodyMode === 'escrow';
export function recoveryText(status: KeyStatus | undefined, lastError: string | undefined): string {
  if (lastError) return lastError;
  if (!status) return t('Save a recovery key for your encrypted browser data.');
  if (status.state === 'device_required' && !status.canEnroll) {
    // A second Mac (no key here): from the service's copy while the account is in escrow, else only by the words.
    if (status.localKeyStatus === 'missing') {
      if (isEscrow(status)) return t('This Mac gets your sync key from Aux’s service the next time it syncs.');
      return status.recoveryConfigured ? t('This Mac doesn’t have your sync key yet.\nEnter your 12-word recovery key to open your synced data here.') : t('This Mac doesn’t have your sync key yet.\nSave a recovery key on the Mac where sync works, then enter it here.');
    }
    if (status.localKeyStatus && STUCK_TEXTS[status.localKeyStatus]) return STUCK_TEXTS[status.localKeyStatus]!;
  }
  if (!canSaveRecovery(status)) return status.recoveryConfigured ? t('Your saved recovery key can recover this browser data.') : t('This device needs its current Sync key before a recovery key can be saved.');
  // A Mac that keeps the key.
  if (isEscrow(status)) return status.recoveryConfigured ? t('Your saved recovery key can recover this browser data.') : t('Save a recovery key to finish end-to-end encryption. Until you do, Aux’s service can still give your sync key to a new Mac.');
  return status.recoveryConfigured ? t('Your saved recovery key can recover this browser data. It’s the only way to give a new Mac your sync key.') : t('Save a recovery key. Without it, a new Mac can’t open your synced data, and nothing can be recovered if you lose the Macs that have it.');
}
export type RecoveryControl = 'spinner' | 'retry' | 'configured' | 'enable' | 'regenerate' | 'recover' | 'none';
export function recoveryControl(status: KeyStatus | undefined, hasFailed: boolean): RecoveryControl {
  if (hasFailed) return 'retry';
  if (!status || status.state === 'provisioning') return 'spinner';
  if (canSaveRecovery(status)) return status.recoveryConfigured ? 'regenerate' : 'enable';
  // Words cannot help a slot that keeps another key (the key there is never replaced).
  if (status.localKeyStatus && status.localKeyStatus !== 'missing') return 'none';
  return status.recoveryConfigured ? 'recover' : 'none';
}

// ---- Saving a recovery key (9: Enable and Regenerate)

/** Who and which sync generation the key is saved for, taken when the dialog opens. */
export type Snapshot = {userId: string; syncGeneration: number};

/** Still the same account, user and generation, and still able to enroll: otherwise the key is not saved (9). */
export const isSameAccount = (opened: Snapshot, userId: string | undefined, status: KeyStatus | undefined): boolean =>
  userId === opened.userId && status?.syncGeneration === opened.syncGeneration && canSaveRecovery(status);

/** What Next on the key step still needs, or nothing: the key kept (Save file, or Copy) first, then the box ticked. The
 * button is pressable all along, so this is what it says and where the focus goes instead of looking dead (9a). */
export function recoveryKeyNext({isSaved, isTicked}: {isSaved: boolean; isTicked: boolean}): {problem: string; focus: 'save' | 'tick'} | undefined {
  if (!isSaved) return {problem: t('Save the file or copy the key first, so you have it somewhere safe.'), focus: 'save'};
  if (!isTicked) return {problem: t('Tick the box to confirm you’ve saved your recovery key.'), focus: 'tick'};
  return undefined;
}

/** Three different words, in order, that the person types back to show the key was saved. */
export function confirmPositions(random: () => number, count = 12): number[] {
  const positions = new Set<number>();
  while (positions.size < 3) positions.add(Math.floor(random() * count));
  return [...positions].sort((a, b) => a - b);
}

export const isConfirmed = (words: readonly string[], positions: readonly number[], typed: readonly string[]): boolean =>
  positions.every((position, index) => typed[index]?.trim().toLowerCase() === words[position]);

/** A word field's new text: lowercase a to z only; several words typed or pasted fill the following fields (9a). */
export function fillWords(typed: readonly string[], index: number, text: string): string[] {
  const words = text.toLowerCase().split(/\s+/).map(word => word.replace(/[^a-z]/g, ''));
  const filled = words.length > 1 ? words.filter(Boolean) : words;
  return typed.map((each, at) => (at >= index && at - index < filled.length ? filled[at - index]! : each));
}
