import {likelyRecoveryKeyIn, RECOVERY_WORDS, recoveryKeyIn, wordsIn} from '../platform/recovery-key.ts';
import {t} from '../strings/t.ts';

export {RECOVERY_WORDS};

export const TERMS_VERSION = '2026-12-02';
export const CODE_LENGTH = 6;
const RESEND_WAIT_MS = 60_000;

export const matchingEmails = (suggestions: readonly string[], typed: string): string[] => {
  const start = typed.trim().toLowerCase();
  return suggestions.filter(email => email.toLowerCase().startsWith(start) && email.toLowerCase() !== start).slice(0, 4);
};

/** A pasted code: the six-digit run standing on its own ("Your code is 282254." from the email, not the digits of a date
 * before it), else the text's digits as typing reads them. */
export const pastedCode = (text: string): string => /(?<!\d)\d{6}(?!\d)/.exec(text)?.[0] ?? typedDigits(text);

/** Digits only, at most six. */
export const typedDigits = (typed: string): string => typed.replace(/\D/g, '').slice(0, CODE_LENGTH);
/** The seconds left before the code can be sent again: sixty from when it was sent. */
export const resendWait = (sentAt: number, now: number): number => Math.max(0, Math.ceil((sentAt + RESEND_WAIT_MS - now) / 1000));
export const resendLabel = (secondsLeft: number): string => (secondsLeft > 0 ? t('Resend code ({1}s)', secondsLeft) : t('Resend code'));
/** The same button once the attempt is gone: the only way on, still held to the service's minute between two codes. */
export const newCodeLabel = (secondsLeft: number): string => (secondsLeft > 0 ? t('Send a new code ({1}s)', secondsLeft) : t('Send a new code'));
export function fromKeyFile(text: string): {fields: string[]; isComplete: boolean} | {problem: string} {
  const key = recoveryKeyIn(text);
  if (key) return {fields: key, isComplete: true};
  const likely = likelyRecoveryKeyIn(text);
  if (likely) return {fields: likely, isComplete: false};
  const found = wordsIn(text);
  if (!found.length || found.length > RECOVERY_WORDS) return {problem: t('This file doesn’t hold a recovery key. Choose the recovery-key .txt file Aux saved.')};
  return {fields: Array.from({length: RECOVERY_WORDS}, (_, at) => found[at] ?? ''), isComplete: false};
}

export function emailProblem(email: string): string | undefined {
  const typed = email.trim();
  if (!typed) return undefined;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed) ? undefined : t('Please enter a valid email address');
}
export const canContinue = (email: string, isSending: boolean): boolean => email.trim() !== '' && emailProblem(email) === undefined && !isSending;

/** The browser profile a sign-in binds to (`chrome.auxAccount.getProfileContext()`). assumed fields: the spec names what is compared, not the keys. */
export type ProfileContext = {profileId?: string; isRegularProfile?: boolean; bindingVersion?: number | string; userId?: string | null; isLocalOnly?: boolean; [field: string]: unknown};
/** A regular profile with a profile id is one the browser can bind an account to (7). */
export const isBindable = (context: ProfileContext | null | undefined): context is ProfileContext => Boolean(context?.profileId) && context?.isRegularProfile !== false;
/** The profile has not changed since the sign-in began: same profile, binding version, user and local-only state. */
export const isSameProfile = (before: ProfileContext | undefined, now: ProfileContext | null | undefined): boolean =>
  !before || (now != null && (['profileId', 'bindingVersion', 'userId', 'isLocalOnly'] as const).every(field => before[field] === now[field]));

export type Attempt = {accountId: number; email: string; startedAt: number; signInAttemptId: string; profileContext?: ProfileContext};
/** The code page carries its state in the address, so it survives a reload. */
export const attemptQuery = (attempt: Attempt): Record<string, string> => ({accountId: String(attempt.accountId), email: attempt.email, startedAt: String(attempt.startedAt), signInAttemptId: attempt.signInAttemptId, ...(attempt.profileContext ? {profileContext: JSON.stringify(attempt.profileContext)} : {})});
export function attemptOf(query: URLSearchParams): Attempt | undefined {
  const [accountId, email, startedAt, signInAttemptId] = ['accountId', 'email', 'startedAt', 'signInAttemptId'].map(name => query.get(name));
  if (!(accountId && email && startedAt && signInAttemptId)) return undefined;
  const context = (() => {
    try {
      return JSON.parse(query.get('profileContext') ?? 'null') as ProfileContext | null;
    } catch {
      return null;
    }
  })();
  return {accountId: Number(accountId), email, startedAt: Number(startedAt), signInAttemptId, ...(context ? {profileContext: context} : {})};
}

