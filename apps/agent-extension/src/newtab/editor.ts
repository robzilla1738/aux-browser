import {chatStorageKey} from '../platform/document-space.ts';
import {directAddress, queryText} from './omnibox/address.ts';
import {ENTER_WAIT_MS, enterPress, tabPress, type Mode} from './omnibox/keys.ts';
import type {Match} from './omnibox/match.ts';
import {t} from '../strings/t.ts';

export const MODE_KEY = 'aux.new-tab.omnibox-mode.v2';
const DRAFT_PREFIX = 'aux.chat-draft.v3:';
/** The older, text-only draft: read when the first is absent, removed on the next write. */
const OLD_DRAFT_PREFIX = 'aux.chat-draft-text.v1:';
const SHARED_SCOPE = 'new-tab';
const DRAFT_HOLD_MS = 250;
export const READY_EVENT = 'aux-omnibox-input-ready';

type OneOffOmnibox = {
  createSession(): Promise<{sessionId: string} | string>;
  queryAutocomplete(id: string, text: string, options: object): Promise<unknown>;
  openPopupSelection(id: string, request: object): Promise<unknown>;
  destroySession?(id: string): Promise<unknown>;
  onAutocompleteResultChanged: {addListener(listener: (id: string, answer: {input: string; matches: Match[]}) => void): void; removeListener(listener: (id: string, answer: {input: string; matches: Match[]}) => void): void};
};

type Store = {getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void};

export type EditorDeps = {
  document: Document;
  storage: Store;
  /** The tab's own storage: a draft is always kept here, and in `storage` too when the page has its own scope. */
  sessionStorage: Store;
  /** The `q` parameter of the address. */
  startingText: string | undefined;
  /** Wait for native Space ownership before restoring or writing a draft. */
  waitForSpace?: boolean;
  /** The page's draft id from the browser, when it gives one. */
  draftPageId(): Promise<string | undefined>;
  omnibox: OneOffOmnibox | undefined;
  navigate(url: string): void;
  later(run: () => void, ms: number): unknown;
  nextFrame(run: () => void): void;
  isIncognito: boolean;
};

/** The composer's editor, once it has taken over Aux mode's field (attachRich). The plain field keeps the same text
 * meanwhile, in its written form, so everything that reads the field (drafts, Search mode, the hint) still does. */
export type RichAdapter = {
  setText(text: string): void;
  setCaret(offset: number): void;
  caret(): number;
  focus(): void;
};

export type EditorHandle = ReturnType<typeof createEditor>;

