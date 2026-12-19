// Mini's own commands beyond search, as rows: quicklinks (a keyword and what to look up), snippets, AI commands that work on
// the selected text, the Mac's system commands, the person's script commands, and the commands that open Mini's lists
// (clipboard history, snippets, quicklinks, AI commands, scripts, the scratch note). Each is a row like any other, found by
// what was typed and ranked with the rest (launcher.ts).
import {faviconOf} from '../platform/favicon.ts';
import {t} from '../strings/t.ts';
import {
  copiedAgo, emojiIcon, swatch, systemCommand, takesArgument, SYSTEM_COMMANDS,
  type AiCommand, type Clip, type MiniLibrary, type Quicklink, type ScriptCommand, type Snippet, type SystemCommand,
} from './library.ts';

export type MiniView = 'clipboard' | 'snippets' | 'quicklinks' | 'ai' | 'scripts' | 'system' | 'note';
export type PowerChoice =
  | {kind: 'view'; view: MiniView}
  | {kind: 'quicklink'; link: Quicklink; argument?: string}
  | {kind: 'snippet'; snippet: Snippet}
  | {kind: 'ai'; command: AiCommand}
  | {kind: 'system'; command: SystemCommand}
  | {kind: 'script'; script: ScriptCommand}
  | {kind: 'clip'; clip: Clip}
  | {kind: 'selection'; app: {bundleId: string; name: string}}
  | {kind: 'manage'; view: MiniView};
export type PowerRow = {id: string; title: string; detail?: string; verb: string; kind?: string; icon?: string; choice: PowerChoice};
/** A row, and the words besides its title that find it. */
export type PowerCandidate = {row: PowerRow; terms: string; leads?: boolean};
export type PowerData = {library?: MiniLibrary; scripts?: ScriptCommand[]; system?: boolean; clipboard?: boolean};

/** The commands that open one of Mini's lists, and the words that find each. */
export function viewCommands(data: PowerData): PowerCandidate[] {
  const open = t('Open');
  const kind = t('Command');
  const views: [MiniView, string, string, string][] = [
    ['clipboard', t('Clipboard History'), t('Everything you copied, to paste again'), 'clipboard history copied paste pasteboard'],
    ['snippets', t('Search Snippets'), t('Text you paste often'), 'snippets text expansion templates paste'],
    ['quicklinks', t('Search Quicklinks'), t('Your sites, opened with a keyword'), 'quicklinks links bookmarks search keyword'],
    ['ai', t('AI Commands'), t('Fix, rewrite, summarize or translate the selected text'), 'ai commands rewrite summarize translate grammar'],
    ['note', t('Scratch Note'), t('A note that stays in Mini'), 'scratch note notes floating notepad jot'],
  ];
  if (data.scripts?.length) views.push(['scripts', t('Script Commands'), t('Your own scripts'), 'script commands scripts shell']);
  if (data.system) views.push(['system', t('System Commands'), t('Lock, sleep, empty the Trash and more'), 'system commands mac lock sleep']);
  return views.filter(([view]) => view !== 'clipboard' || data.clipboard !== false).map(([view, title, detail, terms]) => ({
    row: {id: 'view:' + view, title, detail, verb: open, kind, choice: {kind: 'view', view}}, terms,
  }));
}

/** A quicklink typed by its keyword and the words to look up ("gh react hooks") is the row Enter takes.
 * Found by its name, it asks for the words first; a link without `{query}` opens as written. */
export function quicklinkCandidates(query: string, links: readonly Quicklink[]): PowerCandidate[] {
  const text = query.trim();
  const space = text.search(/\s/u);
  const keyword = space > 0 ? text.slice(0, space).toLocaleLowerCase() : text.toLocaleLowerCase();
  const argument = space > 0 ? text.slice(space).trim() : '';
  const kind = t('Quicklink');
  return links.flatMap((link): PowerCandidate[] => {
    const typed = !!link.keyword && link.keyword.toLocaleLowerCase() === keyword && !!argument && takesArgument(link);
    if (typed) return [{row: {id: 'quicklink:' + link.id, title: t('Search {1} for “{2}”', link.name, argument), detail: hostOf(link.url), verb: t('Open'), kind, icon: faviconFor(link.url), choice: {kind: 'quicklink', link, argument}}, terms: text, leads: true}];
    return [{row: quicklinkRow(link), terms: [link.keyword, hostOf(link.url), 'quicklink'].filter(Boolean).join(' ')}];
  });
}
export function quicklinkRow(link: Quicklink): PowerRow {
  return {id: 'quicklink:' + link.id, title: link.name, detail: [link.keyword, hostOf(link.url)].filter(Boolean).join(' · '), verb: t('Open'), kind: t('Quicklink'), icon: faviconFor(link.url), choice: {kind: 'quicklink', link}};
}
function hostOf(url: string): string {
  return URL.parse(url.replace(/\{(?:query|argument)\}/gi, 'q'))?.hostname.replace(/^www\./, '') ?? url;
}
/** The site's icon from the browser's own favicon store, as Mini's tabs and bookmarks show theirs. */
const faviconFor = (url: string) => faviconOf(URL.parse(url.replace(/\{(?:query|argument)\}/gi, ''))?.origin, 32);

export function snippetRow(snippet: Snippet): PowerRow {
  const firstLine = snippet.text.split('\n').find(line => line.trim())?.trim() ?? '';
  return {id: 'snippet:' + snippet.id, title: snippet.name, detail: [snippet.keyword, firstLine].filter(Boolean).join(' · '), verb: t('Paste'), kind: t('Snippet'), choice: {kind: 'snippet', snippet}};
}
export const snippetCandidates = (snippets: readonly Snippet[]): PowerCandidate[] =>
  snippets.map(snippet => ({row: snippetRow(snippet), terms: [snippet.keyword, 'snippet'].join(' ')}));

