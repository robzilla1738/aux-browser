import {shortcutUrl, shown, type Lasso, type Shortcut} from '../settings/pages/lasso.ts';
import {auxAddress} from '../platform/pages.ts';

/** A region's code record (content/region-code.ts): the agent's context about its code, read from the page when a prompt runs. */
export type Code = {kind: string; codexPrompt: string};
/** `hasCode`: a region with circled elements, whose code (their markup) the page builds when it is asked for. */
export type Selection = {text: string; selectionKind: 'text' | 'region'; sourceKind: string; canApply?: boolean; requestKey?: string; focusPolicy?: string; hasCode?: boolean; code?: Code; previewImage?: string; elementSummary?: unknown; elements?: unknown};
export type Message = {role: 'user' | 'assistant'; content: string; display?: string};

/** The list Settings shows, including an intentionally empty kind. */
export function shortcutsFor(settings: Lasso | undefined, kind: Selection['selectionKind']): Shortcut[] {
  const type = kind === 'text' ? 'text-selection' : 'lasso';
  return shown(settings).shortcuts.filter(shortcut => shortcut.type === type);
}

/** Chrome's longest address (url::kMaxURLChars); a longer one is not navigated to. */
export const MAX_LINK = 2 * 1024 * 1024;

/** The values the three placeholders take for a selection; one without a value is absent. `{code}` is the region's code
 * itself, which the page builds only when it is used: here it stands for `code`, given, else for code that is there. */
export function values(selection: Selection, code?: string): Record<string, string> {
  const summary = typeof selection.elementSummary === 'string' ? selection.elementSummary : undefined;
  const given = {text: selection.text || summary, code: code ?? (selection.selectionKind === 'region' && selection.hasCode ? '' : undefined), image: selection.previewImage};
  return Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => entry[1] !== undefined && (entry[0] === 'code' || Boolean(entry[1]))));
}
const PLACEHOLDER = /\{(text|code|image)\}/g;
export const usesCode = (template: string): boolean => used(template).includes('code');
const used = (template: string): string[] => [...template.matchAll(PLACEHOLDER)].map(match => match[1]!);
/** A link's address with its placeholders filled by the URI-encoded values, `{code}` by `code`; undefined when one has no
 * value, or the address cannot be formed or is longer than Chrome goes to. */
export function linkFor(href: string, selection: Selection, code?: string): string | undefined {
  const given = values(selection, code);
  if (used(href).some(name => given[name] === undefined)) return undefined;
  try {
    const link = shortcutUrl(href.replace(PLACEHOLDER, (_, name: string) => encodeURIComponent(given[name]!)))?.href;
    return link && link.length <= MAX_LINK ? link : undefined;
  } catch {
    return undefined;
  }
}
/** The room each `{code}` in a link has, measured by region-code.ts's `linkSize`, for the address to stay within MAX_LINK. */
export function codeRoom(href: string, selection: Selection): number {
  const bare = linkFor(href, selection, '');
  const count = used(href).filter(name => name === 'code').length;
  return bare === undefined || !count ? 0 : Math.max(0, Math.floor((MAX_LINK - bare.length) / count));
}

export type State = {selection: Selection | undefined; isStreaming: boolean; isCopying: boolean};
/** Whether a shortcut cannot be used now. */
export function isDisabled(shortcut: Shortcut, {selection, isStreaming, isCopying}: State): boolean {
  if (!selection) return true;
  const action = shortcut.action;
  if (action.type === 'prompt') return !selection.text || isStreaming || used(action.prompt).some(name => values(selection)[name] === undefined);
  if (action.type === 'copy') return isCopying || (selection.selectionKind === 'text' && !selection.text);
  return linkFor(action.href, selection) === undefined;
}

/** A typed instruction as it is sent: for a region with a picture, `{image}` goes on its own line unless it is already there. */
export const instructionFor = (typed: string, selection: Selection): string => (selection.selectionKind === 'region' && selection.previewImage && !typed.includes('{image}') ? `${typed}\n{image}` : typed);
/** What the chat shows for a user's message: the display text; else the prompt with its placeholders removed and blank lines tidied. */
export const shownText = (message: Message): string => message.display ?? message.content.replace(PLACEHOLDER, '').replace(/\n{3,}/g, '\n\n').trim();

/** The request the worker is given: the selection without what only the popup uses, with the code record the page
 * gave (the agent reads the code in its prompt), and the messages so far. */
export function request(selection: Selection, messages: readonly Message[]) {
  const {canApply: _canApply, focusPolicy: _focusPolicy, requestKey: _requestKey, hasCode: _hasCode, code, ...rest} = selection;
  const sent: Omit<Selection, 'canApply' | 'focusPolicy' | 'requestKey' | 'hasCode'> = code ? {...rest, code: {kind: code.kind, codexPrompt: code.codexPrompt}} : rest;
  return {selection: sent, messages: messages.map(({role, content}) => ({role, content}))};
}
export const canRun = (text: string, state: State): boolean => text.trim() !== '' && Boolean(state.selection?.text) && !state.isStreaming;
export const settingsAddress = (accountId: unknown): string => auxAddress(`/u/${Number.isInteger(accountId) && (accountId as number) >= 0 ? accountId : 'current'}/settings/lasso`);
