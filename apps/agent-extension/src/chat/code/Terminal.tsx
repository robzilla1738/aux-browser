// Interactive coding terminal backed by Ghostty:
// - Connects to `/code/terminal/:sessionId` WebSocket (with graceful HTTP tRPC fallback)
// - Keeps Ghostty instances mounted across slot switches (zero disposal or 512 KB replay)
// - In-terminal scrollback ⌘F search bar matching Aux chrome
// - Clean side-by-side split-pane toggle for two terminal slots
import {ChevronDown, ChevronUp, CircleAlert, CircleCheck, Columns2, Paperclip, RotateCcw, Search, SquarePlus, Trash2, X} from 'lucide-react';
import {useContext, useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {t} from '../../strings/t.ts';
import {codeError, TERMINAL_VIEW_INITIAL, TERMINAL_WRITE_MAX, terminalKey, terminalTheme, terminalViewNext, type TerminalEffect, type TerminalEvent, type TerminalRead, type TerminalView} from './code.ts';
import {fetchFresh, invalidateCode, isRefusal, useCode} from './data.ts';
import {setStored, useStored} from './hooks.ts';
import {attachToChat, CodeHostContext, CodeIconButton, focusMainComposer, type CodeHost} from './parts.tsx';
import {terminalExcerpt} from './excerpt.ts';
import {actionFor} from '../keys/keymap.ts';
import {currentKeymap} from '../keys/use-keymap.ts';
import {loadTerminalFont, terminalFontFamily, useTerminalLook, type TerminalLook} from './terminal-settings.ts';

let ghosttyEngine: Promise<import('ghostty-web').Ghostty> | undefined;
async function loadTerminal() {
  const [{Ghostty, Terminal, FitAddon}, {default: wasmUrl}] = await Promise.all([import('ghostty-web'), import('ghostty-web/ghostty-vt.wasm?url')]);
  ghosttyEngine ??= Ghostty.load(wasmUrl).catch(error => {
    ghosttyEngine = undefined;
    throw error;
  });
  return {Terminal, FitAddon, engine: await ghosttyEngine};
}

type Chips = {command: {label: string} | null; last: {label: string; exitCode?: number | null; at?: number} | null};
const NO_CHIPS: Chips = {command: null, last: null};
/** Which ending of which command a failure is. */
const failureOf = (last: NonNullable<Chips['last']>) => `${last.at ?? ''}\u0000${last.label}\u0000${last.exitCode}`;

const SCROLLBACK_MAX_LINES = 5_000;
const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/** Strips ANSI CSI/OSC sequences for plain-text scrollback indexing. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '');
}

export type ScrollbackMatch = {line: number; col: number; length: number; text: string};

/** Appends decoded terminal output to a bounded plain-text scrollback line ring. */
export function appendScrollback(lines: string[], chunk: string, maxLines = SCROLLBACK_MAX_LINES): string[] {
  const next = [...lines];
  return pushScrollback(next, chunk, maxLines) === undefined ? lines : next;
}

/** Appends `chunk` to `lines` in place; how many lines the ring let go from its start, or undefined when nothing was added. */
function pushScrollback(lines: string[], chunk: string, maxLines = SCROLLBACK_MAX_LINES): number | undefined {
  const clean = stripAnsi(chunk).replace(/\r\n/g, '\n');
  if (!clean) return undefined;
  if (!lines.length) lines.push('');
  let current = lines[lines.length - 1]!;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === '\n') {
      lines[lines.length - 1] = current;
      lines.push('');
      current = '';
    } else if (ch === '\r') {
      current = '';
    } else if (ch === '\b') {
      current = current.slice(0, -1);
    } else {
      current += ch;
    }
  }
  lines[lines.length - 1] = current;
  const dropped = Math.max(0, lines.length - maxLines);
  if (dropped) lines.splice(0, dropped);
  return dropped;
}

/** How much of a failed command's output is kept for the chat: its last 500 lines, at most 64 KB of text. */
const FAILED_OUTPUT = {lines: 500, chars: 64 * 1024} as const;
/** Output longer than this goes to the chat as a file, with its last `tail` lines in the message. */
const INLINE_OUTPUT = {lines: 60, chars: 4_000, tail: 40} as const;

export type CommandOutput = {text: string; first: number; last: number};
/** A command's output in the scrollback, from line index `from` (else its last lines), without the blank lines after
 * it; `first` and `last` are its scrollback rows, from one. */
export function commandOutput(lines: readonly string[], from = Math.max(0, lines.length - FAILED_OUTPUT.lines)): CommandOutput {
  let end = lines.length;
  while (end > from && !lines[end - 1]!.trim()) end--;
  let start = Math.max(from, end - FAILED_OUTPUT.lines);
  let size = 0;
  for (let index = end - 1; index >= start; index--) {
    size += lines[index]!.length + 1;
    if (size > FAILED_OUTPUT.chars) {
      start = index + 1;
      break;
    }
  }
  return {text: lines.slice(start, end).join('\n'), first: start + 1, last: Math.max(start + 1, end)};
}

/** Output that goes to the chat as a file rather than in the message. */
export const isLongOutput = (output: string) => output.length > INLINE_OUTPUT.chars || output.split('\n').length > INLINE_OUTPUT.lines;

/** Text in a Markdown code block, its fence longer than any run of backticks inside. */
const fenced = (text: string) => {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(run => run[0].length + 1)));
  return `${fence}text\n${text}\n${fence}`;
};

/** The draft for a failed command: what ran where and how it ended, and its output, inline while it is short; a longer one
 * is attached (`isAttached`) and the message carries its last lines. */
