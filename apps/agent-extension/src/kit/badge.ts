// The Aux member badge (Lanyard.tsx), the rules without a screen: how its number and date read, and when New Tab offers it.
import {t} from '../strings/t.ts';

/** What the badge shows: the account's member number (the service's migration 039), its name, and when it joined. */
export type Member = {number: number; name?: string | undefined; since?: string | undefined};

/** chrome.storage.local: the member number whose badge was last shown on this profile (setup's step, Settings, or New Tab's
 * card). New Tab offers the badge while the signed-in account's number is not the one here. */
export const BADGE_SEEN_KEY = 'aux.badge.seen.v1';

/** The number as the badge prints it: at least four digits, so #42 reads 0042. */
export const badgeDigits = (number: number): string => String(Math.max(0, Math.trunc(number))).padStart(4, '0');

/** "Member since November 2026", in the reader's language; none for a date that doesn't read. */
export function memberSince(since: string | undefined, locale?: string): string | undefined {
  const date = since ? new Date(since) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  return t('Member since {1}', new Intl.DateTimeFormat(locale, {month: 'long', year: 'numeric'}).format(date));
}

/** The member a profile answer (`accounts.auth.me`) describes, if it carries a number. */
export function memberOf(profile: unknown): Member | undefined {
  const {memberNumber, name, email, memberSince: since} = (profile ?? {}) as {memberNumber?: unknown; name?: string; email?: string; memberSince?: string};
  if (typeof memberNumber !== 'number' || !Number.isFinite(memberNumber) || memberNumber < 1) return undefined;
  return {number: memberNumber, ...(name && name !== email ? {name} : {}), ...(since ? {since} : {})};
}

/** New Tab offers the badge once per account and profile: while this account's number is not the one last shown here. */
export const isBadgeDue = (member: Member | undefined, seen: unknown): boolean => member !== undefined && seen !== member.number;
