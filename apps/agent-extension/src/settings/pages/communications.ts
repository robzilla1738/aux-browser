import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const APPS = [
  {id: 'gmail', name: 'Gmail', host: 'mail.google.com'},
  {id: 'imessage', name: 'iMessage', host: undefined},
  {id: 'slack', name: 'Slack', host: 'slack.com'},
  {id: 'linkedin', name: 'LinkedIn', host: 'linkedin.com'},
  {id: 'x', name: 'X', host: 'x.com'},
  {id: 'discord', name: 'Discord', host: 'discord.com'},
  {id: 'telegram', name: 'Telegram', host: 'telegram.org'},
  {id: 'whatsapp', name: 'WhatsApp', host: 'whatsapp.com'},
] as const;
export type AppId = (typeof APPS)[number]['id'];

export type Communication = {
  enabled: boolean;
  beforeSending: 'ask' | 'auto';
  apps: Record<AppId, boolean>;
  watchReplies: {enabled: boolean; duration: '24h' | '3d' | '7d' | 'until-off'};
  matchTone: {enabled: boolean; customInstructions: string};
  /** No row of its own: sent back unchanged. */
  identities: Record<string, unknown>;
};

export const DEFAULTS: Communication = {
  enabled: false,
  beforeSending: 'ask',
  apps: Object.fromEntries(APPS.map(app => [app.id, true])) as Record<AppId, boolean>,
  watchReplies: {enabled: false, duration: '3d'},
  matchTone: {enabled: false, customInstructions: ''},
  identities: {},
};

export const ROWS = {
  enabled: {title: t('Allow sending'), description: t('Aux may reach people from the apps you turn on.')},
  beforeSending: {title: t('Ask before sending'), description: t('Drafts still show in the session for review.')},
  watch: {title: t('Follow up after sending'), description: t('Keep watching the thread and follow up.')},
  duration: {title: t('Follow up for'), description: t('How long Aux keeps the thread open.')},
  tone: {title: t('Match my tone'), description: t('Write like you. Uses recent sent mail and messages.')},
  instructions: {title: t('Custom instructions'), description: t('Optional. Overrides the learned tone when filled.')},
} as const;

export const COMMUNICATIONS: PageDefinition = {page: 'communication', title: t('Communications'), sections: [{title: t('Communications'), fields: Object.values(ROWS)}, {title: t('Detected Apps'), fields: APPS.map(app => ({title: app.name}))}]};

export const BEFORE_SENDING = [
  {value: 'ask', label: t('Ask every time')},
  {value: 'auto', label: t('Send without asking')},
] as const;
export const DURATIONS = [
  {value: '24h', label: t('24 hours')},
  {value: '3d', label: t('3 days')},
  {value: '7d', label: t('7 days')},
  {value: 'until-off', label: t('Until I turn off')},
] as const;

/** What leaving the text area saves: the trimmed text, and nothing when it did not change. */
export const instructionsToSave = (saved: string, typed: string): string | undefined => (typed.trim() === saved ? undefined : typed.trim());

export type MessagesAccess = {isMac: boolean; hasAccess: boolean | undefined};

/** iMessage on a Mac without Full Disk Access reads as off and asks to connect, whatever is saved. */
export const needsConnecting = (app: AppId, access: MessagesAccess): boolean => app === 'imessage' && access.isMac && access.hasAccess === false;

/**
 * What pressing a tile does. iMessage without access starts the set-up first: only if that succeeds, and
 * iMessage was off, is it turned on; if it was already on, a successful set-up changes nothing more.
 */
export async function pressApp(app: AppId, value: Communication, access: MessagesAccess, setUp: () => Promise<boolean>): Promise<Communication | undefined> {
  if (!needsConnecting(app, access)) return {...value, apps: {...value.apps, [app]: !value.apps[app]}};
  if (!(await setUp()) || value.apps[app]) return undefined;
  return {...value, apps: {...value.apps, [app]: true}};
}
