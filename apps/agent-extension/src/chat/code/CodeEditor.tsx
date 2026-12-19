// The Files editor: one of the repository's files in CodeMirror, drawn as the viewer it replaced (the
// worker's Shiki colours, 20px rows, the line-number gutter whose numbers select lines, comments under their lines) and
// saved with ⌘S. The Project's formatter formats (⌥⇧F) and the language servers the agent runs give the unsaved buffer
// diagnostics, hover, definition (⌘-click, F12) and references (⇧F12). It loads on its own, after the panel shows.
import {addCursorAbove, addCursorBelow, defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands';
import {bracketMatching, indentUnit} from '@codemirror/language';
import {ChangeSet, Compartment, EditorSelection, EditorState, RangeSetBuilder, StateEffect, StateField, Text, type Extension} from '@codemirror/state';
import {
  closeHoverTooltips, Decoration, drawSelection, EditorView, gutter, GutterMarker, gutters, hoverTooltip, keymap, rectangularSelection, ViewPlugin, WidgetType,
  type DecorationSet, type ViewUpdate,
} from '@codemirror/view';
import {AlignLeft, Check, ChevronDown, ChevronLeft, ChevronUp, Columns2, Copy, MessageSquarePlus, Paperclip, Search, WrapText, X} from 'lucide-react';
import {useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {createPortal} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {drawnKeys} from '../../kit/shortcut.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {sha256, t} from '../../strings/t.ts';
import {highlightLinesAsync, type HighlightToken} from '../view/code-highlighter.ts';
import {Markdown} from '../view/Markdown.tsx';
import {getCachedHighlight, releaseCodeCheckpoint} from '../view/markdown-worker-client.ts';
import {codeError} from './code.ts';
import {setCodeWrap, useCodeWrap} from './code-wrap.ts';
import {
  changeBetween, detectIndent, keepDraft, noServerText, readDraft, tokenRuns, useFileTargetLine,
  type Diagnostic, type EditorFile, type EditorTools, type Place, type SaveAnswer, type ServerFailure, type Severity,
} from './code-editor-model.ts';
import {invalidateCode, setCode, useCode} from './data.ts';
import {codeExcerpt, lineRange} from './excerpt.ts';
import {addLineComment, InlineCommentCard, InlineCommentEditor, LineCommentsTray, removeLineComment, updateLineComment, useLineComments} from './LineComments.tsx';
import {attachToChat, CodeEmpty, CodeIconButton, useFileHost} from './parts.tsx';
import type {Chat} from '../session/store.ts';
import {CodeFileSkeleton, attachRepoFile, findFileMatches, languageForPath, type CodeFileViewProps} from './QuickOpen.tsx';
import {useCodeStatus} from './use-chat-code.ts';

// ---- What the editor draws over the text, each a field CodeMirror keeps in step with every edit.

const setTokens = StateEffect.define<DecorationSet>();
const tokenField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (decorations, tr) => tr.effects.reduce((set, effect) => effect.is(setTokens) ? effect.value : set, decorations.map(tr.changes)),
  provide: field => EditorView.decorations.from(field),
});

const tokenMarks = new Map<string, Decoration>();
const tokenMark = (light = '', dark = '') => {
  const key = `${light}|${dark}`;
  let mark = tokenMarks.get(key);
  if (!mark) tokenMarks.set(key, mark = Decoration.mark({class: 'chat-token', attributes: {style: `--sdm-c: ${light || 'currentColor'};${dark ? ` --shiki-dark: ${dark};` : ''}`}}));
  return mark;
};

/** The worker's tokens for `doc` as CodeMirror marks. */
export function tokenDecorations(doc: Text, tokens: readonly (readonly HighlightToken[])[]): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const run of tokenRuns(tokens)) {
    if (run.line >= doc.lines) break;
    const line = doc.line(run.line + 1);
    if (run.end > line.length) continue;
    builder.add(line.from + run.start, line.from + run.end, tokenMark(run.light, run.dark));
  }
  return builder.finish();
}

type Problem = {from: number; to: number; severity: Severity; message: string; source?: string; code?: string | number};
const setProblems = StateEffect.define<Problem[]>();
const problemField = StateField.define<Problem[]>({
  create: () => [],
  update(problems, tr) {
    for (const effect of tr.effects) if (effect.is(setProblems)) return effect.value;
    if (!tr.docChanged) return problems;
    return problems.map(problem => {
      const from = tr.changes.mapPos(problem.from, 1), to = Math.max(from, tr.changes.mapPos(problem.to, -1));
      return {...problem, from, to};
    });
  },
  provide: field => EditorView.decorations.compute([field], state => Decoration.set(state.field(field).filter(problem => problem.to > problem.from)
    .map(problem => Decoration.mark({class: `code-editor__problem code-editor__problem--${problem.severity}`}).range(problem.from, problem.to)), true)),
});

/** A server's diagnostic as a stretch of `doc`: an empty range takes the word it starts, or one character. */
function problemOf(doc: Text, item: Diagnostic): Problem | null {
  if (item.line > doc.lines) return null;
  const line = doc.line(item.line), from = Math.min(line.to, line.from + Math.max(0, item.character - 1));
  const end = item.endLine && item.endLine <= doc.lines ? doc.line(item.endLine) : line;
  let to = Math.min(end.to, end.from + Math.max(0, (item.endCharacter ?? item.character) - 1));
  if (to <= from) to = Math.min(line.to, (/^\w+/.exec(line.text.slice(from - line.from))?.[0].length ?? 1) + from);
  if (to <= from && from > line.from) return {from: from - 1, to: from, ...detail(item)};
  return {from, to, ...detail(item)};
}
const detail = ({severity, message, source, code}: Diagnostic) => ({severity, message, ...(source ? {source} : {}), ...(code !== undefined ? {code} : {})});

