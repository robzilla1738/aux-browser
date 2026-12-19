import type {Block, Note} from './document.ts';
import {readChatSpace, type ChatSpaceBrowser} from '../platform/chat-space.ts';
import type {AuxChrome} from '../platform/chrome.ts';

export type Summary = {id: string; title: string; excerpt: string; truncated?: boolean; updated: number; revision?: number};
export type Folder = {id: string; name: string; notes: string[]};
export type Library = {notes: Summary[]; folders: Folder[]};
export type FolderChange =
  | {kind: 'create'; name: string; note?: string}
  | {kind: 'rename'; id: string; name: string}
  | {kind: 'remove'; id: string}
  | {kind: 'move'; id?: string; note: string};

// A short plain-text preview, even for a document starting with a list,
// table or links. Stop walking as soon as we have enough for the row.
const previewLength = 160;
function plainText(body: Block[], limit: number) {
  let text = '';
  function visit(blocks: Block[]) {
    for (const block of blocks) {
      if (text.length >= limit) return;
      if (block.text) text += block.text.slice(0, limit - text.length);
      if (block.type === 'image' && typeof block.attrs?.alt === 'string') text += block.attrs.alt.slice(0, limit - text.length);
      if (block.content) visit(block.content);
      if (block.type !== 'text' && text) text += ' ';
    }
  }
  visit(body);
  return {text: text.trim().replace(/\s+/g, ' '), truncated: text.length >= limit};
}

export function summarize(id: string, note: Note, updated: number): Summary {
  const {text, truncated} = plainText(note.body, previewLength);
  return {id, title: note.title.trim(), excerpt: text, ...(truncated && {truncated}), updated};
}

// Read only documents whose previews cannot answer the query. The matching
// passage belongs to this search, never the stored summary.
export async function matchingExcerpts(notes: Summary[], filter: string, read: (id: string) => Promise<Note>, signal: AbortSignal) {
  const query = filter.trim().toLocaleLowerCase();
  const results = notes.slice();
  for (const [index, note] of notes.entries()) {
    signal.throwIfAborted();
    if (!note.truncated || note.title.toLocaleLowerCase().includes(query) || note.excerpt.toLocaleLowerCase().includes(query)) continue;
    const {text} = plainText((await read(note.id)).body, Infinity);
    const match = text.toLocaleLowerCase().indexOf(query);
    if (match < 0) continue;
    const start = Math.max(0, match - 12);
    results[index] = {...note, excerpt: (start ? '…' : '') + text.slice(start, match + Math.max(previewLength, query.length))};
  }
  return results;
}

export function folderNamed(folders: Folder[], name: string) {
  return folders.find(folder => folder.name.localeCompare(name, undefined, {sensitivity: 'accent'}) === 0);
}

export function changeFolders(folders: Folder[], change: FolderChange): Folder[] {
  let id = change.kind === 'create' ? undefined : change.id;
  if (id && !folders.some(folder => folder.id === id))
    throw new Error('This folder is no longer available.');
  if (change.kind === 'remove') return folders.filter(folder => folder.id !== id);
  if (change.kind === 'create' || change.kind === 'rename') {
    const name = change.name.trim();
    if (!name) throw new Error('Enter a folder name.');
    const existing = folderNamed(folders, name);
    if (existing && existing.id !== id)
      throw new Error('A folder with this name already exists.');
    if (change.kind === 'rename') return folders.map(folder => folder.id === id ? {...folder, name} : folder);
    id = crypto.randomUUID();
    folders = [...folders, {id, name, notes: []}];
  }
  const note = change.note;
  if (!note) return folders;
  return folders.map(folder => {
    const notes = folder.notes.filter(member => member !== note);
    if (folder.id === id) notes.push(note);
    return {...folder, notes};
  });
}

export function groupNotes(library: Library, filter: string) {
  const query = filter.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(query);
  const groups = library.folders.map(folder => ({folder, notes: [] as Summary[]}));
  const byNote = new Map(groups.flatMap(group => group.folder.notes.map(id => [id, group] as const)));
  const loose: Summary[] = [];
  for (const note of library.notes.toSorted((a, b) => b.updated - a.updated || a.title.localeCompare(b.title))) {
    const group = byNote.get(note.id);
    if (!query || matches(note.title) || matches(note.excerpt) || (group && matches(group.folder.name)))
      (group?.notes ?? loose).push(note);
  }
  return {loose, groups: groups.filter(group => group.notes.length || matches(group.folder.name))};
}

type Browser = ChatSpaceBrowser & Pick<AuxChrome, 'runtime' | 'windows' | 'extension'> & {tabs: Pick<AuxChrome['tabs'], 'create' | 'query' | 'update' | 'getCurrent'>};

export async function openNote(browser: Browser, spaceId: string, windowId?: number, id?: string) {
  const target = windowId ?? (await browser.tabs.getCurrent?.())?.windowId;
  const url = browser.runtime.getURL('aux-desk.html#note:' + (id ?? crypto.randomUUID()));
  if (id) {
    const tabs = await browser.tabs.query({windowType: 'normal'});
    const copies = tabs.filter(tab => tab.id !== undefined && (tab.pendingUrl ?? tab.url) === url
      && !!tab.incognito === browser.extension.inIncognitoContext);
    // Shared sign-ins put tabs from multiple Spaces in the same profile.
    // Matching a note URL alone could bring another Space's tab forward.
    const owners = await Promise.all(copies.map(tab => readChatSpace(browser, {tabId: tab.id}).catch(() => undefined)));
    const local = copies.filter((_, index) => owners[index]?.spaceId === spaceId);
    const existing = local.find(tab => tab.windowId === target) ?? local[0];
    if (existing?.id !== undefined) {
      await browser.tabs.update(existing.id, {active: true});
      if (existing.windowId !== target) await browser.windows.update(existing.windowId, {focused: true});
      return;
    }
  }
  const current = await readChatSpace(browser, {windowId: target});
  if (current?.spaceId !== spaceId) throw new Error('The active Space changed. Reopen Notes.');
  await browser.tabs.create({windowId: target, url, active: true});
}
