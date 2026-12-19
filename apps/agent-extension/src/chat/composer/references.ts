/* See THIRD_PARTY.md for applicable source credits. */
import type {Attachment} from '../messages.ts';
import {t} from '../../strings/t.ts';
import type {MenuItem} from './menus.ts';
import {keyOf, providerName, type AvailableModel, type ModelPreferences} from './models.ts';

const MODEL_LIMIT = 8;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A model the user mentioned: the chat keeps its own model, and the agent hands the part addressed to this one to a sub-agent on it. */
export type ModelReference = {id: string; type: 'model'; provider: string; modelId: string; name: string};
/** A chat the user referenced: the agent reads it with `read_chat` when it needs to. */
export type ChatReference = {id: string; type: 'chat'; chatId: string; name: string};
/** A pull request as `code.pullRequests` lists it. */
export type PullRequestRow = {number: number; title: string; url: string; state: 'open' | 'draft' | 'merged' | 'closed'; head: string; base: string; repository: string; author?: string; linked: boolean};
/** Why `code.pullRequests` lists none: the chat's folder is no repository, or has none on GitHub; gh is missing or signed out. */
export type PullRequestReason = 'no-repository' | 'not-github' | 'gh-missing' | 'signed-out';
export type PullRequestList = {pullRequests: PullRequestRow[]; reason?: PullRequestReason};
/** A pull request the user mentioned with `#`: written `#number`, its `name`; the agent reads it with `pull_request` or gh. */
export type PullRequestReference = {id: string; type: 'pull-request'; name: string; number: number; title: string; url: string; repository: string; head: string; base: string; state: PullRequestRow['state']};
export type Reference = ModelReference | ChatReference | PullRequestReference;

export const chatReference = (chatId: string, title: string): ChatReference => ({id: `chat:${chatId}`, type: 'chat', chatId, name: title || t('Untitled chat')});
const modelReference = (model: AvailableModel): ModelReference => ({id: `model:${keyOf(model.provider, model.id)}`, type: 'model', provider: model.provider, modelId: model.id, name: model.name});

const pullRequestReference = ({number, title, url, repository, head, base, state}: PullRequestRow): PullRequestReference =>
  ({id: `pr:${repository}#${number}`, type: 'pull-request', name: String(number), number, title, url, repository, head, base, state});

/** Whether an attachment is a reference, and which. */
export const referenceOf = (attachment: Attachment): Reference | undefined =>
  (attachment.type === 'chat' && typeof attachment.chatId === 'string') || (attachment.type === 'model' && typeof attachment.provider === 'string' && typeof attachment.modelId === 'string')
  || (attachment.type === 'pull-request' && Number.isInteger(attachment.number) && typeof attachment.url === 'string') ? (attachment as Reference) : undefined;

/** A reference as it may come in from a paste, rebuilt from its own fields only, or nothing when it isn't one: a chat, a
 * model or a pull request on GitHub. A paste can come from any page, so nothing else it carries is taken. */
export function pastedReference(value: unknown): Reference | undefined {
  const given = value as Record<string, unknown> | null, text = (key: string) => (typeof given?.[key] === 'string' ? given[key] as string : '');
  if (given?.type === 'chat' && text('chatId')) return chatReference(text('chatId'), text('name'));
  if (given?.type === 'model' && text('provider') && text('modelId')) return {id: `model:${keyOf(text('provider'), text('modelId'))}`, type: 'model', provider: text('provider'), modelId: text('modelId'), name: text('name') || text('modelId')};
  const state = text('state') as PullRequestRow['state'];
  if (given?.type !== 'pull-request' || !Number.isInteger(given.number) || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(text('url'))) return undefined;
  return pullRequestReference({number: given.number as number, title: text('title'), url: text('url'), repository: text('repository'), head: text('head'), base: text('base'), state: ['open', 'draft', 'merged', 'closed'].includes(state) ? state : 'open', linked: false});
}

/** The models `@query` names, best first: none until two letters are typed; `:`, `/` and `-` split words, as in `@gpt-sol`. Hidden models stay out. */
export function modelItems(available: readonly AvailableModel[], query: string, preferences: Pick<ModelPreferences, 'hidden'>): MenuItem[] {
  const words = query.toLocaleLowerCase().replace(/[:/-]+/g, ' ').trim();
  if (words.replace(/\s+/g, '').length < 2) return [];
  const starts = words.split(/\s+/).map(word => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped(word)}`, 'u'));
  const names = (model: AvailableModel) => [model.name, model.shortName, model.id, model.providerName ?? providerName(model.provider)].filter(Boolean).join(' ').toLocaleLowerCase();
  const exact = (model: AvailableModel) => [model.name, model.shortName].some(name => name?.toLocaleLowerCase().replace(/[:/-]+/g, ' ') === words);
  return available
    .filter(model => !preferences.hidden.includes(keyOf(model.provider, model.id)) && starts.every(start => start.test(names(model))))
    .sort((a, b) => Number(exact(b)) - Number(exact(a)) || Number(starts[0]!.test(b.name.toLocaleLowerCase())) - Number(starts[0]!.test(a.name.toLocaleLowerCase())))
    .slice(0, MODEL_LIMIT)
    .map(model => ({id: `model:${keyOf(model.provider, model.id)}`, name: model.name, group: t('Models'), detail: model.providerName ?? providerName(model.provider), reference: modelReference(model)}));
}

/** A chat `sessions.references` lists. */
export type ListedChat = {id: string; title: string};
export const chatItems = (chats: readonly ListedChat[]): MenuItem[] =>
  chats.map(chat => ({id: `chat:${chat.id}`, name: chat.title || t('Untitled chat'), group: t('Chats'), reference: chatReference(chat.id, chat.title)}));

/** The `#` list's rows (6.2e): the chat's own pull requests under Linked, then the rest, each named by its title with its
 * number before it; its head branch is its detail. Its number and words match as a name does. */
export const pullRequestItems = (rows: readonly PullRequestRow[]): MenuItem[] =>
  rows.map(row => ({id: `pr:${row.repository}#${row.number}`, name: row.title, group: row.linked ? t('Linked') : t('Pull requests'), detail: row.head, keywords: `#${row.number}`, reference: pullRequestReference(row)}));
