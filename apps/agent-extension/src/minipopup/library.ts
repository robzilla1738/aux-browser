// What Mini keeps for the person beyond search: quicklinks, snippets and AI commands (in the profile's chrome.storage.local,
// so Mini and Settings share them), and the shapes of what the daemon's `mini` namespace answers (clipboard history, script
// commands, system commands). Mini popup and Settings › Mini popup both read and write through here.
import {t} from '../strings/t.ts';
import {chatStorageKey} from '../platform/document-space.ts';
import type {ChatSpace} from '../platform/chat-space.ts';

export type Quicklink = {id: string; name: string; keyword: string; url: string};
export type Snippet = {id: string; name: string; keyword: string; text: string};
export type AiCommand = {id: string; name: string; prompt: string};

export type ClipKind = 'text' | 'link' | 'color' | 'files' | 'image';
export type Clip = {
  id: string;
  kind: ClipKind;
  text: string;
  preview: string;
  lines: number;
  chars: number;
  files?: string[];
  width?: number;
  height?: number;
  app?: string;
  appName?: string;
  at: number;
  firstAt: number;
  copies: number;
  pinned?: boolean;
};
export type ClipboardStatus = {
  available: boolean;
  watching: boolean;
  config: {enabled: boolean; retentionDays: number; ignoredApps: string[]};
  count: number;
  retentionChoices: number[];
};
export type ScriptArgument = {placeholder: string; optional: boolean; secure: boolean; percentEncoded: boolean};
export type ScriptCommand = {
  path: string;
  title: string;
  mode: 'fullOutput' | 'compact' | 'silent' | 'inline';
  packageName?: string;
  description?: string;
  icon?: string;
  needsConfirmation: boolean;
  currentDirectoryPath?: string;
  arguments: ScriptArgument[];
};
export type ScriptRun = {ok: boolean; exitCode: number | null; timedOut: boolean; mode: ScriptCommand['mode']; output: string; last: string; durationMs: number};
export type ScriptsReply = {folders: string[]; defaultFolder: string; commands: ScriptCommand[]};
export type PasteReply = {pasted: true} | {pasted: false; reason: 'accessibility' | 'failed' | 'copied'};
export type SelectionReply = {app?: string; appName?: string; windowTitle?: string; selectedText?: string; needsAccessibility?: boolean};

export const SYSTEM_COMMANDS = [
  'lock', 'sleep', 'sleepDisplays', 'screenSaver', 'emptyTrash', 'ejectAll', 'toggleDarkMode',
  'volumeUp', 'volumeDown', 'mute', 'unmute', 'hideOthers', 'restart', 'shutDown', 'logOut',
] as const;
export type SystemCommand = (typeof SYSTEM_COMMANDS)[number];

/** A system command's name, the words it is also found by, and whether Mini asks before running it. Restart, Shut Down and
 * Log Out ask in macOS's own dialog, so Mini does not ask again; Empty Trash can't be undone and macOS doesn't ask. */
export function systemCommand(command: SystemCommand): {title: string; terms: string; confirm?: string} {
  switch (command) {
    case 'lock': return {title: t('Lock Screen'), terms: 'lock screen away security'};
    case 'sleep': return {title: t('Sleep'), terms: 'sleep mac suspend'};
    case 'sleepDisplays': return {title: t('Sleep Displays'), terms: 'sleep displays screen monitor off'};
    case 'screenSaver': return {title: t('Start Screen Saver'), terms: 'screen saver screensaver'};
    case 'emptyTrash': return {title: t('Empty Trash'), terms: 'empty trash bin delete', confirm: t('Empty the Trash? This can’t be undone.')};
    case 'ejectAll': return {title: t('Eject All Disks'), terms: 'eject all disks drives volumes'};
    case 'toggleDarkMode': return {title: t('Toggle Dark Mode'), terms: 'toggle dark mode light appearance theme'};
    case 'volumeUp': return {title: t('Volume Up'), terms: 'volume up louder sound'};
    case 'volumeDown': return {title: t('Volume Down'), terms: 'volume down quieter sound'};
    case 'mute': return {title: t('Mute'), terms: 'mute sound volume silence'};
    case 'unmute': return {title: t('Unmute'), terms: 'unmute sound volume'};
    case 'hideOthers': return {title: t('Hide Other Apps'), terms: 'hide other apps windows'};
    case 'restart': return {title: t('Restart…'), terms: 'restart reboot mac'};
    case 'shutDown': return {title: t('Shut Down…'), terms: 'shut down shutdown power off'};
    case 'logOut': return {title: t('Log Out…'), terms: 'log out logout sign out'};
  }
}

