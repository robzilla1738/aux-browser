import {deskScope} from './context.ts';
import {editNote, embeddedImage, emptyNote, mergeNote, noteText, uuid, type Edit, type Note} from './document.ts';
import {changeFolders, folderNamed, summarize, type Folder, type FolderChange, type Library, type Summary} from './library.ts';

let db: Promise<IDBDatabase> | undefined;
function database() {
  return db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('aux.desk', 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('notes');
      open.result.createObjectStore('contexts');
    };
    open.onsuccess = () => {
      const connected = open.result;
      connected.onversionchange = () => { connected.close(); db = undefined; };
      connected.onclose = () => { db = undefined; };
      resolve(connected);
    };
    open.onerror = () => { db = undefined; reject(open.error); };
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// One read/write transaction spans membership, revision and write. The worker
// and every open copy of this note use the same profile's IndexedDB.
async function transaction<T>(mode: IDBTransactionMode, work: (notes: IDBObjectStore, contexts: IDBObjectStore) => Promise<T>): Promise<T> {
  const connection = await database();
  const tx = connection.transaction(['notes', 'contexts'], mode);
  const commit = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Could not save the note.'));
  });
  const [value] = await Promise.all([work(tx.objectStore('notes'), tx.objectStore('contexts')), commit]);
  return value;
}

export const noteKey = (scope: string, id: string) => `aux.desk.${scope}.${id}`;
// An old tab, pending draft or in-flight tool can still hold this id long
// after removal. Retain only the id so none can recreate the deleted note.
const deletedKey = (key: string) => 'deleted.' + key;
const deleted = async (notes: IDBObjectStore, key: string) => Boolean(await result(notes.getKey(deletedKey(key))));
export function isNoteDeleted(id: string, scope: string) {
  return transaction('readonly', notes => deleted(notes, noteKey(scope, id)));
}

async function read(store: IDBObjectStore, key: string): Promise<Note> {
  const note: Note | undefined = await result(store.get(key));
  if (note) return note;
  if (await deleted(store, key)) throw new Error('This note has been deleted.');
  return emptyNote();
}

function announce(key: string, revision: number | 'deleted') {
  notifyLibrary(key.slice(0, key.lastIndexOf('.') + 1));
  const channel = new BroadcastChannel(key);
  channel.postMessage(revision);
  channel.close();
}

export function loadNote(key: string): Promise<Note> {
  return transaction('readonly', notes => read(notes, key));
}

// A closing page can disappear before an asynchronous transaction gets its
// completion callback. Store its receipt alongside the note, so a recovery
// can tell whether to replay all edits or only the typing since submission.
export type ClosingDraft = {base: Note; local: Note; submitted?: Note};
const draftPrefix = (key: string) => key + '.pending.';
export const draftKey = (key: string) => draftPrefix(key) + crypto.randomUUID();

export async function saveNote(key: string, receipt: string, update: (current: Note) => Note): Promise<Note> {
  const note = await transaction('readwrite', async notes => {
    const previous = await read(notes, key);
    const next = {...update(previous), revision: previous.revision + 1};
    notes.put(true, receipt);
    await storeNote(notes, key, next);
    return next;
  });
  announce(key, note.revision);
  return note;
}

export function releaseReceipt(receipt: string) {
  // A receipt is only needed across an interrupted commit.
  void transaction('readwrite', async notes => { await result(notes.delete(receipt)); }).catch(() => {});
}

export async function recoverNotes(key: string) {
  const prefix = draftPrefix(key);
  const drafts = Object.keys(localStorage).filter(name => name.startsWith(prefix) && uuid(name.slice(prefix.length)));
  for (const receipt of drafts) {
    await navigator.locks.request(receipt, async () => {
      const value = localStorage.getItem(receipt);
      if (!value) return;
      const {base, submitted, local} = JSON.parse(value) as ClosingDraft;
      const saved = await transaction('readwrite', async notes => {
        if (await deleted(notes, key)) return;
        const previous = await read(notes, key);
        const ack = await result(notes.get(receipt));
        if (ack === 'recovered') return previous;
        const from = ack && submitted ? submitted : base;
        const {note} = mergeNote(from, local, previous);
        const next = {...note, revision: previous.revision + 1};
        notes.put('recovered', receipt);
        await storeNote(notes, key, next);
        return next;
      });
      localStorage.removeItem(receipt);
      releaseReceipt(receipt);
      if (saved) announce(key, saved.revision);
    });
  }
}

type Scope = {ids: string[]; session?: string; turn?: string};

export function setContext(scope: string, context: string, ids: string[], session?: string, turn?: string): Promise<void> {
  return transaction('readwrite', async (_, contexts) => {
    const key = noteKey(scope, context);
    const before = await result(contexts.get(key)) as Scope | undefined;
    if (before?.session && before.session !== session) return;
    // Closing a pane leaves a submitted turn running. Only that exact
    // session and turn may finish its work with the previous notes.
    const next: Scope = {ids: turn && session && before ? before.ids : [...new Set(ids)], session, turn};
    await result(contexts.put(next, key));
  });
}