export function createEditor(deps: EditorDeps) {
  const {document, storage} = deps;
  const root = document.documentElement;
  const field = document.getElementById('nt-field')!;
  const hint = document.getElementById('nt-hint')!;
  const listeners = new Set<(what: 'text' | 'mode') => void>();
  let earlySearch: AbortController | undefined;
  const cancelEarlySearch = () => earlySearch?.abort();
  const tell = (what: 'text' | 'mode') => {
    cancelEarlySearch();
    listeners.forEach(listener => listener(what));
  };
  let isComposing = false;
  let isArmed = false;
  let draftScope = SHARED_SCOPE;
  let spaceReady = !deps.waitForSpace;
  /** What the page script installs once it is ready. */
  const handlers: {key?: (event: KeyboardEvent) => boolean; submitAsk?: (text: string) => void; files?: (files: File[]) => void; /** The mentions the draft keeps with its text. */ attachments?: () => readonly unknown[]; restoreAttachments?: (attachments: readonly unknown[]) => void} = {};
  const pending: {ask: string | undefined; files: File[]; draftAttachments: readonly unknown[]} = {ask: undefined, files: [], draftAttachments: []};
  let rich: RichAdapter | undefined;

  const text = () => (field.textContent === '\n' ? '' : (field.textContent ?? ''));
  const mode = (): Mode => (root.dataset.newTabMode === 'ask' ? 'ask' : 'search');
  const isFocused = () => document.activeElement === field || Boolean(rich && mode() === 'ask' && field.nextElementSibling?.contains(document.activeElement));

  function caretToEnd() {
    const selection = document.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(field);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function setText(next: string) {
    field.textContent = next;
    caretToEnd();
    if (rich && mode() === 'ask') rich.setText(next);
  }

  /** Where the caret is in the plain field, in characters. */
  function fieldCaret(): number {
    const selection = document.getSelection();
    if (!selection?.rangeCount || !field.contains(selection.focusNode)) return text().length;
    const before = document.createRange();
    before.selectNodeContents(field);
    before.setEnd(selection.focusNode!, selection.focusOffset);
    return before.toString().length;
  }

  function setFieldCaret(offset: number) {
    const selection = document.getSelection();
    const node = field.firstChild;
    if (!selection || !node) return;
    const range = document.createRange();
    range.setStart(node, Math.min(offset, node.textContent?.length ?? 0));
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** The composer's editor takes Aux mode's field, with its text and caret, once no composition is going on (an
   * input method's own text is in the plain field until it ends). */
  function attachRich(adapter: RichAdapter): () => void {
    let isDetached = false;
    const take = () => {
      if (isDetached) return;
      const hadFocus = document.activeElement === field;
      const caret = fieldCaret();
      rich = adapter;
      root.dataset.newTabRich = '';
      if (mode() !== 'ask') return;
      adapter.setText(text());
      adapter.setCaret(caret);
      if (hadFocus || document.activeElement === document.body) adapter.focus();
    };
    if (isComposing) field.addEventListener('compositionend', () => queueMicrotask(take), {once: true});
    else take();
    return () => {
      isDetached = true;
      if (rich !== adapter) return;
      rich = undefined;
      delete root.dataset.newTabRich;
    };
  }

  /** Text the composer's editor changed: the plain field holds it too, and the draft and the toolbar hear of it. */
  function fromRich(next: string) {
    field.textContent = next;
    if (!next && field.firstChild) field.replaceChildren();
    saveDraft();
    tell('text');
  }

  function isCaretAtEnd(): boolean {
    const selection = document.getSelection();
    if (!selection?.isCollapsed || !selection.focusNode || !field.contains(selection.focusNode)) return false;
    const after = document.createRange();
    after.selectNodeContents(field);
    after.setStart(selection.focusNode, selection.focusOffset);
    return after.toString() === '';
  }

  function arm(next: boolean) {
    isArmed = next;
    hint.toggleAttribute('data-armed', next);
    hint.lastElementChild!.textContent = next ? t('again to switch') : t('to switch');
  }

  /** Where a scope's draft is kept: the tab's storage always, and the profile's too for a page's own scope. */
  const storesOf = (scope: string) => (scope === SHARED_SCOPE ? [deps.sessionStorage] : [deps.sessionStorage, storage]);
  function readStoredDraft(scope: string): {plainText: string; attachments: readonly unknown[]} | undefined {
    for (const store of storesOf(scope)) {
      const kept = store.getItem(chatStorageKey(`${DRAFT_PREFIX}${scope}`));
      if (kept === null) continue;
      try {
        const {plainText, attachments} = JSON.parse(kept) as {plainText?: string; attachments?: unknown};
        return plainText === undefined ? undefined : {plainText, attachments: Array.isArray(attachments) ? attachments : []};
      } catch {
        // A record that cannot be read is no draft.
        return undefined;
      }
    }
    const old = storesOf(scope).map(store => store.getItem(chatStorageKey(`${OLD_DRAFT_PREFIX}${scope}`))).find(kept => kept !== null);
    return old === null || old === undefined ? undefined : {plainText: old, attachments: []};
  }
  /** The draft in the chat composer's format (draft-store.ts): the text, and the mentions that make its pills. */
  function writeDraft(scope: string, plainText: string, attachments: readonly unknown[] = []) {
    for (const store of storesOf(scope)) {
      store.removeItem(chatStorageKey(`${OLD_DRAFT_PREFIX}${scope}`));
      if (plainText) store.setItem(chatStorageKey(`${DRAFT_PREFIX}${scope}`), JSON.stringify({version: 2, plainText, ...(attachments.length ? {attachments} : {})}));
      else store.removeItem(chatStorageKey(`${DRAFT_PREFIX}${scope}`));
    }
  }
  let isWriteHeld = false;
  let afterSend: {text: string; attachments: readonly unknown[]} | undefined;
  /** Writes the draft now: when the hold ends, and when the page is hidden. */
  function flushDraft() {
    if (!spaceReady || (!isWriteHeld && !afterSend)) return;
    isWriteHeld = false;
    writeDraft(draftScope, afterSend?.text ?? text(), afterSend?.attachments ?? handlers.attachments?.() ?? []);
  }
  function saveDraft() {
    if (deps.isIncognito || mode() !== 'ask' || isWriteHeld) return;
    isWriteHeld = true;
    deps.later(flushDraft, DRAFT_HOLD_MS);
  }
  const restoreDraft = () => {
    const draft = !spaceReady || deps.isIncognito ? undefined : readStoredDraft(draftScope);
    if (draft?.plainText && !text()) {
      setText(draft.plainText);
      if (handlers.restoreAttachments) handlers.restoreAttachments(draft.attachments);
      else pending.draftAttachments = draft.attachments;
    }
  };

  /** Save local switches, including the attachment menu. Leave focus on
   * its trigger so the menu receives arrows, shortcuts and Escape. */
  function setMode(next: Mode, how: 'chosen' | 'followed' | 'menu' = 'chosen') {
    const previous = mode();
    if (previous === next) return;
    const focusField = how === 'chosen' || (how === 'followed' && isFocused());
    const caret = rich ? (previous === 'search' ? fieldCaret() : rich.caret()) : 0;
    root.dataset.newTabMode = next;
    if (how !== 'followed') storage.setItem(MODE_KEY, next);
    arm(false);
    // A draft waits in Search mode and comes back on the first switch to Aux while the field is still empty.
    if (next === 'ask') restoreDraft();
    // The text and caret go with the mode, to whichever of the two fields it shows.
    if (rich && next === 'ask') {
      rich.setText(text());
      rich.setCaret(caret);
      if (focusField) rich.focus();
    } else {
      if (focusField) field.focus();
      if (rich && previous === 'ask') setFieldCaret(caret);
    }
    tell('mode');
  }

  /** A submission made before the results UI mounts uses the same destination rules. */
  function searchAlone() {
    cancelEarlySearch();
    const typed = text();
    const {omnibox} = deps;
    const query = queryText(typed);
    const initial = enterPress({text: typed, rows: [], answeredFor: undefined, keyboardRow: undefined,
      selectedTopSite: undefined, isCompletionRemoved: false, canWaitForAddress: !!omnibox});
    if (initial.kind === 'navigate') return deps.navigate(initial.url);
    if (!omnibox || initial.kind !== 'wait') return;

    const request = (earlySearch = new AbortController());
    void (async () => {
      const made = await omnibox.createSession();
      const id = typeof made === 'string' ? made : made.sessionId;
      const destroy = () => void omnibox.destroySession?.(id).catch(() => {});
      if (request.signal.aborted) return destroy();
      const stop = () => {
        omnibox.onAutocompleteResultChanged.removeListener(answered);
        request.signal.removeEventListener('abort', cancel);
      };
      const cancel = () => { stop(); destroy(); };
      const answered = (session: string, answer: {input: string; matches: Match[]}) => {
        if (session !== id || answer.input !== query) return;
        const result = enterPress({text: typed, rows: answer.matches, answeredFor: query, keyboardRow: undefined,
          selectedTopSite: undefined, isCompletionRemoved: false});
        if (result.kind === 'nothing') return;
        stop();
        request.abort();
        if (result.kind === 'open') {
          void omnibox.openPopupSelection(id, {disposition: 'currentTab', selection: {line: result.line, actionIndex: 0, state: 'normal'}})
            .catch(() => {}).finally(destroy);
        } else {
          destroy();
          if (result.kind === 'navigate') deps.navigate(result.url);
        }
      };
      omnibox.onAutocompleteResultChanged.addListener(answered);
      request.signal.addEventListener('abort', cancel, {once: true});
      await omnibox.queryAutocomplete(id, query, {preventInlineAutocomplete: false});
    })().catch(() => request.abort());
    deps.later(() => {
      if (request.signal.aborted) return;
      request.abort();
      const address = directAddress(typed);
      if (address) deps.navigate(address);
    }, ENTER_WAIT_MS);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (isComposing || event.isComposing) return;
    if (event.key === 'Escape') cancelEarlySearch();
    // In Search mode the page script, once it is here, handles every key.
    if (mode() === 'search' && handlers.key) {
      if (event.key === 'Enter') cancelEarlySearch();
      if (handlers.key(event)) event.preventDefault();
      return;
    }
    const hasCommand = event.metaKey || event.ctrlKey || event.altKey;
    if (event.key === 'Tab' && !hasCommand) {
      event.preventDefault();
      if (event.repeat) return;
      const result = tabPress({mode: mode(), hasText: text() !== '', hasScope: false, hasCompletion: false, isArmed});
      if (result.arms) arm(true);
      if (result.switchTo) setMode(result.switchTo);
      return;
    }
    if (isArmed) arm(false);
    if (event.key !== 'Enter' || hasCommand || event.shiftKey) return;
    event.preventDefault();
    if (mode() === 'search') return searchAlone();
    const message = text().trim();
    if (!message) return;
    // Before the composer has loaded, the message is kept and sent once, when it is ready.
    if (handlers.submitAsk) handlers.submitAsk(message);
    else pending.ask = message;
  }

  field.addEventListener('keydown', onKeyDown);
  field.addEventListener('blur', cancelEarlySearch);
  field.addEventListener('paste', event => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (mode() !== 'ask' || !files.length) return;
    event.preventDefault();
    if (handlers.files) handlers.files(files);
    else pending.files.push(...files);
  });
  field.addEventListener('compositionstart', () => { isComposing = true; cancelEarlySearch(); });
  field.addEventListener('compositionend', () => {
    isComposing = false;
    tell('text');
  });
  field.addEventListener('input', () => {
    // An emptied field keeps no stray line break, so its placeholder shows.
    if (!text() && field.firstChild) field.replaceChildren();
    saveDraft();
    tell('text');
  });
  // The static switch changes mode without taking focus from the field.
  const switcher = document.getElementById('nt-switch')!;
  switcher.addEventListener('pointerdown', event => event.preventDefault());
  switcher.addEventListener('click', event => {
    const chosen = (event.target as Element).closest<HTMLElement>('[data-mode]')?.dataset.mode;
    if (chosen === 'search' || chosen === 'ask') setMode(chosen);
  });
  document.defaultView?.addEventListener('pagehide', () => { cancelEarlySearch(); flushDraft(); });
  // The mode saved anywhere else (another New Tab, Settings › General, the agent's settings tool) applies here at once.
  document.defaultView?.addEventListener('storage', event => {
    if (event.key === MODE_KEY && (event.newValue === 'search' || event.newValue === 'ask')) setMode(event.newValue, 'followed');
  });

  document.title = t('New Tab');
  field.dataset.placeholderSearch = t('Search or type a URL');
  switcher.setAttribute('aria-label', t('New tab mode'));
  switcher.querySelector('[data-mode="search"]')!.textContent = t('Search');
  hint.lastElementChild!.textContent = t('to switch');
  field.dataset.placeholderAsk = t('Ask anything…');
  // What was typed into the static field stays; else the address's text; else, in Aux mode, the draft.
  if (!text() && deps.startingText) setText(deps.startingText);
  else if (!text() && mode() === 'ask') restoreDraft();
  else if (text()) caretToEnd();
  field.focus();
  // The field takes the focus once the document has it, as today's New Tab does: a focus asked for before the
  // window gives the page its focus is lost. Only when nothing else on the page holds it.
  const refocus = () => {
    if (document.activeElement === document.body || document.activeElement === null) field.focus();
  };
  document.defaultView?.addEventListener('focus', refocus, {once: true});
  document.defaultView?.addEventListener(READY_EVENT, refocus, {once: true});
  void deps.draftPageId().then(pageId => {
    spaceReady = true;
    flushDraft();
    if (!pageId) {
      if (mode() === 'ask' && !text()) restoreDraft();
      return;
    }
    draftScope = `newtab-page:${pageId}`;
    // A draft found under the shared scope is moved to the page's scope, once.
    const shared = readStoredDraft(SHARED_SCOPE);
    if (shared !== undefined) {
      writeDraft(draftScope, shared.plainText, shared.attachments);
      writeDraft(SHARED_SCOPE, '');
    }
    if (mode() === 'ask' && !text()) restoreDraft();
  }, () => {});

  // Two frames later the card's held shadow is let go, and the page script is told the field is ready.
  deps.nextFrame(() =>
    deps.nextFrame(() => {
      document.getElementById('nt-card')?.removeAttribute('data-initializing');
      document.defaultView?.dispatchEvent(new (document.defaultView as Window & typeof globalThis).Event(READY_EVENT));
    }),
  );

  return {
    field,
    text,
    setText(next: string) {
      setText(next);
      saveDraft();
    },
    /** Keep the sent composer drawn until capture, while the saved draft keeps only the unsent edits. */
    saveAfterSend(text: string, attachments: readonly unknown[]) {
      if (!deps.isIncognito) afterSend = {text, attachments};
    },
    /** Offsets in the plaintext field before focus moves to the recording controls. */
    selectedTextRange() {
      const selection = document.getSelection();
      if (rich && mode() === 'ask') return {start: rich.caret(), end: rich.caret()};
      const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
      if (!range || !field.contains(range.commonAncestorContainer)) return {start: text().length, end: text().length};
      const before = range.cloneRange();
      before.selectNodeContents(field);
      before.setEnd(range.startContainer, range.startOffset);
      const start = before.toString().length;
      return {start, end: start + range.toString().length};
    },
    /** Text the person puts in through the page (a chip, dictation): an edit, as typing is. */
    write(next: string) {
      setText(next);
      saveDraft();
      tell('text');
    },
    mode,
    setMode,
    isComposing: () => isComposing,
    isCaretAtEnd,
    isFocused,
    selectAll() {
      const range = document.createRange();
      range.selectNodeContents(field);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
    },
    blur: () => field.blur(),
    /** The hint follows the page script's own Tab handling in Search mode. */
    arm,
    subscribe(listener: (what: 'text' | 'mode') => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    handlers,
    pending,
    attachRich,
    fromRich,
    /** Focus goes to the field the mode shows. */
    focusField: () => (rich && mode() === 'ask' ? rich.focus() : field.focus()),
    /** The mentions changed: the draft keeps them. */
    attachmentsChanged: saveDraft,
    richKey(event: KeyboardEvent): boolean {
      onKeyDown(event);
      return event.defaultPrevented;
    },
  };
}
