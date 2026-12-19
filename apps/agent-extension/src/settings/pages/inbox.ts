import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const INBOX: PageDefinition = {page: 'inbox', title: t('Notification Use'), sections: [{title: t('Subscribed sites'), fields: []}, {title: t('Recent notifications'), fields: []}]};

export type Grant = {origin: string; grantedAt: string | number};
export type InboxMessage = {content: string; from?: {id?: string; name?: string; address?: string}; source?: string; receivedAt: string | number; deliveryState: string};
/** `inbox.overview`'s reply, as the daemon sends it (`notificationGrants`, not `grants`). */
export type Overview = {notificationGrants: Grant[]; messages: InboxMessage[]};

export const REFRESH_MS = 10_000;
const SHOWN = 5;

/** A site's host without a leading "www.". */
export const siteName = (origin: string): string => (URL.canParse(origin) ? new URL(origin).host : origin).replace(/^www\./, '');

/** A web-push message Aux's own extension sent: its sender's id, name or address is this extension's id, bare or as
 * its origin (`chrome-extension://<id>`, as the daemon names it). */
const isOwn = (message: InboxMessage, extensionId: string) =>
  [message.from?.id, message.from?.name, message.from?.address].some(sender => sender !== undefined && (sender === extensionId || sender.replace(/\/$/, '') === `chrome-extension://${extensionId}`));

/** The five most recent messages, without Aux's own. */
export const recentMessages = (messages: readonly InboxMessage[], extensionId: string): InboxMessage[] =>
  messages
    .filter(message => !isOwn(message, extensionId))
    .toSorted((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime())
    .slice(0, SHOWN);

export const stateLabel = (state: string): string => state.charAt(0).toUpperCase() + state.slice(1);
/** green-500, red-500 and amber-500. */
export const stateColour = (state: string): string => (state === 'delivered' ? 'oklch(72.3% 0.219 149.579)' : state === 'failed' ? 'oklch(63.7% 0.237 25.331)' : 'oklch(76.9% 0.188 70.08)');

export type RevokeSteps = {native(origin: string): Promise<{revoked?: boolean}>; daemon(origin: string): Promise<unknown>};

/** The browser's own permission first, the daemon's grant second; the second never happens without the first. */
export async function revoke(origin: string, steps: RevokeSteps): Promise<void> {
  if (!(await steps.native(origin)).revoked) throw new Error(t('Native notification permission was not revoked.'));
  await steps.daemon(origin);
}
