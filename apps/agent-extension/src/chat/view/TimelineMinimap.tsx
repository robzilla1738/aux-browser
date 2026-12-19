// Scrubbable vertical TimelineMinimap gutter rail: shows turn tick marks, hover previews,
// smooth pointer-drag scrubbing, active turn indicator, and prev/next turn navigation.
import {ChevronDown, ChevronUp} from 'lucide-react';
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {isElementRtl} from '../../strings/dir.ts';
import {t} from '../../strings/t.ts';
import type {Chat} from '../session/store.ts';
import {RAIL_FROM_TURNS, RAIL_ROOM_PX, turnPreview, turnQuestion, turnsOf, type Turn} from './turns.ts';

export type MinimapTurn = {
  key: string;
  index: number;
  question: string;
  hasError: boolean;
  isStreaming: boolean;
  hasTools: boolean;
};

/** Maps pointer Y inside the track to a turn index (0..count-1). */
export function indexFromPointerY(clientY: number, trackTop: number, trackHeight: number, count: number): number {
  if (count <= 1 || trackHeight <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, (clientY - trackTop) / trackHeight));
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

/** Summarizes each turn's visual status for tick rendering. */
export function summarizeMinimapTurns(turns: readonly Turn[]): MinimapTurn[] {
  return turns.map((turn, index) => {
    let hasError = false;
    let isStreaming = false;
    let hasTools = false;
    for (const row of turn.rows) {
      if (row.type === 'error') hasError = true;
      if (row.type !== 'assistant-activity') continue;
      if (row.isStreaming) isStreaming = true;
      for (const item of row.items) {
        if (item.kind === 'error') hasError = true;
        if (item.kind === 'steps' && item.steps.length > 0) hasTools = true;
      }
    }
    return {
      key: turn.key,
      index,
      question: turnQuestion(turn),
      hasError,
      isStreaming,
      hasTools,
    };
  });
}