type Addition = {text?: string; image?: {src: string; alt: string}};
export type NoteRequest = {spaceId: string; homeSpaceId: string; context?: string; id?: string; session?: string; turn?: string} & (
  | {action: 'list' | 'read'}
  | {action: 'create'; title: string; folder?: string} & Addition
  | {action: 'append'} & Addition
  | {action: 'move'; folder: string}
  | {action: 'replace'} & Edit
);

export function notesForRequest(scope: Scope | undefined, request: Pick<NoteRequest, 'session' | 'turn'>) {
  if (!scope || (scope.session && scope.session !== request.session) || (scope.turn && scope.turn !== request.turn)) {
    throw new Error('This chat is no longer attached to a Desk.');
  }
  return scope.ids;
}

function addContent(note: Note, {text, image}: Addition): Note {
  if (text?.trim()) note = editNote(note, {action: 'append', text});
  if (!image) return note;
  if (!embeddedImage(image.src) || typeof image.alt !== 'string') throw new Error('Invalid note image.');
  const block = {type: 'image', attrs: {src: image.src, alt: image.alt}};
  const empty = note.body.length === 1 && note.body[0]?.type === 'paragraph' && !note.body[0].content?.length;
  return {...note, body: empty ? [block, ...note.body] : [...note.body, block]};
}

export async function deskNote(accountId: number, request: NoteRequest, signal: AbortSignal) {
  const scope = deskScope(accountId, request.spaceId, request.homeSpaceId);
  const {context, session, action} = request;
  if (typeof session !== 'string' || !session || (context !== undefined && !uuid(context))) throw new Error('Unknown chat or Desk.');
  const changing = action !== 'list' && action !== 'read';
  const reply = await transaction(changing ? 'readwrite' : 'readonly', async (notes, contexts) => {
    // Only the daemon supplies the session. A pane refresh replaces the attached
    // set, so keep notes this chat creates separately from what is on screen.
    const attached = context ? notesForRequest(await result(contexts.get(noteKey(scope, context))), request) : [];
    const createdKey = 'created.' + noteKey(scope, session);
    const created: string[] = (await result(contexts.get(createdKey))) ?? [];
    const ids = new Set([...attached, ...created]);
    const original = await readFolders(notes, scope);
    let folders = original;
    const folderOf = (id: string) => folders.find(folder => folder.notes.includes(id))?.name;
    if (action === 'list') {
      const visible = await Promise.all([...ids].map(async id => {
        const key = noteKey(scope, id);
        const summary = await result(notes.get(summaryKey(key))) as Summary | undefined;
        if (!summary && await deleted(notes, key)) return;
        // Legacy summaries predate revisions. Keep image bytes out of ordinary listings.
        const {title, revision} = summary?.revision === undefined ? await read(notes, key) : summary;
        return {id, title, revision, folder: folderOf(id)};
      }));
      return {notes: visible.filter(Boolean), folders: folders.map(folder => folder.name)};
    }

    const id = action === 'create' ? crypto.randomUUID() : request.id;
    if (!uuid(id) || (action !== 'create' && !ids.has(id))) throw new Error('Use list to choose a note available to this chat.');
    const key = noteKey(scope, id);
    const current = action === 'create' ? emptyNote() : await read(notes, key);
    if (action === 'read') return {id, title: current.title, revision: current.revision, folder: folderOf(id), text: noteText(current.body)};

    let next = current;
    if (action === 'create') {
      if (typeof request.title !== 'string' || !request.title.trim()) throw new Error('Give the note a title.');
      next = addContent({...current, title: request.title.trim()}, request);
    } else if (action === 'append') {
      if (!request.image && !request.text?.trim()) throw new Error('Supply text or an image to add.');
      next = addContent(current, request);
    } else if (action === 'replace') next = editNote(current, request);
    else if (action !== 'move') throw new Error('Unknown note action.');

    if (action === 'move' || (action === 'create' && request.folder !== undefined)) {
      if (typeof request.folder !== 'string') throw new Error('Give a folder name or an empty string to unfile.');
      const name = request.folder.trim();
      const folder = folderNamed(folders, name);
      folders = changeFolders(folders, name && !folder
        ? {kind: 'create', name, note: id}
        : {kind: 'move', id: folder?.id, note: id});
    }
    signal.throwIfAborted();
    if (action === 'create') contexts.put([...created, id], createdKey);
    if (folders !== original) notes.put(folders, folderKey(scope));
    if (action !== 'move' || !current.revision) {
      next = {...next, revision: current.revision + 1};
      await storeNote(notes, key, next);
    }
    return {id, title: next.title, revision: next.revision, folder: folderOf(id), updated: true};
  });
  if (reply.updated) announce(noteKey(scope, reply.id), reply.revision);
  return reply;
}