// Settings and Mini share the opening Space's keys. Only the original
// home Space sees pre-existing profile entries, even after a reorder.
export function miniLibraryKeys(space: ChatSpace | undefined) {
  return {
    quicklinks: chatStorageKey('aux.mini.quicklinks', space),
    snippets: chatStorageKey('aux.mini.snippets', space),
    aiCommands: chatStorageKey('aux.mini.aiCommands', space),
    note: chatStorageKey('aux.mini.note', space),
  };
}
export type MiniLibraryKeys = ReturnType<typeof miniLibraryKeys>;

/** The quicklinks a new profile starts with. They are the person's to edit or delete; once edited the stored list wins. */
export const defaultQuicklinks = (): Quicklink[] => [
  {id: 'google', name: 'Google', keyword: 'g', url: 'https://www.google.com/search?q={query}'},
  {id: 'github', name: 'GitHub', keyword: 'gh', url: 'https://github.com/search?q={query}'},
  {id: 'youtube', name: 'YouTube', keyword: 'yt', url: 'https://www.youtube.com/results?search_query={query}'},
  {id: 'wikipedia', name: 'Wikipedia', keyword: 'wiki', url: 'https://en.wikipedia.org/w/index.php?search={query}'},
  {id: 'maps', name: 'Google Maps', keyword: 'maps', url: 'https://www.google.com/maps/search/{query}'},
];

/** Mini's own AI commands. Each runs on the text selected in the app in front, or on what was copied last. The prompt is
 * written for the model, which answers in the language of the text. */
export const builtInAiCommands = (): AiCommand[] => [
  {id: 'fix', name: t('Fix Spelling and Grammar'), prompt: 'Fix the spelling and grammar of the text below. Keep its meaning, tone and formatting. Reply with only the corrected text.'},
  {id: 'improve', name: t('Improve Writing'), prompt: 'Improve the writing of the text below: clearer, tighter and more natural, keeping its meaning and voice. Reply with only the improved text.'},
  {id: 'shorter', name: t('Make Shorter'), prompt: 'Make the text below about half as long, keeping what matters. Reply with only the new text.'},
  {id: 'longer', name: t('Make Longer'), prompt: 'Expand the text below with useful detail in the same voice. Reply with only the new text.'},
  {id: 'professional', name: t('Change Tone to Professional'), prompt: 'Rewrite the text below in a professional tone. Reply with only the rewritten text.'},
  {id: 'friendly', name: t('Change Tone to Friendly'), prompt: 'Rewrite the text below in a warm, friendly tone. Reply with only the rewritten text.'},
  {id: 'summarize', name: t('Summarize'), prompt: 'Summarize the text below in a few short bullet points.'},
  {id: 'explain', name: t('Explain This'), prompt: 'Explain the text below in plain words, as to a smart friend new to the subject.'},
  {id: 'translate', name: t('Translate to English'), prompt: 'Translate the text below into English. Reply with only the translation.'},
  {id: 'bugs', name: t('Find Bugs in Code'), prompt: 'Find bugs in the code below. For each, say where it is, why it is wrong and how to fix it.'},
  {id: 'action-items', name: t('Find Action Items'), prompt: 'List the action items in the text below, each with its owner and date where the text gives them.'},
];

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');
const idOf = (value: unknown) => (typeof value === 'string' && value ? value.slice(0, 64) : crypto.randomUUID());
const list = (value: unknown) => (Array.isArray(value) ? value.filter(each => each && typeof each === 'object') as Record<string, unknown>[] : undefined);

