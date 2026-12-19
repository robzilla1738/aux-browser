import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
import {DAEMON_ORIGIN} from '../../platform/daemon-address.ts';
import {isReference} from './connect.ts';

export const CHANNELS: PageDefinition = {page: 'channels', title: t('Channels'), sections: [{title: t('Messengers'), fields: [{title: t('Slack')}, {title: t('Telegram')}, {title: t('Discord')}]}, {title: t('Personal Assistants'), fields: [{title: t('Grok Bot')}, {title: 'dots'}, {title: t('Muse')}, {title: t('Duet')}]}]};

export type Platform = 'slack' | 'telegram' | 'discord';
export type Connection = {id: string; displayName: string; platform: Platform; enabled: boolean; projectId?: string | null; lastUsedAt?: string | number | null};
export const LIST_POLL_MS = 5_000;

type Field = {key: 'botToken' | 'appToken' | 'applicationId' | 'publicKey'; label: string; placeholder?: string; help?: string; isValid(value: string): boolean; error: string;
  /** A token, which a 1Password reference may stand in for (`op://…`, read by the daemon as the connection starts). */
  isSecret?: boolean};
const atLeast20: Pick<Field, 'isValid' | 'error'> = {isValid: value => value.length >= 20, error: t('Bot Token must be at least 20 characters.')};
const token = (field: Field): Field => ({...field, isSecret: true, isValid: value => isReference(value) || field.isValid(value)});
export const MESSENGERS: Record<Platform, {name: string; site: string; fields: Field[]}> = {
  slack: {
    name: 'Slack',
    site: 'https://slack.com',
    fields: [
      token({key: 'botToken', label: t('Bot Token'), placeholder: 'xoxb-…', help: t('Copy the Bot User OAuth Token under OAuth & Permissions in your Slack app settings.'), isValid: value => value.startsWith('xoxb-') && value.length >= 20, error: t('Bot Token must start with xoxb- and be at least 20 characters.')}),
      token({key: 'appToken', label: t('App Token'), placeholder: 'xapp-…', help: t('Copy the App Token from App-Level Tokens under Basic Information in your Slack app settings.'), isValid: value => value.startsWith('xapp-'), error: t('App Token must start with xapp-.')}),
    ],
  },
  telegram: {name: 'Telegram', site: 'https://telegram.org', fields: [token({key: 'botToken', label: t('Bot Token'), placeholder: '123456789:AAExampleBotToken', help: t('Copy the token from @BotFather’s confirmation message.'), ...atLeast20})]},
  discord: {
    name: 'Discord',
    site: 'https://discord.com',
    fields: [
      token({key: 'botToken', label: t('Bot Token'), help: t('In the Discord Developer Portal, open Bot and copy the token.'), ...atLeast20}),
      {key: 'applicationId', label: t('Application ID'), placeholder: '123456789012345678', isValid: value => /^\d+$/.test(value), error: t('Application ID must be digits only.')},
      {key: 'publicKey', label: t('Public Key'), placeholder: t('64 hex characters'), isValid: value => /^[0-9a-f]{64}$/i.test(value), error: t('Public Key must be exactly 64 hexadecimal characters.')},
    ],
  },
};
export const PLATFORMS = Object.keys(MESSENGERS) as Platform[];

/** The messengers with no connection yet: one that has a connection is not offered again beside it. */
export const unconnected = (connections: readonly Connection[]): Platform[] => PLATFORMS.filter(platform => !connections.some(connection => connection.platform === platform));
export const usedLine = (connection: Connection, date: (at: string | number) => string): string => (connection.lastUsedAt ? t('Last used at {1}', date(connection.lastUsedAt)) : t('Never used'));

export type Typed = Partial<Record<Field['key'], string>>;
/** The form's errors. On an edit a blank field keeps the saved value, so it is not an error. */
export const formErrors = (platform: Platform, typed: Typed, isEdit: boolean): string[] => MESSENGERS[platform].fields.filter(field => !((isEdit && !typed[field.key]?.trim()) || field.isValid(typed[field.key]?.trim() ?? ''))).map(field => field.error);
/** What is sent: the trimmed fields that were filled in, and the Project. */
export const formInput = (typed: Typed, projectId: string | null) => ({projectId, ...Object.fromEntries(Object.entries(typed).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value))});

export const guideName = (id: string): string => `channels-${id === 'grok' ? 'grok-bot' : id}`;
export const guideAddress = (id: string): string => `${DAEMON_ORIGIN}/help/${guideName(id)}.md`;
/** The first message of the chat that has Aux do the set-up. */
export const setupMessage = (name: string, guide: string): string => t('Connect Aux to {1}. Read the guide at {2} and follow it to set this up for me.', name, guide);

// ---- A connection's settings (4)

export type Access = 'pairing' | 'everyone' | 'disabled';
export type Policy = {dm: {access: Access}; group: {access: Access; requireMention: boolean}; delivery: {whileRunning: 'follow_up' | 'steer'; interruptCommands: string[]; debounceMs: number}};
/** Everyone means both direct messages and groups are open; then there is nobody to pair. */
export const isOpenToAll = (policy: Policy): boolean => policy.dm.access === 'everyone' && policy.group.access === 'everyone';
/** Everyone opens both; Paired sets direct messages to pairing and keeps the groups' own choice, unless that was everyone. */
export const withAccess = (policy: Policy, access: 'pairing' | 'everyone'): Policy =>
  access === 'everyone' ? {...policy, dm: {access}, group: {...policy.group, access}} : {...policy, dm: {access}, group: {...policy.group, access: policy.group.access === 'everyone' ? 'pairing' : policy.group.access}};
/** The tabs' names, shown in the reader's language. */
export const TAB_WORDS: Record<'Options' | 'Pairing' | 'Credentials', string> = {Options: t('Options'), Pairing: t('Pairing'), Credentials: t('Credentials')};
export const tabsOf = (policy: Policy | undefined): ('Options' | 'Pairing' | 'Credentials')[] => (policy && isOpenToAll(policy) ? ['Options', 'Credentials'] : ['Options', 'Pairing', 'Credentials']);

export type PairingRequest = {id: string; senderId: string; senderName?: string | null; createdAt: string | number; expiresAt?: string | number | null};
export type Principal = {senderId: string; displayName?: string | null; canApprovePairing: boolean; pairedAt: number | null};
/** A sender's name, else their id; under it the id (when a name is shown) and when. */
export const senderLines = (name: string | null | undefined, senderId: string, when: string | undefined): {title: string; detail: string} => ({title: name || senderId, detail: [name ? senderId : undefined, when].filter(Boolean).join(' · ')});

// ---- Personal Assistants (5)

export const ASSISTANTS = [
  {id: 'grok', name: 'Grok Bot', provider: 'SpaceXAI', site: 'https://grok.com'},
  {id: 'dots', name: 'dots', provider: 'OpenAI', site: 'https://chatgpt.com'},
  {id: 'muse', name: 'Muse', provider: 'Meta', site: 'https://meta.ai'},
  {id: 'duet', name: 'Duet', provider: 'Anthropic', site: 'https://claude.ai'},
] as const;
/** The connection prompt inside an assistant's guide: its first fenced block, with the account and this Mac filled in. */
export function connectionPrompt(guide: string, email: string, deviceName: string): string | undefined {
  const block = /```[^\n]*\n([\s\S]*?)```/.exec(guide)?.[1]?.trim();
  return block?.replace(/\{\{email\}\}|\{email\}|\{\{deviceName\}\}|\{host\}/g, token => token.includes('email') ? email : deviceName);
}
