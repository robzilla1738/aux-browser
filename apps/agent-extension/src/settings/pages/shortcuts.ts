import {GROUPS} from './shortcuts-definition.ts';
import {chordKeys, spelledKeys, type Key} from '../../kit/shortcut.ts';
import {t} from '../../strings/t.ts';

export type Binding = {
  commandId: number;
  title?: string;
  group: string;
  shortcut: string;
  defaultShortcut: string;
  serializedShortcut: string;
  defaultSerializedShortcut: string;
  isCustomized: boolean;
  alwaysForAux?: boolean;
};

/** The older split commands, never listed. */
const UNLISTED = [34132, 34133];
export const MINI_POPUP_COMMAND = 34069;

/** The sections in their fixed order, each with its commands; a group with none is absent, and an unknown group's commands go under Developer. */
export function grouped(bindings: readonly Binding[]): {title: string; bindings: Binding[]}[] {
  const listed = bindings.filter(binding => !UNLISTED.includes(binding.commandId));
  const groupOf = (binding: Binding) => ((GROUPS as readonly string[]).includes(binding.group) ? binding.group : t('Developer'));
  return GROUPS.map(title => ({title, bindings: listed.filter(binding => groupOf(binding) === title)})).filter(group => group.bindings.length > 0);
}

/** The commands the page names itself (section 2a): title, description, and the default for the read-only table, as written (⌘ is the platform's main modifier). */
export const COMMANDS: Record<number, [title: string, description: string, fallbackDefault?: string]> = {
  34014: [t('New tab'), t('Open the centered URL and search bar.'), 'Command+T'],
  39001: [t('Open URL'), t('Edit the current tab URL.'), 'Command+L'],
  39002: [t('Commands'), t('Find and run browser commands.'), 'Command+K'],
  34015: [t('Close tab'), t('Close the current tab.'), 'Command+W'],
  34028: [t('Reopen closed tab'), t('Restore the last closed tab.'), 'Command+Shift+T'],
  33002: [t('Reload'), t('Reload the current page.'), 'Command+R'],
  33007: [t('Reload without cache'), t('Reload without cached resources.'), 'Command+Shift+R'],
  33000: [t('Back'), t('Go back in this tab.'), 'Command+Left'],
  33001: [t('Forward'), t('Go forward in this tab.'), 'Command+Right'],
  40012: [t('Downloads'), t('Open downloads.'), 'Command+Shift+J'],
  40004: [t('Developer tools'), t('Inspect the current page.'), 'Alt+Command+I'],
  35002: [t('View source'), t('View the current page source.'), 'Alt+Command+U'],
  34061: [t('Toggle sidebar'), t('Show or hide the sidebar. With tabs across the top, open or close the Library.'), 'Command+S'],
  35004: [t('Save page as'), t('Save this page as a file.'), 'Command+Shift+S'],
  52500: [t('Search tabs'), t('Find and switch between open tabs.'), 'Command+Shift+A'],
  34068: [t('Ask Aux'), t('Start a task from the current tab.'), 'Ctrl+Command+E'],
  34067: [t('New Task'), t('Open a new task.'), 'Command+Shift+E'],
  34163: [t('Show Library'), t('Open the Library of your chats in the sidebar, ready to search.')],
  34071: [t('Copy URL'), t('Copy the page’s link without tracking parameters.')],
  34166: [t('Smart copy'), t('Copy selected text as a quote that links back to it, selected code without prompts, or else the page’s clean link.'), 'Command+Shift+C'],
  34057: [t('Split side by side'), t('Show this tab and the next one side by side.'), 'Command+Shift+\\'],
  34066: [t('Split stacked'), t('Show this tab and the next one stacked.'), 'Command+Shift+-'],
  34134: [t('Remove split'), t('Turn the split back into separate tabs.')],
  34130: [t('Next pane'), t('Move focus to the next pane of a split.')],
  34131: [t('Previous pane'), t('Move focus to the previous pane of a split.')],
  34122: [t('New Space'), t('Create a Space for a new set of tabs.')],
  34123: [t('Next Space'), t('Switch to the next Space.')],
  34124: [t('Previous Space'), t('Switch to the previous Space.')],
  34125: [t('New folder'), t('Add a folder to the tab list.')],
  34126: [t('Pin current tab'), t('Pin this tab so it stays in every Space.')],
  34127: [t('Keep tab in Space'), t('Keep this tab in its Space instead of pinning it everywhere.')],
  34128: [t('Close current tab everywhere'), t('Close this tab in every window that shows it.')],
  34129: [t('Unload current tab view'), t('Free this tab’s memory; it stays in the list.')],
  34120: [t('Toggle minimal UI'), t('Turn Minimal UI on or off: the sidebar stays hidden until you hover the left edge.')],
  34121: [t('Toggle navigation in sidebar'), t('Move the address and back/forward between the sidebar and the top.')],
  34135: [t('Quick window'), t('Open a small window for a quick look.')],
  34136: [t('Take screenshot'), t('Capture the page or a part of it.')],
  34137: [t('Picture in picture'), t('Float the playing video above other windows.')],
  34170: [t('Pop out element'), t('Lift part of the page into a small live window that stays on top.')],
  34138: [t('Toggle developer mode'), t('Turn developer tools for extensions on or off.')],
  34139: [t('Edit theme'), t('Open the theme editor.')],
  34069: [t('Mini popup'), t('Open Mini popup from anywhere with your shortcut'), 'Alt+Space'],
};

