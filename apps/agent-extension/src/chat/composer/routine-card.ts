import {t} from '../../strings/t.ts';
import type {AccessMode} from './access.ts';

const ORDER: readonly AccessMode[] = ['read-only', 'guard', 'full-access'];
const nameOf = (mode: AccessMode): string => ({'read-only': t('Read only'), guard: t('Auto'), 'full-access': t('Full access')})[mode];

/** The card's detail, the daemon's own lines as they are, and why Allow is off, if it is. */
export function routineCard(reason: string, args: Record<string, unknown>, chatMode: AccessMode): {detail: string; refusal?: string} {
  const asked = args.permissionMode;
  if (args.mode === 'delete' || asked === undefined) return {detail: reason};
  if (ORDER.includes(asked as AccessMode)) return {detail: reason};
  return {detail: reason, refusal: t('A routine can’t have more access than this chat ({1}). Choose its access in Settings > Routines.', nameOf(chatMode))};
}