type Lines = {selected?: {first: number; last: number}; target?: number};
const setLines = StateEffect.define<Lines>();
const linesField = StateField.define<Lines>({
  create: () => ({}),
  update: (lines, tr) => tr.effects.reduce((value, effect) => effect.is(setLines) ? effect.value : value, lines),
  provide: field => EditorView.decorations.compute([field, 'doc'], state => {
    const {selected, target} = state.field(field), {doc} = state, marked = new Map<number, Decoration>();
    if (target) marked.set(target, targetLine);
    for (let number = selected?.first ?? 1; selected && number <= Math.min(selected.last, doc.lines); number++) marked.set(number, selectedLine);
    return Decoration.set([...marked].filter(([number]) => number <= doc.lines).map(([number, line]) => line.range(doc.line(number).from)), true);
  }),
});
const selectedLine = Decoration.line({attributes: {'data-selected': ''}});
const targetLine = Decoration.line({attributes: {'data-target': ''}});

const setMatches = StateEffect.define<{matches: {from: number; to: number}[]; current: number}>();
const matchMark = Decoration.mark({tagName: 'mark', class: 'code-file__match'});
const currentMatchMark = Decoration.mark({tagName: 'mark', class: 'code-file__match', attributes: {'data-current': ''}});
const matchField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (set, tr) => tr.effects.reduce((value, effect) => effect.is(setMatches)
    ? Decoration.set(effect.value.matches.map((match, index) => (index === effect.value.current ? currentMatchMark : matchMark).range(match.from, match.to)))
    : value, set.map(tr.changes)),
  provide: field => EditorView.decorations.from(field),
});

// ---- Comments under their lines: CodeMirror keeps a block of space after the line, React draws into it.

class Slots {
  #slots = new Map<string, HTMLElement>();
  #listeners = new Set<() => void>();
  subscribe = (listener: () => void) => (this.#listeners.add(listener), () => void this.#listeners.delete(listener));
  snapshot = () => this.#slots;
  attach(key: string, element: HTMLElement) {
    this.#slots = new Map(this.#slots).set(key, element);
    this.#listeners.forEach(listener => listener());
  }
  detach(key: string, element: HTMLElement) {
    if (this.#slots.get(key) !== element) return;
    this.#slots = new Map(this.#slots);
    this.#slots.delete(key);
    this.#listeners.forEach(listener => listener());
  }
}

class SlotWidget extends WidgetType {
  readonly key: string;
  readonly slots: Slots;
  constructor(key: string, slots: Slots) {
    super();
    this.key = key;
    this.slots = slots;
  }
  override eq(other: SlotWidget) {
    return other.key === this.key;
  }
  toDOM() {
    const element = document.createElement('div');
    element.className = 'code-editor__slot';
    this.slots.attach(this.key, element);
    return element;
  }
  override destroy(element: HTMLElement) {
    this.slots.detach(this.key, element);
  }
  override get estimatedHeight() {
    return 64;
  }
}

const setSlots = StateEffect.define<{key: string; line: number}[]>();
const slotsField = (slots: Slots) => StateField.define<{key: string; line: number}[]>({
  create: () => [],
  update: (value, tr) => tr.effects.reduce((next, effect) => effect.is(setSlots) ? effect.value : next, value),
  provide: field => EditorView.decorations.compute([field, 'doc'], state => Decoration.set(state.field(field).filter(slot => slot.line <= state.doc.lines)
    .map(slot => Decoration.widget({widget: new SlotWidget(slot.key, slots), block: true, side: 1}).range(state.doc.line(slot.line).to)), true)),
});

// ---- The gutter: the line numbers, which select lines as the viewer's did, each marked when its line has an error or
// a warning.

type Mark = 'error' | 'warning' | null;
class NumberMarker extends GutterMarker {
  readonly number: number;
  readonly isPressed: boolean;
  readonly mark: Mark;
  readonly pick: (number: number, isExtending: boolean) => void;
  constructor(number: number, isPressed: boolean, mark: Mark, pick: (number: number, isExtending: boolean) => void) {
    super();
    this.number = number;
    this.isPressed = isPressed;
    this.mark = mark;
    this.pick = pick;
  }
  override eq(other: NumberMarker) {
    return other.number === this.number && other.isPressed === this.isPressed && other.mark === this.mark;
  }
  override toDOM() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'code-file__number';
    button.textContent = String(this.number);
    button.title = t('Shift-click to extend the selection');
    button.setAttribute('aria-label', t('Line {1}', this.number));
    button.setAttribute('aria-pressed', String(this.isPressed));
    if (this.mark) button.dataset.mark = this.mark;
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', event => this.pick(this.number, event.shiftKey));
    return button;
  }
}

function numbers(pick: (number: number, isExtending: boolean) => void): Extension {
  const markOf = (problems: readonly Problem[], from: number, to: number): Mark => problems.reduce<Mark>((found, problem) =>
    problem.from < from || problem.from > to || found === 'error' ? found : problem.severity === 'error' ? 'error' : problem.severity === 'warning' ? 'warning' : found, null);
  // The numbers scroll sideways with their lines, as the viewer's did; a gutter held in place would need a ground of its
  // own, and the well is see-through over glass.
  return [gutters({fixed: false}), gutter({
    class: 'code-editor__numbers',
    lineMarker(view, line) {
      const number = view.state.doc.lineAt(line.from).number, {selected} = view.state.field(linesField);
      return new NumberMarker(number, !!selected && number >= selected.first && number <= selected.last, markOf(view.state.field(problemField), line.from, line.to), pick);
    },
    lineMarkerChange: update => update.startState.field(linesField) !== update.state.field(linesField) || update.startState.field(problemField) !== update.state.field(problemField),
    initialSpacer: view => new NumberMarker(view.state.doc.lines, false, null, pick),
    updateSpacer: (_spacer, update) => new NumberMarker(update.state.doc.lines, false, null, pick),
  })];
}

// ---- Colours: the worker's tokens for the text as it was read, then again a moment after each edit.

let nextEditorId = 0;
function highlighter(lang: string): Extension {
  return ViewPlugin.fromClass(class {
    readonly blockKey = `code-editor:${++nextEditorId}`;
    pending: {changes: ChangeSet} | null = null;
    timer: ReturnType<typeof setTimeout> | undefined;
    readonly view: EditorView;
    constructor(view: EditorView) {
      this.view = view;
      if (lang !== 'text' && !getCachedHighlight(view.state.doc.toString(), lang)) this.timer = setTimeout(() => this.run(false), 0);
    }
    update(update: ViewUpdate) {
      if (!update.docChanged) return;
      if (this.pending) this.pending.changes = this.pending.changes.compose(update.changes);
      clearTimeout(this.timer);
      if (lang !== 'text') this.timer = setTimeout(() => this.run(true), 250);
    }
    run(isEdited: boolean) {
      const doc = this.view.state.doc, request = this.pending = {changes: ChangeSet.empty(doc.length)};
      // Edited text is asked for in parts (the worker keeps what it coloured above the edit); never cached, so typing
      // doesn't crowd the chat's highlighted blocks out of the cache.
      void highlightLinesAsync(doc.toString(), lang, {isIncomplete: isEdited, blockKey: this.blockKey}).then(result => {
        if (this.pending !== request || !result) return;
        this.pending = null;
        this.view.dispatch({effects: setTokens.of(tokenDecorations(doc, result.tokens).map(request.changes))});
      }, () => {});
    }
    destroy() {
      clearTimeout(this.timer);
      releaseCodeCheckpoint(this.blockKey);
      this.pending = null;
    }
  });
}

/** Calls `run` a moment after the text last changed (and once at the start). */
const afterEdits = (wait: number, run: (view: EditorView) => void): Extension => ViewPlugin.fromClass(class {
  timer: ReturnType<typeof setTimeout>;
  readonly view: EditorView;
  constructor(view: EditorView) {
    this.view = view;
    this.timer = setTimeout(() => run(view), 0);
  }
  update(update: ViewUpdate) {
    if (!update.docChanged) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => run(this.view), wait);
  }
  destroy() {
    clearTimeout(this.timer);
  }
});

