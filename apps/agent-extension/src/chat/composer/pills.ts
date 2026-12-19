import type {Attachment} from '../messages.ts';
import {t} from '../../strings/t.ts';
import type {MenuItem} from './menus.ts';
import {tokenParts, writtenForm, type Token} from './rich/query.ts';
import {isWorkspaceMention} from './workspace-mentions.ts';
import {pastedReference} from './references.ts';

/** A skill as `projects.listSkills` gives it: on, for the chat's Project. */
export type ListedSkill = {name: string; description?: string; path: string; creator?: string};

const PILL_TYPES: readonly string[] = ['tab', 'model', 'chat', 'pull-request', 'skill', 'command'] satisfies Token['type'][];

/** A folder attached by its path (the + menu's Attach folder): a mention, as a workspace folder is. */
const isFolder = (attachment: Attachment): boolean => attachment.type === 'directory' && typeof attachment.path === 'string' && attachment.path.startsWith('/');

/* See THIRD_PARTY.md for applicable source credits. */
export const isInlineReference = (attachment: Attachment): boolean =>
  ['chat', 'model', 'pull-request'].includes(attachment.type) || isWorkspaceMention(attachment) || isFolder(attachment);

export const skillToken = (skill: Pick<ListedSkill, 'name'>): Token => ({id: `skill:${skill.name}`, type: 'skill', name: skill.name});
export const skillAttachment = (skill: ListedSkill): Attachment => ({id: `skill:${skill.name}`, type: 'skill', name: skill.name, skillPath: skill.path, ...(skill.creator ? {creator: skill.creator} : {})});
export const commandAttachment = (name: string): Attachment => ({id: `command:${name}`, type: 'command', name});

/** The skills as rows of the `/` and `$` lists. */
export const skillItems = (skills: readonly ListedSkill[]): MenuItem[] =>
  skills.map(skill => ({id: `skill:${skill.name}`, name: skill.name, group: t('Skills'), ...(skill.description ? {detail: skill.description} : {}), skill}));

/** The skills a message activates: each whose `$name` its text holds, to go with it. */
export function activatedSkills(text: string, skills: readonly ListedSkill[]): Attachment[] {
  const named = new Set(tokenParts(text, skills.map(skillToken)).flatMap(part => (typeof part === 'string' ? [] : [part.name])));
  return skills.filter(skill => named.has(skill.name)).map(skillAttachment);
}

/** Whether a message's text activates the skill of this name (its `$name` pill). */
export const activatesSkill = (text: string, skills: readonly ListedSkill[], name: string): boolean => activatedSkills(text, skills).some(skill => skill.name === name);

export const textWithoutSkill = (text: string, name: string): string =>
  tokenParts(text, [skillToken({name})]).map(part => (typeof part === 'string' ? part : '')).join('').replace(/[ \t]{2,}/g, ' ').trim();

/** An attachment drawn as a pill rather than as a chip: a skill or a command. */
export const isActivation = (attachment: Pick<Attachment, 'type'>): boolean => attachment.type === 'skill' || attachment.type === 'command';

/** The token an attachment is in a message's text, if it is one. */
export const tokenOf = (attachment: Attachment): Token | undefined =>
  (PILL_TYPES.includes(attachment.type) || isWorkspaceMention(attachment) || isFolder(attachment)) && typeof attachment.name === 'string' && attachment.name ? {id: attachment.id, type: attachment.type as Token['type'], name: attachment.name} : undefined;

/** The ids of the attachments written as pills in a text. */
export const writtenIds = (text: string, attachments: readonly Attachment[]): Set<string> =>
  new Set(tokenParts(text, attachments.flatMap(attachment => tokenOf(attachment) ?? [])).flatMap(part => (typeof part === 'string' ? [] : [part.id])));

/** The inline references an edit took out of the text: written before it, not after. */
export function removedReferences(before: string, after: string, attachments: readonly Attachment[]): string[] {
  const references = attachments.filter(isInlineReference), now = writtenIds(after, references);
  return [...writtenIds(before, references)].filter(id => !now.has(id));
}

/** The inline references attached but not written in the text yet, to be written in. */
export const unwrittenReferences = (text: string, attachments: readonly Attachment[]): Attachment[] => {
  const written = writtenIds(text, attachments);
  return attachments.filter(attachment => isInlineReference(attachment) && tokenOf(attachment) && !written.has(attachment.id));
};

/** The references a paste's payload names (`copied` pills): each the field already knows (attached, or one whose pill was
 * just cut) as it knows it, or else one rebuilt from the payload when it may come from anywhere (a chat, a model, a pull
 * request on GitHub). A path is never taken from a paste: a page can put anything on the clipboard. */
export function pastedAttachments(payload: string, known: (id: string) => Attachment | undefined): Attachment[] {
  let given: unknown;
  try {
    given = JSON.parse(payload);
  } catch {
    return [];
  }
  return Array.isArray(given) ? given.flatMap(each => {
    const id = (each as {id?: unknown} | null)?.id;
    return (typeof id === 'string' && known(id)) || pastedReference(each) || [];
  }) : [];
}

/** `text` with `tokens` written in at `caret`, each followed by a space, with a space before them where a word ends. */
export function writtenIn(text: string, caret: number, tokens: readonly Token[]): {text: string; caret: number} {
  const at = Math.min(Math.max(caret, 0), text.length), before = text.slice(0, at);
  const written = (before && !/\s$/.test(before) ? ' ' : '') + tokens.map(token => `${writtenForm(token)} `).join('');
  return {text: before + written + text.slice(at), caret: at + written.length};
}

/** A removed workspace pill no longer refers to a path. Other attachments are independent of the field's text. */
export function keepWrittenWorkspaceMentions(attachments: readonly Attachment[], text: string): Attachment[] {
  const tokens = attachments.filter(isWorkspaceMention).flatMap(attachment => tokenOf(attachment) ?? []);
  if (!tokens.length) return [...attachments];
  const written = new Set(tokenParts(text, tokens).flatMap(part => typeof part === 'string' ? [] : [part.id]));
  return attachments.filter(attachment => !isWorkspaceMention(attachment) || written.has(attachment.id));
}

/** The attachments drawn as chips beside a text: each that is not a pill in it (6.2d). A mention written in the text is
 * its pill alone, never a chip as well; a tab whose pill was deleted while it stayed attached is a chip again, so it can
 * still be seen and removed, as is a reference a message went with unwritten before references were written in.
 * Skills and commands are never chips. */
export function chipAttachments(text: string, attachments: readonly Attachment[]): Attachment[] {
  const pills = new Set(messageParts(text, attachments).flatMap(part => (typeof part === 'string' ? [] : [part.id])));
  return attachments.filter(attachment => !isActivation(attachment) && !pills.has(attachment.id));
}

/** A sent message as it shows: its text with each mention and skill it went with in its place, and a command or skill not
 * written in it first. */
export function messageParts(text: string, attachments: readonly Attachment[]): (string | Token)[] {
  const tokens = attachments.flatMap(attachment => tokenOf(attachment) ?? []);
  const parts = tokenParts(text, tokens);
  const leading = tokens.filter(token => isActivation(token) && !parts.includes(token));
  return leading.length && parts.length ? [...leading, ' ', ...parts] : [...leading, ...parts];
}
