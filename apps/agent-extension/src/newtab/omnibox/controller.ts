import {slice, type Slice} from '../../platform/slice.ts';
import {directAddress, isInternal, opensDirectly, queryText} from './address.ts';
import {canComplete, inlineCompletion, rowText, staysPrevented} from './completion.ts';
import {ENTER_WAIT_MS, enterPress, tabPress, type EnterResult, type Mode} from './keys.ts';
import {OPTIMISTIC, rowKey, switchAction, TOP_SITE, topSiteRows, type Match, type TopSite} from './match.ts';
import {afterDelete, decide, sharing, stepped, withOptimistic, type Answer} from './results.ts';
import {scopeNamed, scopeOf, typedScope, type ScopeId} from './scopes.ts';
import {createSessions, type SessionApi} from './session.ts';
import {t} from '../../strings/t.ts';

export type OmniboxApi = SessionApi & {
  onFocusChanged(id: string, isFocused: boolean): Promise<unknown>;
  queryAutocomplete(id: string, text: string, options: {preventInlineAutocomplete: boolean}): Promise<unknown>;
  setPopupSelection(id: string, selection: Selection): Promise<unknown>;
  openPopupSelection(id: string, request: {disposition: 'currentTab'; selection: Selection}): Promise<unknown>;
  openAutocompleteMatch(id: string, request: {line: number; url: string; mouseButton: 0; areMatchesShowing: true}): Promise<unknown>;
  deleteAutocompleteMatch(id: string, request: {line: number; url: string}): Promise<unknown>;
  executeAction(id: string, request: {line: number; url: string; actionIndex: number; mouseButton: 0}): Promise<unknown>;
  activateKeyword(id: string, request: {line: number; url: string}): Promise<unknown>;
};
type Selection = {line: number; actionIndex: 0; state: 'normal'};

export type Editor = {
  text(): string;
  /** Replaces the text and puts the caret at its end. */
  setText(text: string): void;
  isFocused(): boolean;
  isComposing(): boolean;
  isCaretAtEnd(): boolean;
  selectAll(): void;
  blur(): void;
};

export type OmniboxDeps = {
  /** chrome.auxOmnibox; without it the field still navigates a direct address and lists nothing. */
  api: OmniboxApi | undefined;
  editor: Editor;
  /** Runs later; the returned function cancels. */
  later(run: () => void, ms: number): () => void;
  nextFrame(run: () => void): void;
  navigate(url: string): void;
  topSites(): Promise<TopSite[]>;
  /** chrome.history.deleteUrl, where history can be edited. */
  deleteVisit: ((url: string) => Promise<unknown>) | undefined;
  toast(text: string): void;
  setMode(mode: Mode): void;
  /** The extension's own origin: a row for one of its pages is opened as a page. */
  ownOrigin: string;
};

export type Scope = {keyword: string; name: string; id: ScopeId | undefined};
export type OmniboxState = {
  rows: readonly Match[];
  selected: number | undefined;
  /** The text of a row chosen from the keyboard, shown in the field over what was typed. */
  shownText: string | undefined;
  /** The whole text the field would hold with the inline completion accepted. */
  completion: string | undefined;
  scope: Scope | undefined;
  isBusy: boolean;
  isTabArmed: boolean;
};

export type KeyPress = {key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean; repeat: boolean};

const EMPTY: OmniboxState = {rows: [], selected: undefined, shownText: undefined, completion: undefined, scope: undefined, isBusy: false, isTabArmed: false};
const HOVER_TELL_MS = 100;
const BUSY_MS = 1_500;