const theme = EditorView.theme({
  '&': {height: '100%', background: 'transparent', color: 'var(--aux-text)', fontSize: '12px'},
  '&.cm-focused': {outline: 'none'},
  '.cm-scroller': {font: '12px / 20px var(--aux-font-mono)', overflow: 'auto'},
  '.cm-content': {padding: '0', caretColor: 'var(--aux-text)'},
  '.cm-line': {padding: '0 10px 0 0', lineHeight: '20px'},
  '.cm-gutters': {background: 'transparent', border: 'none', color: 'var(--aux-muted-text)'},
  '.cm-gutterElement': {lineHeight: '20px'},
  '.cm-cursor, .cm-dropCursor': {borderLeftColor: 'var(--aux-text)'},
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {background: 'color-mix(in oklab, var(--aux-brand) 22%, transparent)'},
  '&.cm-focused .cm-matchingBracket': {background: 'color-mix(in oklab, var(--aux-text) 12%, transparent)', outline: 'none'},
  '.cm-nonmatchingBracket': {background: 'transparent'},
  '.cm-tooltip': {border: 'none', background: 'transparent'},
});

// ---- The editor.

type Base = {text: Text; sha: string | null};
type Conflict = {sha: string | null; text: string | null};
type References = {title: string; places: Place[]};
type Actions = {
  save(): void;
  format(): void;
  find(): void;
  definition(pos: number): void;
  references(pos: number): void;
  hover(view: EditorView, pos: number): Promise<string | null>;
  diagnose(view: EditorView): void;
  changed(view: EditorView): void;
};

const textOf = (doc: string) => Text.of(doc.split('\n'));

/** One of the repository's files, editable. Too large, binary and missing files keep the viewer's states. */
export default function CodeEditor(props: CodeFileViewProps) {
  const host = useFileHost();
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  // A file is read again whenever the repository's status is: that's how a change made outside the editor shows. A page
  // with no chat (a Project's, for a file on its SSH host) has no status; there it is read again as the page comes back.
  const query = useCode<EditorFile>(host.api, host.sessionId, 'file', {path: props.path}, {staleTime: 5_000, refetchOnFocus: !host.chat});
  const file = query.data;
  const status = useCodeStatus(!!host.chat, null).data;
  useEffect(() => void (status && invalidateCode(host.sessionId, ['file'])), [status, host.sessionId]);
  const body = query.error ? <CodeEmpty>{codeError(query.error)}</CodeEmpty>
    : !file ? null
    : file.missing && !readDraft(host.sessionId, props.path) ? <CodeEmpty>{t('This file isn’t there anymore.')}</CodeEmpty>
    : file.tooLarge ? <CodeEmpty>{t('This file is too large to show here.')}</CodeEmpty>
    : typeof file.text !== 'string' && !file.missing ? <CodeEmpty>{t('Binary file not shown.')}</CodeEmpty>
    : null;
  if (!file || body) return <CodeFileSkeleton path={props.path} onClose={props.onClose} isLoading={!body}>{body}</CodeFileSkeleton>;
  return <Editor key={props.path} {...props} file={file} onGone={refresh} />;
}

