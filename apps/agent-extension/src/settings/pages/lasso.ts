import {enabledKinds} from '../../content/taps.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export type Kind = 'text-selection' | 'lasso';
export type Action = {type: 'prompt'; prompt: string} | {type: 'open-url'; href: string} | {type: 'copy'};
export type Shortcut = {id: string; icon: string; color?: string; type: Kind; name: string; action: Action};
export type Hotkey = 'Alt' | 'Shift' | 'Control' | 'Meta';
export type Lasso = {textSelectionEnabled?: boolean; lassoSelectionEnabled?: boolean; hotkey?: Hotkey; shortcuts?: Shortcut[]; enabled?: boolean};

export const ROWS = {
  text: {title: t('Enable on text selection'), description: t('Select text, then click the Aux button.')},
  lasso: {title: t('Enable on lasso selection')},
  hotkey: {title: t('Hotkey')},
} as const;
export const LASSO: PageDefinition = {page: 'lasso', title: t('Lasso'), sections: [{title: t('Text selection'), fields: [ROWS.text]}, {title: t('Lasso selection'), fields: [ROWS.lasso, ROWS.hotkey]}]};

export const DEFAULT_SHORTCUTS: Shortcut[] = [
  {id: 'summarize', icon: 'summary', color: 'mono', type: 'text-selection', name: 'Summarize', action: {type: 'prompt', prompt: 'Summarize this text:\n{text}'}},
  {id: 'translate', icon: 'translate', color: 'mono', type: 'text-selection', name: 'Translate', action: {type: 'prompt', prompt: 'Translate this text to English:\n{text}'}},
  {id: 'copy-code', icon: 'terminal', color: 'mono', type: 'lasso', name: 'Copy code', action: {type: 'copy'}},
  {id: 'search-image', icon: 'image', color: 'mono', type: 'lasso', name: 'Search image', action: {type: 'prompt', prompt: 'What is this image about?\n{image}'}},
];

/** The setting as the page shows it: an old `enabled: false` is both switches off, and a list never saved is the defaults. */
export function shown(setting: Lasso | undefined) {
  const enabled = enabledKinds(setting);
  return {
    textSelectionEnabled: enabled.text,
    lassoSelectionEnabled: enabled.lasso,
    hotkey: setting?.hotkey ?? ('Alt' as Hotkey),
    shortcuts: setting?.shortcuts ?? DEFAULT_SHORTCUTS,
  };
}
export type Shown = ReturnType<typeof shown>;

const ofKind = (shortcuts: readonly Shortcut[], kind: Kind) => shortcuts.filter(shortcut => shortcut.type === kind);
/** Text-selection shortcuts first, then lasso ones, each kind in its own order. */
export const ordered = (shortcuts: readonly Shortcut[]): Shortcut[] => [...ofKind(shortcuts, 'text-selection'), ...ofKind(shortcuts, 'lasso')];

/** What a change writes: only its own fields (`settings.patch`), a list in the stored order. */
export const toPatch = (change: Partial<Shown>): Partial<Shown> => (change.shortcuts ? {...change, shortcuts: ordered(change.shortcuts)} : change);

/** A setting that still has the old `enabled` is written whole once, without it, as the two switches now say it: what was
 * saved, fields this page does not know kept, with the shown values and the change over it. */
export function toSave(setting: Lasso | undefined, value: Shown, change: Partial<Shown> = {}): Lasso {
  const {enabled: _old, ...kept} = setting ?? {};
  return {...kept, ...value, ...change, shortcuts: ordered(change.shortcuts ?? value.shortcuts)};
}

/** One kind's list with the shortcut `id` a place up or down, found where the list given has it; the other kind is untouched. */
export function moved(shortcuts: readonly Shortcut[], kind: Kind, id: string, step: -1 | 1): Shortcut[] {
  const list = ofKind(shortcuts, kind);
  const from = list.findIndex(shortcut => shortcut.id === id), to = from + step;
  if (from < 0 || to < 0 || to >= list.length) return [...shortcuts];
  list.splice(to, 0, ...list.splice(from, 1));
  return ordered([...list, ...shortcuts.filter(shortcut => shortcut.type !== kind)]);
}

export const removed = (shortcuts: readonly Shortcut[], id: string): Shortcut[] => shortcuts.filter(shortcut => shortcut.id !== id);

/** A new shortcut goes at the end of its kind; an edited one replaces the one with its id. */
export const saved = (shortcuts: readonly Shortcut[], shortcut: Shortcut): Shortcut[] => ordered(shortcuts.some(each => each.id === shortcut.id) ? shortcuts.map(each => (each.id === shortcut.id ? shortcut : each)) : [...shortcuts, shortcut]);

