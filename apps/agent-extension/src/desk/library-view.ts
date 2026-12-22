import type {AuxChrome} from '../platform/chrome.ts';
import {arrive} from '../kit/arrive.ts';
import {moveRows} from '../kit/list-motion.ts';
import {pauseHover} from '../kit/pause-hover.ts';
import {trackMenu} from '../kit/track-menu.ts';
import {deskBinding, type DeskBinding} from './chat.ts';
import {icon, type Icon} from './icons.ts';
import {groupNotes, openNote, matchingExcerpts, type Folder, type FolderChange, type Library, type Summary} from './library.ts';
import {changeNote, deleteNote, loadLibrary, loadNote, noteKey, updateFolders, watchLibrary} from './storage.ts';
import './library.css';

declare const chrome: AuxChrome;
type Action = {label: string; icon: Icon; run: () => void | Promise<void>};
type MenuEntry = Action | {label: string; icon: Icon; children: Action[]};
type LibraryHost = {windowId: number} | {binding: DeskBinding; current: string} | {binding: DeskBinding; close: () => void};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, kind: Icon, run?: () => void, iconOnly = false) {
  const control = element('button', iconOnly ? 'icon' : 'action');
  control.type = 'button';
  control.append(icon(kind));
  if (iconOnly) {
    control.title = label;
    control.setAttribute('aria-label', label);
  } else control.append(element('span', 'label', label));
  if (run) control.onclick = run;
  return control;
}

const time = new Intl.DateTimeFormat(undefined, {hour: 'numeric', minute: '2-digit'});
const date = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});

