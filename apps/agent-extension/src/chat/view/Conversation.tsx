import {ChevronDown, ChevronRight, ChevronUp, X} from 'lucide-react';
import {memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type Ref, type UIEvent, type WheelEvent} from 'react';
import {createPortal} from 'react-dom';
import type {Row} from '../rows.ts';
import type {ToolResultMessage} from '../messages.ts';
import type {History} from '../session/transcript-pages.ts';
import {CHAT_LINE_HEIGHTS, useChatLineHeight} from '../frame/chat-width.ts';
import {runOf, targetMessageKey, type MessageTarget} from '../runs.ts';
import {RowActionsContext} from './row-actions.ts';
import {afterResize, follow, freezeAbove, keepsBottomInView, offsetKeeping, OPENED, showJumpToLatest, turnHeights, type FollowEvent, type FollowState} from '../scroll.ts';
import {subagentSummary, SubagentsContext} from './SubagentRows.tsx';
import {RowView} from './Rows.tsx';
import {FindContext, SuspensionContext, TurnEndContext, type Suspension} from './Run.tsx';
import {FileActionsContext, TurnInlineImagesContext} from './changed-files.ts';
import {displayedImagePathsOfItems} from './image-gen.ts';
import {useVisibilityMode} from '../frame/tool-visibility.ts';
import {filterRunForVisibility, VisibilityModeContext} from './VisibilityMode.ts';
import {daySeparator, findMatches, foldOf, opener, workedFor, RAIL_FROM_TURNS, RAIL_ROOM_PX, turnPreview, turnQuestion, turnsOf, turnTime, type MarkdownText, type Turn} from './turns.ts';
import {keptWindow} from './window.ts';
import {placeOf, shiftFor, type Place} from './place.ts';
import {t} from '../../strings/t.ts';
import {isElementRtl} from '../../strings/dir.ts';
import {normalFind, watchRenderedMatch} from './find.ts';
import {FinalDetailsContext, MessageDetailsContext, useMessageDetails} from './message-details.ts';
import {useHeld} from './use-held.ts';

const HISTORY_CONTROL_PX = 36;
/** A glide to the bottom closes 63% of its gap in this time, and 95% in three times it. */
const GLIDE_MS = 70;
const ACTIVITY_LABEL_MS = 1_000;
const SCROLLING_KEYS: readonly string[] = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '];

/** Seconds since a time, counted while `isTicking`. */
function useElapsed(since: number | undefined, isTicking: boolean): number | undefined {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!isTicking) return;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, [isTicking]);
  return since === undefined ? undefined : now - since;
}

/** "Worked for …" over a finished turn's steps and what they did; "Working for …" while it runs (6.4). `onNear`: the
 * pointer or focus reached the line, so what opening it shows can be read before the click. */