export function failedCommandDraft({label, exitCode, cwd, output, isAttached}: {label: string; exitCode: number; cwd: string | undefined; output: string; isAttached: boolean}): string {
  const isLong = isLongOutput(output);
  const shown = isLong ? output.split('\n').slice(-INLINE_OUTPUT.tail).join('\n') : output;
  return [
    cwd ? t('Command failed in {1}: `{2}` (exit {3})', cwd, label, exitCode) : t('Command failed: `{1}` (exit {2})', label, exitCode),
    isLong && (isAttached ? t('The last {1} lines; the full output is attached.', INLINE_OUTPUT.tail) : t('The last {1} lines:', INLINE_OUTPUT.tail)),
    output.trim() && fenced(shown),
  ].filter(Boolean).join('\n\n');
}

/** Searches plain-text scrollback lines (case-insensitive) for `query`. */
export function searchScrollback(lines: readonly string[], query: string, limit = 500): ScrollbackMatch[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const matches: ScrollbackMatch[] = [];
  for (let i = 0; i < lines.length && matches.length < limit; i++) {
    const text = lines[i]!;
    const lower = text.toLowerCase();
    let col = lower.indexOf(needle);
    while (col >= 0 && matches.length < limit) {
      matches.push({line: i + 1, col, length: needle.length, text});
      col = lower.indexOf(needle, col + Math.max(1, needle.length));
    }
  }
  return matches;
}

type WsServerFrame =
  | {op: 'ready'; terminal: number; started?: boolean; restored?: boolean; running?: boolean; cwd?: string; offset?: number; command?: Chips['command']; last?: Chips['last']}
  | {op: 'output'; data: string; offset?: number; reset?: boolean}
  | {op: 'marks'; command?: Chips['command']; last?: Chips['last']; cwd?: string}
  | {op: 'exit'; exitCode?: number | null}
  | {op: 'searchResult'; id: string; matches: ScrollbackMatch[]; total: number}
  | {op: 'error'; message: string}
  | {op: 'pong'};

/* See THIRD_PARTY.md for applicable source credits. */
export function TerminalChips({chips, onSendFailed}: {chips: Chips; onSendFailed?: (() => void) | undefined}) {
  const {command, last} = chips;
  if (command)
    return (
      <span className="code-chip" role="status" title={t('Running {1}', command.label)}>
        <span className="code-chip__pulse" aria-hidden />
        <span className="code-chip__label">{command.label}</span>
      </span>
    );
  if (!last?.label || last.exitCode === null || last.exitCode === undefined) return null;
  if (last.exitCode !== 0 && onSendFailed) {
    const label = t('Send failed command and output to chat: {1} (exit {2})', last.label, last.exitCode);
    return (
      <button type="button" className="code-chip code-chip--failed" aria-label={label} title={label} onClick={onSendFailed}>
        <CircleAlert className="code-removed" size={12} strokeWidth={1.75} aria-hidden />
        <span className="code-removed code-tabular">{last.exitCode}</span>
        <span className="code-chip__label">{last.label}</span>
      </button>
    );
  }
  return (
    <span className="code-chip code-muted" role="status" title={t('{1} exited with {2}', last.label, last.exitCode)}>
      {last.exitCode === 0 ? <CircleCheck className="code-added" size={12} strokeWidth={2} aria-hidden /> : <span className="code-removed code-tabular">{last.exitCode}</span>}
      <span className="code-chip__label">{last.label}</span>
    </span>
  );
}

type ShellSummary = {slot: string | null; number: number; cwd?: string; running: boolean; command?: {label: string} | null};
const titleOf = (number: number) => number > 1 ? t('Terminal {1}', number) : t('Terminal');
const slotKeyOf = (slot: string | null) => slot ?? '__default__';

// A tab owns its pane choice over reloads. Chat drawers still share their
// selection across views, but closing a standalone tab leaves no preferences.
function usePaneChoice(key: string, inTab: boolean) {
  const shared = useStored(key, null);
  const [local, setLocal] = useState(() => {
    try { return inTab ? sessionStorage.getItem(key) : null; } catch { return null; }
  });
  return [inTab ? local : shared, (value: string | null) => {
    if (!inTab) return setStored(key, value);
    setLocal(value);
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch { /* Keep the current selection in memory. */ }
  }] as const;
}

