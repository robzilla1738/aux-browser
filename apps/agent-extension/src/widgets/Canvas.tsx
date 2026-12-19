import {useLayoutEffect, useState, useRef, type PointerEvent} from 'react';
import {GripVertical, MoveDiagonal2} from 'lucide-react';
import {t} from '../strings/t.ts';
import type {Widget, WidgetPosition} from '../../../shared/widgets.ts';
import {arrange, bottomDock, dropSlot, propose, canvasBounds, sizeOnCanvas, type Canvas, type Proposal, type Rect} from './placement.ts';
import {WidgetCard} from './WidgetCard.tsx';

function relative(rect: DOMRect, root: HTMLElement): Rect {
  const origin = root.getBoundingClientRect();
  return {left: rect.left - origin.left + root.scrollLeft, top: rect.top - origin.top + root.scrollTop, width: rect.width, height: rect.height};
}

const obstacles = '.nt-mark,#nt-card,.nt-below-slot,.nt-chip-row,.nt-status,.nt-nudges,.nt-head,.widget-grid,.nt-foot > *';

export function useCanvas(enabled: boolean, widgets: Widget[]) {
  const [canvas, setCanvas] = useState<Canvas>();
  const root = enabled ? document.querySelector<HTMLElement>('.nt-content') : null;
  const reserved = canvas ? bottomDock(widgets, canvas).height : 0;
  useLayoutEffect(() => {
    if (!root) return;
    const home = root;
    function measure() {
      const footer = home.querySelector<HTMLElement>('.nt-foot');
      const welcome = home.querySelector<HTMLElement>('.nt-welcome');
      const nudges = home.querySelector<HTMLElement>('.nt-nudges');
      // Welcome floats over the hidden nudges. Reserve just its extra height.
      const extra = welcome ? Math.max(0, welcome.offsetHeight + 4 - (nudges?.offsetHeight ?? 0)) : 0;
      if (reserved) home.style.setProperty('--aux-widget-dock-space', (reserved + 24 + extra) + 'px');
      const blocks = [...home.querySelectorAll<HTMLElement>(obstacles)]
        .filter(el => el.checkVisibility({visibilityProperty: true}))
        .map(el => relative(el.getBoundingClientRect(), home))
        .filter(r => r.width && r.height);
      const next = canvasBounds(home.clientWidth, home.clientHeight, blocks, footer && relative(footer.getBoundingClientRect(), home));
      const search = home.querySelector('#nt-card');
      if (search) next.search = relative(search.getBoundingClientRect(), home);
      setCanvas(old => {
        if (old?.width !== next.width || old.height !== next.height || old.obstacles.length !== next.obstacles.length) return next;
        return old.obstacles.every((r, i) => {
          const n = next.obstacles[i]!;
          return r.left === n.left && r.top === n.top && r.width === n.width && r.height === n.height;
        }) ? old : next;
      });
    }
    const observer = new ResizeObserver(measure);
    // Rebind when Home inserts or dismisses a footer notice, chip row or grid.
    // Limit mutations to layout slots so a ticking clock doesn't trigger layout.
    const slots = new MutationObserver(bind);
    function bind() {
      slots.disconnect();
      observer.disconnect();
      observer.observe(home);
      for (const el of home.querySelectorAll(obstacles + ',.nt-main,.nt-chips,.nt-omnibox,.nt-foot,.widget-shelf')) {
        observer.observe(el, {box: 'border-box'});
        if (el.matches('.nt-chips,.nt-nudges,.nt-head,.nt-foot,.widget-shelf')) slots.observe(el, {childList: true});
      }
      measure();
    }
    bind();
    const modes = new MutationObserver(measure);
    modes.observe(document.documentElement, {attributes: true, attributeFilter: ['data-new-tab-mode']});
    const chips = home.querySelector('.nt-chips');
    chips?.addEventListener('transitionend', measure);
    home.addEventListener('animationend', measure);
    return () => {
      chips?.removeEventListener('transitionend', measure);
      home.removeEventListener('animationend', measure);
      observer.disconnect();
      slots.disconnect();
      modes.disconnect();
      home.style.removeProperty('--aux-widget-dock-space');
    };
  }, [root, reserved]);
  return {canvas, root};
}

export type Preview = Proposal & {id: string; revision: number; reorder?: {to: string; rect?: Rect}};

export function Ghost({widget, rect, preview}: {widget: Widget; rect: Rect; preview: Preview}) {
  const {vertical, horizontal, position} = preview;
  const aligned = (line: number, start: number, size: number) =>
    [start, start + size / 2, start + size].some(value => Math.abs(value - line) < 0.5);
  const guides: Rect[] = [];
  if (vertical && aligned(vertical.line, rect.left, rect.width)) {
    const {line, target} = vertical;
    const top = Math.min(target.top + target.height, rect.top);
    guides.push({left: line, width: 1, top, height: Math.max(target.top, rect.top + rect.height) - top});
  }
  if (horizontal && aligned(horizontal.line, rect.top, rect.height)) {
    const {line, target} = horizontal;
    const left = Math.min(target.left + target.width, rect.left);
    guides.push({top: line, height: 1, left, width: Math.max(target.left, rect.left + rect.width) - left});
  }
  return <>
    {guides.map((guide, i) => <div aria-hidden key={i} className="widget-guide" style={guide} />)}
    <div aria-hidden inert className="widget-ghost" data-dock={position.dock} style={rect}>
      <WidgetCard widget={widget} />
    </div>
  </>;
}

