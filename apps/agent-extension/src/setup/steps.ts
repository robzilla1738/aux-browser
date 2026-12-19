import {t} from '../strings/t.ts';

export const STEPS = ['glance', 'recovery-key', 'restore', 'import-browser', 'import-password', 'make-it-yours', 'permissions', 'ai', 'bring-work', 'support', 'done'] as const;
export type Step = (typeof STEPS)[number];

export const STEP_KEY = 'aux.setup.step.v1';
export const RESTORED_KEY = 'aux.setup.restored.v1';
export const SIGN_IN_KEY = 'aux.setup.sign-in.v1';
export const COMPLETED_KEY = 'aux.onboarding.completed.v1';
/** Whether the recovery key step is gone through (session): `none` when this account has nothing to do there (its words
 * were saved before, or no words can help this Mac); `done` once they were saved or entered in this setup. */
export const RECOVERY_STEP_KEY = 'aux.setup.recovery-key.v1';

export type Person = {isSignedIn: boolean; hasRestoredData: boolean; needsRecoveryKey?: boolean};

/** The steps this person goes through: Recovery key and Restore only after signing in (Recovery key unless the account has
 * nothing to do there); no Import or Make it yours after a restore that brought data. */
export const stepsFor = ({isSignedIn, hasRestoredData, needsRecoveryKey = true}: Person): Step[] =>
  STEPS.filter(step => (step === 'restore' ? isSignedIn : step === 'recovery-key' ? isSignedIn && needsRecoveryKey : step === 'import-browser' || step === 'make-it-yours' ? !hasRestoredData : true));

/** The step after or before this one for this person; nothing past either end. */
export function neighbour(step: Step, person: Person, direction: 1 | -1): Step | undefined {
  const mine = stepsFor(person);
  // A step this person skips still knows where it would have stood.
  const at = mine.includes(step) ? mine.indexOf(step) : mine.findIndex(each => STEPS.indexOf(each) > STEPS.indexOf(step)) - (direction === 1 ? 1 : 0);
  return mine[at + direction];
}

type Storage = {getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void};

/** Welcome resumes at the step reached; only the steps after Welcome are remembered. A trailing slash is the same
 * address (the routes are written with one: `#/onboarding/done/`). */
export const resumeAt = (storage: Storage): Step | undefined => STEPS.slice(1).find(step => `/onboarding/${step}` === storage.getItem(STEP_KEY)?.replace(/\/+$/, ''));
/** Whether an address is Welcome's, with or without its trailing slash. */
export const isWelcome = (path: string): boolean => path.replace(/\/+$/, '') === '/onboarding/glance';
export const remember = (storage: Storage, step: Step): void => (step === 'glance' ? undefined : storage.setItem(STEP_KEY, `/onboarding/${step}`));
/** Both of Welcome's buttons, and finishing, clear what was remembered. */
export const forget = (storage: Storage): void => (storage.removeItem(STEP_KEY), storage.removeItem(RESTORED_KEY));
export const hasRestored = (storage: Storage): boolean => storage.getItem(RESTORED_KEY) === '1';

/** The step a hash names, with the import's progress page under its step. */
export function stepOf(hash: string): {step: Step; isProgress: boolean} | undefined {
  const [, name, rest] = /^#?\/onboarding\/([a-z-]+)(\/progress)?/.exec(hash) ?? [];
  return (STEPS as readonly string[]).includes(name ?? '') ? {step: name as Step, isProgress: rest !== undefined} : undefined;
}

