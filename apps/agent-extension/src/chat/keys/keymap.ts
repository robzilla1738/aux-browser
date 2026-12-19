// A chat's coding shortcuts: one table read by the keys themselves, Settings › Shortcuts and the
// ⌘/ sheet, so a change shows everywhere. Each key asks for an action of the chat's vocabulary (chat-actions.ts). The
// person's changes are an account setting the daemon keeps (`codingShortcuts`), so every Space, window and the agent see
// one keymap, and every open page hears a change. Keys are matched by where they sit on the keyboard (`event.code`), as the
// browser's own shortcuts are: Option turns letters into other characters (⌥G is ©).
import type {ChatActionId} from '../chat-actions.ts';
import {recorded, written, type KeyPress} from '../../settings/pages/shortcuts.ts';
import {t} from '../../strings/t.ts';

export const KEYMAP_SETTING = 'codingShortcuts';

export type CodingKey = {action: ChatActionId; section: 'chat' | 'coding'; title: string; description: string; chord: string};

/** Each action's default keys, chosen in one pass against Chromium's Mac tables (global_keyboard_shortcuts_mac.mm,
 * accelerators_cocoa.mm), Aux's browser commands (aux_keyboard_shortcuts.mm) and the chat's own keys: none of these chords
 * is taken there. Written as the recorder writes them (Ctrl, Alt, Command, Shift, then the key). */
export const CODING_KEYS: readonly CodingKey[] = [
  {action: 'plan-mode', section: 'chat', title: t('Plan mode'), description: t('Turn plan mode on or off in the message field.'), chord: 'Shift+Tab'},
  {action: 'model', section: 'chat', title: t('Choose model'), description: t('Open the model menu.'), chord: 'Alt+Command+M'},
  {action: 'access', section: 'chat', title: t('Choose access'), description: t('Open the access menu.'), chord: 'Alt+Command+A'},
  {action: 'approve', section: 'chat', title: t('Approve'), description: t('Allow what the waiting card asks.'), chord: 'Alt+Command+Enter'},
  {action: 'decline', section: 'chat', title: t('Decline'), description: t('Decline what the waiting card asks.'), chord: 'Alt+Command+Period'},
  {action: 'next-needs-you', section: 'chat', title: t('Next chat that needs you'), description: t('Go to the next chat waiting on you.'), chord: 'Command+Shift+O'},
  {action: 'changes', section: 'coding', title: t('Open Changes'), description: t('Show the chat’s changed files.'), chord: 'Alt+Command+G'},
  {action: 'commit', section: 'coding', title: t('Commit'), description: t('Commit the chat’s changes.'), chord: 'Alt+Command+K'},
  {action: 'push', section: 'coding', title: t('Push'), description: t('Push the chat’s branch.'), chord: 'Command+Shift+K'},
  {action: 'pr', section: 'coding', title: t('Create pull request'), description: t('Open a pull request for the chat’s branch.'), chord: 'Command+Shift+P'},
  {action: 'fork', section: 'coding', title: t('Fork from here'), description: t('Start a new chat from the latest message.'), chord: 'Alt+Command+S'},
  {action: 'rewind', section: 'coding', title: t('Rewind to here'), description: t('Go back to before the latest message.'), chord: 'Alt+Command+X'},
  {action: 'undo', section: 'coding', title: t('Undo turn'), description: t('Undo the last turn and its file changes.'), chord: 'Alt+Command+Z'},
  {action: 'redo', section: 'coding', title: t('Redo turn'), description: t('Bring back the turn you undid.'), chord: 'Alt+Command+Shift+Z'},
  {action: 'terminal', section: 'coding', title: t('Terminal'), description: t('Show or hide the chat’s terminal.'), chord: 'Ctrl+Backquote'},
];

export const SECTION_TITLES: Record<CodingKey['section'], string> = {chat: t('Chat'), coding: t('Coding')};

/** Keys a chat key may have with no Command, Ctrl or Alt (⇧Tab moves focus back everywhere else). */
export const BARE_CHORDS: readonly string[] = ['Shift+Tab'];

/** The person's changes: an action to its keys as written, '' for none. */
export type Overrides = Readonly<Record<string, string>>;
export type Keymap = ReadonlyMap<ChatActionId, string>;

/** What the setting holds, read without trusting it. */
export const overridesOf = (value: unknown): Overrides =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([action, chord]) => typeof chord === 'string' && CODING_KEYS.some(key => key.action === action))) : {};

/** Each action's keys now: the person's, else the default. */
export const keymapOf = (overrides: Overrides): Keymap => new Map(CODING_KEYS.map(key => [key.action, overrides[key.action] ?? key.chord]));

/** The same keys, whatever order they are written in. */
export const sameChord = (one: string, other: string): boolean => {
  const keys = (chord: string) => written(chord).split('+').filter(Boolean).sort().join('+');
  return keys(one) !== '' && keys(one) === keys(other);
};

/** The chord a key press is, as written; none for a key that is no chord. */
export function chordOf(press: KeyPress, isMac = true): string | undefined {
  const result = recorded(press, isMac, BARE_CHORDS);
  return result.kind === 'chord' ? result.chord : undefined;
}

/** The action a key press asks for. */
export function actionFor(keymap: Keymap, press: KeyPress, isMac = true): ChatActionId | undefined {
  const chord = chordOf(press, isMac);
  return chord ? [...keymap].find(([, keys]) => sameChord(keys, chord))?.[0] : undefined;
}

/** The overrides after giving `action` these keys: a default is not saved as a change, and `replacing` takes the keys
 * from another chat action that has them. */
export function withChord(overrides: Overrides, action: ChatActionId, chord: string, replacing?: ChatActionId): Overrides {
  const next = {...overrides};
  const set = (each: ChatActionId, keys: string) => {
    if (CODING_KEYS.find(key => key.action === each)?.chord === keys) delete next[each];
    else next[each] = keys;
  };
  if (replacing) set(replacing, '');
  set(action, chord);
  return next;
}

export const keyOf = (action: ChatActionId): CodingKey | undefined => CODING_KEYS.find(key => key.action === action);