export function TimelineMinimap({
  chat,
  containerRef,
  forcedPreviewIndex,
  onJumpToTurn,
}: {
  chat: Chat;
  containerRef?: RefObject<HTMLElement | null>;
  /** Preview/testing override to pin a hover preview card open deterministically. */
  forcedPreviewIndex?: number;
  onJumpToTurn?(turnKey: string): void;
}) {
  const rows = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().rows);
  const previousTurns = useRef<Turn[]>([]);
  const turns = useMemo(() => (previousTurns.current = turnsOf(rows, previousTurns.current)), [rows]);
  const marks = useMemo(() => summarizeMinimapTurns(turns), [turns]);

  const [activeIndex, setActiveIndex] = useState(0);
  const [isScrubbing, setScrubbing] = useState(false);
  const [isEligible, setEligible] = useState(false);
  const [hovered, setHovered] = useState<{index: number; top: number; anchorLeft: number; anchorRight: number; rtl: boolean}>();

  const railRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const pageOf = useCallback(() => containerRef?.current ?? railRef.current?.closest('.app-chat-page') ?? document.querySelector('.app-chat-page'), [containerRef]);

  const clampedActive = Math.min(activeIndex, Math.max(0, marks.length - 1));
  const hasEnoughTurns = marks.length >= RAIL_FROM_TURNS || forcedPreviewIndex !== undefined;

  // Hide completely unless the conversation has enough turns, actually scrolls, AND has gutter room.
  useEffect(() => {
    if (forcedPreviewIndex !== undefined) {
      setEligible(marks.length >= 2);
      return;
    }
    if (marks.length < RAIL_FROM_TURNS) {
      setEligible(false);
      return;
    }
    const scroller = pageOf()?.querySelector<HTMLElement>('.chat-list');
    const column = scroller?.querySelector<HTMLElement>('.chat-column');
    if (!scroller) {
      setEligible(false);
      return;
    }
    const measure = () => {
      const scrollable = scroller.scrollHeight > scroller.clientHeight + 48;
      if (!scrollable) {
        setEligible(false);
        return;
      }
      if (!column) {
        setEligible(true);
        return;
      }
      const style = getComputedStyle(column);
      const colBox = column.getBoundingClientRect();
      const scrollBox = scroller.getBoundingClientRect();
      const textStart = isElementRtl(column)
        ? scrollBox.right - (colBox.right - parseFloat(style.paddingRight))
        : colBox.left + parseFloat(style.paddingLeft) - scrollBox.left;
      setEligible(textStart >= RAIL_ROOM_PX);
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined;
    observer?.observe(scroller);
    if (column) observer?.observe(column);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [pageOf, forcedPreviewIndex, marks.length]);

  // Track which turn is nearest the top of the `.chat-list` viewport as the user scrolls.
  useEffect(() => {
    if (!isEligible || marks.length < 2) return;
    const scroller = pageOf()?.querySelector<HTMLElement>('.chat-list');
    if (!scroller) return;

    const updateActive = () => {
      const turnEls = scroller.querySelectorAll<HTMLElement>('.chat-turn[data-turn]');
      if (!turnEls.length) return;
      const top = scroller.getBoundingClientRect().top + 48;
      let bestKey = turnEls[0]!.dataset.turn;
      for (const el of turnEls) {
        if (el.getBoundingClientRect().top <= top) bestKey = el.dataset.turn;
        else break;
      }
      const idx = marks.findIndex(m => m.key === bestKey);
      if (idx >= 0) setActiveIndex(idx);
    };

    updateActive();
    scroller.addEventListener('scroll', updateActive, {passive: true});
    return () => scroller.removeEventListener('scroll', updateActive);
  }, [isEligible, marks, pageOf]);

  const jumpToIndex = useCallback((index: number) => {
    if (!marks.length) return;
    const targetIdx = Math.max(0, Math.min(marks.length - 1, index));
    const mark = marks[targetIdx]!;
    setActiveIndex(targetIdx);

    const scroller = pageOf()?.querySelector<HTMLElement>('.chat-list');
    if (scroller && !scroller.dispatchEvent(new window.CustomEvent('aux:jump-to-turn', {cancelable: true, detail: {turnKey: mark.key}}))) return;
    if (onJumpToTurn) {
      onJumpToTurn(mark.key);
      return;
    }

    if (!scroller) return;
    const targetEl = scroller.querySelector<HTMLElement>(`.chat-turn[data-turn="${window.CSS.escape(mark.key)}"]`);
    if (targetEl) {
      targetEl.scrollIntoView({block: 'start', behavior: 'auto'});
      return;
    }
    // Virtualized fallback: scroll proportionally when target turn is outside the mounted window.
    if (marks.length > 1) {
      const ratio = targetIdx / (marks.length - 1);
      scroller.scrollTop = ratio * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    }
  }, [marks, onJumpToTurn, pageOf]);

  const previewAt = useCallback((index: number, anchorEl: HTMLElement | null) => {
    if (!anchorEl) return;
    const box = anchorEl.getBoundingClientRect();
    const rtl = isElementRtl(anchorEl);
    setHovered({index, top: box.top + box.height / 2, anchorLeft: box.left, anchorRight: box.right, rtl});
  }, []);

  // Support forcedPreviewIndex for deterministic screenshot verification.
  useLayoutEffect(() => {
    if (forcedPreviewIndex === undefined || !trackRef.current) return;
    const ticks = trackRef.current.querySelectorAll<HTMLElement>('.timeline-minimap__tick');
    const target = ticks[Math.min(forcedPreviewIndex, Math.max(0, ticks.length - 1))];
    if (target) previewAt(forcedPreviewIndex, target);
  }, [forcedPreviewIndex, marks.length, previewAt]);

  // Global Option+Up / Option+Down shortcut to step between turns from anywhere outside text editing.
  useEffect(() => {
    if (!hasEnoughTurns || !isEligible || marks.length < 2 || !railRef.current) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const rail = railRef.current;
      if (event.defaultPrevented || !rail || rail.closest('[hidden], [inert]') || !rail.checkVisibility({visibilityProperty: true})) return;
      if (event.target instanceof Element && event.target.closest('.composer-queue__row, input, textarea, [contenteditable="true"]')) return;
      event.preventDefault();
      jumpToIndex(clampedActive + (event.key === 'ArrowUp' ? -1 : 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clampedActive, hasEnoughTurns, isEligible, jumpToIndex, marks.length]);

  const scrubToPointer = (event: PointerEvent<HTMLDivElement>) => {
    const track = trackRef.current;
    if (!track || !marks.length) return;
    const rect = track.getBoundingClientRect();
    const idx = indexFromPointerY(event.clientY, rect.top, rect.height, marks.length);
    const tick = track.querySelectorAll<HTMLElement>('.timeline-minimap__tick')[idx] ?? track;
    previewAt(idx, tick);
    jumpToIndex(idx);
  };

  const handleTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      jumpToIndex(clampedActive - 1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      jumpToIndex(clampedActive + 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      jumpToIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      jumpToIndex(marks.length - 1);
    }
  };

  const shownHover = hovered;
  const previewTurn = shownHover !== undefined ? turns[shownHover.index] : undefined;
  const preview = useMemo(() => (previewTurn ? turnPreview(previewTurn) : undefined), [previewTurn]);

  useLayoutEffect(() => {
    const el = previewRef.current;
    if (!shownHover || !el) return;
    const box = el.getBoundingClientRect();
    const desiredLeft = shownHover.rtl ? shownHover.anchorLeft - box.width - 12 : shownHover.anchorRight + 12;
    el.style.left = `${Math.max(8, Math.min(desiredLeft, window.innerWidth - box.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(shownHover.top - box.height / 2, window.innerHeight - box.height - 8))}px`;
  }, [shownHover, preview]);

  if (!hasEnoughTurns || !isEligible) return null;

  return (
    <nav
      ref={railRef}
      className="timeline-minimap"
      aria-label={t('Conversation timeline')}
      data-scrubbing={isScrubbing || undefined}
      onPointerLeave={() => {
        if (!isScrubbing && forcedPreviewIndex === undefined) setHovered(undefined);
      }}
    >
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill timeline-minimap__nav"
        aria-label={t('Previous turn')}
        title={t('Previous turn (⌥↑)')}
        disabled={clampedActive <= 0}
        onClick={() => jumpToIndex(clampedActive - 1)}
      >
        <ChevronUp size={13} strokeWidth={1.75} aria-hidden />
      </button>

      <div
        ref={trackRef}
        className="timeline-minimap__track"
        role="slider"
        tabIndex={0}
        aria-label={t('Scrub turns')}
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={marks.length}
        aria-valuenow={clampedActive + 1}
        aria-valuetext={marks[clampedActive]?.question || t('Turn {1} of {2}', clampedActive + 1, marks.length)}
        onKeyDown={handleTrackKeyDown}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setScrubbing(true);
          scrubToPointer(event);
        }}
        onPointerMove={event => {
          if (!isScrubbing) return;
          scrubToPointer(event);
        }}
        onPointerUp={event => {
          if (!isScrubbing) return;
          event.currentTarget.releasePointerCapture(event.pointerId);
          setScrubbing(false);
          // The rail's pointerleave is ignored while scrubbing, so a drag released outside it clears its own preview.
          const isOverRail = railRef.current?.contains(document.elementFromPoint(event.clientX, event.clientY));
          if (!isOverRail && forcedPreviewIndex === undefined) setHovered(undefined);
        }}
        onPointerCancel={() => {
          setScrubbing(false);
          if (forcedPreviewIndex === undefined) setHovered(undefined);
        }}
      >
        {marks.map(mark => (
          <button
            key={mark.key}
            type="button"
            tabIndex={-1}
            className="timeline-minimap__tick"
            aria-label={mark.question || t('Turn {1}', mark.index + 1)}
            data-active={mark.index === clampedActive || undefined}
            data-error={mark.hasError || undefined}
            data-streaming={mark.isStreaming || undefined}
            data-tools={mark.hasTools || undefined}
            onPointerEnter={event => {
              if (!isScrubbing) previewAt(mark.index, event.currentTarget);
            }}
            onClick={event => {
              event.stopPropagation();
              jumpToIndex(mark.index);
            }}
          />
        ))}
      </div>

      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill timeline-minimap__nav"
        aria-label={t('Next turn')}
        title={t('Next turn (⌥↓)')}
        disabled={clampedActive >= marks.length - 1}
        onClick={() => jumpToIndex(clampedActive + 1)}
      >
        <ChevronDown size={13} strokeWidth={1.75} aria-hidden />
      </button>

      {preview && shownHover ? createPortal(
        <div
          ref={previewRef}
          className="timeline-minimap__preview"
          style={{top: shownHover.top, left: shownHover.rtl ? shownHover.anchorLeft - 260 : shownHover.anchorRight + 12}}
          role="tooltip"
        >
          <div className="timeline-minimap__preview-head">
            <span>{t('Turn {1} of {2}', shownHover.index + 1, marks.length)}</span>
            {marks[shownHover.index]?.hasError ? <span className="timeline-minimap__preview-err">{t('Error')}</span> : null}
          </div>
          {preview.question ? <p className="timeline-minimap__preview-q">{preview.question}</p> : null}
          {preview.first ? <p className="timeline-minimap__preview-did">{preview.first}</p> : null}
          {preview.last ? <p className="timeline-minimap__preview-did">{preview.last}</p> : null}
        </div>,
        document.body,
      ) : null}
    </nav>
  );
}