function Editor({path, initialLine, openIn, onSelectFile, onClose, file, onGone}: CodeFileViewProps & {file: EditorFile; onGone(): void}) {
  const host = useFileHost();
  const {sessionId, api, chat} = host;
  const rootRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const wellRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [slots] = useState(() => new Slots());
  const slotted = useSyncExternalStore(slots.subscribe, slots.snapshot);
  const wrapLines = useCodeWrap();
  const [wrapCompartment] = useState(() => new Compartment());
  const [copied, setCopied] = useState(false);
  const tools = useCode<EditorTools>(api, sessionId, 'editorTools', {path}, {staleTime: 60_000}).data;
  const lang = useMemo(() => languageForPath(path), [path]);
  const isReadOnly = file.writable === false;

  // What is on disk as far as the editor knows (the text it was read or saved as), and anything newer it has seen there.
  const diskText = typeof file.text === 'string' ? file.text : null;
  const diskSha = diskText === null ? null : file.sha ?? sha256(diskText);
  const base = useRef<Base>({text: textOf(diskText ?? ''), sha: diskSha});
  const passed = useRef(new Set<string>());
  const savingRef = useRef(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [isDirty, setDirty] = useState(false);
  const [isSaving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{text: string; path?: string; seq: number}>();
  const [selection, setSelection] = useState<{anchor: number; end: number}>();
  const [draftComment, setDraftComment] = useState<{startLine: number; endLine: number; snippet: string}>();
  const [isFinding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findAt, setFindAt] = useState(0);
  const [docVersion, setDocVersion] = useState(0);
  const [references, setReferences] = useState<References | null>(null);
  const findingRef = useRef(false);
  /** Keeps the unsaved text as a draft now (or drops the draft when there is none). */
  const keepers = useRef<() => void>(() => {});
  findingRef.current = isFinding;

  /** A passing line; a `path` after the words is cut from its start, so the file's name stays, and is whole in its title. */
  const say = useCallback((text: string, path?: string) => setNotice(previous => ({text, ...(path ? {path} : {}), seq: (previous?.seq ?? 0) + 1})), []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4_000);
    return () => clearTimeout(timer);
  }, [notice]);

  /** Moves the text to `text` by the one change between them: undo brings back what was there. */
  const replaceText = (view: EditorView, text: string) => {
    const change = changeBetween(view.state.doc.toString(), text);
    if (change) view.dispatch({changes: {from: change.from, to: change.to, insert: textOf(change.insert)}});
  };

  /** Puts the cursor at a place, centred and its line marked as the one asked for. */
  const jumpTo = useCallback((line: number, character = 0) => {
    const view = viewRef.current;
    if (!view || line < 1) return;
    const at = view.state.doc.line(Math.min(line, view.state.doc.lines)), pos = Math.min(at.to, at.from + character);
    view.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: [EditorView.scrollIntoView(pos, {y: 'center'}), setLines.of({...view.state.field(linesField), target: at.number})],
    });
  }, []);

  const openPlace = useCallback((place: Place) => {
    if (!place.inside) return say(t('Outside this repository:'), `${place.path}:${place.line}`);
    if (place.path === path) return (jumpTo(place.line, place.character), viewRef.current?.focus());
    onSelectFile?.(place.path, place.line);
  }, [path, jumpTo, onSelectFile, say]);

  const position = (view: EditorView, pos: number) => {
    const line = view.state.doc.lineAt(pos);
    return {path, text: view.state.doc.toString(), line: line.number, character: pos - line.from};
  };

  // Every action the editor's keys and clicks take, read through a ref so CodeMirror's extensions are made once.
  const actions = useRef<Actions>(null!);
  actions.current = {
    async save() {
      const view = viewRef.current;
      if (!view || isReadOnly || savingRef.current || !isDirty) return;
      const text = view.state.doc.toString(), before = base.current.sha;
      savingRef.current = true;
      setSaving(true);
      try {
        const saved = await api.mutate<SaveAnswer>('saveFile', {path, text, ...(before !== undefined ? {baseSha: before} : {})});
        if (saved.conflict) {
          if (viewRef.current === view) setConflict({sha: saved.sha ?? null, text: saved.text ?? null});
          invalidateCode(sessionId, ['file', 'status']);
          return;
        }
        const written = saved.text ?? text;
        const nextSha = saved.sha ?? sha256(written);
        if (viewRef.current === view) {
          if (before) passed.current.add(before);
          base.current = {text: textOf(written), sha: nextSha};
          setConflict(null);
          if (saved.text !== undefined && view.state.doc.toString() === text) replaceText(view, written);
          actions.current.changed(view);
          // Flush the draft right away so a relaunch after save (including format-on-save) never restores a stale pre-save draft.
          keepers.current();
          // Saved as written when the Project's formatter couldn't format it: why, as a failed Format says it.
          if (saved.formatError) host.toast('error', saved.formatError);
          else if (saved.formatter) say(t('Saved and formatted with {1}', saved.formatter));
        } else {
          // The editor closed while saveFile was in flight; reconcile the draft its unmount kept.
          const stored = readDraft(sessionId, path);
          if (stored && stored.baseSha === before) {
            keepDraft(sessionId, path, stored.text === text || stored.text === written ? null : {text: stored.text, baseSha: nextSha});
          }
          if (saved.formatError) host.toast('error', saved.formatError);
        }
        setCode(api, sessionId, 'file', {path}, {...file, text: written, sha: nextSha, missing: false});
        invalidateCode(sessionId, ['file', 'status']);
      } catch (error) {
        host.toast('error', codeError(error));
      } finally {
        savingRef.current = false;
        if (viewRef.current === view) setSaving(false);
      }
    },
    async format() {
      const view = viewRef.current;
      if (!view || isReadOnly || !tools?.formatter) return;
      const text = view.state.doc.toString();
      try {
        const formatted = await api.mutate<{text: string; formatter: string | null; changed: boolean}>('formatFile', {path, text});
        if (viewRef.current !== view || view.state.doc.toString() !== text) return;
        if (formatted.changed) replaceText(view, formatted.text);
        say(formatted.changed ? t('Formatted with {1}', formatted.formatter ?? tools.formatter) : t('Already formatted'));
      } catch (error) {
        host.toast('error', codeError(error));
      }
    },
    find() {
      setFinding(true);
      requestAnimationFrame(() => (findInputRef.current?.focus(), findInputRef.current?.select()));
    },
    async definition(pos) {
      const view = viewRef.current;
      if (!view) return;
      if (tools && !tools.languageServer) return say(noServerText(tools.languageServerUnavailable));
      const found = await api.mutate<{server: string | null; locations: Place[]}>('lspDefinition', position(view, pos)).catch(() => null);
      if (!found?.server) return say(t('No language server for this file.'));
      if (!found.locations.length) return say(t('No definition found.'));
      if (found.locations.length === 1) return openPlace(found.locations[0]!);
      setReferences({title: t('Definitions'), places: found.locations});
    },
    async references(pos) {
      const view = viewRef.current;
      if (!view) return;
      if (tools && !tools.languageServer) return say(noServerText(tools.languageServerUnavailable));
      const found = await api.mutate<{server: string | null; locations: Place[]}>('lspReferences', position(view, pos)).catch(() => null);
      if (!found?.server) return say(t('No language server for this file.'));
      if (!found.locations.length) return say(t('No references found.'));
      setReferences({title: found.locations.length === 1 ? t('1 reference') : t('{1} references', found.locations.length), places: found.locations});
    },
    async hover(view, pos) {
      if (!tools?.languageServer) return null;
      const found = await api.mutate<{contents: string | null}>('lspHover', position(view, pos)).catch(() => null);
      return found?.contents?.trim() || null;
    },
    async diagnose(view) {
      if (!tools?.languageServer) return;
      const doc = view.state.doc;
      const found = await api.mutate<{server: string | null; diagnostics: Diagnostic[]; unavailable?: ServerFailure}>('lspDiagnostics', {path, text: doc.toString()}).catch(() => null);
      // The server couldn't start: the file's tools are asked again, and say why.
      if (found?.unavailable) return invalidateCode(sessionId, ['editorTools']);
      // An answer for older text is dropped: the next one, a moment after the last edit, is on its way.
      if (!found || viewRef.current !== view || view.state.doc !== doc) return;
      view.dispatch({effects: setProblems.of(found.diagnostics.flatMap(item => problemOf(doc, item) ?? []))});
    },
    changed(view) {
      const dirty = !view.state.doc.eq(base.current.text);
      setDirty(dirty);
      if (findingRef.current) setDocVersion(version => version + 1);
    },
  };

  // The editor, made once per file. A draft kept from an earlier visit comes back with its edits.
  useEffect(() => {
    const draft = readDraft(sessionId, path);
    const text = draft?.text ?? diskText ?? '';
    const cached = lang === 'text' ? undefined : getCachedHighlight(text, lang);
    const doc = textOf(text);
    const extensions: Extension[] = [
      theme,
      wrapCompartment.of(wrapLines ? EditorView.lineWrapping : []),
      history(),
      drawSelection(),
      rectangularSelection(),
      bracketMatching(),
      EditorState.allowMultipleSelections.of(true),
      EditorView.clickAddsSelectionRange.of(event => event.altKey),
      indentUnit.of(detectIndent(text)),
      EditorState.readOnly.of(isReadOnly),
      EditorView.contentAttributes.of({'aria-label': t('Contents of {1}', path), spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off'}),
      tokenField.init(() => cached ? tokenDecorations(doc, cached.tokens) : Decoration.none),
      problemField, linesField, matchField, slotsField(slots),
      numbers((number, isExtending) => setSelection(current => !isExtending && current?.anchor === number && current.end === number
        ? undefined : {anchor: isExtending ? current?.anchor ?? number : number, end: number})),
      highlighter(lang),
      afterEdits(500, view => actions.current.diagnose(view)),
      hoverTooltip(async (view, pos) => {
        const problems = view.state.field(problemField).filter(problem => problem.from <= pos && problem.to >= pos);
        const contents = await actions.current.hover(view, pos);
        if (!problems.length && !contents) return null;
        const word = view.state.wordAt(pos);
        return {pos: word?.from ?? pos, end: word?.to ?? pos, above: true, create: () => hoverCard(problems, contents)};
      }, {hoverTime: 300}),
      EditorView.domEventHandlers({
        mousedown(event, view) {
          if (!event.metaKey || event.button !== 0) return false;
          const pos = view.posAtCoords({x: event.clientX, y: event.clientY});
          if (pos === null) return false;
          event.preventDefault();
          view.dispatch({selection: EditorSelection.cursor(pos)});
          void actions.current.definition(pos);
          return true;
        },
      }),
      keymap.of([
        {key: 'F12', run: view => (void actions.current.definition(view.state.selection.main.head), true)},
        {key: 'Shift-F12', run: view => (void actions.current.references(view.state.selection.main.head), true)},
        {key: 'Escape', run: view => (view.dispatch({effects: closeHoverTooltips}), false)},
        {key: 'Mod-Alt-ArrowUp', run: addCursorAbove},
        {key: 'Mod-Alt-ArrowDown', run: addCursorBelow},
        indentWithTab,
        ...historyKeymap,
        ...defaultKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (!update.docChanged) return;
        actions.current.changed(update.view);
        keepSoon();
      }),
    ];
    const view = new EditorView({state: EditorState.create({doc, extensions}), parent: wellRef.current!});
    viewRef.current = view;
    // Drafts are kept a moment after typing stops, and when the editor closes.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const keep = () => {
      clearTimeout(timer);
      const isEdited = !view.state.doc.eq(base.current.text);
      keepDraft(sessionId, path, isEdited ? {text: view.state.doc.toString(), baseSha: base.current.sha} : null);
    };
    const keepSoon = () => (clearTimeout(timer), timer = setTimeout(keep, 400));
    keepers.current = keep;
    if (draft) {
      if (diskText !== null && draft.text === diskText) {
        keepDraft(sessionId, path, null);
      } else {
        // The file moved on while the draft waited: keep its original baseSha until the user chooses Reload or Keep mine.
        if (draft.baseSha !== diskSha) {
          base.current = {text: base.current.text, sha: draft.baseSha};
          setConflict({sha: diskSha, text: diskText});
        }
        actions.current.changed(view);
      }
    }
    return () => {
      keep();
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Reconfigure line wrapping live when the persisted wrap preference toggles.
  useEffect(() => {
    viewRef.current?.dispatch({effects: wrapCompartment.reconfigure(wrapLines ? EditorView.lineWrapping : [])});
  }, [wrapLines, wrapCompartment]);

  // A language server that couldn't start says why, as the file opens or once it fails.
  const failure = tools?.languageServerUnavailable;
  useEffect(() => void (failure && say(noServerText(failure))), [failure?.server, failure?.reason, say]);
  // A language server found once the editor is open diagnoses what is already there.
  useEffect(() => void (tools?.languageServer && viewRef.current && actions.current.diagnose(viewRef.current)), [tools?.languageServer]);

  // The file changed on disk: clean text follows it; edited text asks first.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || savingRef.current) return;
    if (diskSha === base.current.sha) return void passed.current.clear();
    if (diskSha !== null && passed.current.has(diskSha)) return;
    passed.current.clear();
    if (diskText !== null && view.state.doc.eq(base.current.text)) {
      base.current = {text: textOf(diskText), sha: diskSha};
      replaceText(view, diskText);
      actions.current.changed(view);
      keepers.current();
    } else setConflict({sha: diskSha, text: diskText});
  }, [diskSha, isSaving]);

  /** Reload takes the file as it is now (undo still has the edits); Keep mine saves over it next time. A file that was
   * deleted is either written again by the next save or, its edits discarded, shown as gone. */
  const resolve = (keepMine: boolean) => {
    const view = viewRef.current;
    if (!view || !conflict) return;
    setConflict(null);
    if (!keepMine && conflict.text === null) {
      base.current = {text: view.state.doc, sha: null};
      keepDraft(sessionId, path, null);
      return onGone();
    }
    base.current = {text: textOf(conflict.text ?? ''), sha: conflict.sha};
    if (!keepMine && conflict.text !== null) replaceText(view, conflict.text);
    actions.current.changed(view);
    keepers.current();
    view.focus();
  };

  // A place asked for (a line from Changes, a problem, a definition elsewhere) or the line the file opened at.
  const request = useFileTargetLine(sessionId);
  const handled = useRef(0);
  useEffect(() => {
    if (request && request.path === path && request.seq !== handled.current) return void ((handled.current = request.seq), jumpTo(request.line));
    if (initialLine && handled.current === 0) (handled.current = -1, jumpTo(initialLine));
  }, [request, initialLine, path, jumpTo]);

  // Focus starts in the bar, as the viewer's did; a file opened at a place starts with the cursor there instead.
  const openedAtPlace = useRef(!!initialLine || request?.path === path);
  useEffect(() => {
    const frame = requestAnimationFrame(() => (openedAtPlace.current ? viewRef.current?.focus() : barRef.current?.querySelector('button')?.focus({preventScroll: true})));
    return () => cancelAnimationFrame(frame);
  }, []);

  // ⌘F, ⌘S and ⌥⇧F wherever focus is in the editor, its bar included.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const root = rootRef.current, active = document.activeElement;
      if (!root || !active || !root.contains(active) || event.ctrlKey) return;
      const command = event.metaKey && !event.altKey && !event.shiftKey, key = event.key.toLowerCase();
      const run = command && (event.code === 'KeyF' || key === 'f') ? actions.current.find
        : command && (event.code === 'KeyS' || key === 's') ? actions.current.save
        : !event.metaKey && event.altKey && event.shiftKey && event.code === 'KeyF' ? actions.current.format
        : null;
      if (!run) return;
      event.preventDefault();
      event.stopPropagation();
      void run();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // Lines picked in the gutter, and the comments under them.
  const view = viewRef.current;
  const lineCount = view?.state.doc.lines ?? 0;
  const range = selection && lineCount ? lineRange(selection.anchor, selection.end, lineCount) : undefined;
  useEffect(() => {
    const current = viewRef.current;
    if (!current) return;
    const lines = current.state.field(linesField);
    if (lines.selected?.first !== range?.first || lines.selected?.last !== range?.last) {
      current.dispatch({effects: setLines.of({...(range ? {selected: range} : {}), ...(lines.target ? {target: lines.target} : {})})});
    }
  }, [range?.first, range?.last]);

  const allComments = useLineComments(sessionId);
  const comments = useMemo(() => allComments.filter(comment => comment.path === path), [allComments, path]);
  useEffect(() => {
    viewRef.current?.dispatch({effects: setSlots.of([
      ...comments.map(comment => ({key: `comment:${comment.id}`, line: comment.endLine})),
      ...(draftComment ? [{key: 'draft', line: draftComment.endLine}] : []),
    ])});
  }, [comments, draftComment]);
  useEffect(() => void viewRef.current?.requestMeasure(), [slotted]);

  // Find: the same row and matches as the viewer, over the text as it is now.
  const docLines = useMemo(() => (isFinding && viewRef.current ? viewRef.current.state.doc.toJSON() : []), [isFinding, docVersion]);
  const matches = useMemo(() => (isFinding && findQuery ? findFileMatches(docLines, findQuery) : []), [isFinding, findQuery, docLines]);
  const current = matches.length ? Math.min(findAt, matches.length - 1) : -1;
  useEffect(() => {
    const editor = viewRef.current;
    if (!editor) return;
    const doc = editor.state.doc, at = (line: number, column: number) => doc.line(line).from + column;
    const ranges = matches.filter(match => match.line <= doc.lines).map(match => ({from: at(match.line, match.start), to: at(match.line, match.end)}));
    // The whole match is brought into view, with room either side, not only its first character (which left a match
    // at a long line's end cut at the edge in a narrow panel).
    const shown = ranges[current];
    editor.dispatch({effects: [setMatches.of({matches: ranges, current}), ...(shown ? [EditorView.scrollIntoView(EditorSelection.range(shown.from, shown.to), {y: 'center', xMargin: 24})] : [])]});
  }, [matches, current]);
  const closeFind = () => {
    setFinding(false);
    setFindQuery('');
    setFindAt(0);
    viewRef.current?.focus();
  };

  const currentLines = () => viewRef.current?.state.doc.toJSON() ?? [];
  const copyContents = useCallback(() => {
    const text = range
      ? currentLines().slice(range.first - 1, range.last).join('\n')
      : (viewRef.current?.state.doc.toString() ?? '');
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      say(range ? t('Copied lines {1}–{2}', range.first, range.last) : t('Copied file'));
      setTimeout(() => setCopied(false), 1_800);
    }, () => host.toast('error', t('Could not copy to clipboard.')));
  }, [range, host, say]);
  const attach = (chat: Chat) => {
    const text = viewRef.current?.state.doc.toString() ?? '';
    if (range) {
      const revision = `${isDirty ? 'unsaved edits' : 'working tree'} (SHA-256: ${sha256(text)})`;
      return void attachToChat(chat, [codeExcerpt({path, revision, lines: currentLines(), range})]);
    }
    if (isDirty) return void attachToChat(chat, [new File([text], path.split('/').pop() || path, {type: 'text/plain'})]);
    void attachRepoFile({...host, chat}, path);
  };

  const target = viewRef.current?.state.field(linesField).target;
  return (
    <div ref={rootRef} className="code-file-view code-editor">
      <div ref={barRef} className="code-file__bar">
        <CodeIconButton label={t('Back')} onClick={onClose}>
          <ChevronLeft size={14} strokeWidth={2} aria-hidden />
        </CodeIconButton>
        <span className="code-file__path code-editor__path" title={path}>
          <span className="code-editor__name">{path}</span>
          {isDirty ? <span className="code-editor__dirty" role="img" aria-label={t('Unsaved changes')} title={t('Unsaved changes')} /> : null}
          {isReadOnly ? <span className="code-muted code-editor__read-only">{file.notUtf8 ? t('Read only: not UTF-8') : t('Read only')}</span> : null}
        </span>
        {isDirty && !isReadOnly ? <SaveButton isSaving={isSaving} onSave={() => void actions.current.save()} /> : null}
        {tools?.formatter && !isReadOnly ? (
          <CodeIconButton label={t('Format with {1}', tools.formatter)} keys={drawnKeys('⌥⇧F')} onClick={() => void actions.current.format()}>
            <AlignLeft size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : null}
        <CodeIconButton label={t('Wrap lines')} isPressed={wrapLines} onClick={() => setCodeWrap(!wrapLines)}>
          <WrapText size={14} strokeWidth={2} aria-hidden />
        </CodeIconButton>
        <CodeIconButton label={range ? t('Copy selected lines') : t('Copy file')} onClick={copyContents}>
          {copied ? <Check size={14} strokeWidth={2} aria-hidden /> : <Copy size={14} strokeWidth={2} aria-hidden />}
        </CodeIconButton>
        <CodeIconButton label={t('Find')} isPressed={isFinding} onClick={() => (isFinding ? closeFind() : actions.current.find())}>
          <Search size={14} strokeWidth={2} aria-hidden />
        </CodeIconButton>
        {/* Line comments and Add to message go to a chat: a page with no chat has neither. */}
        {chat && range ? (
          <CodeIconButton label={t('Add line comment')} onClick={() => setDraftComment({startLine: range.first, endLine: range.last, snippet: currentLines().slice(range.first - 1, range.last).join('\n')})}>
            <MessageSquarePlus size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : null}
        {chat ? (
          <CodeIconButton label={range ? t('Add selection to message') : t('Add to message')} onClick={() => attach(chat)}>
            <Paperclip size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : null}
        {openIn ? (
          <CodeIconButton label={t('Open in {1}', openIn.label)} onClick={() => openIn(path, range?.first ?? target ?? (viewRef.current ? viewRef.current.state.doc.lineAt(viewRef.current.state.selection.main.head).number : undefined))}>
            <Columns2 size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : null}
      </div>
      {conflict ? (
        <div className="code-editor__prompt" role="alert">
          <span className="code-editor__prompt-text">{conflict.text === null ? t('This file was deleted outside the editor.') : t('This file changed outside the editor.')}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => resolve(false)}>{conflict.text === null ? t('Discard edits') : t('Reload')}</button>
          <button type="button" className="kit-button kit-button--default kit-button--xs" onClick={() => resolve(true)}>{t('Keep mine')}</button>
        </div>
      ) : null}
      {isFinding ? (
        <div className="code-inline-find" role="search">
          <input
            ref={findInputRef}
            className="kit-input code-inline-find__input"
            type="text"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            aria-label={t('Find in file')}
            placeholder={t('Find in file')}
            value={findQuery}
            onChange={event => (setFindQuery(event.target.value), setFindAt(0))}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeFind();
              } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && matches.length) {
                event.preventDefault();
                setFindAt(at => (at + (event.shiftKey ? -1 : 1) + matches.length) % matches.length);
              }
            }}
          />
          {findQuery ? (
            <span className="code-muted code-tabular code-inline-find__count" role="status">
              {matches.length ? `${current + 1}/${matches.length}` : '0/0'}
            </span>
          ) : null}
          <CodeIconButton label={t('Previous match')} isDisabled={!matches.length} onClick={() => setFindAt(at => (at - 1 + matches.length) % matches.length)}>
            <ChevronUp size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
          <CodeIconButton label={t('Next match')} isDisabled={!matches.length} onClick={() => setFindAt(at => (at + 1) % matches.length)}>
            <ChevronDown size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
          <CodeIconButton label={t('Close')} onClick={closeFind}>
            <X size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        </div>
      ) : null}
      {notice ? <p key={notice.seq} className="code-editor__notice" role="status">
        {notice.text}{notice.path ? <> <span className="code-editor__notice-path" title={notice.path}><bdi>{notice.path}</bdi></span></> : null}
      </p> : null}
      {references ? (
        <ReferenceList
          references={references}
          currentPath={path}
          onOpen={place => (setReferences(null), openPlace(place))}
          onClose={() => (setReferences(null), viewRef.current?.focus())}
        />
      ) : null}
      <div ref={wellRef} className="code-well code-file code-editor__well" data-total-lines={lineCount || undefined} />
      {[...slotted].map(([key, element]) => {
        if (key === 'draft') {
          return draftComment ? createPortal(
            <InlineCommentEditor
              path={path}
              startLine={draftComment.startLine}
              endLine={draftComment.endLine}
              side="file"
              onSave={body => {
                addLineComment(sessionId, {path, side: 'file', startLine: draftComment.startLine, endLine: draftComment.endLine, snippet: draftComment.snippet, body});
                setDraftComment(undefined);
                setSelection(undefined);
              }}
              onCancel={() => setDraftComment(undefined)}
            />, element, key) : null;
        }
        const comment = comments.find(each => `comment:${each.id}` === key);
        return comment ? createPortal(
          <InlineCommentCard comment={comment} onUpdate={(id, body) => updateLineComment(sessionId, id, body)} onRemove={id => removeLineComment(sessionId, id)} />,
          element, key) : null;
      })}
      {chat ? (
        <LineCommentsTray
          onSelectFile={(nextPath, line) => {
            if (nextPath !== path && onSelectFile) return onSelectFile(nextPath, line);
            if (line) jumpTo(line);
          }}
        />
      ) : null}
    </div>
  );
}