type Props = {
  widget: Widget;
  canvas: Canvas;
  root: HTMLElement;
  disabled: boolean;
  onPreview: (preview?: Preview) => void;
  onCommit: (position: WidgetPosition) => void;
  onReorder: (to: string) => void;
  resize?: boolean;
  edit?: () => void;
};
export function Handle({widget, canvas, root, onPreview, onCommit, onReorder, disabled, edit, resize = false}: Props) {
  const openOnClick = useRef(false);
  const drag = useRef<{id: number; left: number; top: number; rect: Rect; peers: Rect[]; slots: Map<string, Rect>; target?: Rect}>(undefined);
  const dock = widget.position?.dock ?? 'below';
  const start = (e: PointerEvent<HTMLButtonElement>) => {
    if (disabled || e.button !== 0 || !e.isPrimary) return;
    openOnClick.current = !resize && e.target === e.currentTarget;
    const card = e.currentTarget.closest('.widget-cell')!.querySelector('.widget-card')!;
    const rect = relative(card.getBoundingClientRect(), root);
    e.preventDefault();
    e.currentTarget.focus({preventScroll: true});
    e.currentTarget.setPointerCapture(e.pointerId);
    // Freeze the real targets before a preview can change the grid's wrapping.
    const slots = new Map<string, Rect>();
    const peers: Rect[] = [];
    for (const cell of root.querySelectorAll<HTMLElement>('.widget-cell[data-widget-id]')) {
      const id = cell.dataset.widgetId!;
      const bounds = relative(cell.getBoundingClientRect(), root);
      if (id !== widget.id) peers.push(bounds);
      if (!resize && dock !== 'free' && (cell.dataset.dock ?? 'below') === dock) slots.set(id, bounds);
    }
    drag.current = {id: e.pointerId, left: e.clientX + root.scrollLeft, top: e.clientY + root.scrollTop, rect, peers, slots};
  };
  const project = (snap: boolean): Preview | undefined => {
    const d = drag.current;
    if (!d?.target) return;
    const {id, revision} = widget;
    const to = snap && dropSlot(d.target, d.slots);
    if (to) return {id, revision, position: widget.position ?? {dock}, reorder: {to, rect: d.target}};
    return {id, revision, ...propose(widget, d.target, canvas, d.peers, resize, snap)};
  };
  const change = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX + root.scrollLeft - d.left,
      dy = e.clientY + root.scrollTop - d.top;
    if (Math.hypot(dx, dy) < 3) {
      d.target = undefined;
      return;
    }
    openOnClick.current = false;
    const r = d.rect;
    d.target = resize ? {...r, ...sizeOnCanvas(canvas, r.width + dx, r.height + dy)} : {...r, left: r.left + dx, top: r.top + dy};
    return project(!e.altKey);
  };
  const clear = () => {
    if (!drag.current) return;
    drag.current = undefined;
    onPreview();
  };
  const title = resize ? t('Resize {1}', widget.title) : t('Move {1}', widget.title);
  return (
    <button
      type="button"
      className="widget-handle"
      data-resize={resize}
      aria-label={title}
      title={title}
      aria-disabled={disabled}
      onClick={e => {
        if (!disabled && (e.detail === 0 || openOnClick.current)) edit?.();
        openOnClick.current = false;
      }}
      onPointerDown={start}
      onPointerMove={(e) => {
        if (drag.current?.id === e.pointerId) onPreview(change(e));
      }}
      onPointerUp={(e) => {
        if (drag.current?.id !== e.pointerId) return;
        const result = change(e);
        if (disabled || !result) return clear();
        if (result.reorder) {
          const {to} = result.reorder;
          if (to === widget.id) return clear();
          drag.current = undefined;
          // Put the real card down in the projected slot until its new
          // revision arrives. A failed write restores the original order.
          onPreview({...result, reorder: {to}});
          onReorder(to);
          return;
        }
        drag.current = undefined;
        onPreview(result);
        onCommit(result.position);
      }}
      onLostPointerCapture={clear}
      onPointerCancel={() => {
        openOnClick.current = false;
        clear();
      }}
      onKeyUp={e => {
        if (e.key === 'Alt' && drag.current) onPreview(project(true));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Alt' && drag.current) onPreview(project(false));
        if (e.key === 'Escape' && drag.current) {
          e.stopPropagation();
          openOnClick.current = false;
          clear();
        }
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        if (disabled || drag.current) return;
        const cell = e.currentTarget.closest('.widget-cell')!.querySelector('.widget-card')!;
        const rect = relative(cell.getBoundingClientRect(), root);
        const step = e.shiftKey ? 32 : 8;
        const x = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
        const y = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
        if (resize) {
          rect.width += x;
          rect.height += y;
        } else {
          rect.left += x;
          rect.top += y;
        }
        onCommit(propose(widget, rect, canvas, [], resize, false).position);
      }}
    >
      {resize ? <MoveDiagonal2 size={14} /> : <span className="widget-grip"><GripVertical size={15} /></span>}
    </button>
  );
}

export {arrange};