export function parseQuicklinks(value: unknown): Quicklink[] {
  const stored = list(value);
  if (!stored) return defaultQuicklinks();
  return stored.map(each => ({id: idOf(each.id), name: text(each.name, 120).trim(), keyword: text(each.keyword, 32).trim(), url: text(each.url, 4096).trim()}))
    .filter(each => each.name && each.url);
}
export function parseSnippets(value: unknown): Snippet[] {
  return (list(value) ?? []).map(each => ({id: idOf(each.id), name: text(each.name, 120).trim(), keyword: text(each.keyword, 32).trim(), text: text(each.text, 100_000)}))
    .filter(each => each.name && each.text);
}
export function parseAiCommands(value: unknown): AiCommand[] {
  return (list(value) ?? []).map(each => ({id: idOf(each.id), name: text(each.name, 120).trim(), prompt: text(each.prompt, 20_000).trim()}))
    .filter(each => each.name && each.prompt);
}

type Storage = {get(keys: string | string[]): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>};
export type MiniLibrary = {quicklinks: Quicklink[]; snippets: Snippet[]; aiCommands: AiCommand[]};

export async function readLibrary(storage: Storage | undefined, keys: MiniLibraryKeys): Promise<MiniLibrary> {
  const stored = storage ? await storage.get([keys.quicklinks, keys.snippets, keys.aiCommands]) : {};
  return {
    quicklinks: parseQuicklinks(stored[keys.quicklinks]),
    snippets: parseSnippets(stored[keys.snippets]),
    aiCommands: [...builtInAiCommands(), ...parseAiCommands(stored[keys.aiCommands])],
  };
}

/** A quicklink's address for what was typed after it. `{query}` (also `{argument}`) takes the typed words, encoded for an
 * address; a link without one opens as written. */
export function quicklinkAddress(link: Quicklink, argument: string): string {
  return link.url.replace(/\{(?:query|argument)\}/gi, encodeURIComponent(argument.trim()));
}
export const takesArgument = (link: Quicklink) => /\{(?:query|argument)\}/i.test(link.url);

/** A snippet's text with its placeholders filled: {clipboard}, {date}, {time}, {datetime}, {day} and {uuid}. A placeholder
 * Mini doesn't know stays as typed. */
export function expandSnippet(snippetText: string, {clipboard = '', now = new Date(), locale}: {clipboard?: string; now?: Date; locale?: string} = {}): string {
  const formats: Record<string, () => string> = {
    clipboard: () => clipboard,
    date: () => now.toLocaleDateString(locale, {year: 'numeric', month: 'long', day: 'numeric'}),
    time: () => now.toLocaleTimeString(locale, {hour: 'numeric', minute: '2-digit'}),
    datetime: () => now.toLocaleString(locale, {year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit'}),
    day: () => now.toLocaleDateString(locale, {weekday: 'long'}),
    uuid: () => crypto.randomUUID(),
  };
  return snippetText.replace(/\{(clipboard|date|time|datetime|day|uuid)\}/gi, (whole, name: string) => formats[name.toLowerCase()]?.() ?? whole);
}
export const usesClipboard = (snippetText: string) => /\{clipboard\}/i.test(snippetText);

/** What an AI command sends to Ask Aux: its instructions, then the text it works on. */
export const aiPrompt = (command: AiCommand, input: string) => command.prompt + '\n\n"""\n' + input.trim() + '\n"""';

/** A square of the colour, as an icon: a clipboard colour or a colour answer shows what it is. */
export function swatch(hex: string): string {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect x="1.5" y="1.5" width="17" height="17" rx="5" fill="' + hex +
    '" stroke="rgba(127,127,127,.45)" stroke-width="1"/></svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
/** A script command's emoji as an icon. Anything else (a path, an address) shows the script symbol. */
export function emojiIcon(icon: string | undefined): string | undefined {
  if (!icon || icon.length > 8 || !/\p{Extended_Pictographic}/u.test(icon)) return undefined;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><text x="10" y="15.5" font-size="15" text-anchor="middle">' +
    icon.replace(/[<>&"]/g, '') + '</text></svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/** "now", "5 min ago", "3 h ago", "yesterday", then a date: when a clipboard entry was copied. */
export function copiedAgo(at: number, now = Date.now(), locale?: string): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return t('Just now');
  if (minutes < 60) return t('{1} min ago', minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('{1} h ago', hours);
  if (hours < 48) return t('Yesterday');
  return new Date(at).toLocaleDateString(locale, {month: 'short', day: 'numeric'});
}