/** A command the page does not name shows the browser's title and no description. */
export const titleOf = (binding: Pick<Binding, 'commandId' | 'title'>): string => COMMANDS[binding.commandId]?.[0] ?? binding.title ?? t('Command {1}', binding.commandId);
export const descriptionOf = (binding: Pick<Binding, 'commandId'>): string | undefined => COMMANDS[binding.commandId]?.[1];

const OLDER_WORDS: Record<string, string> = Object.fromEntries(
  Object.entries({
    Command: ['Befehl', 'Comando', 'Commande', 'コマンド', '명령어', '命令', '指令'],
    Up: ['Pfeil nach oben', 'Arriba', 'Haut', 'Su', '上', '위쪽', 'Para cima'],
    Down: ['Pfeil nach unten', 'Abajo', 'Bas', 'Giù', '下', '아래쪽', 'Para baixo'],
    Left: ['Pfeil nach links', 'Izquierda', 'Gauche', 'Sinistra', '左', '왼쪽', 'Esquerda'],
    Right: ['Pfeil nach rechts', 'Derecha', 'Droite', 'Destra', '右', '오른쪽', 'Direita'],
    Comma: ['Komma', 'Coma', 'Virgule', 'Virgola', 'カンマ', '쉼표', 'Vírgula', '逗号', '逗號'],
    Period: ['Zeitraum', 'Periodo', 'Période', '期間', '기간', 'Período', '周期'],
    Equal: ['Gleichheitszeichen', 'Igual', 'Égal', 'Uguale', 'イコール', '등호', '等号', '等號'],
    Slash: ['Schrägstrich', 'Barra', 'Barre oblique', 'スラッシュ', '슬래시', '斜杠', '斜線'],
    Semicolon: ['Semikolon', 'Punto y coma', 'Point-virgule', 'Punto e virgola', 'セミコロン', '세미콜론', 'Ponto e vírgula', '分号', '分號'],
    Quote: ['Anführungszeichen', 'Comilla', 'Apostrophe', 'Apostrofo', '引用符', '따옴표', 'Aspas', '引号', '引號'],
    Backquote: ['Gravis', 'Acento grave', 'Accent grave', 'Accento grave', 'バッククォート', '백쿼트', '反引号', '反引號'],
    Insert: ['Einfg', 'Inser', 'Ins'],
  }).flatMap(([name, words]) => words.map(word => [word, name])),
);
/** A chord as it is written: one kept with an older, translated name is given its English one. */
export const written = (chord: string): string => chord.split('+').map(part => OLDER_WORDS[part] ?? part).join('+');

/** A written chord as it is shown (section 4a): one keycap per key, the Mac's way on a Mac (`chordKeys`). */
export const shownKeys = (chord: string, isMac: boolean): Key[] => chordKeys(written(chord), isMac);

/** The read-only table, for a browser without the shortcut API: each command at its default. */
export const fallbackBindings = (isMac: boolean): Binding[] =>
  Object.entries(COMMANDS).map(([id, [title, , fallbackDefault = '']]) => {
    const chord = isMac || Number(id) === MINI_POPUP_COMMAND ? fallbackDefault : fallbackDefault.replace(/(Ctrl\+)?Command/, 'Ctrl');
    const keys = spelledKeys(shownKeys(chord, isMac));
    return {commandId: Number(id), title, group: 'Developer', shortcut: keys, defaultShortcut: keys, serializedShortcut: chord, defaultSerializedShortcut: chord, isCustomized: false};
  });