function FoldLine({fold, compact, isOpen, onToggle, onNear}: {compact: boolean; fold: NonNullable<ReturnType<typeof foldOf>>; isOpen: boolean; onToggle(): void; onNear(): void}) {
  const children = subagentSummary(fold.spawns, useContext(SubagentsContext)?.items);
  const isWorking = fold.isRunning || children.running > 0;
  const elapsed = useElapsed(fold.startedAt, isWorking);
  const heldAction = useHeld(fold.action, ACTIVITY_LABEL_MS);
  // A message's time is when it began; the run's record says when the turn ended (sessions.listRuns).
  const finishedAt = Date.parse(runOf(useContext(RowActionsContext)?.rowIndex, fold.endKey)?.finishedAt ?? '');
  // Until the stored run arrives, use the finish this view witnessed. The last message may have started seconds earlier.
  const wasWorking = useRef(isWorking);
  const [observedEnd, setObservedEnd] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (wasWorking.current && !isWorking) setObservedEnd(Date.now());
    wasWorking.current = isWorking;
  }, [isWorking]);
  const end = Number.isFinite(finishedAt) ? finishedAt : observedEnd;
  const ms = end !== undefined && fold.startedAt !== undefined ? end - fold.startedAt : fold.ms;
  if (compact && !isWorking) return null;
  if (!fold.hasMore) return isWorking || observedEnd !== undefined || (ms !== undefined && ms >= 1_000)
    ? <span className="chat-fold chat-fold--waiting">{isWorking ? t('Working for {1}', workedFor(elapsed)) : t('Worked for {1}', workedFor(ms))}</span> : null;
  const time = isWorking ? t('Working for {1}', workedFor(elapsed)) : fold.hasOnlyThought ? t('Thought for {1}', workedFor(ms)) : t('Worked for {1}', workedFor(ms));
  const live = isWorking ? heldAction || children.activity : '';
  return (
    <button type="button" className="chat-fold" aria-expanded={isOpen} onPointerEnter={onNear} onFocus={onNear} onClick={event => {
      const line = event.currentTarget;
      onToggle();
      // An expanded summary moves from under the reply to the head of its steps. Keep it in reach on long answers.
      requestAnimationFrame(() => line.scrollIntoView({block: 'nearest'}));
    }}>
      {fold.spawns.length > 0 && <span className="chat-step__aux-mark" aria-hidden />}
      <span className="chat-fold__time" key={live || (isWorking ? 'elapsed' : 'finished')}>{live || time}</span>
      {!live && !isWorking && fold.did ? <span className="chat-fold__label" title={fold.did}>· {fold.did}</span> : null}
      {!live && !isWorking && fold.verify ? (() => {
        const failedCount = fold.verify.checks.filter(c => !c.passed).length;
        return (
          <span className={`chat-fold__verify${fold.verify.passed ? '' : ' chat-fold__verify--failed'}`}>
            · {fold.verify.passed
              ? t('Verified {1}/{2}', fold.verify.checks.length, fold.verify.checks.length)
              : failedCount === 1
                ? t('1 check failed')
                : t('{1} checks failed', failedCount)}
          </span>
        );
      })() : null}
      {children.counts && <span className="chat-fold__counts">· {children.counts}</span>}
      <ChevronRight className="chat-fold__chevron" size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** A provider can take time to emit the first displayable block. */
function WaitingForReply({since}: {since: number | undefined}) {
  const elapsed = useElapsed(since, true);
  return <span className="chat-fold chat-fold--waiting">{t('Working for {1}', workedFor(elapsed))}</span>;
}

/** The results of a turn's steps that its page left without their output (`outputOmitted`). */
const omittedResults = (turn: Turn): ToolResultMessage[] => turn.rows.flatMap(row => row.type !== 'assistant-activity' ? [] : row.items.flatMap(item =>
  item.kind !== 'steps' ? [] : item.steps.flatMap(step => step.kind !== 'tool' ? [] : [step, ...step.interactions].flatMap(part => part.result?.outputOmitted ? [part.result] : []))));

const TurnView = memo(function TurnView({turn, isActive, pulsing, separator, find, observeTurn, onRowDrawn}: {turn: Turn; isActive: boolean; pulsing: boolean; separator: string | undefined; find: string; observeTurn: (node: HTMLElement) => () => void; onRowDrawn: ((key: string) => void) | undefined}) {
  const element = useRef<HTMLDivElement>(null);
  const visibilityMode = useContext(VisibilityModeContext);
  const hasFiles = Boolean(useContext(FileActionsContext));
  const fold = useMemo(() => foldOf(turn), [turn]);
  // Keep tool output available on demand while the answer remains in view.
  const [chosen, setChosen] = useState<boolean>();
  const isOpen = !!find || (chosen ?? false);
  const shown = fold && !isOpen ? fold.folded : turn.rows;
  // A finished turn's tool output is read when its line is neared or it opens; its steps draw at once either way.
  const loadToolOutput = useContext(RowActionsContext)?.loadToolOutput;
  const readOutput = useCallback(() => {
    const omitted = omittedResults(turn);
    if (omitted.length) loadToolOutput?.(omitted);
  }, [turn, loadToolOutput]);
  // What opened the turn (the person's message, or a goal they set) stands above its fold line.
  const asked = shown.findIndex(row => row.type !== 'user-message' && !opener(row));
  const foldAt = asked < 0 ? shown.length : asked;
  // The turn's final run shows the files the turn changed (9.6).
  const last = shown.findLast(row => row.type === 'assistant-activity');
  const endKey = last?.key;
  const details = useState(false);
  const pinned = useContext(MessageDetailsContext);
  // Never tuck away active work, a failed check, an open drawer, or the only way to inspect a turn without a reply.
  const compact = !fold?.isRunning && !isOpen && !pinned.has('work') && last?.items.at(-1)?.kind === 'content' && !fold?.spawns.length && fold?.verify?.passed !== false;
  const inlineImages = useMemo(() => {
    const paths: string[] = [];
    for (const row of shown) {
      if (row.type !== 'assistant-activity') continue;
      const isTurnEnd = row.key === endKey && row.items.at(-1)?.kind === 'content';
      const visible = filterRunForVisibility(row.items, {mode: visibilityMode, isStreaming: row.isStreaming, isTurnEnd, found: find});
      paths.push(...displayedImagePathsOfItems(visible.items, hasFiles));
    }
    return paths;
  }, [shown, endKey, visibilityMode, find, hasFiles]);
  useEffect(() => {
    const node = element.current;
    return node ? observeTurn(node) : undefined;
  }, [observeTurn]);
  // Keep … under the pointer when revealing details. A keyed line keeps the observed finish time when it moves.
  const content = shown.map(row => <RowView key={row.key} row={row} onDrawn={onRowDrawn} />);
  if (fold) {
    content.splice(compact ? content.length : foldAt, 0,
      <FoldLine key="fold" fold={fold} compact={compact && !details[0]} isOpen={isOpen} onToggle={() => (readOutput(), setChosen(!isOpen))} onNear={readOutput} />);
  } else if (isActive && turn.rows.at(-1) && opener(turn.rows.at(-1)!)) {
    content.splice(foldAt, 0, <WaitingForReply key="waiting" since={turnTime(turn)} />);
  }
  // In Show all, identify the disclosure when it's the only way to see this turn's tool activity.
  const work = compact && visibilityMode === 'show-all' && fold?.hasMore ? fold.did : undefined;
  return (
    <FinalDetailsContext value={{state: details, work}}>
    <TurnEndContext value={endKey}>
    <TurnInlineImagesContext value={inlineImages}>
    <FindContext value={find}>
    <div ref={element} className="chat-turn" data-turn={turn.key} data-jump-pulse={pulsing ? '' : undefined}>
      {separator ? (
        <div className="chat-day" role="separator">
          {separator}
        </div>
      ) : null}
      {content}
    </div>
    </FindContext>
    </TurnInlineImagesContext>
    </TurnEndContext>
    </FinalDetailsContext>
  );
});

type RailMark = {key: string; question: string};

const RailMarkers = memo(function RailMarkers({marks, onShow, onHide, onJump}: {
  marks: readonly RailMark[]; onShow(key: string, marker: HTMLElement): void; onHide(): void; onJump(key: string): void;
}) {
  return <div className="chat-rail__markers">
    {marks.map(({key, question}, index) => (
      <button
        key={key}
        type="button"
        className="chat-rail__marker"
        aria-label={question || t('Turn {1}', index + 1)}
        onPointerEnter={event => onShow(key, event.currentTarget)}
        onFocus={event => onShow(key, event.currentTarget)}
        onBlur={onHide}
        onClick={() => onJump(key)}
      />
    ))}
  </div>;
});

/** A preview shows the current activity for the one hovered or focused turn. */
function TurnRail({turns, marks, onJump}: {turns: readonly Turn[]; marks: readonly RailMark[]; onJump(key: string): void}) {
  const [previewed, setPreviewed] = useState<{key: string; top: number; left: number; anchorLeft: number; anchorRight: number; rtl: boolean}>();
  const previewElement = useRef<HTMLDivElement>(null);
  const previewedTurn = previewed ? turns.find(turn => turn.key === previewed.key) : undefined;
  const preview = useMemo(() => previewedTurn && turnPreview(previewedTurn), [previewedTurn]);
  useLayoutEffect(() => {
    const element = previewElement.current;
    if (!previewed || !element) return;
    const position = () => {
      const bounds = element.getBoundingClientRect();
      const desired = previewed.rtl ? previewed.anchorLeft - bounds.width - 12 : previewed.anchorRight + 12;
      element.style.left = `${Math.max(8, Math.min(desired, document.documentElement.clientWidth - bounds.width - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(previewed.top - bounds.height / 2, document.documentElement.clientHeight - bounds.height - 8))}px`;
    };
    position();
    const observer = new window.ResizeObserver(position);
    observer.observe(element);
    window.addEventListener('resize', position);
    return () => { observer.disconnect(); window.removeEventListener('resize', position); };
  }, [previewed, !!preview]);
  const show = useCallback((key: string, marker: HTMLElement) => {
    const box = marker.getBoundingClientRect();
    const rtl = isElementRtl(marker);
    setPreviewed({key, top: box.top + box.height / 2, left: rtl ? box.left - 12 : box.right + 12, anchorLeft: box.left, anchorRight: box.right, rtl});
  }, []);
  const hide = useCallback(() => setPreviewed(undefined), []);
  return (
    <nav className="chat-rail" aria-label={t('Turns')} onPointerLeave={hide}>
      <RailMarkers marks={marks} onShow={show} onHide={hide} onJump={onJump} />
      {preview && previewed ? createPortal(
        <div ref={previewElement} className="chat-rail__preview" style={{top: previewed.top, left: previewed.left}} aria-hidden>
          <p className="chat-rail__question">{preview.question}</p>
          {preview.first ? <p className="chat-rail__did">{preview.first}</p> : null}
          {preview.last ? <p className="chat-rail__did">{preview.last}</p> : null}
        </div>, document.body,
      ) : null}
    </nav>
  );
}

const FIND_LIMIT = 200;

/** The conversation ⌘F finds in: the one whose chat (its nearest `data-chat-region`, else itself) holds the focus,
 * else the first shown on the page. One out of reach (inert: New Tab's New chat while Home shows) is not shown, so ⌘F
 * there is the browser's. */
export function findsFor(page: Document): Element | undefined {
  const shown = Array.from(page.querySelectorAll('.chat-conversation')).filter(each => !each.closest('[hidden], [inert]'));
  const focused = page.activeElement;
  return shown.find(each => focused && (each.closest('[data-chat-region]') ?? each).contains(focused)) ?? shown[0];
}

/** Scroll to the selected match, then keep it highlighted while its content settles. */
function highlight(list: HTMLElement, turnKey: string, needle: string, occurrence: number, role?: MessageTarget['role']) {
  const registry = globalThis.CSS?.highlights;
  let hasScrolled = false;
  const stop = watchRenderedMatch(list, turnKey, needle, occurrence, range => {
    if (!range) return clearHighlight();
    if (!hasScrolled) {
      range.startContainer.parentElement?.scrollIntoView({block: 'center'});
      hasScrolled = true;
    }
    if (registry && typeof Highlight !== 'undefined') registry.set('aux-find', new Highlight(range));
  }, role);
  return () => {
    stop();
    clearHighlight();
  };
}
const clearHighlight = () => (globalThis as {CSS?: {highlights?: Map<string, unknown>}}).CSS?.highlights?.delete('aux-find');

/** The find bar over the transcript (8). */
function FindBar({field, count, at, query, history, markdownStatus, onRetry, onQuery, onMove, onClose}: {history?: History | undefined; markdownStatus: 'loading' | 'failed' | 'ready'; onRetry(): void; field: Ref<HTMLInputElement>; count: number; at: number; query: string; onQuery(query: string): void; onMove(step: 1 | -1): void; onClose(): void}) {
  const historyError = history?.hasOlder ? history.error : undefined;
  const error = historyError || (markdownStatus === 'failed' ? t('Something went wrong') : undefined);
  const pending = history?.hasOlder ? t('Searching history…') : markdownStatus === 'loading' ? t('Loading…') : undefined;
  return (
    <div className="chat-find" role="search">
      <input
        ref={field}
        className="chat-find__field"
        autoFocus
        placeholder={t('Find in chat')}
        aria-label={t('Find in chat')}
        maxLength={FIND_LIMIT}
        value={query}
        onChange={event => onQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') return event.preventDefault(), onClose();
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) return event.preventDefault(), onMove(event.shiftKey ? -1 : 1);
        }}
      />
      {query.trim() && (error ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" title={error} onClick={onRetry}>{t('Retry')}</button>
      ) : (
        <span role="status" className="chat-find__count" data-none={!pending && count === 0 || undefined}>
          {pending ?? (count ? `${at + 1}/${count}` : '0/0')}
        </span>
      ))}
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Previous match')} disabled={!count} onClick={() => onMove(-1)}>
        <ChevronUp size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Next match')} disabled={!count} onClick={() => onMove(1)}>
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Close')} onClick={onClose}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}