/** What a refusal to send the code becomes (7). */
export function startRefusal(error: {code?: string; appCode?: string; message?: string; title?: string}): {kind: 'already-signed-in' | 'exists' | 'other'; title: string} {
  if (error.appCode === 'AUX_LOCAL_ACCOUNT_ALREADY_SIGNED_IN' || error.code === 'AUX_LOCAL_ACCOUNT_ALREADY_SIGNED_IN') return {kind: 'already-signed-in', title: t('This account is already signed in.')};
  if (error.code === 'CONFLICT' || error.appCode === 'CONFLICT') return {kind: 'exists', title: error.message || t('Account already exists. Sign in instead.')};
  return {kind: 'other', title: error.title || error.message || t('Could not send verification code.')};
}
export const ALREADY_SIGNED_IN_HINT = t('Open the profile that already uses this Aux account, or sign out there before signing in again.');

/** The account record a sign-in replies with, as far as where to go next needs it. */
export type Account = {id: number; userId?: string; mode?: 'local' | 'cloud'; authStatus?: 'active' | 'paused'; onboardingCompletedAt?: string | null};
/** The account still needs setup: hosted and never finished, or local; unless setup was finished here or sign-in is paused. */
export const needsSetup = (account: Account | undefined, isCompletedHere: boolean): boolean =>
  !isCompletedHere && account?.authStatus !== 'paused' && (account?.mode === 'local' || (account !== undefined && account.onboardingCompletedAt == null));

/** What stops Verify, as the form says it; nothing when it may be sent. */
/** `asksConsent`: the page shows the terms box, which it does when creating an account or once the service says the terms
 * changed or this address has no account yet. Signing in to an account that already agreed asks nothing. */
export const verifyRefusal = (code: string, hasConsent: boolean, asksConsent = true): string | undefined => (code.trim().length !== CODE_LENGTH ? t('Enter the 6-digit verification code.') : hasConsent || !asksConsent ? undefined : t('Agree to the terms to continue.'));
export const canVerify = (code: string, hasConsent: boolean, isVerifying: boolean, asksConsent = true): boolean => !isVerifying && verifyRefusal(code, hasConsent, asksConsent) === undefined;

/** A terms change or a missing consent unticks the box and takes the daemon's terms version for the next try. Only the
 * service's refusal of the code itself (`INVALID_CODE`) marks the boxes wrong: an outage or a limit is not about the code. */
export function afterVerifyFailure(error: {code?: string; termsVersion?: string; title?: string}, termsVersion: string): {message: string; unticks: boolean; asksConsent: boolean; isCodeWrong: boolean; termsVersion: string; asksTwoFactor?: boolean} {
  const mustAgreeAgain = error.code === 'TERMS_CHANGED' || error.code === 'CONSENT_REQUIRED';
  const asksTwoFactor = error.code === 'TWO_FACTOR_REQUIRED' || error.code === 'INVALID_TOTP_CODE';
  return {message: error.title || (asksTwoFactor ? t('Enter your authenticator or backup code to finish signing in.') : t('Verification code is invalid or expired.')), unticks: mustAgreeAgain, asksConsent: mustAgreeAgain, isCodeWrong: error.code === 'INVALID_CODE', termsVersion: mustAgreeAgain && error.termsVersion ? error.termsVersion : termsVersion, ...(asksTwoFactor ? {asksTwoFactor: true} : {})};
}

export const isAttemptGone = (error: {code?: string; appCode?: string}): boolean => error.code === 'CONFLICT' && !error.appCode;

/** Where the app goes after signing in; a page in a popup window closes it instead of going to the chats. */
export const afterSignIn = (state: {isFromSetup: boolean; hasUnfinishedSetup: boolean; isPopup?: boolean}): 'restore' | 'setup' | 'close' | 'chats' =>
  state.isFromSetup ? 'restore' : state.hasUnfinishedSetup ? 'setup' : state.isPopup ? 'close' : 'chats';

/** A pasted or typed phrase, word by word: trimmed, lower case. */
export const words = (text: string): string[] => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

/** Pasting several words into a field fills the fields from there on; pasting text that holds the whole key (the saved
 * file's text, numbered or not) fills all twelve with it, wherever it is pasted. */
export function pasted(fields: readonly string[], at: number, text: string): string[] {
  const key = recoveryKeyIn(text) ?? likelyRecoveryKeyIn(text);
  if (key) return key;
  const next = [...fields];
  wordsIn(text).slice(0, RECOVERY_WORDS - at).forEach((word, offset) => (next[at + offset] = word));
  return next;
}

export const canSubmitRecovery = (fields: readonly string[], isSubmitting: boolean): boolean => !isSubmitting && fields.some(field => field.trim() !== '');
/** All twelve words are required. */
