import {Maximize2, Minus, X} from 'lucide-react';
import {useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode} from 'react';
import {t} from '../../strings/t.ts';
import {isElementRtl} from '../../strings/dir.ts';
import type {Tone} from './capture-tones.ts';
import {DRAG_START_PX, keepPlace, liveViewReserve, previewWidth, readPlace, within, type Place} from './live-view.ts';
import './live-view.css';

const storage = (() => {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
})();

function syncLiveViewReserve(transcript: HTMLElement | null | undefined, excluding?: HTMLElement | null): void {
  if (!transcript) return;
  const overlay = Array.from(transcript.children).find((el): el is HTMLElement => el instanceof HTMLElement && el.classList.contains('live-views'));
  if (!overlay) return;
  const cards = Array.from(overlay.children)
    .filter((el): el is HTMLElement => el instanceof HTMLElement && el !== excluding && el.classList.contains('live-view') && el.hasAttribute('data-docked') && !el.hasAttribute('hidden'))
    .map(el => ({width: el.offsetWidth, bottom: el.offsetTop + el.offsetHeight, minimized: el.hasAttribute('data-minimized')}));
  const {inlineEnd, blockStart} = liveViewReserve(overlay.clientWidth || transcript.clientWidth, cards);
  if (inlineEnd > 0) transcript.style.setProperty('--aux-live-view-reserve', `${inlineEnd}px`);
  else transcript.style.removeProperty('--aux-live-view-reserve');
  if (blockStart > 0) transcript.style.setProperty('--aux-live-view-top-reserve', `${blockStart}px`);
  else transcript.style.removeProperty('--aux-live-view-top-reserve');
}

