// The rule every composer shares when no model is connected. It imports nothing else of the composer, so a page that only
// needs the rule (the command bar's first paint) carries none of the composer's send code.
import {t} from '../../strings/t.ts';

/** The one rule of every composer (the chat's, New Tab's, the command bar's ask): the account's models were read and
 * there are none, so no provider or agent CLI is connected, nothing can answer, and Send is off. Not yet read is not none. */
export const hasNoModel = (available: readonly unknown[] | undefined): boolean => available?.length === 0;
/** Where a composer points then, where its page has no other words for it. */
export const noModelPointer = (): string => t('Connect your provider in Settings > Models.');
