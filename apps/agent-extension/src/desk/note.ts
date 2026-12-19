import {deskBinding, type DeskBinding} from './chat.ts';
import {mergeNote, uuid, type Note} from './document.ts';
import {noteEditor} from './editor.ts';
import {exportNote} from './export.ts';
import {noteButton} from './note-menu.ts';
import {mountLibrary} from './library-view.ts';
import {draftKey, isNoteDeleted, loadNote, noteKey, recoverNotes, releaseReceipt, saveNote, type ClosingDraft} from './storage.ts';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string) {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

// A save or broadcast can finish while a moved tab is waiting for its
// Space to be verified. Keep its title hidden along with the document.
function noteTitle(value: string) {
  if (!document.documentElement.hidden) document.title = value.trim() || 'Untitled note';
}

function noteHistory(header: HTMLElement, binding: DeskBinding) {
  const button = noteButton('Note history and folders', 'history');
  const panel = element('section', 'kit-menu desk-history');
  panel.popover = 'auto';
  panel.setAttribute('aria-label', button.title);
  button.popoverTargetElement = panel;
  header.prepend(button);
  header.after(panel);
  let stop: (() => void) | undefined;
  panel.onbeforetoggle = event => {
    if (event.newState === 'closed') return stop?.();
    stop = mountLibrary(panel, {binding, close: () => panel.hidePopover()});
    panel.querySelector('input')!.autofocus = true;
  };
}

export async function mountNote(id: string) {
  const root = document.querySelector<HTMLElement>('#root')!;
  document.body.classList.add('note');
  noteTitle('');
  await import('./note.css');
  if (!uuid(id)) {
    root.textContent = 'This note address is invalid.';
    return;
  }
  const page = element('main', 'desk-note');
  const header = element('header', 'desk-note-header');
  const status = element('span', 'desk-note-status');
  status.setAttribute('role', 'status');
  const retry = element('button', 'desk-note-retry');
  retry.type = 'button';
  retry.textContent = 'Try again';
  retry.hidden = true;
  const format = element('div', 'desk-note-format');
  format.setAttribute('role', 'group');
  format.setAttribute('aria-label', 'Format note');
  const download = noteButton('Export note as HTML', 'download');
  download.disabled = true;
  header.append(download, status, retry, format);
  const paper = element('article', 'desk-note-paper');
  const title = element('input', 'desk-note-title');
  title.type = 'text';
  title.placeholder = 'Untitled note';
  title.setAttribute('aria-label', 'Note title');
  title.autocomplete = 'off';
  const body = element('div', 'desk-note-content');
  paper.append(title, body);
  page.append(header, paper);
  root.replaceChildren(page);

  try {
    const binding = await deskBinding();
    const key = noteKey(binding.scope, id);
    noteHistory(header, binding);
    let deleted = false;
    function showDeleted() {
      deleted = true;
      noteTitle('Deleted note');
      status.textContent = 'This note has been deleted.';
      retry.hidden = format.hidden = download.hidden = paper.hidden = true;
    }
    if (await isNoteDeleted(id, binding.scope)) return showDeleted();
    await recoverNotes(key);
    const updates = new BroadcastChannel(key);
    let saved = await loadNote(key);
    title.value = saved.title;
    noteTitle(saved.title);
    let dirty = false, saving = false, conflict = false, announced = 0;
    let backup: string | undefined;
    let left = false;
    let writing: {receipt: string; submitted: Note} | undefined;
    let clearConflict: ReturnType<typeof setTimeout> | undefined;
    let closePrevious: (() => void) | undefined;
    const editor = noteEditor(body, format, saved.body, changed);
    const snapshot = (): Note => ({revision: saved.revision, title: title.value, body: editor.content()});
    download.disabled = false;
    download.onclick = () => exportNote(snapshot());
    function changed() {
      closePrevious?.();
      dirty = true;
      noteTitle(title.value);
      if (!saving) void reconcile();
    }

    function merged(base: Note, mine: Note, latest: Note): Note {
      const result = mergeNote(base, mine, latest);
      conflict ||= result.conflict;
      return result.note;
    }

    async function reconcile() {
      if (deleted || saving) return;
      saving = true;
      if (!retry.hidden) status.textContent = '';
      retry.hidden = true;
      try {
        do {
          const before = saved;
          const local = snapshot();
          writing = dirty ? {receipt: draftKey(key), submitted: local} : undefined;
          dirty = false;
          const latest = writing
            ? await saveNote(key, writing.receipt, current => current.revision === before.revision ? local : merged(before, local, current))
            : await loadNote(key);
          // A departing editor handed recovery to another window. Don't
          // consume its receipt or race it with the next queued edit.
          if (deleted || (left && backup)) return;
          if (backup) {
            localStorage.removeItem(backup);
            backup = undefined;
          }
          // Local writes retain their body reference. Avoid serializing image
          // bytes again when typing outruns an otherwise unchanged save.
          if (latest.body !== local.body || latest.title !== local.title) {
            const next = dirty ? merged(local, snapshot(), latest) : latest;
            if (title.value !== next.title) title.value = next.title;
            noteTitle(title.value);
            editor.refresh(next.body);
          }
          saved = latest;
          if (saved.revision) closePrevious?.();
          if (writing) releaseReceipt(writing.receipt);
          writing = undefined;
        } while (dirty || announced > saved.revision);
        if (conflict) {
          clearTimeout(clearConflict);
          status.textContent = 'Kept both edits';
          status.title = 'Two windows changed the same passage. Both versions are in this note.';
          clearConflict = setTimeout(() => { status.textContent = status.title = ''; }, 6000);
          conflict = false;
        }
      } catch {
        if (deleted) return;
        if (await isNoteDeleted(id, binding.scope).catch(() => false)) return removed();
        clearTimeout(clearConflict);
        status.title = '';
        writing = undefined;
        dirty = true;
        status.textContent = 'Changes not saved';
        retry.hidden = false;
      } finally {
        saving = false;
      }
    }

    title.addEventListener('input', changed);
    title.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      editor.view.focus();
    });
    retry.onclick = () => void reconcile();
    function removed() {
      clearTimeout(clearConflict);
      updates.close();
      closePrevious?.();
      editor.view.destroy();
      showDeleted();
    }
    updates.onmessage = event => {
      if (event.data === 'deleted') return removed();
      if (event.data === 'recover') {
        void recoverNotes(key).catch(() => { status.textContent = 'Reopen this note to recover unsaved edits.'; });
        return;
      }
      if (typeof event.data !== 'number' || event.data <= saved.revision) return;
      announced = Math.max(announced, event.data);
      void reconcile();
    };
    window.addEventListener('pageshow', event => {
      if (!event.persisted) return;
      left = false;
      if (backup) {
        dirty = false;
        writing = undefined;
        backup = undefined;
        void recoverNotes(key).then(reconcile);
      } else void reconcile();
    });
    // Preserve the newest snapshot synchronously if a close beats IndexedDB.
    // Keep the normal close silent. Ask to stay only if recovery cannot be saved.
    function checkpoint() {
      if (deleted || (!dirty && !writing)) return;
      const pending: ClosingDraft = {base: saved, local: snapshot(), submitted: writing?.submitted};
      backup = writing?.receipt ?? backup ?? draftKey(key);
      localStorage.setItem(backup, JSON.stringify(pending));
    }
    window.addEventListener('beforeunload', event => {
      try { checkpoint(); }
      catch { event.preventDefault(); }
    });
    window.addEventListener('pagehide', () => {
      left = true;
      checkpoint();
      if (backup && !deleted) updates.postMessage('recover');
    });
    if (!saved.title && !saved.revision) {
      title.focus();
      const previous = element('section', 'desk-previous');
      paper.append(previous);
      const stop = mountLibrary(previous, {binding, current: id});
      closePrevious = () => {
        stop();
        previous.remove();
        closePrevious = undefined;
      };
    }
  } catch {
    status.textContent = 'Could not open this note.';
    retry.hidden = false;
    retry.onclick = () => location.reload();
    paper.hidden = true;
  }
}