/** `placeKey` keeps the placement and minimized state of this kind of view. */
export function LiveView({className, label, tone, aspect, placeKey, resizable = false, actions, onClose, children}: {className: string; label: string; tone?: Tone; aspect?: number; placeKey: string; resizable?: boolean; actions?: ReactNode; onClose(): void; children: ReactNode}) {
  const [place, setPlace] = useState(() => readPlace(storage, placeKey));
  const card = useRef<HTMLDivElement>(null);
  const drag = useRef<{pointerId: number; x: number; y: number; from: Place; moved?: Place}>(undefined);
  const resize = useRef<{pointerId: number; x: number; y: number; width: number; ratio: number; vertical: number; moved?: Place}>(undefined);
  const wasDragged = useRef(false);

  const fitted = (next: Place) => {
    const node = card.current;
    const area = node?.offsetParent as HTMLElement | null | undefined;
    return node && area ? {...next, ...within(next.dx, next.dy, {left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight}, {width: area.clientWidth, height: area.clientHeight})} : next;
  };
  // A resized frame or panel, and a sibling card appearing above this one, can change the fitted position and the room
  // reserved for the transcript so docked live views never overlap chat messages.
  useLayoutEffect(() => {
    const transcript = card.current?.closest<HTMLElement>('.chat-frame__transcript');
    const sync = () => {
      setPlace(now => {
        const next = fitted(now);
        return next.dx === now.dx && next.dy === now.dy ? now : next;
      });
      syncLiveViewReserve(transcript);
    };
    sync();
    if (!card.current || typeof ResizeObserver === 'undefined') return;
    const area = card.current.parentElement;
    const observer = new ResizeObserver(sync);
    observer.observe(card.current);
    if (area?.parentElement) observer.observe(area.parentElement);
    if (area?.firstElementChild && area.firstElementChild !== card.current) observer.observe(area.firstElementChild);
    return () => observer.disconnect();
  }, [children, place.minimized, place.dx, place.dy, place.width]);

  useLayoutEffect(() => {
    const node = card.current;
    const transcript = node?.closest<HTMLElement>('.chat-frame__transcript');
    return () => syncLiveViewReserve(transcript, node);
  }, []);

  const keep = (next: Place) => (setPlace(next), keepPlace(storage, placeKey, next));
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    wasDragged.current = false;
    if ((event.target as Element).closest('[data-live-view-control]')) return;
    drag.current = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, from: place};
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const dragNow = drag.current;
    if (!dragNow || dragNow.pointerId !== event.pointerId) return;
    const x = event.clientX - dragNow.x;
    const y = event.clientY - dragNow.y;
    if (!dragNow.moved) {
      if (Math.hypot(x, y) < DRAG_START_PX) return;
      // Capturing when pressed retargets normal clicks away from the picture button.
      event.currentTarget.setPointerCapture(event.pointerId);
      wasDragged.current = true;
    }
    dragNow.moved = fitted({...dragNow.from, dx: dragNow.from.dx + x, dy: dragNow.from.dy + y});
    setPlace(dragNow.moved);
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const dragNow = drag.current;
    if (!dragNow || dragNow.pointerId !== event.pointerId) return;
    drag.current = undefined;
    if (dragNow.moved) keep(dragNow.moved);
  };

  function resized(width: number) {
    const limit = Math.min(previewWidth.max, card.current?.parentElement?.clientWidth || previewWidth.max);
    return {...place, width: Math.max(previewWidth.min, Math.min(Math.round(width), limit))};
  }

  return (
    <div
      ref={card}
      className={`live-view ${className}`}
      role="group"
      aria-label={label}
      data-minimized={place.minimized || undefined}
      data-docked={place.dx === 0 && place.dy === 0 ? '' : undefined}
      style={{'--aux-preview-aspect': aspect, width: resizable && !place.minimized ? place.width ?? previewWidth.initial : undefined, transform: `translate(${place.dx}px, ${place.dy}px)`} as CSSProperties}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onPointerLeave={event => { if (!drag.current?.moved) endDrag(event); }}
      onClickCapture={event => {
        if (!wasDragged.current || event.detail === 0) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="live-view__bar" data-tone={place.minimized ? undefined : tone}>
        <span className="live-view__status">
          <span className="live-view__label" title={label}>{label}</span>
        </span>
        {actions}
        {place.minimized ? (
          <button type="button" data-live-view-control className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Show the live view')} title={t('Show the live view')} onClick={() => keep({...place, minimized: false})}>
            <Maximize2 size={14} strokeWidth={1.75} aria-hidden />
          </button>
        ) : (
          <button type="button" data-live-view-control className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Minimize the live view')} title={t('Minimize the live view')} onClick={() => keep({...place, minimized: true})}>
            <Minus size={14} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        <button type="button" data-live-view-control className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Close the live view')} title={t('Close the live view')} onClick={onClose}>
          <X size={14} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
      <div className="live-view__body" hidden={place.minimized}>{children}</div>
      {/* The card is resized from its free edge or either of that edge's corners, as a window is: no handle shows, the
          pointer turns to a resize cursor over them. Only the edge takes the keyboard; a corner is the same resize. */}
      {resizable && !place.minimized ? (['edge', 'top', 'bottom'] as const).map(handle => (
        <div key={handle} className="live-view__resize" data-handle={handle} data-live-view-control
          {...handle === 'edge' ? {
            role: 'separator', 'aria-orientation': 'vertical', 'aria-label': t('Resize preview'), tabIndex: 0,
            'aria-valuemin': previewWidth.min, 'aria-valuemax': previewWidth.max, 'aria-valuenow': place.width ?? previewWidth.initial,
            onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
              const current = card.current?.offsetWidth || place.width || previewWidth.initial;
              const delta = isElementRtl(card.current) ? -16 : 16;
              const widths: Record<string, number> = {ArrowLeft: current + delta, ArrowRight: current - delta, Home: previewWidth.min, End: previewWidth.max};
              const next = widths[event.key];
              if (next === undefined) return;
              event.preventDefault();
              keep(resized(next));
            },
          } : {'aria-hidden': true}}
          onPointerDown={event => {
            if (event.button !== 0 || !card.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            const {offsetWidth: width, offsetHeight: height} = card.current;
            resize.current = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, width, ratio: width / height, vertical: handle === 'top' ? -1 : handle === 'bottom' ? 1 : 0};
          }}
          onPointerMove={event => {
            const from = resize.current;
            if (from?.pointerId !== event.pointerId) return;
            // A corner follows whichever way the pointer went further, the height kept in proportion.
            const across = isElementRtl(card.current) ? event.clientX - from.x : from.x - event.clientX;
            const down = from.vertical * (event.clientY - from.y) * from.ratio;
            from.moved = resized(from.width + (Math.abs(across) >= Math.abs(down) ? across : down));
            setPlace(from.moved);
          }}
          onLostPointerCapture={() => {
            const done = resize.current;
            resize.current = undefined;
            if (done?.moved) keepPlace(storage, placeKey, done.moved);
          }}
        />
      )) : null}
    </div>
  );
}
