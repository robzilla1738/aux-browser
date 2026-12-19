// Passage Selection Toolbar: floats a crisp Aux pill toolbar above text selected inside an
// assistant reply or plan, offering Cite (with editable note + jump-back), Ask in side chat,
// and Read from here (starting Read-Aloud TTS from the selected word).
import {MessageSquare, Quote, Volume2} from 'lucide-react';
import {useEffect, useLayoutEffect, useRef, useState, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {t} from '../../strings/t.ts';

export type PassageSelection = {
  text: string;
  fullText: string;
  fromWordIndex: number;
  turnKey: string | undefined;
  runKey?: string | undefined;
  rect: {top: number; bottom: number; left: number; right: number; width: number};
};

/** Counts words before `charOffset` in `fullText` so Read-Aloud can begin at that exact word. */
export function wordIndexBeforeOffset(fullText: string, charOffset: number): number {
  const prefix = fullText.slice(0, Math.max(0, charOffset)).trim();
  if (!prefix) return 0;
  return prefix.split(/\s+/).filter(word => /[A-Za-z0-9\p{L}\p{N}]/u.test(word)).length;
}

/** Clamps the floating pill toolbar inside the viewport, flipping below the selection near the top edge. */
export function clampToolbarPosition(
  selectionRect: {top: number; bottom: number; left: number; right: number; width: number},
  toolbarSize: {width: number; height: number},
  viewport: {width: number; height: number},
  gap = 8,
): {top: number; left: number; placement: 'above' | 'below'} {
  const centerX = selectionRect.left + selectionRect.width / 2;
  const left = Math.max(8, Math.min(centerX - toolbarSize.width / 2, viewport.width - toolbarSize.width - 8));
  const aboveTop = selectionRect.top - toolbarSize.height - gap;
  if (aboveTop >= 8) {
    return {top: aboveTop, left, placement: 'above'};
  }
  const belowTop = Math.min(selectionRect.bottom + gap, viewport.height - toolbarSize.height - 8);
  return {top: Math.max(8, belowTop), left, placement: 'below'};
}

const ASSISTANT_SELECTOR = '.chat-run[data-role="assistant"], [data-plan-block]';

function extractPassageSelection(container: HTMLElement | null): PassageSelection | undefined {
  if (!container) return undefined;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return undefined;
  const text = sel.toString().trim();
  if (text.length < 2) return undefined;

  const range = sel.getRangeAt(0);
  const ancestor = range.commonAncestorContainer;
  const anchorEl = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (!anchorEl || !container.contains(anchorEl)) return undefined;
  // Ignore selections inside interactive controls, inputs, or buttons.
  if (anchorEl.closest('input, textarea, [contenteditable="true"], button, .selection-toolbar')) return undefined;

  const reply = anchorEl.closest<HTMLElement>(ASSISTANT_SELECTOR);
  if (!reply || !container.contains(reply)) return undefined;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return undefined;

  const turn = reply.closest<HTMLElement>('.chat-turn[data-turn]');
  const turnKey = turn?.dataset.turn;
  const runKey = reply.dataset.runKey;

  // Measure character offset within the reply to map the selection start to a Read-Aloud word index.
  const fullText = (reply.innerText || reply.textContent || '').trim();
  let fromWordIndex = 0;
  try {
    const preRange = document.createRange();
    preRange.selectNodeContents(reply);
    preRange.setEnd(range.startContainer, range.startOffset);
    fromWordIndex = wordIndexBeforeOffset(preRange.toString(), preRange.toString().length);
  } catch {
    const idx = fullText.indexOf(text);
    fromWordIndex = idx > 0 ? wordIndexBeforeOffset(fullText, idx) : 0;
  }

  return {
    text,
    fullText: fullText || text,
    fromWordIndex,
    turnKey,
    ...(runKey ? {runKey} : {}),
    rect: {top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width},
  };
}

export function SelectionToolbar({
  containerRef,
  forcedSelection,
  onCite,
  onAskInSideChat,
  onReadFromHere,
}: {
  containerRef: RefObject<HTMLElement | null>;
  /** Preview/testing override so the toolbar can be rendered deterministically without synthetic Selection. */
  forcedSelection?: PassageSelection;
  onCite(selection: PassageSelection): void;
  onAskInSideChat(selection: PassageSelection): void;
  onReadFromHere(selection: PassageSelection): void;
}) {
  const [active, setActive] = useState<PassageSelection | undefined>(forcedSelection);
  const [coords, setCoords] = useState<{top: number; left: number; placement: 'above' | 'below'}>();
  const barRef = useRef<HTMLDivElement>(null);

  const shown = forcedSelection ?? active;

  useEffect(() => {
    if (forcedSelection) return;
    let raf = 0;
    const sync = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        setActive(extractPassageSelection(containerRef.current));
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActive(undefined);
        window.getSelection()?.removeAllRanges();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (barRef.current?.contains(event.target as Node)) return;
      setActive(undefined);
    };
    document.addEventListener('selectionchange', sync);
    document.addEventListener('pointerup', sync);
    document.addEventListener('keyup', sync);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('selectionchange', sync);
      document.removeEventListener('pointerup', sync);
      document.removeEventListener('keyup', sync);
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
    };
  }, [containerRef, forcedSelection]);

  useLayoutEffect(() => {
    if (!shown || !barRef.current) return;
    const box = barRef.current.getBoundingClientRect();
    setCoords(
      clampToolbarPosition(
        shown.rect,
        {width: box.width || 280, height: box.height || 34},
        {width: window.innerWidth, height: window.innerHeight},
      ),
    );
  }, [shown]);

  if (!shown) return null;

  const act = (handler: (sel: PassageSelection) => void) => {
    const current = shown;
    setActive(undefined);
    window.getSelection()?.removeAllRanges();
    handler(current);
  };

  const toolbar = (
    <div
      ref={barRef}
      className="selection-toolbar"
      role="toolbar"
      aria-label={t('Selection actions')}
      data-placement={coords?.placement ?? 'above'}
      style={{
        top: `${coords?.top ?? Math.max(8, shown.rect.top - 42)}px`,
        left: `${coords?.left ?? Math.max(8, shown.rect.left)}px`,
      }}
      onPointerDown={event => event.preventDefault()}
    >
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--xs selection-toolbar__btn"
        onClick={() => act(onCite)}
      >
        <Quote size={13} strokeWidth={1.75} aria-hidden />
        <span>{t('Cite')}</span>
      </button>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--xs selection-toolbar__btn"
        onClick={() => act(onAskInSideChat)}
      >
        <MessageSquare size={13} strokeWidth={1.75} aria-hidden />
        <span>{t('Ask in side chat')}</span>
      </button>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--xs selection-toolbar__btn"
        onClick={() => act(onReadFromHere)}
      >
        <Volume2 size={13} strokeWidth={1.75} aria-hidden />
        <span>{t('Read from here')}</span>
      </button>
    </div>
  );

  return createPortal(toolbar, document.body);
}