/** `shouldFocus`: whether the shown terminal takes the keyboard (not when it shows beside another pane's tab). */
export function TerminalPanel({label, folder, isVisible: panelVisible = true, shouldFocus: panelFocus = panelVisible}: {label: string | undefined; folder: string | undefined; isVisible?: boolean; shouldFocus?: boolean}) {
  const {api, sessionId, toast, chat} = useContext(CodeHostContext)!;
  const [chosen, selectSlot] = usePaneChoice(terminalKey(sessionId) + '.selected', !chat);
  const [splitSlot, splitWith] = usePaneChoice(terminalKey(sessionId) + '.split', !chat);
  const {data, error} = useCode<{terminals: ShellSummary[]}>(api, sessionId, 'terminalSlots', {}, {
    staleTime: 1_000, refetchOnFocus: true, poll: () => 3_000,
  });
  const list = data?.terminals?.length ? data.terminals : [{slot: null, number: 1, ...(folder ? {cwd: folder} : {}), running: false}];
  const selected = list.find(each => each.slot === chosen) ?? list[0]!;
  const secondary = splitSlot ? list.find(each => slotKeyOf(each.slot) === splitSlot && each.slot !== selected.slot) : undefined;
  const isSplit = !!secondary;
  const [newSplit, setNewSplit] = useState<string>();
  useEffect(() => {
    // The slot list can still be the old snapshot while a newly created split is being fetched.
    if (newSplit && data?.terminals?.some(each => each.slot === newSplit)) {
      splitWith(newSplit);
      setNewSplit(undefined);
    } else if (data && splitSlot && !secondary) {
      splitWith(null);
    }
  }, [data, newSplit, secondary, splitSlot]);

  // Keep every visited slot mounted so switching terminals preserves Ghostty's canvas & scrollback with zero replay.
  const [visitedKeys, setVisitedKeys] = useState<string[]>(() => [slotKeyOf(selected.slot)]);
  const availableKeys = useMemo(() => new Set(list.map(each => slotKeyOf(each.slot))), [list]);
  useEffect(() => {
    const activeKeys = [slotKeyOf(selected.slot), ...(secondary ? [slotKeyOf(secondary.slot)] : [])];
    setVisitedKeys(current => {
      const kept = current.filter(key => availableKeys.has(key));
      let changed = kept.length !== current.length;
      for (const key of activeKeys) {
        if (!kept.includes(key)) {
          kept.push(key);
          changed = true;
        }
      }
      return changed ? kept : current;
    });
  }, [selected.slot, secondary?.slot, availableKeys]);

  const [adding, setAdding] = useState(false);
  const refresh = () => invalidateCode(sessionId, ['terminalSlots']);

  async function addShell(openInSplit = false) {
    if (adding) return;
    const slot = crypto.randomUUID();
    setAdding(true);
    try {
      await api.mutate('terminalOpen', {cols: 80, rows: 24, slot, create: true});
      if (openInSplit) setNewSplit(slot);
      else selectSlot(slot);
    } catch (failure) {
      toast('error', codeError(failure));
    } finally {
      refresh();
      setAdding(false);
    }
  }

  function toggleSplit() {
    if (isSplit) {
      splitWith(null);
      return;
    }
    const other = list.find(each => each.slot !== selected.slot);
    if (other) {
      splitWith(slotKeyOf(other.slot));
    } else {
      void addShell(true);
    }
  }

  const slotSummaries = useMemo(() => {
    const byKey = new Map(list.map(each => [slotKeyOf(each.slot), each]));
    return visitedKeys.flatMap(key => {
      const item = byKey.get(key);
      return item ? [item] : [];
    });
  }, [list, visitedKeys]);

  const shellsPicker = list.length > 1 ? (
    <div className="code-terminal__shells" role="group" aria-label={t('Terminals')}>
      {list.map(each => (
        <button
          key={slotKeyOf(each.slot)}
          type="button"
          className="code-terminal__shell"
          aria-label={titleOf(each.number)}
          title={[titleOf(each.number), each.cwd, each.command?.label].filter(Boolean).join(' · ')}
          aria-pressed={selected.slot === each.slot || secondary?.slot === each.slot}
          onClick={() => {
            if (isSplit && each.slot === secondary?.slot) {
              splitWith(slotKeyOf(selected.slot));
              selectSlot(each.slot);
            } else {
              selectSlot(each.slot);
            }
          }}
        >
          {each.number}
        </button>
      ))}
    </div>
  ) : null;

  const addButton = !error ? (
    <CodeIconButton label={t('New terminal')} isDisabled={!data || adding} onClick={() => void addShell(false)}>
      <SquarePlus size={14} strokeWidth={2} aria-hidden />
    </CodeIconButton>
  ) : null;

  const splitButton = !error ? (
    <CodeIconButton
      label={isSplit ? t('Remove split') : t('Split side by side')}
      isPressed={isSplit}
      isDisabled={!data || adding}
      onClick={toggleSplit}
    >
      <Columns2 size={14} strokeWidth={2} aria-hidden />
    </CodeIconButton>
  ) : null;

  const renderSlot = (each: ShellSummary) => {
    const key = slotKeyOf(each.slot);
    const isPrimary = each.slot === selected.slot;
    const isSecondary = secondary?.slot === each.slot;
    const root = each.cwd ?? folder;
    return (
      <TerminalSurface
        key={key}
        slot={each.slot}
        isVisible={panelVisible && (isPrimary || isSecondary)}
        shouldFocus={panelVisible && panelFocus && isPrimary}
        title={titleOf(each.number)}
        label={root?.split('/').filter(Boolean).at(-1) ?? label}
        shells={isPrimary ? shellsPicker : null}
        addShell={isPrimary ? addButton : null}
        splitToggle={isPrimary ? splitButton : null}
        folder={root}
        onClose={() => {
          if (isSecondary) splitWith(null);
          else if (isPrimary) {
            if (secondary || each.slot) selectSlot(secondary?.slot ?? null);
            splitWith(null);
          }
          refresh();
        }}
      />
    );
  };

  // Always keep the same wrapper element so adding a second visited slot or toggling split never remounts existing Ghostty canvases.
  const renderedSlots = slotSummaries.length ? slotSummaries : [selected];
  return (
    <div className={isSplit ? 'code-terminal-panes code-terminal-panes--split' : 'code-terminal-panes'}>
      {renderedSlots.map(renderSlot)}
    </div>
  );
}

type Shown = {term: import('ghostty-web').Terminal; fit: import('ghostty-web').FitAddon; pageMono: string};

/** Ghostty measures the viewport from the bottom and follows each write.
 * Save the top row only while reading history. Both write and fit are synchronous,
 * so restoring before paint keeps the same row even when the grid grows. */
function keepReadingPosition(term: Shown['term'], update: () => void) {
  const back = term.getViewportY();
  if (!back || term.buffer.active.type !== 'normal') return update();
  const top = term.getScrollbackLength() - back;
  update();
  if (term.buffer.active.type === 'normal') term.scrollToLine(Math.max(0, term.getScrollbackLength() - top));
}