// Keep the version-1 document store readable by existing editors. Its summary
// rows are outside the document/receipt key range and commit with each edit.
const summaryKey = (key: string) => 'summary.' + key;
const folderKey = (scope: string) => 'folders.' + noteKey(scope, '');
const keyRange = (prefix: string) => IDBKeyRange.bound(prefix, prefix + '\uffff');

function storeNote(notes: IDBObjectStore, key: string, note: Note) {
  const id = key.slice(key.lastIndexOf('.') + 1);
  notes.put({...summarize(id, note, Date.now()), revision: note.revision}, summaryKey(key));
  return result(notes.put(note, key));
}

function notifyLibrary(prefix: string) {
  const channel = new BroadcastChannel(summaryKey(prefix));
  channel.postMessage('changed');
  channel.close();
}

export function watchLibrary(scope: string, refresh: () => void) {
  const channel = new BroadcastChannel(summaryKey(noteKey(scope, '')));
  channel.onmessage = refresh;
  return () => channel.close();
}

async function readFolders(notes: IDBObjectStore, scope: string): Promise<Folder[]> {
  return (await result(notes.get(folderKey(scope)))) ?? [];
}

// Read the latest body and its folder together, even when a second editor
// or the agent saved after the menu opened.
export async function changeNote(scope: string, id: string, change: {title: string} | 'duplicate') {
  if (!uuid(id)) throw new Error('Invalid note.');
  const source = noteKey(scope, id);
  const target = change === 'duplicate' ? crypto.randomUUID() : id;
  const key = noteKey(scope, target);
  const revision = await transaction('readwrite', async notes => {
    const current = await read(notes, source);
    const title = change === 'duplicate' ? (current.title.trim() || 'Untitled note') + ' copy' : change.title.trim();
    if (change === 'duplicate') {
      const folders = await readFolders(notes, scope);
      const folder = folders.find(item => item.notes.includes(id));
      if (folder) notes.put(changeFolders(folders, {kind: 'move', note: target, id: folder.id}), folderKey(scope));
    }
    const next = {...current, title, revision: change === 'duplicate' ? 1 : current.revision + 1};
    await storeNote(notes, key, next);
    return next.revision;
  });
  announce(key, revision);
  return target;
}

export async function deleteNote(scope: string, id: string) {
  if (!uuid(id)) throw new Error('Invalid note.');
  const key = noteKey(scope, id);
  await transaction('readwrite', async notes => {
    const folders = await readFolders(notes, scope);
    notes.put(changeFolders(folders, {kind: 'move', note: id}), folderKey(scope));
    notes.delete(key);
    notes.delete(summaryKey(key));
    notes.delete(keyRange(draftPrefix(key)));
    await result(notes.put(true, deletedKey(key)));
  });
  announce(key, 'deleted');
  for (const name of Object.keys(localStorage)) {
    if (name.startsWith(draftPrefix(key)) && uuid(name.slice(draftPrefix(key).length))) localStorage.removeItem(name);
  }
}

export async function updateFolders(scope: string, change: FolderChange) {
  await transaction('readwrite', async notes => {
    if ('note' in change && change.note && await deleted(notes, noteKey(scope, change.note)))
      throw new Error('This note has been deleted.');
    const folders = changeFolders(await readFolders(notes, scope), change);
    await result(notes.put(folders, folderKey(scope)));
  });
  notifyLibrary(noteKey(scope, ''));
}

export async function loadLibrary(scope: string): Promise<Library> {
  const prefix = noteKey(scope, '');
  const {notes, folders, keys} = await transaction('readonly', async store => ({
    notes: await result(store.getAll(keyRange(summaryKey(prefix)))) as Summary[],
    folders: await readFolders(store, scope),
    keys: await result(store.getAllKeys(keyRange(prefix))),
  }));
  // Older notes lack timestamps. Index each once in a short transaction so
  // another editor can keep writing while a large collection is imported.
  const indexed = new Set(notes.map(note => note.id));
  for (const key of keys) {
    if (typeof key !== 'string') continue;
    const id = key.slice(prefix.length);
    if (!uuid(id) || indexed.has(id)) continue;
    const summary = await transaction('readwrite', async store => {
      const current = await result(store.get(summaryKey(key))) as Summary | undefined;
      if (current) return current;
      if (await deleted(store, key)) return;
      const legacy = summarize(id, await read(store, key), 0);
      await result(store.put(legacy, summaryKey(key)));
      return legacy;
    });
    if (!summary) continue;
    notes.push(summary);
    indexed.add(id);
  }
  // If the very first commit lost the race with closing the tab, the draft
  // might be its only record. Leave replay to the editor and its receipt lock.
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue;
    const [id, receipt] = key.slice(prefix.length).split('.pending.');
    if (!uuid(id) || !uuid(receipt) || indexed.has(id)) continue;
    if (await isNoteDeleted(id, scope)) continue;
    notes.push({id, title: 'Unsaved note', excerpt: 'Open to recover changes', updated: 0});
    indexed.add(id);
  }
  return {notes, folders};
}