// ---- Browser shortcuts: the profile and its file (section 5)

export type Profile = {success?: boolean; error?: string; ownerGeneration: number | string; revision: number | string; bindings: Binding[]};
export const isProfile = (reply: unknown): reply is Profile => {
  const profile = reply as Partial<Profile> | null;
  return profile?.ownerGeneration !== undefined && profile.revision !== undefined && Array.isArray(profile.bindings);
};

/** The profile a reply carries, or why it is refused. */
export function checkedProfile(reply: unknown, firstGeneration?: Profile['ownerGeneration']): Profile {
  const failure = reply as {success?: boolean; error?: string} | null;
  if (failure?.success === false) throw new Error(failure.error || t('Shortcut settings are unavailable.'));
  if (!isProfile(reply)) throw new Error(t('Invalid shortcut state.'));
  if (firstGeneration !== undefined && reply.ownerGeneration !== firstGeneration) throw new Error(t('Shortcuts changed. Reopen this page.'));
  return reply;
}

/** The keys a binding shows: its written form in the platform's way, else what the browser shows, as one keycap. */
const keysOr = (chord: string, browsers: string, isMac: boolean): Key[] => {
  const keys = shownKeys(chord, isMac);
  return keys.length || !browsers ? keys : [{glyph: browsers, name: browsers}];
};
export const keysOf = (binding: Pick<Binding, 'shortcut' | 'serializedShortcut'>, isMac: boolean): Key[] => keysOr(binding.serializedShortcut, binding.shortcut, isMac);
export const defaultKeysOf = (binding: Pick<Binding, 'defaultShortcut' | 'defaultSerializedShortcut'>, isMac: boolean): Key[] => keysOr(binding.defaultSerializedShortcut, binding.defaultShortcut, isMac);

const FILE_LIMIT_BYTES = 64 * 1024;
export type ShortcutsFile = {format: 'aux-shortcuts'; version: 1; platform: 'mac'; mappings: Record<string, string>};

/** Whether a configuration passes the file's own rules. */
export function isShortcutsFile(file: unknown): file is ShortcutsFile {
  const candidate = file as Partial<ShortcutsFile> | null;
  if (!candidate || typeof candidate !== 'object' || Object.keys(candidate).sort().join() !== 'format,mappings,platform,version') return false;
  if (candidate.format !== 'aux-shortcuts' || candidate.version !== 1 || candidate.platform !== 'mac' || typeof candidate.mappings !== 'object' || candidate.mappings === null) return false;
  const entries = Object.entries(candidate.mappings);
  return entries.length <= 128 && entries.every(([id, chord]) => /^[1-9][0-9]{0,5}$/.test(id) && id !== String(MINI_POPUP_COMMAND) && typeof chord === 'string' && chord.length <= 96);
}

/** An imported file's mappings, or why it is refused. */
export function importedMappings(text: string, byteLength: number, bindings: readonly Binding[]): Record<string, string> {
  if (byteLength > FILE_LIMIT_BYTES) throw new Error(t('Choose an Aux shortcuts file smaller than 64 KiB.'));
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    file = undefined;
  }
  if (!isShortcutsFile(file)) throw new Error(t('This is not a supported Aux browser shortcuts file.'));
  if (Object.keys(file.mappings).some(id => !bindings.some(binding => String(binding.commandId) === id))) throw new Error(t('This file contains shortcuts unavailable in this build.'));
  return file.mappings;
}

export const exportedShortcuts = (configuration: ShortcutsFile): string => `${JSON.stringify(configuration, null, 2)}\n`;

export type ReviewRow = {commandId: number; title: string; now: string; after: string};
/** Keys a command had by default before another command's default took them: Copy URL's ⇧⌘C, now Smart copy's. */
const RETIRED_DEFAULTS: readonly {commandId: number; chord: string}[] = [{commandId: 34071, chord: 'Command+Shift+C'}];
/** A command's default keys, or none when `mappings` give them to another command, or clear them from the command
 * that had them by default before while it has no keys now (`bindings`, as the browser shows them): a default never
 * takes keys the user chose, so a command that came later starts without any (the browser's rule,
 * aux_keyboard_shortcut_parser.h). */