export function mountLibrary(root: HTMLElement, host: LibraryHost) {
  const previous = 'current' in host;
  root.classList.add('note-library');
  const heading = element('h2', 'heading', 'Previous notes');
  const search = element('label', 'search');
  const filter = element('input', 'filter');
  filter.type = 'search';
  filter.placeholder = 'Search notes';
  filter.setAttribute('aria-label', filter.placeholder);
  search.append(icon('search'), filter);
  const tools = element('div', 'actions');
  const newFolder = button('New folder', 'folder', () => editFolder(newFolder));
  newFolder.disabled = true;
  const newNote = button('New note', 'add', () => open());
  newNote.disabled = true;
  tools.append(newNote, newFolder);
  const form = element('form', 'folder-form');
  const error = element('div', 'error');
  error.role = 'alert';
  const list = element('div', 'entries');
  list.role = 'list';
  list.setAttribute('aria-label', previous ? 'Previous notes' : 'Notes');
  const menu = element('div', 'kit-menu note-actions');
  menu.popover = 'auto';
  const actions = element('div', 'kit-menu__body');
  let untrack: (() => void) | undefined;
  menu.onbeforetoggle = event => {
    if (event.newState === 'closed') {
      untrack?.();
      untrack = undefined;
    }
  };
  form.hidden = true;
  root.replaceChildren(...(previous ? [heading] : [search, tools, form]), error, list, menu);
  root.hidden = previous;

  let binding: DeskBinding;
  let library: Library = {notes: [], folders: []};
  let stopWatching: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false, opening = false, saving = false, deferred = false;
  let generation = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searching: AbortController | undefined;
  let matches: Summary[] | undefined;
  const unfolded = new Set<string>();
  const searchOpen = new Set<string>();

  function fail(reason: unknown) {
    if (stopped) return;
    root.hidden = false;
    error.textContent = reason instanceof Error ? reason.message : 'Could not load notes.';
  }

  async function open(note?: Summary) {
    if (opening) return;
    opening = true;
    error.replaceChildren();
    try {
      await openNote(chrome, binding.spaceId, 'windowId' in host ? host.windowId : undefined, note?.id);
      if ('close' in host) host.close();
    } catch {
      fail(new Error('Could not open this note. Try again.'));
    } finally {
      opening = false;
    }
  }

  async function save(work: () => Promise<void>, revealNote?: string) {
    if (saving) return;
    saving = true;
    error.replaceChildren();
    try {
      await work();
      setForm(false);
      await refresh(revealNote);
      if (!root.contains(document.activeElement) || form.contains(document.activeElement)) filter.focus();
    } catch (reason) {
      fail(reason);
    } finally {
      saving = false;
    }
  }

  function apply(change: FolderChange) {
    return save(async () => {
      await updateFolders(binding.scope, change);
      if (change.kind === 'create') filter.value = '';
    }, 'note' in change ? change.note : undefined);
  }

  /** The form opens and closes above the list, whose rows glide out of its way. */
  const setForm = (isOpen: boolean) => moveRows(list, () => { form.hidden = !isOpen; });

  function showForm(trigger: HTMLButtonElement, field: HTMLElement, label: string, submit: () => Promise<void>) {
    error.replaceChildren();
    const cancel = () => {
      setForm(false);
      error.replaceChildren();
      (trigger.isConnected ? trigger : newFolder).focus();
    };
    const deleting = !(field instanceof HTMLInputElement);
    const accept = button(label, deleting ? 'trash' : 'check', undefined, !deleting);
    accept.type = 'submit';
    const dismiss = button('Cancel', 'close', cancel, true);
    form.replaceChildren(field, accept, dismiss);
    setForm(true);
    form.onsubmit = event => { event.preventDefault(); void submit().catch(fail); };
    form.onkeydown = event => {
      event.stopPropagation();
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      cancel();
    };
    if (field instanceof HTMLInputElement) { field.focus(); field.select(); }
    else dismiss.focus();
  }

  function editName(trigger: HTMLButtonElement, name: string, label: string, placeholder: string, submit: (name: string) => Promise<void>) {
    const input = element('input', 'name');
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    input.value = name;
    showForm(trigger, input, label, () => submit(input.value));
  }

  function editFolder(trigger: HTMLButtonElement, folder?: Folder, note?: string) {
    editName(trigger, folder?.name ?? '', folder ? 'Rename folder' : 'Create folder', 'Folder name',
      name => apply(folder ? {kind: 'rename', id: folder.id, name} : {kind: 'create', name, note}));
  }

  let nativeMenu = false;
  function options(label: string, heading: string, items: (trigger: HTMLButtonElement) => MenuEntry[]) {
    const trigger = button(label, 'more', undefined, true);
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.popoverTargetElement = menu;
    trigger.onclick = event => {
      event.preventDefault();
      if (menu.matches(':popover-open')) return menu.hidePopover();
      if (nativeMenu) return;
      const entries = items(trigger);
      if ('windowId' in host) void nativeActions(trigger, entries).catch(fail);
      else showActions(trigger, heading, entries);
    };
    return trigger;
  }

  async function nativeActions(trigger: HTMLButtonElement, entries: MenuEntry[]) {
    const rect = trigger.getBoundingClientRect();
    const move = entries.findIndex(item => 'children' in item);
    const targets = entries.flatMap(item => 'children' in item ? item.children : []);
    nativeMenu = true;
    pauseHover(menu, trigger);
    trigger.ariaExpanded = 'true';
    try {
      const result = await chrome.auxBrowserPreferences.commitCommand({
        kind: 'desk', operation: 'noteMenu', labels: entries.map(item => item.label),
        move: move + 1, targets: targets.map(item => item.label),
        x: (rect.left + rect.width / 2) / innerWidth, y: (rect.top + rect.height / 2) / innerHeight,
      });
      if (stopped) return;
      if (typeof result.command !== 'number') throw new Error('Could not open note actions.');
      const selected = [...entries, ...targets][result.command - 1];
      if (selected && 'run' in selected) await selected.run();
    } finally {
      nativeMenu = false;
      trigger.ariaExpanded = 'false';
      if (deferred) render();
    }
  }

  // The full editor has room for its own anchored menu inside History.
  function showActions(trigger: HTMLButtonElement, heading: string, entries: MenuEntry[]) {
    const close = button(heading, 'more', () => menu.hidePopover());
    close.className = 'kit-menu__toggle';
    close.setAttribute('aria-label', 'Close ' + trigger.ariaLabel);
    const mark = element('span', 'mark');
    mark.append(close.firstElementChild!);
    close.prepend(mark);
    function populate(items: MenuEntry[], parent?: MenuEntry[]) {
      actions.replaceChildren();
      if (parent) actions.append(button('Back', 'back', () => {
        populate(parent);
        arrive(actions, -1);
        actions.querySelector('button')?.focus();
      }));
      for (const entry of items) {
        const control = button(entry.label, entry.icon, () => {
          if ('children' in entry) {
            populate(entry.children, items);
            arrive(actions, 1);
            actions.querySelector('button')?.focus();
          } else {
            menu.hidePopover();
            void Promise.resolve(entry.run()).catch(fail);
          }
        });
        if ('children' in entry) control.append(icon('forward'));
        control.title = entry.label;
        actions.append(control);
      }
    }
    populate(entries);
    menu.replaceChildren(close, actions);
    actions.querySelector('button')!.autofocus = true;
    menu.showPopover({source: trigger});
    untrack = trackMenu(menu, trigger, 222, 320, 'around');
  }

  function noteRow(note: Summary, folder?: Folder) {
    const row = element('div', 'entry');
    row.role = 'listitem';
    row.dataset.key = note.id;
    const title = note.title || note.excerpt || 'Untitled note';
    const action = button(title, 'note', () => open(note));
    action.title = note.title && note.excerpt ? title + '\n' + note.excerpt : title;
    action.dataset.id = note.id;
    const text = element('span', 'copy');
    text.append(action.lastElementChild!);
    if (note.title && note.excerpt) text.append(element('span', 'excerpt', note.excerpt));
    action.append(text);
    if (note.updated) {
      const stamp = new Date(note.updated);
      const when = stamp.toDateString() === new Date().toDateString() ? time : date;
      const edited = element('time', 'edited', when.format(stamp));
      edited.dateTime = stamp.toISOString();
      edited.title = stamp.toLocaleString();
      action.append(edited);
    }
    row.append(action);
    if (!previous) row.append(options(title + ' options', 'Note actions', trigger => {
      const targets: Action[] = [];
      if (folder) targets.push({label: 'No folder', icon: 'note', run: () => apply({kind: 'move', note: note.id})});
      for (const target of library.folders) {
        if (target.id !== folder?.id) targets.push({label: target.name, icon: 'folder',
          run: () => apply({kind: 'move', note: note.id, id: target.id})});
      }
      targets.push({label: 'New folder', icon: 'add', run: () => editFolder(trigger, undefined, note.id)});
      return [
        {label: 'Rename note', icon: 'rename', run: () =>
          editName(trigger, note.title, 'Rename note', 'Note title', name =>
            save(async () => { await changeNote(binding.scope, note.id, {title: name}); }))},
        {label: 'Duplicate note', icon: 'duplicate', run: () => save(async () => {
          await changeNote(binding.scope, note.id, 'duplicate');
          if (folder) unfolded.add(folder.id);
          filter.value = '';
        })},
        {label: 'Move to', icon: 'folder', children: targets},
        {label: 'Export note', icon: 'download', run: async () => {
          const {exportNote} = await import('./export.ts');
          exportNote(await loadNote(noteKey(binding.scope, note.id)));
        }},
        {label: 'Delete note…', icon: 'trash', run: () => {
          const prompt = element('span', 'confirm-title', 'Delete “' + title + '”?');
          prompt.title = prompt.textContent;
          showForm(trigger, prompt, 'Delete', () => save(() => deleteNote(binding.scope, note.id)));
        }},
      ];
    }));
    return row;
  }

  function render() {
    if (stopped) return;
    deferred = nativeMenu || menu.matches(':popover-open');
    if (deferred) return;
    const focused = list.contains(document.activeElement) ? document.activeElement?.closest('button') : undefined;
    const active = focused?.dataset.id ?? focused?.previousElementSibling?.getAttribute('data-id');
    moveRows(list, draw);
    if (active) {
      const selector = '[data-id="' + active + '"]' + (focused?.classList.contains('icon') ? ' + .icon' : '');
      list.querySelector<HTMLButtonElement>(selector)?.focus({preventScroll: true});
    }
  }

  function draw() {
    list.replaceChildren();
    if (previous) {
      root.hidden = !library.notes.length;
      const recent = library.notes.toSorted((a, b) => b.updated - a.updated);
      for (const note of recent.slice(0, 3)) list.append(noteRow(note));
    } else {
      const {groups, loose} = groupNotes({notes: matches ?? library.notes, folders: library.folders}, filter.value);
      for (const {folder, notes} of groups) {
        const row = element('div', 'entry folder');
        row.role = 'listitem';
        row.dataset.key = folder.id;
        const openFolders = filter.value.trim() ? searchOpen : unfolded;
        const visible = openFolders.has(folder.id);
        const toggle = button(folder.name, 'folder', () => {
          if (visible) openFolders.delete(folder.id);
          else openFolders.add(folder.id);
          render();
          list.querySelector('[data-id="' + folder.id + '"] > svg:last-child')?.animate({rotate: [visible ? '90deg' : '-90deg', '0deg']},
            {duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160, easing: 'ease-out'});
        });
        toggle.dataset.id = folder.id;
        toggle.title = folder.name;
        toggle.ariaExpanded = String(visible);
        toggle.append(element('span', 'count', String(notes.length)), icon('forward'));
        row.append(toggle, options(folder.name + ' options', folder.name, trigger => [
          {label: 'Rename folder', icon: 'rename', run: () => editFolder(trigger, folder)},
          {label: 'Remove folder', icon: 'park', run: () => apply({kind: 'remove', id: folder.id})},
        ]));
        list.append(row);
        if (visible) {
          const contents = element('div', 'contents');
          contents.append(...notes.map(note => noteRow(note, folder)));
          if (!notes.length) contents.append(element('div', 'caption', 'No notes in this folder'));
          list.append(contents);
        }
      }
      if (groups.length && loose.length) {
        const caption = element('div', 'caption', 'Unfiled');
        caption.dataset.key = 'unfiled';
        list.append(caption);
      }
      list.append(...loose.map(note => noteRow(note)));
      if (!list.childElementCount) {
        const message = filter.value.trim() ? 'No matching notes' : 'No notes yet';
        list.append(element('div', 'empty', searching ? 'Searching…' : message));
      }
    }
  }

  async function refresh(revealNote?: string) {
    const ticket = ++generation;
    try {
      const next = await loadLibrary(binding.scope);
      if (stopped || ticket !== generation) return;
      if (previous) next.notes = next.notes.filter(note => note.id !== host.current);
      if (revealNote) {
        const destination = next.folders.find(folder => folder.notes.includes(revealNote));
        if (destination) unfolded.add(destination.id);
      }
      library = next;
      newFolder.disabled = false;
      searchLibrary();
    } catch (reason) {
      fail(reason);
      error.append(button('Try again', 'forward', () => { error.replaceChildren(); void refresh(); }));
    }
  }

  function stop() {
    stopped = true;
    untrack?.();
    clearTimeout(timer);
    clearTimeout(searchTimer);
    searching?.abort();
    stopWatching?.();
    window.removeEventListener('keydown', navigate);
    chrome.auxAccount.onProfileContextChanged?.removeListener(profileChanged);
  }

  function profileChanged() {
    stop();
    if (previous) root.hidden = true;
    else window.location.reload();
  }

  async function start() {
    binding = 'binding' in host ? host.binding : await deskBinding({windowId: host.windowId});
    if (stopped) return;
    newNote.disabled = false;
    stopWatching = watchLibrary(binding.scope, () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 140);
    });
    await refresh();
  }

  function searchLibrary() {
    clearTimeout(searchTimer);
    searching?.abort();
    searching = undefined;
    matches = undefined;
    if (filter.value.trim()) {
      for (const folder of library.folders) searchOpen.add(folder.id);
      if (library.notes.some(note => note.truncated)) {
        searching = new AbortController();
        const {signal} = searching;
        searchTimer = setTimeout(async () => {
          try {
            const found = await matchingExcerpts(library.notes, filter.value, id => loadNote(noteKey(binding.scope, id)), signal);
            if (!signal.aborted) matches = found;
          } catch (reason) {
            if (!signal.aborted) fail(reason);
          } finally {
            if (!signal.aborted) { searching = undefined; render(); }
          }
        }, 160);
      }
    }
    render();
  }

  function navigate(event: KeyboardEvent) {
    if (nativeMenu || event.isComposing || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      if (menu.matches(':popover-open')) return;
      event.preventDefault();
      if (filter.value) { filter.value = ''; searchLibrary(); filter.focus(); }
      else if ('close' in host) host.close();
      else window.close();
      return;
    }
    if (event.key === 'Enter' && event.target === filter && filter.value.trim()) {
      list.querySelector<HTMLButtonElement>('[data-key]:not(.folder) .action')?.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = menu.matches(':popover-open') ? [...actions.querySelectorAll('button')] :
      [filter, ...list.querySelectorAll<HTMLButtonElement>('[data-key] button.action')];
    const index = rows.findIndex(item => item === document.activeElement);
    event.preventDefault();
    rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
  }

  chrome.auxAccount.onProfileContextChanged?.addListener(profileChanged);
  filter.oninput = searchLibrary;
  menu.ontoggle = event => { if (event.newState === 'closed' && deferred) render(); };
  if (!previous) window.addEventListener('keydown', navigate);
  void start().catch(reason => {
    fail(reason);
    error.append(button('Try again', 'forward', () => window.location.reload()));
  });
  return stop;
}