const KEY_NAMES: Record<Hotkey, (isMac: boolean) => string> = {Alt: isMac => (isMac ? '⌥' : 'Alt'), Shift: isMac => (isMac ? '⇧' : 'Shift'), Control: isMac => (isMac ? '⌃' : 'Ctrl'), Meta: isMac => (isMac ? '⌘' : 'Super')};
export const keyName = (hotkey: Hotkey, isMac: boolean): string => KEY_NAMES[hotkey](isMac);
/** Alt, Shift, Ctrl, and Command on a Mac; elsewhere Super only if it is the saved value. */
export const hotkeyOptions = (isMac: boolean, current: Hotkey): {value: Hotkey; label: string}[] =>
  (['Alt', 'Shift', 'Control', 'Meta'] as const).filter(hotkey => hotkey !== 'Meta' || isMac || current === 'Meta').map(hotkey => ({value: hotkey, label: `${keyName(hotkey, isMac)} + ${keyName(hotkey, isMac)}`}));
export const hotkeyDescription = (hotkey: Hotkey, isMac: boolean): string => t('Press {1} twice and draw a circle.', keyName(hotkey, isMac));

export const PLACEHOLDERS = [
  {id: 'text', token: '{text}', label: t('Selected text')},
  {id: 'code', token: '{code}', label: t('Selected code')},
  {id: 'image', token: '{image}', label: t('Selected image')},
] as const;

/** Which placeholders an action's text may hold (section 4's table). */
export function allowed(kind: Kind, action: Action['type']): string[] {
  if (action === 'copy') return [];
  if (kind === 'text-selection') return ['{text}'];
  return action === 'prompt' ? ['{text}', '{code}', '{image}'] : ['{text}', '{code}'];
}

/** The placeholders offered after a `{`, by what is typed after it. */
export const offered = (kind: Kind, action: Action['type'], typedAfterBrace: string) => PLACEHOLDERS.filter(each => allowed(kind, action).includes(each.token) && [each.id, each.label, each.token].some(text => text.toLowerCase().includes(typedAfterBrace.toLowerCase())));

export type Draft = {name: string; kind: Kind; action: Action['type']; text: string};

/** The same parser serves the shortcut editor and the popup, including shortcuts saved
 * with a bare host. Preserve explicit schemes such as a custom app's deep link. */
export function shortcutUrl(value: string): URL | undefined {
  const address = value.trim();
  const explicit = URL.parse(address);
  if (explicit) return explicit;
  const web = URL.parse(`https://${address}`);
  return web && (web.hostname.includes('.') || web.hostname === 'localhost') ? web : undefined;
}

/** The first message for the action's text, or nothing. An empty name has no message of its own. */
export function textError({kind, action, text}: Draft): string | undefined {
  if (action === 'copy') return undefined;
  const tokens: string[] = text.match(/\{[^{}]*\}/g) ?? [];
  const known = PLACEHOLDERS.map(each => each.token as string);
  if (action === 'prompt') {
    if (!text.trim()) return t('Prompt is required.');
    if (!tokens.some(token => known.includes(token))) return t('Prompt must include at least one token. e.g. {text}.');
  } else {
    if (tokens.some(token => !known.includes(token))) return t('Only {code}, {image}, {text} placeholders are supported.');
    if (tokens.includes('{image}')) return t('{image} is only available for prompt shortcuts.');
  }
  const notHere = kind === 'text-selection' ? ['{code}', ...(action === 'prompt' ? ['{image}'] : [])].find(token => tokens.includes(token)) : undefined;
  if (notHere) return t('{1} is only available for lasso shortcuts.', notHere);
  if (action === 'open-url' && text.trim() && !shortcutUrl(text.replace(/\{(text|code)\}/g, 'example'))) return t('Enter a valid http:// or https:// URL.');
  return undefined;
}

/** What Save still needs that the text's own message doesn't say: a name, and an address to open. */
export const whyNotSaved = (draft: Draft): string | undefined => (!draft.name.trim() ? t('Add a name to continue.') : draft.action === 'open-url' && !draft.text.trim() ? t('Add a URL to continue.') : undefined);
export const canSave = (draft: Draft): boolean => draft.name.trim() !== '' && textError(draft) === undefined && (draft.action !== 'open-url' || draft.text.trim() !== '');

export const actionOf = ({action, text}: Draft): Action => (action === 'prompt' ? {type: 'prompt', prompt: text} : action === 'open-url' ? {type: 'open-url', href: text.trim()} : {type: 'copy'});
export const draftOf = (shortcut: Shortcut): Draft => ({name: shortcut.name, kind: shortcut.type, action: shortcut.action.type, text: shortcut.action.type === 'prompt' ? shortcut.action.prompt : shortcut.action.type === 'open-url' ? shortcut.action.href : ''});