export const defaultUnlessTaken = (binding: Binding, mappings: Record<string, string>, bindings: readonly Binding[] = []): string => {
  const keys = (chord: string) => written(chord).split('+').filter(Boolean).sort().join('+');
  const initial = keys(binding.defaultSerializedShortcut);
  const taken = Object.entries(mappings).some(([id, chord]) => id !== String(binding.commandId) && keys(chord) === initial);
  const freed = RETIRED_DEFAULTS.some(retired => retired.commandId !== binding.commandId && keys(retired.chord) === initial && mappings[retired.commandId] === '' && !bindings.find(other => other.commandId === retired.commandId)?.serializedShortcut);
  return initial && (taken || freed) ? '' : binding.defaultSerializedShortcut;
};
/** The commands whose keys would change: to the file's mappings for an import, each command the file leaves out at
 * its default as the browser applies it, and to each default for a reset. */
export function review(bindings: readonly Binding[], mappings: Record<string, string> | 'reset'): ReviewRow[] {
  return bindings
    .filter(binding => binding.commandId !== MINI_POPUP_COMMAND)
    .map(binding => ({commandId: binding.commandId, title: titleOf(binding), now: binding.serializedShortcut, after: mappings === 'reset' ? binding.defaultSerializedShortcut : (mappings[binding.commandId] ?? defaultUnlessTaken(binding, mappings, bindings))}))
    .filter(row => row.now !== row.after);
}
/** Whole sentences for one and for more, so each language can word its own plural. */
export const reviewSummary = (rows: readonly ReviewRow[]): string => (!rows.length ? t('No changes') : rows.length === 1 ? t('1 shortcut will change') : t('{1} shortcuts will change', rows.length));

export type KeyPress = {key: string; code: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean; repeat: boolean};
export type Recorded = {kind: 'ignore'} | {kind: 'pass'} | {kind: 'cancel'} | {kind: 'invalid'} | {kind: 'chord'; chord: string};

export const INVALID_CHORD = t('For letters, numbers, arrows and navigation keys, hold Command, Ctrl or Alt. Function keys can be used alone.');

/** A key's written name, by its physical code (section 4a): never translated, it is what is saved. */
const NAMED_KEYS: Record<string, string> = {
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Backslash: '\\', Minus: '-', Comma: 'Comma', Period: 'Period', Equal: 'Equal', Slash: 'Slash', Semicolon: 'Semicolon', Quote: 'Quote',
  BracketLeft: 'BracketLeft', BracketRight: 'BracketRight', Backquote: 'Backquote',
  Space: 'Space', Tab: 'Tab', Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
};
/** `KeyboardEvent.key` values, which the browser gives in English. */
const MODIFIER_KEYS = ['Control', 'Alt', 'Meta', 'Shift', 'AltGraph', 'CapsLock', 'Fn'];

function keyName(code: string): string | undefined {
  const letter = /^Key([A-Z])$/.exec(code)?.[1];
  const digit = /^Digit(\d)$/.exec(code)?.[1];
  return letter ?? digit ?? NAMED_KEYS[code];
}

/** What a key pressed while recording means (section 4, steps 2 to 6). `bare`: chords taken without Command, Ctrl or
 * Alt (a chat's ⇧Tab for plan mode), which otherwise move focus or are refused. */
export function recorded(press: KeyPress, isMac: boolean, bare: readonly string[] = []): Recorded {
  const hasCommand = press.metaKey && isMac;
  const hasModifier = press.ctrlKey || press.altKey || hasCommand;
  const plain = [press.shiftKey && 'Shift', keyName(press.code)].filter(Boolean).join('+');
  if (!press.repeat && !hasModifier && !press.metaKey && bare.includes(plain)) return {kind: 'chord', chord: plain};
  if (press.key === 'Tab' && !hasModifier && !press.metaKey) return {kind: 'pass'};
  if (press.repeat || MODIFIER_KEYS.includes(press.key)) return {kind: 'ignore'};
  if (press.key === 'Escape' && !hasModifier && !press.shiftKey) return {kind: 'cancel'};
  const functionKey = /^F([1-9]|1[0-2])$/.test(press.code) ? press.code : undefined;
  const key = functionKey ?? (hasModifier ? keyName(press.code) : undefined);
  if (!key) return {kind: 'invalid'};
  const modifiers = [press.ctrlKey && 'Ctrl', press.altKey && 'Alt', hasCommand && 'Command', press.shiftKey && 'Shift'].filter(Boolean);
  return {kind: 'chord', chord: [...modifiers, key].join('+')};
}