function fitTerminal({term, fit}: Shown) {
  keepReadingPosition(term, () => fit.fit());
}

/** Search results count logical lines; the grid counts rows, including soft
 * wraps. Check the usual one-line case first, and only look farther when the
 * shell has wrapped, redrawn, or dropped history. Read actual cells so a wide
 * glyph or a tab need not occupy one column. */
function matchRow(term: Shown['term'], match: ScrollbackMatch) {
  const buffer = term.buffer.active;
  const rows = buffer.length;
  const expected = Math.min(rows - 1, match.line - 1);
  if (match.col >= match.text.length) return expected; // Server previews can be shorter than the line.
  const rowAt = (index: number) => {
    let offset = 0;
    for (let row = index; row < rows; row++) {
      const text = buffer.getLine(row)?.translateToString();
      if (!text || !match.text.startsWith(text, offset)) return;
      offset += text.length;
      if (offset > match.col) return row;
    }
  };
  for (let distance = 0; distance < rows; distance++) {
    if (expected + distance < rows) {
      const row = rowAt(expected + distance);
      if (row !== undefined) return row;
    }
    if (distance && expected >= distance) {
      const row = rowAt(expected - distance);
      if (row !== undefined) return row;
    }
  }
  return expected;
}

/** A look, on an open terminal, once its font has loaded: Ghostty re-measures its grid for a new font, size or line
 * height, then the fit gives the shell the rows and columns that now fit. Only what changed is set. */
async function applyLook(open: Shown, look: TerminalLook, isCurrent: () => boolean) {
  const {term, pageMono} = open;
  const fontFamily = terminalFontFamily(look.font, pageMono);
  await loadTerminalFont(look.fontSize, fontFamily);
  if (!isCurrent()) return;
  const options = term.options;
  const grid = options.fontFamily !== fontFamily || options.fontSize !== look.fontSize || options.lineHeight !== look.lineHeight;
  if (options.fontFamily !== fontFamily) options.fontFamily = fontFamily;
  if (options.fontSize !== look.fontSize) options.fontSize = look.fontSize;
  if (options.lineHeight !== look.lineHeight) options.lineHeight = look.lineHeight;
  if (options.cursorStyle !== look.cursor) options.cursorStyle = look.cursor;
  if (options.cursorBlink !== look.cursorBlink) options.cursorBlink = look.cursorBlink;
  if (grid) fitTerminal(open);
}

/** What a terminal needs from the page around it: a chat's Code host, or setup's, whose terminal is the account's own and
 * belongs to no chat (`chat` absent: no Add selection to message). */
export type TerminalHost = Pick<CodeHost, 'api' | 'sessionId' | 'toast'> & {chat?: CodeHost['chat']};

