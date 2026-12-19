import type {Tab} from './chrome.ts';
import {messageOf, type Message} from './router.ts';
import {auxAddress} from '../platform/pages.ts';

export const INVALID_PATH = 'Notification click path is invalid.';
const PREVIEW_LENGTH = 100;

export type ClickDeps = {
  mainUrl: string;
  tabsOnMain(windowId: number | undefined): Promise<Tab[]>;
  update(tabId: number, change: {active: true; url: string}): Promise<unknown>;
  create(tab: {url: string; windowId?: number}): Promise<unknown>;
  focus(windowId: number): Promise<unknown>;
};

/** The pages a main.html tab shows: main.html itself and, since main.html became the host page that routes each address to
 * its Aux page, the reusable routes in platform/routes.json. Feedback keeps its own tab for the draft and attachments. */
export const MAIN_PAGES = ['main.html', 'aux-app.html', 'aux-settings.html', 'aux-setup.html'];

/** `extension-notification:clicked`: opens the Aux page that serves the click path, in a tab already on one of its pages when there is
 * one (after the flip such a tab's address is the Aux page's, so main.html alone found none and every click opened a tab). */
export async function openClickPath({mainUrl, tabsOnMain, update, create, focus}: ClickDeps, {clickPath, windowId}: Message): Promise<{success: boolean; error?: string}> {
  if (typeof clickPath !== 'string') return {success: false, error: INVALID_PATH};
  try {
    const url = new URL(auxAddress(clickPath), mainUrl).href;
    const window = typeof windowId === 'number' ? windowId : undefined;
    const [open] = await tabsOnMain(window);
    if (open?.id !== undefined) await update(open.id, {active: true, url});
    else await create({url, ...(window === undefined ? {} : {windowId: window})});
    const shown = open?.windowId ?? window;
    if (shown !== undefined) await focus(shown);
    return {success: true};
  } catch (failure) {
    return {success: false, error: messageOf(failure)};
  }
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** `aux.inboxNotification` as the input of inbox.ingest. */
export function inboxEntry(accountId: number, message: Message) {
  const body = text(message.body) ?? '';
  const site = text(message.site_url);
  const notificationId = text(message.notification_id)?.trim();
  const entryId = text(message.inbox_entry_id);
  // The site address as given, without its trailing slash (today's form), not the parsed origin.
  const metadata = {origin: site?.replace(/\/$/, ''), contextUrl: text(message.context_url), notificationId, inboxEntryId: entryId};
  return {
    accountId,
    source: 'web-push-notification',
    title: text(message.title) ?? '',
    content: body,
    ...(body.length > PREVIEW_LENGTH ? {preview: body.slice(0, PREVIEW_LENGTH)} : {}),
    ...(notificationId && entryId ? {externalEventId: `notification:${notificationId}:entry:${entryId}`} : {}),
    ...(notificationId ? {threadKey: notificationId} : {}),
    from: {name: (site ?? '').replace(/\/$/, ''), type: 'service'},
    // The daemon takes string values only.
    metadata: Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined)),
  };
}

/** `aux.notificationPermissionChanged` as the input of inbox.syncNotificationPermission. */
export const permissionChange = (accountId: number, {origin, permission, source, timestamp}: Message) => ({accountId, origin, permission, source, ...(typeof timestamp === 'number' ? {timestamp} : {})});