export type ConversationProps = {
  /** The rail of turns; the agent panel has none. */
  hasTurnRail?: boolean;
  target?: MessageTarget | undefined;
  rows: readonly Row[];
  history?: History;
  loadEarlier?(all?: boolean): Promise<void>;
  isStreaming: boolean;
  suspension?: Suspension | undefined;
  /** The height to assume before the list has been measured. */
  initialViewport?: number;
  /** Called each time a row is drawn; the tests count on it that an event redraws only the rows it touched. */
  onRowDrawn?: (key: string) => void;
  /** Called each time the list itself is drawn; the tests count on it that typing does not draw it. */
  onListDrawn?: () => void;
  /** Told when the list is, or is no longer, scrolled away from its bottom: the host shows "Scroll to bottom". */
  onAwayFromBottom?: (isAway: boolean) => void;
  /** Given the way to the bottom, for that button. */
  scrollToBottomRef?: {current: (() => void) | null};
};

export function Conversation({hasTurnRail = false, target, rows, history, loadEarlier, isStreaming, suspension, initialViewport = 800, onRowDrawn, onListDrawn, onAwayFromBottom, scrollToBottomRef}: ConversationProps) {
  const visibilityMode = useVisibilityMode();
  onListDrawn?.();
  const lineHeight = CHAT_LINE_HEIGHTS[useChatLineHeight()];
  const scroller = useRef<HTMLDivElement>(null);
  const previousTurns = useRef<Turn[]>([]);
  const turns = useMemo(() => (previousTurns.current = turnsOf(rows, previousTurns.current)), [rows]);
  const rowIndex = useContext(RowActionsContext)?.rowIndex;
  const messageKey = useMemo(() => target && targetMessageKey(rowIndex, target), [target, rowIndex]);
  const linkedTurn = useMemo(() => messageKey ? turns.findIndex(turn => turn.rows.some(row =>
    row.key === messageKey || (row.type === 'assistant-activity' && `assistant:${row.timestamp}` === messageKey))) : -1, [turns, messageKey]);
  const linkedKey = turns[linkedTurn]?.key;
  const [measured, setMeasured] = useState<ReadonlyMap<string, number>>(new Map());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(initialViewport);
  const [following, send] = useReducer(follow, OPENED);
  const [pulse, setPulse] = useState<{turn: string}>();
  // The day the list was drawn on: separators say "Today" against it. Recompute only when the turn list shape changes
  // (not on every streaming token) so daySeparator stays stable while tokens arrive.
  const firstTurnKey = turns[0]?.key;
  const now = useMemo(() => Date.now(), [turns.length, firstTurnKey]);
  const column = useRef<HTMLDivElement>(null);
  const [isFinding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findAt, setFindAt] = useState(0);
  const findField = useRef<HTMLInputElement>(null);
  const beforeFind = useRef<Element | null>(null);
  const [markdown, setMarkdown] = useState<MarkdownText | 'failed'>();
  useEffect(() => {
    if (!isFinding || markdown) return;
    let current = true;
    void import('./markdown-search.ts').then(({markdownText}) => {
      if (current) setMarkdown(() => markdownText);
    }, () => {
      if (current) setMarkdown('failed');
    });
    return () => { current = false; };
  }, [isFinding, markdown]);
  // Find looks through every turn's tool output, which pages of finished turns leave out until read.
  const loadToolOutput = useContext(RowActionsContext)?.loadToolOutput;
  useEffect(() => {
    if (isFinding) loadToolOutput?.('all');
  }, [isFinding, loadToolOutput, turns.length]);
  const indexed = useMemo(() => isFinding && !history?.hasOlder && typeof markdown === 'function'
    ? findMatches(turns, findQuery, markdown) : undefined, [isFinding, findQuery, turns, history?.hasOlder, markdown]);
  const matches = indexed?.matches ?? [];
  const markdownStatus = markdown === 'failed' || indexed?.failed ? 'failed' : markdown ? 'ready' : 'loading';
  const anchor = useRef<{key: string; top: number; estimatedTop: number; start: readonly Turn[]; locked?: boolean} | null>(null);
  const controlHeight = history?.hasOlder ? HISTORY_CONTROL_PX : 0;
  const current = matches.length ? matches[Math.min(findAt, matches.length - 1)] : undefined;
  const currentKey = current && turns[current.turn]?.key;
  const needle = normalFind(findQuery.trim());
  const closeFind = () => {
    setFinding(false);
    setFindQuery('');
    clearHighlight();
    const before = beforeFind.current;
    (before instanceof HTMLElement && before.isConnected && before !== document.body ? before : document.querySelector<HTMLElement>('.composer-field'))?.focus();
  };
  // ⌘F opens the bar, or takes the keyboard back to it with its text selected; not with Shift, Option or Control. With
  // several chats on the page (Compare, a side chat) only the one holding the focus finds, else the first.
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'f' || !event.metaKey || event.shiftKey || event.altKey || event.ctrlKey) return;
      if (root.current && findsFor(document) !== root.current) return;
      event.preventDefault();
      if (findField.current) return findField.current.select(), findField.current.focus();
      beforeFind.current = document.activeElement;
      setFinding(true);
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, []);
  const [hasRoomForRail, setRoomForRail] = useState(false);
  useEffect(() => {
    const node = column.current;
    if (!hasTurnRail || !node) return;
    // Where the text starts: the column's inline-start edge plus its padding, from the list's own inline-start edge.
    const textStart = () => {
      const style = getComputedStyle(node);
      const colBox = node.getBoundingClientRect();
      const scrollBox = scroller.current!.getBoundingClientRect();
      if (isElementRtl(node)) return scrollBox.right - (colBox.right - parseFloat(style.paddingRight));
      return colBox.left + parseFloat(style.paddingLeft) - scrollBox.left;
    };
    const observer = new ResizeObserver(() => setRoomForRail(textStart() >= RAIL_ROOM_PX));
    observer.observe(scroller.current!);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasTurnRail]);

  const shownRail = hasTurnRail && hasRoomForRail && turns.length >= RAIL_FROM_TURNS;
  const previousMarks = useRef<{turns: readonly Turn[]; marks: readonly RailMark[]}>({turns: [], marks: []});
  const railMarks = useMemo(() => {
    if (!shownRail) {
      previousMarks.current = {turns: [], marks: []};
      return [];
    }
    const prev = previousMarks.current;
    let unchanged = prev.turns.length === turns.length;
    const next: RailMark[] = new Array(turns.length);
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i]!;
      const priorTurn = prev.turns[i];
      const priorMark = prev.marks[i];
      // Streaming appends or edits assistant rows in the tail turn without touching its opener question.
      if (priorTurn && priorMark && (priorTurn === turn || (priorTurn.key === turn.key && priorTurn.rows[0] === turn.rows[0]))) {
        next[i] = priorMark;
      } else {
        const question = turnQuestion(turn);
        if (priorMark && priorMark.key === turn.key && priorMark.question === question) {
          next[i] = priorMark;
        } else {
          next[i] = {key: turn.key, question};
          unchanged = false;
        }
      }
    }
    const resolved = unchanged ? prev.marks : next;
    previousMarks.current = {turns, marks: resolved};
    return resolved;
  }, [turns, shownRail]);

  // One ResizeObserver observes all mounted turns and batches height updates into a single Map copy per resize pass.
  const turnElements = useRef(new Set<HTMLElement>()).current;
  const turnObserver = useRef<ResizeObserver | null>(null);
  const measureTurns = useCallback((entries: readonly {target: Element}[]) => {
    const updates: [string, number][] = [];
    for (const {target} of entries) {
      const turn = target as HTMLElement;
      const height = turn.offsetHeight;
      // A hidden turn has no height to remember.
      if (turn.dataset.turn && height) updates.push([turn.dataset.turn, height]);
    }
    if (!updates.length) return;
    setMeasured(before => {
      let next: Map<string, number> | undefined;
      for (const [key, height] of updates) {
        if (before.get(key) !== height) (next ??= new Map(before)).set(key, height);
      }
      return next ?? before;
    });
  }, []);
  useEffect(() => {
    const observer = new ResizeObserver(measureTurns);
    turnObserver.current = observer;
    for (const element of turnElements) observer.observe(element);
    return () => {
      observer.disconnect();
      turnObserver.current = null;
    };
  }, [turnElements, measureTurns]);
  const observeTurn = useCallback((node: HTMLElement) => {
    turnElements.add(node);
    turnObserver.current?.observe(node);
    return () => {
      turnElements.delete(node);
      turnObserver.current?.unobserve?.(node);
    };
  }, [turnElements]);

  // Turns above the first one drawn keep the estimate they were laid out with until they are drawn (7.4).
  // Keep `keys` referentially identical while streaming deltas update the tail turn so `heights` and `turnTops`
  // do not recompute on every token frame.
  const frozen = useRef(new Map<string, number>()).current;
  const previousKeys = useRef<readonly string[]>([]);
  const keys = useMemo(() => {
    const prev = previousKeys.current;
    if (prev.length === turns.length && turns.every((turn, index) => turn.key === prev[index])) return prev;
    return (previousKeys.current = turns.map(turn => turn.key));
  }, [turns]);
  const heights = useMemo(() => turnHeights(keys, measured, frozen), [keys, measured]);
  const turnTops = useMemo(() => {
    const tops = new Float64Array(heights.length + 1);
    for (let i = 0; i < heights.length; i++) tops[i + 1] = tops[i]! + heights[i]!;
    return tops;
  }, [heights]);
  const turnTop = useCallback((index: number) => controlHeight + (turnTops[index] ?? 0), [controlHeight, turnTops]);
  const pendingAnchor = anchor.current;
  const anchorIndex = pendingAnchor ? turns.findIndex(turn => turn.key === pendingAnchor.key) : -1;
  const anchored = pendingAnchor && anchorIndex >= 0 && (pendingAnchor.locked || anchorIndex > pendingAnchor.start.findIndex(turn => turn.key === pendingAnchor.key));
  const adjustedTop = anchored ? scrollTop + turnTop(anchorIndex) - pendingAnchor.estimatedTop : scrollTop;
  const shown = keptWindow(heights, adjustedTop - controlHeight, viewport);
  freezeAbove(frozen, keys, heights, measured, shown.first);

  // A reply growing between rows (its paced text, a code block coloured, a picture loaded) keeps the bottom in view too:
  // the observer runs after layout and before paint, so the list never shows a frame away from its bottom.
  const followingNow = useRef(following);
  followingNow.current = following;
  // Advance `followingNow.current` optimistically on each dispatched transition so same-frame events
  // (e.g. `user-scrolled` followed by `position-changed` back at the bottom) never read stale state,
  // while no-op intra-window scrolls skip scheduling a React reducer check altogether.
  const dispatchFollow = useCallback((event: FollowEvent) => {
    const prev = followingNow.current;
    const next = follow(prev, event);
    if (next === prev) return;
    followingNow.current = next;
    if (next.mode === 'detached' && prev.mode !== 'detached' && scroller.current) {
      place.current = placeOf(scroller.current);
    } else if (next.mode !== 'detached') {
      place.current = undefined;
    }
    send(event);
  }, []);

  // A run starting or ending moves the follow mode: one under way when the list opens starts it; an idle list has no run to end.
  const wasStreaming = useRef(false);
  useEffect(() => {
    if (wasStreaming.current === isStreaming) return;
    wasStreaming.current = isStreaming;
    dispatchFollow({type: isStreaming ? 'streaming-started' : 'streaming-ended'});
  }, [isStreaming, dispatchFollow]);
  // Where the reader is: the first row in view and its offset in the list's content, and how far the list is from its
  // bottom, as of the last scroll or layout. Only a change of heights above the row moves it in the content, so only that
  // is corrected; the list's own scrolls (to a turn, a match, the bottom) are left as they are (7.4). Both functions
  // read only refs, so the observer below may keep the first render's.
  const place = useRef<Place | undefined>(undefined);
  const distanceFromBottom = useRef(0);
  // The host's "Jump to latest" follows the list whatever moved it: a scroll, new rows, a resize, another chat drawn here.
  const awayFromBottom = useRef(onAwayFromBottom);
  awayFromBottom.current = onAwayFromBottom;
  const glideFrame = useRef(0);
  const toldAway = useRef<boolean | undefined>(undefined);
  const notePlace = (list: HTMLElement, capturePlace = followingNow.current.mode === 'detached') => {
    place.current = capturePlace ? placeOf(list) : undefined;
    distanceFromBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight;
    const isAway = showJumpToLatest(followingNow.current, distanceFromBottom.current, !!glideFrame.current);
    if (isAway !== toldAway.current) awayFromBottom.current?.(toldAway.current = isAway);
  };
  const ownTop = useRef<number | undefined>(undefined);
  const stopGlide = () => {
    cancelAnimationFrame(glideFrame.current);
    glideFrame.current = 0;
    ownTop.current = undefined;
  };
  const toBottom = (list: HTMLElement, state: FollowState) => {
    const gap = list.scrollHeight - list.clientHeight - list.scrollTop;
    const jumping = state.mode === 'settling' && state.target === 'bottom';
    const finish = () => {
      stopGlide();
      list.scrollTop = list.scrollHeight;
      ownTop.current = list.scrollTop;
      if (jumping) {
        // Moving the window of rendered turns can change its measured height. Settle on the measured bottom.
        setScrollTop(list.scrollTop);
        glideFrame.current = requestAnimationFrame(() => {
          if (list.scrollHeight - list.clientHeight - list.scrollTop > 1) finish();
          else {
            glideFrame.current = 0;
            dispatchFollow({type: 'arrived'});
          }
        });
      }
    };
    const smooth = jumping || (state.mode === 'attached' && state.isStreaming && gap <= list.clientHeight);
    const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!smooth || gap <= 1 || !reducedMotion || reducedMotion.matches) {
      finish();
      return;
    }
    if (glideFrame.current) return;
    let last = performance.now();
    const step = (now: number) => {
      const remaining = list.scrollHeight - list.clientHeight - list.scrollTop;
      const share = 1 - Math.exp(-(now - last) / GLIDE_MS);
      last = now;
      if (remaining <= 1 || reducedMotion.matches) {
        finish();
      } else {
        list.scrollTop += Math.max(1, remaining * share);
        glideFrame.current = requestAnimationFrame(step);
      }
      ownTop.current = list.scrollTop;
      notePlace(list, false);
    };
    glideFrame.current = requestAnimationFrame(step);
  };
  useEffect(() => () => stopGlide(), []);
  /** Heights above the reader changed: the list moves by as much, so the row in view stays where it was. */
  const keepPlace = (list: HTMLElement) => {
    const shift = shiftFor(list, place.current);
    if (shift) list.scrollTop += shift;
    notePlace(list);
  };
  useEffect(() => {
    const list = scroller.current, content = column.current;
    if (!list || !content) return;
    // The column's bottom padding is the room under the composer, so a change in it is the composer's.
    let inset = parseFloat(getComputedStyle(content).paddingBottom) || 0;
    const observer = new ResizeObserver(() => {
      const state = followingNow.current, now = parseFloat(getComputedStyle(content).paddingBottom) || 0;
      const action = afterResize(state, {byComposer: now !== inset, distanceFromBottom: distanceFromBottom.current});
      inset = now;
      if (action === 'scroll-to-bottom') {
        toBottom(list, state);
        notePlace(list, false);
      } else if (action === 'keep-anchor' && state.mode === 'detached') keepPlace(list);
      else notePlace(list, state.mode === 'detached');
    });
    observer.observe(content, {box: 'border-box'});
    observer.observe(list);
    return () => {
      observer.disconnect();
      awayFromBottom.current?.(false);
    };
  }, []);

  // New content keeps the bottom in view only while attached; otherwise nothing moves under the reader.
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (node.clientHeight && node.clientHeight !== viewport) setViewport(node.clientHeight);
    if (anchored) {
      const element = node.querySelector<HTMLElement>(`[data-turn="${CSS.escape(pendingAnchor.key)}"]`);
      node.scrollTop = element ? offsetKeeping(node.scrollTop, pendingAnchor.top, element.getBoundingClientRect().top) : adjustedTop;
      pendingAnchor.estimatedTop = turnTop(anchorIndex);
      pendingAnchor.locked = true;
      setScrollTop(node.scrollTop);
    } else if (keepsBottomInView(following) || (following.mode === 'settling' && following.target === 'bottom')) {
      toBottom(node, following);
    } else if (following.mode !== 'settling') {
      const atScroll = keptWindow(heights, node.scrollTop - controlHeight, viewport);
      if (atScroll.first !== shown.first || atScroll.last !== shown.last) setScrollTop(node.scrollTop);
    }
    // Detached, nothing moves under the reader (7.4); otherwise avoid forced layout from placeOf while attached.
    if (!anchored && following.mode === 'detached') keepPlace(node);
    else notePlace(node, false);
  }, [rows, heights, following, viewport, controlHeight]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    const nextShown = keptWindow(heights, node.scrollTop - controlHeight, viewport);
    if (anchor.current || nextShown.first !== shown.first || nextShown.last !== shown.last) setScrollTop(node.scrollTop);
    if (history?.loading && !anchor.current?.locked) rememberAnchor(node);
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    // A glide's own step is on the way to the bottom: it neither detaches nor attaches the list.
    if (ownTop.current !== undefined && Math.abs(node.scrollTop - ownTop.current) <= 2) {
      if (!glideFrame.current) ownTop.current = undefined;
      notePlace(node);
      return;
    }
    dispatchFollow({type: 'position-changed', distanceFromBottom});
    if (distanceFromBottom <= 1 && followingNow.current.target === 'bottom') dispatchFollow({type: 'arrived'});
    notePlace(node);
  };
  if (scrollToBottomRef)
    scrollToBottomRef.current = () => {
      stopGlide();
      anchor.current = null;
      dispatchFollow({type: 'scroll-to-bottom-pressed'});
    };
  const readerScrolled = () => {
    stopGlide();
    anchor.current = null;
    dispatchFollow({type: 'user-scrolled'});
  };
  // A wheel takes the list from its bottom only when it moves the list up: down or sideways, or into a block that scrolls
  // on its own, the list's scroll events decide (7.2). Every wheel used to detach, so one at the bottom, which moves
  // nothing and fires no scroll, left a streaming answer growing out of view.
  const readerWheeled = (event: WheelEvent<HTMLDivElement>) => {
    const list = event.currentTarget;
    if (event.deltaY >= 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY) || list.scrollTop <= 0) return;
    for (let node = event.target instanceof Element ? event.target : null; node && node !== list; node = node.parentElement)
      if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return;
    readerScrolled();
  };
  // The reader takes over with a press that can begin a selection or scroll, and with one that opens or closes something
  // in a row (a turn's fold, a step): what it opens stays under the pointer. A list still following its bottom (a chat
  // just opened, a run under way) kept the bottom in view instead, so a fold opened above a long answer scrolled away
  // with its steps and seemed not to open. Other controls inside rows (copy, citations, labels, toggles) activate
  // without moving the transcript and do not detach follow.
  const takesOver = (target: EventTarget) => target instanceof Element && (!!target.closest('[aria-expanded]') || !target.closest('button, a, input, textarea, select, summary, label, [role="button"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"]'));
  const readerPressed = (event: React.PointerEvent<HTMLDivElement>) => void (takesOver(event.target) && readerScrolled());
  const jumpTo = (index: number) => {
    const list = scroller.current;
    const turn = keys[index];
    if (!list || turn === undefined) return;
    stopGlide();
    anchor.current = null;
    dispatchFollow({type: 'jumped-to-turn', turn});
    const targetTop = turnTop(index);
    setScrollTop(targetTop);
    list.scrollTop = targetTop;
    ownTop.current = list.scrollTop;
  };

  // The estimate mounts the right window. Align to its actual turn before paint.
  useLayoutEffect(() => {
    const list = scroller.current;
    if (!list || following.mode !== 'settling' || typeof following.target !== 'object') return;
    const key = following.target.turn;
    const turn = list.querySelector<HTMLElement>(`.chat-turn[data-turn="${window.CSS.escape(key)}"]`);
    if (!turn) {
      const index = keys.indexOf(key);
      if (index >= 0) setScrollTop(turnTop(index));
      else dispatchFollow({type: 'arrived'});
      return;
    }
    // A tall turn in the overscan can put the real offset outside the estimated window.
    // Commit those heights together with the offset, so the next render retains this turn.
    measureTurns(Array.from(list.querySelectorAll('.chat-turn[data-turn]'), target => ({target})));
    list.scrollTop += turn.getBoundingClientRect().top - list.getBoundingClientRect().top;
    setScrollTop(list.scrollTop);
    ownTop.current = list.scrollTop;
    dispatchFollow({type: 'arrived'});
  }, [following, keys, turnTop, shown.first, shown.last, dispatchFollow, measureTurns]);

  const railJump = useRef<(key: string) => boolean>(() => false);
  useLayoutEffect(() => {
    railJump.current = key => {
      const index = keys.indexOf(key);
      if (index < 0) return false;
      jumpTo(index);
      return true;
    };
  });
  const jumpFromRail = useCallback((key: string) => railJump.current(key), []);
  useEffect(() => {
    const list = scroller.current;
    if (!list) return;
    const onJump = (event: Event) => {
      const turn = (event as CustomEvent<{turnKey?: string}>).detail?.turnKey;
      if (turn === undefined || !jumpFromRail(turn)) return;
      event.preventDefault();
      setPulse({turn});
    };
    list.addEventListener('aux:jump-to-turn', onJump);
    return () => list.removeEventListener('aux:jump-to-turn', onJump);
  }, [jumpFromRail]);
  useEffect(() => {
    if (!pulse) return;
    const timer = setTimeout(() => setPulse(undefined), 1_200);
    return () => clearTimeout(timer);
  }, [pulse]);

  useEffect(() => {
    const list = scroller.current;
    if (!current || !currentKey || !list) return;
    jumpTo(current.turn);
    // Position the match within the turn after the virtual window has aligned.
    let stop: (() => void) | undefined;
    const frame = requestAnimationFrame(() => { stop = highlight(list, currentKey, needle, current.occurrence); });
    return () => { cancelAnimationFrame(frame); stop?.(); };
  }, [currentKey, current?.turn, current?.occurrence, needle]);

  const rememberAnchor = (node: HTMLElement) => {
    const top = node.getBoundingClientRect().top;
    const currentKeys = new Map(turns.flatMap((turn, index) => turn.rows.some(opener) ? [[turn.key, index] as const] : []));
    const visible = Array.from(node.querySelectorAll<HTMLElement>('[data-turn]')).find(element => currentKeys.has(element.dataset.turn!) && element.getBoundingClientRect().bottom > top);
    if (visible) {
      const key = visible.dataset.turn!;
      setScrollTop(node.scrollTop);
      anchor.current = {key, top: visible.getBoundingClientRect().top, estimatedTop: turnTop(currentKeys.get(key)!), start: turns};
    }
  };
  const loadHistory = (all = false) => {
    const node = scroller.current;
    if (!node || !loadEarlier || history?.loading) return;
    readerScrolled();
    rememberAnchor(node);
    void loadEarlier(all);
  };
  useEffect(() => {
    if (isFinding && needle && history?.hasOlder && !history.loading && !history.error) loadHistory(true);
  }, [isFinding, needle, history?.hasOlder, history?.loading, history?.error]);

  useEffect(() => {
    if (!target || linkedKey || !history?.hasOlder || history.error || history.loading) return;
    loadHistory();
  }, [target?.turnId, target?.role, linkedKey, history?.hasOlder, history?.loading, history?.error, turns]);
  useEffect(() => {
    const list = scroller.current;
    if (!target || !list || !linkedKey || isFinding) return;
    readerScrolled();
    list.scrollTo({top: turnTop(linkedTurn), behavior: 'instant'});
    const query = normalFind(target.query.trim());
    return highlight(list, linkedKey, query, 0, target.role);
  }, [linkedKey, target?.turnId, target?.role, target?.query, isFinding]);

  return (
    <MessageDetailsContext value={useMessageDetails()}>
    <SuspensionContext value={suspension}>
      <div ref={root} className="chat-conversation" style={{'--aux-chat-line-height': lineHeight} as CSSProperties}>
      {isFinding ? <FindBar field={findField} history={history} markdownStatus={markdownStatus} onRetry={() => history?.hasOlder && history.error ? loadHistory(true) : setMarkdown(undefined)} count={matches.length} at={Math.min(findAt, Math.max(matches.length - 1, 0))} query={findQuery} onQuery={query => (setFindQuery(query), setFindAt(0))} onMove={step => setFindAt(at => (matches.length ? (at + step + matches.length) % matches.length : 0))} onClose={closeFind} /> : null}
      <div
        ref={scroller}
        className="chat-list"
        data-follow={following.mode}
        onScroll={onScroll}
        onWheel={readerWheeled}
        onTouchMove={readerScrolled}
        onPointerDown={readerPressed}
        onKeyDown={event => (SCROLLING_KEYS.includes(event.key) || (event.key === 'Enter' && event.target instanceof Element && event.target.closest('[aria-expanded]'))) && readerScrolled()}
      >
        <div ref={column} className="chat-column">
          {history?.hasOlder ? <div className="chat-history" style={{height: HISTORY_CONTROL_PX}}>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-button--pill" onClick={() => loadHistory()} aria-busy={history.loading} disabled={history.loading}>
              {history.loading ? t('Loading earlier messages…') : t('Load earlier messages')}
            </button>
            {history.error ? <span role="status">{history.error}</span> : null}
          </div> : null}
          <div style={{height: shown.before}} />
          <VisibilityModeContext value={visibilityMode}>
            {turns.slice(shown.first, shown.last + 1).map((turn, index) => {
              const previous = turns[shown.first + index - 1];
              return <TurnView key={turn.key} turn={turn} pulsing={pulse?.turn === turn.key} isActive={isStreaming && !suspension && turn === turns.at(-1)} find={currentKey === turn.key ? needle : ''} separator={daySeparator(turnTime(turn), previous && turnTime(previous), now)} observeTurn={observeTurn} onRowDrawn={onRowDrawn} />;
            })}
          </VisibilityModeContext>
          <div style={{height: shown.after}} />
        </div>
      </div>
      {shownRail ? <TurnRail turns={turns} marks={railMarks} onJump={jumpFromRail} /> : null}
      </div>
    </SuspensionContext>
    </MessageDetailsContext>
  );
}