/** The other command that already has these keys. */
export const duplicateOf = (bindings: readonly Binding[], commandId: number, chord: string): Binding | undefined => bindings.find(binding => binding.commandId !== commandId && written(binding.serializedShortcut) === written(chord));

export const duplicateMessage = (other: Binding): string => t('“{1}” already uses this shortcut.', titleOf(other));

/** The description under "Couldn’t update shortcut" (section 4's table). */
export function failureDescription(message: string): string {
  if (/^Command \d+ conflicts with a macOS shortcut/.test(message)) return t('macOS already uses these keys. Choose other keys.');
  if (/^Command \d+ conflicts with a browser menu shortcut/.test(message) || message.startsWith(t('This shortcut is already used by a browser menu command'))) return t('A menu item already uses these keys. Choose other keys.');
  return message;
}

/** The entries of an imported file that are kept (section 5). */
export const importable = (entries: readonly {commandId: unknown; chord: unknown}[]): {commandId: number; chord: string}[] =>
  entries.filter((entry): entry is {commandId: number; chord: string} => typeof entry.commandId === 'number' && /^\d{1,6}$/.test(String(entry.commandId)) && entry.commandId !== MINI_POPUP_COMMAND && typeof entry.chord === 'string' && entry.chord.length <= 96);

export type RecorderState = 'idle' | 'preparing' | 'recording';
export type RecorderOptions = {
  suspend(isSuspended: boolean): Promise<unknown>;
  toast(title: string, description?: string): void;
  onState(state: RecorderState): void;
  isMac: boolean;
  /** Chords this field takes without Command, Ctrl or Alt (`recorded`). */
  bare?: readonly string[];
};

/**
 * Recording one chord: the browser stops handling shortcuts first, and always resumes, however recording
 * ends (a chord, Escape, focus lost, the window or tab going away).
 */
export function createRecorder({suspend, toast, onState, isMac, bare}: RecorderOptions) {
  let state: RecorderState = 'idle';
  const become = (next: RecorderState) => onState((state = next));
  async function end() {
    if (state === 'idle') return;
    const wasSuspended = state === 'recording';
    become('idle');
    if (!wasSuspended) return;
    try {
      await suspend(false);
    } catch (error) {
      toast(t('Couldn’t resume shortcuts'), error instanceof Error ? error.message : undefined);
    }
  }
  return {
    state: () => state,
    async start() {
      if (state !== 'idle') return;
      become('preparing');
      try {
        await suspend(true);
      } catch (error) {
        become('idle');
        return toast(t('Couldn’t record shortcut'), error instanceof Error ? error.message : undefined);
      }
      // Focus may have left while the browser was asked: then it is told to resume at once.
      if ((state as RecorderState) === 'preparing') become('recording');
      else await suspend(false).catch(() => {});
    },
    end,
    /** A key while recording: the chord to save, or nothing. `keep` says the key must not reach the page or the browser. */
    key(press: KeyPress): {keep: boolean; chord?: string} {
      if (state === 'idle') return {keep: false};
      const result = recorded(press, isMac, bare);
      if (result.kind === 'pass') return {keep: false};
      if (state === 'preparing' || result.kind === 'ignore') return {keep: true};
      if (result.kind === 'invalid') toast(INVALID_CHORD);
      if (result.kind === 'cancel') void end();
      return result.kind === 'chord' ? {keep: true, chord: result.chord} : {keep: true};
    },
  };
}

export type ShortcutApi = {
  getKeyboardShortcuts(): Promise<Binding[]>;
  setKeyboardShortcut(commandId: number, chord: string, replace: boolean): Promise<unknown>;
  resetKeyboardShortcut(commandId: number): Promise<unknown>;
};

export type SaveResult = {ok: true; bindings: Binding[]} | {ok: false; description: string; canReplace: boolean};

/** Saves one chord: the list is read first, and a chord another command has is refused unless it is being replaced. */
export async function saveShortcut(api: ShortcutApi, commandId: number, chord: string, replace: boolean): Promise<SaveResult> {
  try {
    const other = replace ? undefined : duplicateOf(await api.getKeyboardShortcuts(), commandId, chord);
    if (other) return {ok: false, description: duplicateMessage(other), canReplace: true};
    await api.setKeyboardShortcut(commandId, written(chord), replace);
    return {ok: true, bindings: await api.getKeyboardShortcuts()};
  } catch (error) {
    return {ok: false, description: failureDescription(error instanceof Error ? error.message : String(error)), canReplace: false};
  }
}