export type EnterPress = {key: string; repeat: boolean; hasModifier: boolean; targetTag: string; isLink: boolean; isDialogOpen: boolean};
/** Enter presses the way on, unless focus is on a control that handles Enter itself, a dialog is open, the key is held, or a modifier is down. */
export const pressesWayOn = (press: EnterPress): boolean => press.key === 'Enter' && !press.repeat && !press.hasModifier && !press.isDialogOpen && !press.isLink && !['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(press.targetTag);

// ---- Leaving

/** Setup's way out. The setup window hands off to the browser (`finishSetupWindow`); the browser refuses that from any
 * other page, and an older one lacks it: then the tab's own way out runs. */
export function leaveSetup(handOff: (() => Promise<unknown>) | undefined, inTab: () => void): void {
  if (handOff) void handOff().catch(inTab);
  else inTab();
}

// ---- The splash entry (extension-surfaces.md, `#/onboarding/splash/`)

export type SplashAccount = {mode?: 'local' | 'cloud'; authStatus?: 'active' | 'paused'; onboardingCompletedAt?: string | null};
export function splashTarget(account: SplashAccount | null | undefined, profileIndex: number | undefined, isCompletedHere: boolean): '/onboarding/glance' | '/auth/sign-up' | 'chats' | 'sign-in-splash' {
  if (account?.mode === 'cloud' && account.authStatus !== 'paused') return account.onboardingCompletedAt == null && !isCompletedHere ? '/onboarding/glance' : 'chats';
  if ((profileIndex ?? 0) >= 1) return '/auth/sign-up';
  return isCompletedHere ? 'sign-in-splash' : '/onboarding/glance';
}

export const dottedSteps = (person: Person, current: Step): Step[] => STEPS.filter(step => step !== 'done' && (step === current || stepsFor(person).includes(step)));

// ---- Recovery key (3a)

/** `accounts.auth.syncKeyStatus`, as Settings › Account reads it (settings/pages/account.ts `KeyStatus`). */
export type SyncKeyStatus = {state: string; localKeyStatus?: string; canEnroll?: boolean; recoveryConfigured?: boolean; syncGeneration?: number; custodyMode?: string};
/** What the step does for this account on this Mac:
 * - `save`: this Mac keeps the account's key and no words hold it yet: show the 12 words and have them confirmed;
 * - `saved`: the words hold the key already;
 * - `enter`: the words hold the key and this Mac has none: typing them opens the synced data here;
 * - `wait`: the key is still coming (a new account's first sync makes it; an account from before takes it from Aux's
 *   service at its first sync);
 * - `none`: no words can help this Mac (it keeps a key Aux can't replace, or no Mac saved words for a key it can't get). */
export type RecoveryNeed = 'wait' | 'save' | 'saved' | 'enter' | 'none';
export function recoveryNeed(status: SyncKeyStatus | undefined): RecoveryNeed {
  if (!status) return 'wait';
  if (status.state === 'ready' || status.canEnroll === true) return status.recoveryConfigured ? 'saved' : 'save';
  if (status.state === 'provisioning') return 'wait';
  if (status.state === 'device_required' && (status.localKeyStatus ?? 'missing') === 'missing') return status.custodyMode === 'escrow' ? 'wait' : status.recoveryConfigured ? 'enter' : 'none';
  return 'none';
}
/** Whether the step stays in this person's steps once the need is known: a key saved before this setup, or one no words can
 * help, takes it out; one saved or entered here keeps it, so Back still finds it. */
export const keepsRecoveryStep = (need: RecoveryNeed, isDoneHere: boolean): boolean => isDoneHere || (need !== 'saved' && need !== 'none');
/** Read again every 2 s while the key is still coming. */
export const RECOVERY_POLL_MS = 2_000;
/** A key still not here this long after the step opened: the step says it can be saved later. */
export const RECOVERY_SLOW_MS = 20_000;
/** The words to type back, as Settings numbers them: "Type words 3, 7 and 11 from the key you saved." */
export const confirmPrompt = (positions: readonly number[]): string =>
  t('Type words {1} from the key you saved.', new Intl.ListFormat(undefined, {style: 'long', type: 'conjunction'}).format(positions.map(position => String(position + 1))));

// ---- Restore (4)

/** The parts of a restore, in the order they are named; each is one of the daemon's phases (sync/progress.ts). */
export const RESTORE_PARTS = ['chats', 'spaces', 'settings', 'agent'] as const;
export type RestorePart = (typeof RESTORE_PARTS)[number];
/** What the step shows. `waiting`: the chats are coming. `finishing`: they are here (or don't sync) and other parts still
 * come. `stalled`: the daemon stopped waiting, nothing having moved for its limit. `remaining` is the parts still to come,
 * the Spaces with their count when the daemon has one; `completed` of `total` is the chats'. */
export type Restore = {
  state: 'waiting' | 'finishing' | 'stalled' | 'complete' | 'empty' | 'paused';
  completed?: number;
  total?: number;
  remaining?: {part: RestorePart; completed?: number; total?: number}[];
  /** The account had data to bring: Import and Make it yours are skipped. */
  hasData?: boolean;
  error?: 'account-changed' | 'could-not-start' | 'failed';
  /** The daemon's own words for a failure, when they are a sentence. */
  detail?: string;
};

const HEADINGS: Record<Restore['state'], [title: string, subtitle: string]> = {
  waiting: [t('Bringing over your Spaces and chats'), t('Your encrypted data is being restored to this Mac.')],
  finishing: [t('Finishing up'), t('The rest is still coming in. You can continue while it finishes.')],
  stalled: [t('This is taking longer than expected'), t('You can continue setup while Aux keeps trying, or try again now.')],
  complete: [t('Your data is ready'), t('Your Spaces and chats are ready to use.')],
  empty: [t('You’re signed in'), t('Your account is ready. Bring over your browser data next.')],
  paused: [t('Sync is paused'), t('You can continue setup and resume sync in Account settings.')],
};
/** A part as Settings › Account names what syncs. */
const PART_NAMES: Record<RestorePart, string> = {chats: t('Chats'), spaces: t('Spaces and pins'), settings: t('Settings'), agent: t('Memory and skills')};
const isUnderWay = (restore: Restore | undefined): boolean => restore?.state === 'waiting' || restore?.state === 'finishing' || restore?.state === 'stalled';
const isBlocked = (restore: Restore | undefined): boolean => restore?.error === 'account-changed' || restore?.error === 'could-not-start';
/** "Spaces and pins (120 of 400), Settings": the parts still to come. */
const remainingNames = (restore: Restore): string =>
  new Intl.ListFormat(undefined, {style: 'short', type: 'unit'}).format((restore.remaining ?? []).map(each => (each.total ? t('{1} ({2} of {3})', PART_NAMES[each.part], each.completed ?? 0, each.total) : PART_NAMES[each.part])));

export const restoreHeading = (restore: Restore | undefined) => HEADINGS[restore?.state ?? 'waiting'];
export const restoreProgress = (restore: Restore | undefined): string | undefined => (restore?.completed !== undefined && restore.total !== undefined ? t('{1} of {2} chats restored', restore.completed, restore.total) : undefined);
/** The lines under the bar while a restore is under way: what is still coming once the chats are here (or after a failure),
 * then the chats' count. */
export function restoreLines(restore: Restore | undefined): string[] {
  if (!restore || !isUnderWay(restore) || isBlocked(restore)) return [];
  const isNamed = !!restore.remaining?.length && (restore.state === 'finishing' || restore.error === 'failed');
  return [isNamed ? t('Still restoring: {1}', remainingNames(restore)) : undefined, restoreProgress(restore)].filter(line => line !== undefined);
}
/** The bar: the chats' count while they come, then the first remaining part's that has one; with no count it runs without a
 * value. None before the first read, for an error, for a stalled restore, or for one that is over. */
export function restoreBar(restore: Restore | undefined): {value?: number; max?: number} | undefined {
  if (!restore || restoreError(restore) !== undefined || (restore.state !== 'waiting' && restore.state !== 'finishing')) return undefined;
  const counted = restore.state === 'finishing' ? restore.remaining?.find(each => each.total) : restore;
  return counted?.total ? {value: counted.completed ?? 0, max: counted.total} : {};
}
export function restoreError(restore: Restore | undefined): string | undefined {
  if (restore?.error === 'account-changed') return t('The account changed. Sign in again to restore your data.');
  if (restore?.error === 'could-not-start') return t('Restore could not start. Sign in again to try again.');
  if (restore?.error === 'failed') return restore.detail ?? t('Sync couldn’t finish. It tries again on its own.');
  return restore?.state === 'stalled' ? t('Not restored yet: {1}', remainingNames(restore)) : undefined;
}
/** `sync.overview`'s `firstRestore` (the daemon's sync/progress.ts) and the account it was read for (`accounts.get`). */
export type FirstRestore = {status?: string; hasRemoteData?: boolean; error?: string | null; remaining?: string[]; phases?: Record<string, {restore?: {completed?: number; total?: number | null}} | undefined>};
export type RestoreAccount = {mode?: string; userId?: string | number | null};
export function restoreOf(account: RestoreAccount | undefined, firstUser: string | number | null | undefined, first: FirstRestore | undefined): Restore {
  if (account?.mode !== 'cloud' || account.userId == null || (firstUser != null && firstUser !== account.userId)) return {state: 'waiting', error: 'account-changed'};
  if (!first || first.status === 'none') return {state: 'waiting', error: 'could-not-start'};
  if (first.status === 'complete') return first.hasRemoteData ? {state: 'complete', hasData: true} : {state: 'empty'};
  if (first.status === 'paused') return {state: 'paused'};
  const chats = first.phases?.chats?.restore, spaces = first.phases?.spaces?.restore;
  const remaining = RESTORE_PARTS.filter(part => first.remaining?.includes(part)).map(part => ({part, ...(part === 'spaces' && spaces?.total ? {completed: spaces.completed ?? 0, total: spaces.total} : {})}));
  // A service code or a request's failure ("Drive head failed: 400") is not for a person: the step's own words are shown.
  const detail = first.status === 'error' && first.error && /^[A-Z].*[.!?…]$/s.test(first.error) ? first.error : undefined;
  return {
    state: first.status === 'needs-attention' ? 'stalled' : remaining.some(each => each.part === 'chats') ? 'waiting' : 'finishing',
    remaining,
    ...(first.hasRemoteData ? {hasData: true} : {}),
    ...(chats?.total != null ? {completed: chats.completed ?? 0, total: chats.total} : {}),
    ...(first.status === 'error' ? {error: 'failed' as const, ...(detail ? {detail} : {})} : {}),
  };
}
/** While Retry's pass runs, a restore the daemon stopped waiting for is shown under way again: its parts are, and the
 * daemon's answer stays `needs-attention` until they all finish. */
export const whileRetrying = (restore: Restore): Restore => (restore.state === 'stalled' ? {...restore, state: restore.remaining?.some(each => each.part === 'chats') ? 'waiting' : 'finishing'} : restore);
/** Read again every 2 s until the restore is complete, empty or paused. */
export const RESTORE_POLL_MS = 2_000;
export const isRestoreSettled = (restore: Restore | undefined): boolean => restore !== undefined && !isUnderWay(restore);
/** A restore that ends while the step is shown moves on by itself, this long after saying so. */
export const RESTORE_ADVANCE_MS = 1_000;
export const isRestoreOver = (restore: Restore | undefined): boolean => restore?.state === 'complete' || restore?.state === 'empty';

/** Continue (sync stays on, and what is left comes in the background) once the chats are here, the restore failed or
 * stalled, or it is over or paused; while the chats still come, only "Continue without sync". */
export const canContinueRestore = (restore: Restore | undefined): boolean => restore !== undefined && (restore.state !== 'waiting' || restore.error === 'failed');
/** "Continue without sync" is offered for as long as the restore is not over; never before a restore was read. */
export const canLeaveSync = (restore: Restore | undefined): {isOffered: boolean; isDisabled: boolean} => ({isOffered: restore === undefined || isUnderWay(restore), isDisabled: isBlocked(restore)});

// ---- Done (10)

export type DoneOptions = {defaultBrowser: boolean; dock: boolean; crashReports: boolean};