/** Save, there only while the text differs from the file; "Saving…" takes the same width. */
function SaveButton({isSaving, onSave}: {isSaving: boolean; onSave(): void}) {
  const tooltip = useTooltip(<>{t('Save')}<Keycaps keys={drawnKeys('⌘S')} hasTip={false} /></>);
  return (
    <>
      <button type="button" className="kit-button kit-button--default kit-button--xs code-editor__save" aria-busy={isSaving} onClick={onSave} {...tooltip.trigger}>
        <span data-shown={!isSaving || undefined}>{t('Save')}</span>
        <span data-shown={isSaving || undefined} aria-hidden={!isSaving}>{t('Saving…')}</span>
      </button>
      {tooltip.tip}
    </>
  );
}

/** What's under the pointer: its problems, then the server's hover (types and docs) as the chat draws Markdown. */
function hoverCard(problems: readonly Problem[], contents: string | null) {
  const dom = document.createElement('div');
  dom.className = 'code-editor__hover';
  const root = createRoot(dom);
  root.render(
    <>
      {problems.map((problem, index) => (
        <p key={index} className="code-editor__hover-problem" data-severity={problem.severity}>
          <span className="code-editor__hover-mark" aria-hidden />
          <span>{problem.message}{problem.source || problem.code !== undefined ? <span className="code-muted"> {[problem.source, problem.code].filter(each => each !== undefined && each !== '').join(' ')}</span> : null}</span>
        </p>
      ))}
      {contents ? <div className="code-editor__hover-docs"><Markdown text={contents} isStreaming={false} /></div> : null}
    </>,
  );
  return {dom, destroy: () => void queueMicrotask(() => root.unmount())};
}