export function aiRow(command: AiCommand): PowerRow {
  return {id: 'ai:' + command.id, title: command.name, detail: t('On the selected text, or what you copied last'), verb: t('Ask Aux'), kind: t('AI Command'), choice: {kind: 'ai', command}};
}
export const aiCandidates = (commands: readonly AiCommand[]): PowerCandidate[] =>
  commands.map(command => ({row: aiRow(command), terms: 'ai command rewrite'}));

export function systemRow(command: SystemCommand): PowerRow {
  const {title} = systemCommand(command);
  return {id: 'system:' + command, title, verb: t('Run'), kind: t('System'), choice: {kind: 'system', command}};
}
export const systemCandidates = (): PowerCandidate[] =>
  SYSTEM_COMMANDS.map(command => ({row: systemRow(command), terms: systemCommand(command).terms + ' system mac'}));

export function scriptRow(script: ScriptCommand): PowerRow {
  return {id: 'script:' + script.path, title: script.title, detail: script.description ?? script.packageName, verb: t('Run'), kind: t('Script'), icon: emojiIcon(script.icon), choice: {kind: 'script', script}};
}
export const scriptCandidates = (scripts: readonly ScriptCommand[]): PowerCandidate[] =>
  scripts.map(script => ({row: scriptRow(script), terms: [script.packageName, script.description, 'script command'].filter(Boolean).join(' ')}));

/** Every candidate Mini's search looks through, besides search's own. */
export function powerCandidates(query: string, data: PowerData): PowerCandidate[] {
  const {library} = data;
  return [
    ...viewCommands(data),
    ...(library ? quicklinkCandidates(query, library.quicklinks) : []),
    ...(library ? snippetCandidates(library.snippets) : []),
    ...(library ? aiCandidates(library.aiCommands) : []),
    ...(data.system ? systemCandidates() : []),
    ...(data.scripts ? scriptCandidates(data.scripts) : []),
  ];
}

/** One copied entry as a row: its first line, then where it was copied from and when. */
export function clipRow(clip: Clip, now = Date.now()): PowerRow {
  const title = clip.kind === 'image' ? (clip.width && clip.height ? t('Image ({1}×{2})', clip.width, clip.height) : t('Image'))
    : clip.kind === 'files' ? (clip.files?.length === 1 ? clip.files[0]!.split('/').pop()! : t('{1} files', clip.files?.length ?? 0))
    : clip.preview.split('\n').find(line => line.trim())?.trim().slice(0, 300) ?? clip.preview;
  const kinds: Record<Clip['kind'], string> = {text: t('Text'), link: t('Link'), color: t('Color'), files: t('Files'), image: t('Image')};
  const parts = [clip.appName, copiedAgo(clip.at, now)];
  if (clip.kind === 'text' && clip.lines > 1) parts.push(t('{1} lines', clip.lines));
  return {
    id: 'clip:' + clip.id, title, detail: parts.filter(Boolean).join(' · '), verb: t('Paste'),
    kind: clip.pinned ? t('Pinned') : kinds[clip.kind],
    icon: clip.kind === 'color' ? swatch(normalizedHex(clip.text) ?? '#888888') : undefined,
    choice: {kind: 'clip', clip},
  };
}
function normalizedHex(value: string): string | undefined {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value.trim());
  if (!match) return /^(?:rgb|hsl)a?\(/i.test(value.trim()) ? value.trim() : undefined;
  const digits = match[1]!.length === 3 ? [...match[1]!].map(digit => digit + digit).join('') : match[1]!.slice(0, 6);
  return '#' + digits;
}

/** What a list shows when it has nothing in it: one row that says so and opens where to add some. */
export function emptyRow(view: MiniView, filtered: boolean): PowerRow {
  if (filtered) return {id: 'empty:' + view, title: t('No matches'), detail: t('Try other words'), verb: '', choice: {kind: 'manage', view}};
  const rows: Partial<Record<MiniView, [string, string]>> = {
    clipboard: [t('Nothing copied yet'), t('What you copy shows up here. Turn history on or off in Settings.')],
    snippets: [t('No snippets yet'), t('Add text you paste often in Settings')],
    quicklinks: [t('No quicklinks yet'), t('Add a site and a keyword in Settings')],
    scripts: [t('No script commands yet'), t('Add a folder of scripts in Settings')],
    ai: [t('No AI commands'), t('Add your own in Settings')],
  };
  const [title, detail] = rows[view] ?? [t('Nothing here yet'), ''];
  return {id: 'empty:' + view, title, detail, verb: t('Open Settings'), choice: {kind: 'manage', view}};
}

/** The row that opens Settings at the end of an editable list. */
export function manageRow(view: MiniView): PowerRow {
  const titles: Partial<Record<MiniView, string>> = {
    snippets: t('Manage Snippets…'), quicklinks: t('Manage Quicklinks…'), ai: t('Manage AI Commands…'),
    scripts: t('Manage Script Folders…'), clipboard: t('Clipboard History Settings…'),
  };
  return {id: 'manage:' + view, title: titles[view] ?? t('Open Settings'), verb: t('Open'), kind: t('Settings'), choice: {kind: 'manage', view}};
}

/** The placeholder of Mini's field inside a list. */
export function viewPlaceholder(view: MiniView): string {
  switch (view) {
    case 'clipboard': return t('Search clipboard history');
    case 'snippets': return t('Search snippets');
    case 'quicklinks': return t('Search quicklinks');
    case 'ai': return t('Search AI commands');
    case 'scripts': return t('Search script commands');
    case 'system': return t('Search system commands');
    case 'note': return t('Scratch Note');
  }
}