/** An open shell with Ghostty's terminal emulator, WebSocket streaming (with HTTP fallback), and scrollback ⌘F search. */
export function TerminalSurface({
  host,
  title,
  label,
  folder,
  slot,
  isVisible,
  shouldFocus = isVisible,
  shells,
  addShell,
  splitToggle,
  onClose,
}: {
  shells: ReactNode;
  addShell: ReactNode;
  splitToggle: ReactNode;
  title: string;
  label: string | undefined;
  folder: string | undefined;
  slot: string | null;
  isVisible: boolean;
  shouldFocus?: boolean;
  onClose(): void;
  /** Outside a chat's Code host (setup): the host to use. */
  host?: TerminalHost;
}) {
  const context = useContext(CodeHostContext);
  const {api, sessionId, chat, toast} = host ?? context!;
  const section = useRef<HTMLElement>(null);
  const place = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [view, setView] = useState<TerminalView>(TERMINAL_VIEW_INITIAL);
  const [generation, setGeneration] = useState(0);
  const [chips, setChips] = useState<Chips>(NO_CHIPS);
  const [liveCwd, setLiveCwd] = useState<string | undefined>();
  const [selection, setSelection] = useState<{text: string; first: number; last: number}>();
  const [isFinding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findAt, setFindAt] = useState(0);
  const scrollbackRef = useRef<string[]>([]);
  /** The output of the last command that failed, kept as it ends (`failureOf` names it), for the failed chip. */
  const failedRef = useRef<{failure: string} & CommandOutput>(undefined);
  const [scrollbackVersion, setScrollbackVersion] = useState(0);
  const isFindingRef = useRef(isFinding);
  isFindingRef.current = isFinding;
  const [remoteMatches, setRemoteMatches] = useState<{query: string; matches: ScrollbackMatch[]} | undefined>();
  const pendingSearch = useRef<{id: string; query: string} | undefined>(undefined);
  const shouldFocusRef = useRef(shouldFocus);
  shouldFocusRef.current = shouldFocus;

  // The look Settings › Developers › Terminal chooses: read as the terminal opens, and applied to it live after.
  const look = useTerminalLook();
  const lookNow = useRef(look);
  lookNow.current = look;
  const titleNow = useRef(title);
  titleNow.current = title;
  const shown = useRef<Shown>(undefined);

  useEffect(() => {
    const target = slot ? {slot} : {};
    const host = place.current;
    const surface = section.current;
    if (!host || !surface) return;
    let isDisposed = false;
    let term: import('ghostty-web').Terminal | undefined;
    const priorFocus = document.activeElement;
    let observer: ResizeObserver | undefined;
    let offset = 0;
    let state = TERMINAL_VIEW_INITIAL;
    let typed = '';
    let isSending = false;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let socket: WebSocket | undefined;
    let useHttpFallback = false;
    let hadWebSocket = false;
    // Where the running command's output starts: a line counted from the first the shell wrote, which the ring may let go.
    let marks = NO_CHIPS;
    let commandStart: number | undefined;
    let dropped = 0;
    const cleanups: (() => void)[] = [];
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    const displayOutput = (chunk: string, reset?: boolean) => {
      const screen = term;
      if (!screen || (!chunk && !reset)) return;
      if (reset) {
        scrollbackRef.current = [];
        dropped = 0;
        commandStart = undefined;
        setSelection(undefined);
        pendingSearch.current = undefined;
        setRemoteMatches(undefined);
        screen.reset();
        screen.scrollToBottom();
      }
      if (chunk) keepReadingPosition(screen, () => screen.write(chunk));
      dropped += pushScrollback(scrollbackRef.current, chunk) ?? 0;
      if (isFindingRef.current) setScrollbackVersion(v => v + 1);
    };

    // A command starting marks where its output begins (after the line it was typed on); one that ends in failure keeps
    // that output for the chat.
    const noteChips = (next: Chips) => {
      const before = marks;
      if (before.command?.label === next.command?.label && before.last?.at === next.last?.at && before.last?.label === next.last?.label) return;
      marks = next;
      setChips(next);
      const lines = scrollbackRef.current;
      if (next.command && next.command.label !== before.command?.label) commandStart = dropped + (lines.at(-1) ? lines.length : Math.max(0, lines.length - 1));
      const {last} = next;
      if (last && typeof last.exitCode === 'number' && last.exitCode !== 0 && failureOf(last) !== (before.last && failureOf(before.last))) {
        failedRef.current = {failure: failureOf(last), ...commandOutput(lines, commandStart === undefined ? undefined : Math.max(0, commandStart - dropped))};
        commandStart = undefined;
      }
    };

    const step = (event: TerminalEvent): TerminalEffect[] => {
      const result = terminalViewNext(state, event);
      if (state !== result.state) setView(result.state);
      state = result.state;
      return result.effects;
    };

    // Keys wait until the shell is there; over WebSocket they stream immediately, over HTTP they chunk at TERMINAL_WRITE_MAX.
    const flush = async () => {
      if (isSending) return;
      isSending = true;
      while (typed && !isDisposed && state.phase === 'live') {
        let size = Math.min(typed.length, TERMINAL_WRITE_MAX);
        if (size < typed.length && /[\ud800-\udbff]/.test(typed[size - 1]!)) size -= 1;
        const data = typed.slice(0, size);
        typed = typed.slice(size);
        if (socket && socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(JSON.stringify({op: 'input', data}));
            continue;
          } catch {
            typed = data + typed;
            break;
          }
        }
        if (!(await api.mutate('terminalWrite', {...target, data}).then(() => true, () => false))) {
          typed = data + typed;
          break;
        }
      }
      isSending = false;
    };

    const sendResize = (cols: number, rows: number) => {
      if (state.phase !== 'live') return;
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({op: 'resize', cols, rows}));
          return;
        } catch {}
      }
      void api.mutate('terminalResize', {...target, cols, rows}).catch(() => {});
    };

    // Attempt WebSocket streaming on `/code/terminal/:sessionId`; resolves `true` once WS takes ownership, or `false` to fall back to HTTP tRPC.
    const tryWebSocket = async (): Promise<boolean> => {
      if (useHttpFallback || !api.socketAddress || typeof WebSocket !== 'function' || !term) return false;
      let address: {url: string; protocol: string};
      try {
        address = await api.socketAddress(`/code/terminal/${encodeURIComponent(sessionId)}`);
      } catch {
        return false;
      }
      if (isDisposed || !term) return true;
      const wsUrl = new URL(address.url);
      wsUrl.searchParams.set('cols', String(term.cols));
      wsUrl.searchParams.set('rows', String(term.rows));
      wsUrl.searchParams.set('since', String(offset));
      wsUrl.searchParams.set('replay', offset > 0 ? '0' : '1');
      if (slot) wsUrl.searchParams.set('slot', slot);
      return await new Promise<boolean>(resolve => {
        let settled = false;
        let readySeen = false;
        let ws: WebSocket;
        const finish = (accepted: boolean) => {
          if (settled) return;
          settled = true;
          resolve(accepted);
        };
        const rejectHandshake = () => {
          if (!hadWebSocket) useHttpFallback = true;
          finish(false);
        };
        try {
          ws = new WebSocket(wsUrl.toString(), address.protocol);
        } catch {
          rejectHandshake();
          return;
        }
        const connectTimeout = setTimeout(() => {
          if (!readySeen) {
            try { ws.close(); } catch {}
            rejectHandshake();
          }
        }, 2_500);
        ws.onmessage = event => {
          if (isDisposed) return;
          let frame: WsServerFrame;
          try {
            frame = JSON.parse(String(event.data)) as WsServerFrame;
          } catch {
            return;
          }
          if (frame.op === 'ready') {
            clearTimeout(connectTimeout);
            readySeen = true;
            hadWebSocket = true;
            socket = ws;
            wsRef.current = ws;
            if (typeof frame.offset === 'number') offset = frame.offset;
            if (frame.cwd) setLiveCwd(frame.cwd);
            if (frame.command !== undefined || frame.last !== undefined) noteChips({command: frame.command ?? null, last: frame.last ?? null});
            if (state.phase === 'live') {
              if (typed) void flush();
            } else {
              const effects = step({type: 'attached', terminal: frame.terminal, started: frame.started ?? true});
              if (effects.some(each => each.type === 'flush')) void flush();
            }
            finish(true);
            return;
          }
          if (frame.op === 'output') {
            if (typeof frame.offset === 'number') offset = frame.offset;
            displayOutput(frame.data ?? '', frame.reset);
            return;
          }
          if (frame.op === 'marks') {
            if (frame.cwd) setLiveCwd(frame.cwd);
            noteChips({command: frame.command ?? null, last: frame.last ?? null});
            return;
          }
          if (frame.op === 'exit') {
            step({type: 'exited', exitCode: frame.exitCode ?? null, data: ''});
            return;
          }
          if (frame.op === 'searchResult' && pendingSearch.current && frame.id === pendingSearch.current.id) {
            setRemoteMatches({query: pendingSearch.current.query, matches: frame.matches ?? []});
            return;
          }
          if (frame.op === 'error') {
            if (!readySeen) {
              clearTimeout(connectTimeout);
              try { ws.close(); } catch {}
              rejectHandshake();
            } else {
              step({type: 'failed', error: frame.message});
            }
          }
        };
        ws.onerror = () => {
          clearTimeout(connectTimeout);
          if (!readySeen) rejectHandshake();
        };
        ws.onclose = () => {
          clearTimeout(connectTimeout);
          if (wsRef.current === ws) wsRef.current = null;
          if (socket === ws) socket = undefined;
          if (!readySeen) {
            rejectHandshake();
            return;
          }
          if (!isDisposed && state.phase !== 'ended') {
            const effects = step({type: 'lost'});
            void perform(effects);
          }
        };
      });
    };

    const perform = async (effects: TerminalEffect[]) => {
      for (const queue = [...effects]; queue.length && !isDisposed; ) {
        const effect = queue.shift()!;
        if (effect.type === 'flush') void flush();
        else if (effect.type === 'reset') displayOutput('', true);
        else if (effect.type === 'write') displayOutput(effect.data);
        else if (effect.type === 'wait') {
          await wait(effect.ms);
          queue.push(effect.next === 'open' ? {type: 'open'} : {type: 'read', replay: false});
        } else if (effect.type === 'open') {
          if (await tryWebSocket()) return;
          if (isDisposed) return;
          // The daemon's own refusal (no such chat, not a repository) ends the drawer; only a lost connection retries.
          let refusal: string | undefined;
          const opened = await api
            .mutate<{terminal: number; started: boolean}>('terminalOpen', {...target, cols: term!.cols, rows: term!.rows})
            .catch(error => ((refusal = isRefusal(error) ? (error as Error).message : undefined), null));
          if (isDisposed) return;
          queue.push(...step(opened ? {type: 'attached', terminal: opened.terminal, started: opened.started} : refusal ? {type: 'failed', error: refusal} : {type: 'lost'}));
        } else if (effect.type === 'read') {
          // If WS dropped mid-session, attempt WS reconnect before falling back to HTTP long-poll.
          if (!useHttpFallback && api.socketAddress && typeof WebSocket === 'function' && await tryWebSocket()) return;
          const result = await fetchFresh<TerminalRead>(api, 'terminalRead', {...target, since: offset, wait: 10_000, ...(state.terminal !== null ? {terminal: state.terminal} : {}), replay: effect.replay}).catch(() => null);
          if (isDisposed) return;
          if (!result) {
            queue.push(...step({type: 'lost'}));
            continue;
          }
          offset = result.offset;
          noteChips({command: result.command ?? null, last: result.last ?? null});
          const read = {terminal: result.terminal, reset: !!result.reset, data: result.data};
          queue.push(...step(result.open && result.running ? {type: 'read', ...read} : {type: 'exited', exitCode: result.exitCode, reset: read.reset, data: read.data}));
        }
      }
    };

    void (async () => {
      const {Terminal, FitAddon, engine} = await loadTerminal();
      if (isDisposed) return;
      const pageMono = getComputedStyle(host).getPropertyValue('--aux-font-mono').trim();
      const opened = lookNow.current, {font, fontSize, lineHeight, cursor, cursorBlink} = opened;
      const fontFamily = terminalFontFamily(font, pageMono);
      // The grid is measured once, as it opens: the font is loaded first, or it would be measured in a fallback's.
      await loadTerminalFont(fontSize, fontFamily);
      if (isDisposed) return;
      const sample = document.createElement('canvas');
      sample.hidden = true;
      sample.width = sample.height = 1;
      sample.style.backgroundColor = 'rgb(from var(--aux-web-content) r g b / 1)';
      surface.append(sample);
      cleanups.push(() => sample.remove());
      const pixels = sample.getContext('2d', {willReadFrequently: true});
      if (!pixels) throw new Error(t('The terminal could not start its display.'));
      const fill = (color: string) => {
        pixels.fillStyle = color;
        pixels.fillRect(0, 0, 1, 1);
        return '#' + Array.from(pixels.getImageData(0, 0, 1, 1).data.slice(0, 3), component => component.toString(16).padStart(2, '0')).join('');
      };
      const preference = window.matchMedia('(prefers-color-scheme: dark)');
      const themeOf = () => {
        const style = getComputedStyle(sample);
        const scheme: 'dark' | 'light' = style.colorScheme === 'dark' || style.colorScheme === 'light' ? style.colorScheme : preference.matches ? 'dark' : 'light';
        return {scheme, theme: terminalTheme(fill(style.color), fill(style.backgroundColor), scheme)};
      };
      let colors = themeOf();
      term = new Terminal({fontFamily, fontSize, lineHeight, cursorStyle: cursor, cursorBlink, theme: colors.theme, colorScheme: colors.scheme, allowTransparency: true, scrollback: SCROLLBACK_MAX_LINES, ghostty: engine});
      const fit = new FitAddon();
      term.loadAddon(fit);
      const open: Shown = {term, fit, pageMono};
      shown.current = open;
      // The chat's shortcuts (⌃` for the terminal itself, chat/keys/keymap.ts) belong to the page, and ⌘F opens scrollback
      // find rather than passing through to the shell.
      term.attachCustomKeyEventHandler(event => {
        if ((event.ctrlKey || event.altKey || event.metaKey) && actionFor(currentKeymap(), event)) return true;
        if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key?.toLowerCase() === 'f') {
          event.preventDefault?.();
          setFinding(true);
          requestAnimationFrame(() => {
            findInputRef.current?.focus();
            findInputRef.current?.select();
          });
          return true;
        }
        return false;
      });
      term.open(host);
      host.tabIndex = -1;
      host.setAttribute('aria-label', titleNow.current);
      term.textarea?.setAttribute('aria-label', titleNow.current);
      fit.fit();
      if (lookNow.current !== opened) void applyLook(open, lookNow.current, () => !isDisposed && shown.current === open);
      term.onData(data => {
        if (term?.getViewportY()) term.scrollToBottom();
        typed += data;
        void flush();
      });
      term.onSelectionChange(() => {
        if (isDisposed) return;
        const range = term?.getSelectionPosition(), text = term?.getSelection();
        setSelection(range && text?.trim() ? {text, first: Math.min(range.start.y, range.end.y) + 1, last: Math.max(range.start.y, range.end.y) + 1} : undefined);
      });
      term.onResize(({cols, rows}) => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => sendResize(cols, rows), 120);
      });
      observer = new ResizeObserver(() => {
        if (host.isConnected && host.clientWidth > 0 && host.clientHeight > 0) fitTerminal(open);
      });
      observer.observe(host);
      const restyle = () => {
        if (!term) return;
        const next = themeOf();
        if (next.scheme !== colors.scheme || next.theme.foreground !== colors.theme.foreground || next.theme.background !== colors.theme.background) {
          term.options.theme = next.theme;
          term.options.colorScheme = next.scheme;
        }
        colors = next;
      };
      const themeWatch = new MutationObserver(restyle);
      preference.addEventListener('change', restyle);
      cleanups.push(() => preference.removeEventListener('change', restyle));
      themeWatch.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-aux-scheme', 'data-aux-glass', 'data-aux-style']});
      cleanups.push(() => themeWatch.disconnect());
      if (shouldFocusRef.current && !isFindingRef.current) term.focus();
      await perform(step({type: 'loaded'}));
    })().catch((error: Error) => (!isDisposed ? void step({type: 'failed', error: error.message}) : undefined));

    return () => {
      isDisposed = true;
      shown.current = undefined;
      clearTimeout(resizeTimer);
      try { socket?.close(); } catch {}
      if (wsRef.current === socket) wsRef.current = null;
      cleanups.forEach(cleanup => cleanup());
      observer?.disconnect();
      const shouldRestoreFocus = document.activeElement === document.body || host.contains(document.activeElement);
      term?.dispose();
      if (shouldRestoreFocus && priorFocus instanceof HTMLElement && priorFocus.isConnected && priorFocus !== document.body) priorFocus.focus();
    };
  }, [sessionId, generation, slot]);

  // Refit and focus cleanly when a persistent slot becomes visible again (zero unmount/replay).
  useEffect(() => {
    if (!isVisible) return;
    const open = shown.current;
    const host = place.current;
    if (!open || !host) return;
    const frame = requestAnimationFrame(() => {
      if (!host.isConnected || !host.clientWidth || !host.clientHeight) return;
      fitTerminal(open);
      if (shouldFocus && !isFindingRef.current) open.term.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isVisible, shouldFocus]);

  useEffect(() => {
    place.current?.setAttribute('aria-label', title);
    shown.current?.term.textarea?.setAttribute('aria-label', title);
  }, [title]);

  useEffect(() => {
    const open = shown.current;
    if (!open) return;
    let isCurrent = true;
    void applyLook(open, look, () => isCurrent && shown.current === open);
    return () => void (isCurrent = false);
  }, [look.font, look.fontSize, look.lineHeight, look.cursor, look.cursorBlink]);

  // ⌘F listener when focus is anywhere inside this visible terminal pane.
  useEffect(() => {
    if (!isVisible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'f' || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const surface = section.current;
      if (!surface || !document.activeElement || !surface.contains(document.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      setFinding(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isVisible]);

  // Query server-side scrollback search over WS when available; always backed by instant local scrollback index.
  useEffect(() => {
    if (!isFinding || !findQuery.trim()) {
      setRemoteMatches(undefined);
      pendingSearch.current = undefined;
      return;
    }
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const id = crypto.randomUUID();
    pendingSearch.current = {id, query: findQuery};
    try {
      ws.send(JSON.stringify({op: 'search', id, query: findQuery, limit: 500}));
    } catch {}
  }, [isFinding, findQuery]);

  const localMatches = useMemo(() => (isFinding && findQuery ? searchScrollback(scrollbackRef.current, findQuery) : []), [isFinding, findQuery, scrollbackVersion]);
  const matches = remoteMatches && remoteMatches.query === findQuery ? remoteMatches.matches : localMatches;
  const activeMatchIndex = matches.length ? Math.min(findAt, matches.length - 1) : -1;
  const currentMatch = activeMatchIndex >= 0 ? matches[activeMatchIndex] : undefined;

  useEffect(() => {
    const term = shown.current?.term;
    if (!term || !currentMatch || term.buffer.active.type !== 'normal') return;
    // Find numbers rows from one at the top. Ghostty's scrollToLine takes
    // a distance back from the bottom, with zero at the live prompt.
    const top = Math.max(0, matchRow(term, currentMatch) - Math.floor(term.rows / 2));
    term.scrollToLine(Math.max(0, term.getScrollbackLength() - top));
  }, [currentMatch?.line, currentMatch?.col, currentMatch?.text, findQuery]);

  const closeFind = () => {
    setFinding(false);
    setFindQuery('');
    setFindAt(0);
    setRemoteMatches(undefined);
    shown.current?.term.focus();
  };

  const hasEnded = view.phase === 'ended';
  const terminal = view.terminal;
  const displayFolder = liveCwd ?? folder;
  const displayLabel = liveCwd?.split('/').filter(Boolean).at(-1) ?? label;
  const sendFailed = async () => {
    const last = chips.last;
    if (!chat || !last || typeof last.exitCode !== 'number') return;
    const kept = failedRef.current;
    const output = kept?.failure === failureOf(last) ? kept : commandOutput(scrollbackRef.current);
    try {
      const isAttached = isLongOutput(output.text) && terminal !== null;
      if (isAttached) await attachToChat(chat, [terminalExcerpt({terminal, folder: displayFolder, range: {first: output.first, last: output.last}, text: output.text})]);
      chat.addDraft(failedCommandDraft({label: last.label, exitCode: last.exitCode, cwd: displayFolder, output: output.text, isAttached}));
      focusMainComposer();
      toast('success', t('Failed command added to chat draft.'));
    } catch (failure) {
      toast('error', codeError(failure));
    }
  };
  const note = (text: string) => (
    <span className="code-terminal__note" role="status">
      {text}
    </span>
  );

  return (
    <section
      ref={section}
      aria-label={title}
      hidden={!isVisible}
      className={isVisible ? 'code-terminal' : 'code-terminal-parked'}
    >
      <div className="code-terminal__bar">
        {shells}
        {displayLabel ? (
          <span className="code-terminal__note" title={displayFolder}>
            {displayLabel}
          </span>
        ) : null}
        {hasEnded ? null : <TerminalChips chips={chips} onSendFailed={chat ? () => void sendFailed() : undefined} />}
        <span className="code-card__space" />
        {hasEnded && view.error ? note(codeError(view.error)) : null}
        {hasEnded && !view.error && view.exitCode === null ? note(t('Ended')) : null}
        {hasEnded && !view.error && view.exitCode !== null ? note(t('Exited with {1}', view.exitCode)) : null}
        {!hasEnded && view.phase === 'disconnected' && view.failures > 1 ? note(t('Reconnecting…')) : null}
        <CodeIconButton
          label={t('Find')}
          isPressed={isFinding}
          onClick={() => {
            setFinding(open => !open);
            requestAnimationFrame(() => findInputRef.current?.focus());
          }}
        >
          <Search size={14} strokeWidth={2} aria-hidden />
        </CodeIconButton>
        {selection && terminal !== null && chat ? (
          <CodeIconButton
            label={t('Add selection to message')}
            onClick={() => {
              const {text, first, last} = selection;
              void attachToChat(chat, [terminalExcerpt({terminal, folder: displayFolder, range: {first, last}, text})]);
            }}
          >
            <Paperclip size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : null}
        {splitToggle}
        {addShell}
        {hasEnded ? (
          <CodeIconButton
            label={t('Start a new shell')}
            onClick={() => {
              setSelection(undefined);
              scrollbackRef.current = [];
              pendingSearch.current = undefined;
              setRemoteMatches(undefined);
              if (isFindingRef.current) setScrollbackVersion(v => v + 1);
              setView(TERMINAL_VIEW_INITIAL);
              setGeneration(value => value + 1);
            }}
          >
            <RotateCcw size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : (
          <CodeIconButton
            label={t('End the shell')}
            onClick={() => {
              const ws = wsRef.current;
              if (ws && ws.readyState === WebSocket.OPEN) {
                try { ws.send(JSON.stringify({op: 'close'})); } catch {}
              }
              void api.mutate('terminalClose', slot ? {slot} : undefined).then(onClose, error => toast('error', codeError(error)));
            }}
          >
            <Trash2 size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        )}
      </div>
      {isFinding ? (
        <div className="code-inline-find code-terminal__find" role="search">
          <input
            ref={findInputRef}
            className="kit-input code-inline-find__input"
            type="text"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            aria-label={t('Find in terminal')}
            placeholder={t('Find in terminal')}
            value={findQuery}
            onChange={event => {
              setFindQuery(event.target.value);
              setFindAt(0);
            }}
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
              {matches.length ? `${activeMatchIndex + 1}/${matches.length}` : '0/0'}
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
      {isFinding && currentMatch ? (
        <div className="code-terminal__match-preview" aria-live="polite">
          <span className="code-muted code-tabular">{t('Line {1}', currentMatch.line)}</span>
          <code className="aux-ltr">
            {currentMatch.text.slice(0, currentMatch.col)}
            <mark className="code-file__match" data-current>{currentMatch.text.slice(currentMatch.col, currentMatch.col + currentMatch.length)}</mark>
            {currentMatch.text.slice(currentMatch.col + currentMatch.length)}
          </code>
        </div>
      ) : null}
      <div ref={place} aria-busy={view.phase === 'loading' || view.phase === 'attaching'} className={isVisible ? 'aux-terminal code-terminal__screen' : 'aux-terminal code-terminal__screen-parked'} />
    </section>
  );
}