export function createOmnibox(deps: OmniboxDeps) {
  const {api, editor} = deps;
  const state = slice<OmniboxState>(EMPTY);
  const change = (next: Partial<OmniboxState>) => state.set({...state.get(), ...next});

  let lastText = editor.text();
  let lastAnswer: Answer | undefined;
  let browserText: string | undefined;
  let isByKeyboard = false;
  let isPrevented = false;
  let isCompletionRemoved = false;
  let cancelHold = () => {};
  let cancelHover = () => {};
  let waiting: {text: string; cancel(): void} | undefined;
  const sessions = api ? createSessions(api, (run, ms) => void deps.later(run, ms), () => (queryText(editor.text()) ? ask() : undefined)) : undefined;

  /** A call on the session; one that fails because the session is gone makes another. */
  const onSession = (work: (id: string) => Promise<unknown>) => {
    const id = sessions?.id();
    if (id) void work(id).catch(() => sessions!.lost());
  };
  const field = () => ({text: editor.text(), hasScope: state.get().scope !== undefined});
  /** The line the browser knows a row by: its place in the browser's own answer. */
  const lineOf = (row: Match) => lastAnswer?.matches.findIndex(match => match.type === row.type && match.destinationUrl === row.destinationUrl) ?? -1;
  const onRow = (row: Match, work: (id: string, line: number) => Promise<unknown>) => {
    const line = lineOf(row);
    if (line >= 0) onSession(id => work(id, line));
  };
  const isOwnRow = (row: Match) => row.type === OPTIMISTIC || row.type === TOP_SITE;
  const firstResult = (rows = state.get().rows) => rows.find(row => row.type !== OPTIMISTIC);

  function completionNow({selected, scope, rows} = state.get()): string | undefined {
    const text = editor.text();
    if (!canComplete(text, {isFocused: editor.isFocused(), isComposing: editor.isComposing(), hasScope: scope !== undefined, selectedRow: selected, isPrevented})) return undefined;
    if (lastAnswer?.input !== queryText(text)) return undefined;
    const first = firstResult(rows);
    const browserDefault = lastAnswer?.matches[0];
    const browserFill = !first || (browserDefault && rowKey(first) === rowKey(browserDefault)) ? browserText : undefined;
    return inlineCompletion(text, browserFill, first);
  }

  // Accepting an inline address must keep its scheme when interpreting the visible text as a bare host would change it.
  function acceptedText(completion: string): string {
    const first = firstResult();
    const url = first?.isSearchType ? undefined : first?.destinationUrl;
    return url?.startsWith('http:') && !directAddress(completion)?.startsWith('http:') ? url : completion;
  }

  function show(rows: readonly Match[], selectedRow?: Match) {
    cancelHold();
    cancelHover();
    const selectedKey = selectedRow && rowKey(selectedRow);
    const index = selectedKey ? rows.findIndex(row => rowKey(row) === selectedKey) : -1;
    const selected = index < 0 ? undefined : index;
    isByKeyboard = selected !== undefined;
    const next = {
      ...state.get(),
      rows: sharing(state.get().rows, rows),
      selected,
      shownText: selected === undefined ? undefined : rowText(editor.text(), rows[selected]!),
    };
    state.set({...next, completion: completionNow(next)});
  }

  function ask() {
    const text = queryText(editor.text());
    onSession(id => api!.queryAutocomplete(id, text, {preventInlineAutocomplete: isPrevented}));
  }

  function clear() {
    cancelHold();
    cancelHover();
    waiting?.cancel();
    waiting = undefined;
    lastAnswer = undefined;
    browserText = undefined;
    change({rows: [], selected: undefined, shownText: undefined, completion: undefined});
    onSession(id => api!.stopAutocomplete(id, true));
  }

  async function listTopSites() {
    if (state.get().scope || queryText(editor.text())) return;
    const sites = await deps.topSites().catch(() => []);
    if (!queryText(editor.text()) && editor.isFocused()) show(topSiteRows(sites, deps.deleteVisit !== undefined));
  }

  function startScope(line: number, row: Match, query: string) {
    if (line < 0) return;
    editor.setText(query);
    lastText = query;
    cancelHold();
    onSession(id => api!.activateKeyword(id, {line, url: row.destinationUrl ?? ''}));
    change({rows: [], selected: undefined, shownText: undefined, completion: undefined});
    // What was typed after the keyword is the scope's query.
    if (queryText(query)) ask();
  }

  function endScope() {
    change({scope: undefined});
    clear();
    sessions?.restart();
  }

  /** The field changed: by typing, a paste, or a draft put in it. */
  function textChanged() {
    if (editor.isComposing()) return;
    isByKeyboard = false;
    const text = editor.text();
    isPrevented = staysPrevented(isPrevented, lastText, text);
    if (!isPrevented) isCompletionRemoved = false;
    lastText = text;
    waiting?.cancel();
    waiting = undefined;
    if (state.get().isTabArmed) change({isTabArmed: false});
    const typed = state.get().scope ? undefined : typedScope(text, state.get().rows);
    if (typed) return startScope(lineOf(state.get().rows[typed.line]!), state.get().rows[typed.line]!, typed.query);
    if (!queryText(text)) {
      clear();
      return void listTopSites();
    }
    // The typed text's own row at once; on the next frame when a list is already showing.
    const previousAnswer = lastAnswer;
    const guess = () => (editor.text() === text && lastAnswer === previousAnswer ? show(withOptimistic(state.get().rows.filter(row => row.type !== TOP_SITE), field())) : undefined);
    if (state.get().rows.length) deps.nextFrame(guess);
    else guess();
    ask();
  }

  function answered(id: string, answer: Answer) {
    if (id !== sessions?.id()) return;
    const decision = decide(state.get().rows, answer, field());
    if (decision.kind === 'drop') return;
    lastAnswer = answer;
    cancelHold();
    const showAnswer = (rows: Match[]) => {
      const {selected, rows: current} = state.get();
      show(rows, isByKeyboard && selected !== undefined ? current[selected] : undefined);
    };
    if (decision.kind === 'show') showAnswer(decision.rows);
    else if (decision.kind === 'hold') cancelHold = deps.later(() => showAnswer(decision.rows), decision.ms);
    else change({completion: completionNow()});
    // A keyword and its space typed before the browser listed the scope's row: the scope starts now.
    const typed = state.get().scope ? undefined : typedScope(editor.text(), state.get().rows);
    if (typed) return startScope(lineOf(state.get().rows[typed.line]!), state.get().rows[typed.line]!, typed.query);
    if (waiting?.text === answer.input) {
      const {cancel} = waiting;
      waiting = undefined;
      cancel();
      // The held rows are what Enter was waiting for.
      if (decision.kind === 'hold') showAnswer(decision.rows);
      enter();
    }
  }

  function opened(text: string | undefined) {
    if (text) editor.setText(text);
    editor.blur();
    cancelHold();
    change({rows: [], selected: undefined, shownText: undefined, completion: undefined, isBusy: true});
    deps.later(() => change({isBusy: false}), BUSY_MS);
  }

  function act(result: EnterResult) {
    if (result.kind === 'navigate') {
      opened(undefined);
      return deps.navigate(result.url);
    }
    if (result.kind === 'scope') return startScope(lineOf(result.match), result.match, '');
    if (result.kind === 'open') {
      return onRow(result.match, (id, line) => {
        opened(result.match.fillIntoEdit);
        return api!.openPopupSelection(id, {disposition: 'currentTab', selection: {line, actionIndex: 0, state: 'normal'}});
      });
    }
    if (result.kind !== 'wait' || !api) return;
    // The browser has not answered for this text: its answer within a second and a half is opened by the same rule.
    const text = queryText(editor.text());
    waiting?.cancel();
    waiting = {text, cancel: deps.later(() => {
      waiting = undefined;
      const address = directAddress(text);
      if (address) act({kind: 'navigate', url: address});
      else deps.toast(t('Search took too long. Try again.'));
    }, ENTER_WAIT_MS)};
  }

  function enter() {
    const {rows, selected, completion} = state.get();
    const keyboardRow = isByKeyboard ? selected : undefined;
    if (completion && keyboardRow === undefined) {
      lastText = acceptedText(completion);
      editor.setText(lastText);
    }
    const text = editor.text();
    const selectedTopSite = selected !== undefined && rows[selected]?.type === TOP_SITE ? rows[selected] : undefined;
    // An accepted completion came from the rows showing, so they answer it.
    const answeredFor = completion && keyboardRow === undefined ? queryText(text) : lastAnswer?.input;
    act(enterPress({
      text, rows, answeredFor, keyboardRow: answeredFor === queryText(text) ? keyboardRow : undefined,
      selectedTopSite, canWaitForAddress: !!api, isCompletionRemoved,
    }));
  }

  function select(next: number | undefined) {
    isByKeyboard = next !== undefined;
    const row = next === undefined ? undefined : state.get().rows[next];
    change({selected: next, shownText: row && row.type !== OPTIMISTIC ? rowText(editor.text(), row) : undefined});
    change({completion: completionNow()});
    if (row && !isOwnRow(row)) onRow(row, (id, line) => api!.setPopupSelection(id, {line, actionIndex: 0, state: 'normal'}));
  }

  /** The shown row's text becomes the real text, before anything else is typed into it. */
  function commitShown() {
    const {shownText} = state.get();
    if (shownText === undefined) return;
    editor.setText(shownText);
    lastText = shownText;
    change({shownText: undefined});
  }

  function acceptCompletion() {
    const {completion} = state.get();
    if (!completion) return;
    editor.setText(acceptedText(completion));
    textChanged();
  }

  /** A key in the field. True means the key was taken and must not act on the field itself. */
  function key(press: KeyPress): boolean {
    if (editor.isComposing()) return false;
    const {rows, selected, scope, completion, isTabArmed} = state.get();
    const hasCommand = press.metaKey || press.ctrlKey || press.altKey;
    const text = editor.text();
    if (press.key === 'Tab' && !hasCommand) {
      if (press.repeat) return true;
      const result = tabPress({mode: 'search', hasText: text !== '', hasScope: scope !== undefined, hasCompletion: completion !== undefined, isArmed: isTabArmed});
      if (result.acceptsCompletion) acceptCompletion();
      if (result.arms) change({isTabArmed: true});
      if (result.switchTo) {
        commitShown();
        change({isTabArmed: false});
        deps.setMode(result.switchTo);
      }
      return true;
    }
    if (isTabArmed) change({isTabArmed: false});
    const isDown = press.key === 'ArrowDown' || (press.ctrlKey && press.key.toLowerCase() === 'n');
    const isUp = (press.key === 'ArrowUp' && !press.shiftKey) || (press.ctrlKey && press.key.toLowerCase() === 'p');
    if (isDown || isUp) {
      if (!queryText(text) && !rows.length) void listTopSites();
      else if (!rows.length) ask();
      else select(stepped(selected, rows.length, isDown ? 1 : -1));
      return true;
    }
    if (press.key === 'ArrowUp' && press.shiftKey) return editor.selectAll(), true;
    if (press.key === 'Enter') {
      if (!hasCommand && !press.shiftKey) enter();
      return true;
    }
    if (press.key === 'Escape') {
      if (scope) endScope();
      else clear();
      return true;
    }
    if (press.key === 'Backspace' && scope && text === '') return endScope(), true;
    if ((press.key === 'Backspace' || press.key === 'Delete') && completion && editor.isCaretAtEnd() && state.get().shownText === undefined) {
      // The completion goes without a typed letter going with it, and stays off until the text grows.
      isPrevented = true;
      isCompletionRemoved = true;
      change({completion: undefined});
      ask();
      return true;
    }
    if (press.key === 'ArrowRight' && completion && editor.isCaretAtEnd() && !hasCommand) return acceptCompletion(), true;
    // Anything else types into the field: a shown row's text is the real text first.
    commitShown();
    return false;
  }

  function remove(index: number) {
    const row = state.get().rows[index];
    if (!row) return;
    const failed = () => deps.toast(t('Failed to delete suggestion.'));
    if (!isOwnRow(row)) onRow(row, (id, line) => api!.deleteAutocompleteMatch(id, {line, url: row.destinationUrl ?? ''}).catch(failed));
    if ((row.type === 'history-url' || row.type === TOP_SITE) && row.destinationUrl) void deps.deleteVisit?.(row.destinationUrl).catch(failed);
    const rows = state.get().rows.filter(each => each !== row);
    change({rows, selected: afterDelete(index, rows.length), shownText: undefined});
  }

  function click(index: number) {
    const row = state.get().rows[index];
    if (!row) return;
    const url = row.destinationUrl;
    if (scopeOf(row, editor.text())) return startScope(lineOf(row), row, '');
    if (url === undefined) return (isByKeyboard = false), enter();
    const goesDirectly = url.startsWith(deps.ownOrigin) || row.type === TOP_SITE || (row.isSearchType === true && switchAction(row) < 0 && opensDirectly(url));
    if (goesDirectly) {
      opened(row.fillIntoEdit);
      return deps.navigate(url);
    }
    onRow(row, (id, line) => {
      opened(row.fillIntoEdit);
      return api!.openAutocompleteMatch(id, {line, url, mouseButton: 0, areMatchesShowing: true});
    });
  }

  return {
    state: state as Slice<OmniboxState>,
    textChanged,
    key,
    enter,
    /** Entering and leaving Search mode. */
    start() {
      sessions?.start();
    },
    stop() {
      clear();
      change(EMPTY);
      sessions?.stop();
    },
    /** `onAutocompleteResultChanged`, `onInputTextChanged`, `onKeywordSelectedChanged`, `onSessionInvalidated`. */
    answered,
    inputText(id: string, text: string) {
      if (id !== sessions?.id()) return;
      browserText = text;
      change({completion: completionNow()});
    },
    keyword(id: string, change_: {keyword?: string; shortName?: string; isKeywordSelected?: boolean; selected?: boolean}) {
      if (id !== sessions?.id()) return;
      const isOn = change_.isKeywordSelected ?? change_.selected ?? false;
      change({scope: isOn && change_.keyword ? {keyword: change_.keyword, name: change_.shortName ?? change_.keyword, id: scopeNamed(change_.keyword)} : undefined});
    },
    invalidated: (id: string) => (id === sessions?.id() ? sessions.lost() : undefined),
    focusChanged(isFocused: boolean) {
      if (!isFocused) {
        waiting?.cancel();
        waiting = undefined;
      }
      onSession(id => api!.onFocusChanged(id, isFocused));
      change({completion: completionNow()});
    },
    /** A click in the field, or emptying it while focused. */
    fieldPressed() {
      commitShown();
      if (!queryText(editor.text())) void listTopSites();
    },
    /** A composition began: the shown row's text is the real text first. */
    compositionStarted: commitShown,
    /** The pointer moved over a row; the browser is told a moment later. */
    hover(index: number) {
      if (state.get().selected === index) return;
      isByKeyboard = false;
      change({selected: index, shownText: undefined});
      cancelHover();
      const row = state.get().rows[index];
      if (row && !isOwnRow(row)) cancelHover = deps.later(() => onRow(row, (id, line) => api!.setPopupSelection(id, {line, actionIndex: 0, state: 'normal'})), HOVER_TELL_MS);
    },
    /** The pointer left the list: a pointer selection goes, a keyboard one stays. */
    left() {
      if (!isByKeyboard) change({selected: undefined});
    },
    click(index: number) {
      if (lastAnswer?.input === queryText(editor.text()) || !queryText(editor.text())) click(index);
    },
    remove(index: number) {
      if (lastAnswer?.input === queryText(editor.text()) || !queryText(editor.text())) remove(index);
    },
    action(index: number) {
      const row = state.get().rows[index];
      if (lastAnswer?.input !== queryText(editor.text())) return;
      const actionIndex = row ? switchAction(row) : -1;
      if (row && actionIndex >= 0) onRow(row, (id, line) => api!.executeAction(id, {line, url: row.destinationUrl ?? '', actionIndex, mouseButton: 0}));
    },
    endScope,
  };
}

export type Omnibox = ReturnType<typeof createOmnibox>;
export {isInternal};