/** Definitions or references, one row each: Return or a click opens one, Escape closes the list. */
function ReferenceList({references, currentPath, onOpen, onClose}: {references: References; currentPath: string; onOpen(place: Place): void; onClose(): void}) {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => void listRef.current?.focus({preventScroll: true}), [references]);
  useEffect(() => void listRef.current?.children[active]?.scrollIntoView({block: 'nearest'}), [active]);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    const count = references.places.length;
    const next = event.key === 'ArrowDown' ? (active + 1) % count : event.key === 'ArrowUp' ? (active - 1 + count) % count : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : null;
    if (next !== null) return void (event.preventDefault(), setActive(next));
    if (event.key === 'Enter') return void (event.preventDefault(), onOpen(references.places[active]!));
    if (event.key === 'Escape') return void (event.preventDefault(), event.stopPropagation(), onClose());
  };
  const id = `code-editor-ref-${active}`;
  return (
    <section className="code-editor__refs" aria-label={references.title}>
      <div className="code-editor__refs-head">
        <span className="code-editor__refs-title">{references.title}</span>
        <CodeIconButton label={t('Close')} onClick={onClose}><X size={14} strokeWidth={2} aria-hidden /></CodeIconButton>
      </div>
      <ul ref={listRef} className="code-editor__refs-list" role="listbox" tabIndex={0} aria-label={references.title} aria-activedescendant={id} onKeyDown={onKeyDown}>
        {references.places.map((place, index) => (
          <li
            key={`${place.path}:${place.line}:${place.character}`}
            id={index === active ? id : undefined}
            role="option"
            aria-selected={index === active}
            className="code-editor__ref"
            onMouseDown={event => event.preventDefault()}
            onClick={() => onOpen(place)}
            onMouseMove={() => setActive(index)}
          >
            <span className="code-editor__ref-where">
              <span className="code-editor__ref-file" title={place.path}>{place.path === currentPath ? t('This file') : place.path.split('/').pop()}</span>
              <span className="code-muted code-tabular">{place.line}</span>
            </span>
            <span className="code-editor__ref-text">{place.text ?? ''}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

