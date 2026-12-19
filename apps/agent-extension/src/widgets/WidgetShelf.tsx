import {useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Ghost, Handle, useCanvas, arrange, type Preview} from './Canvas.tsx';
import {LayoutControl, ShelfControls} from './ShelfControls.tsx';
import {Pencil, RefreshCw, X} from 'lucide-react';
import {
  widgetSpec,
  widgetUrl,
  type Widget,
  type WidgetAction,
  type WidgetSurface,
  type WidgetPosition,
  type WidgetSpec,
} from '../../../shared/widgets.ts';
import {t} from '../strings/t.ts';
import {auxAddress} from '../platform/pages.ts';
import {useLibrary} from './use-library.ts';
import type {WidgetStorage} from './storage.ts';
import {rememberShelf, ShelfPlaceholder} from './ShelfPlaceholder.tsx';
import {WidgetCard} from './WidgetCard.tsx';
import {isLiveClock, movedWidgets, reordered, visibleWidgets, type WidgetHost} from './surface.ts';

type Props = {
  host: WidgetHost;
  surface: WidgetSurface;
  spaceId?: string;
  onHeight?: (height: number) => void;
  ask: (prompt: string) => void;
};

const failureText = (error: unknown) => (error instanceof Error ? error.message : t('Could not update widget.'));

function Detail({
  storage,
  widget,
  close,
  run,
  edit,
  error,
  pending,
}: {
  storage: WidgetStorage;
  widget: Widget;
  close(): void;
  run(action: WidgetAction): void;
  edit(): void;
  error: string;
  pending: boolean;
}) {
  const localClock = isLiveClock(widget);
  const refreshed = widget.refreshedAt ? new Date(widget.refreshedAt) : undefined;
  const status = localClock ? t('Live') : [
    widget.paused && t('Paused'),
    refreshed && t('Updated {1}', refreshed.toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})),
  ].filter(Boolean).join(' · ');
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      className="widget-dialog"
      ref={ref}
      aria-label={widget.title}
      onCancel={close}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation();
      }}
      onClick={(event) => {
        if (event.target === ref.current) close();
      }}
    >
      <div>
        <header>
          <h2 title={widget.title}>{widget.title}</h2>
          {!localClock && <button
            type="button"
            className="kit-button kit-button--ghost kit-button--icon-sm"
            title={t('Refresh')}
            aria-label={t('Refresh')}
            disabled={pending}
            onClick={() => run({kind: 'refresh', label: t('Refresh')})}
          >
            <RefreshCw size={16} className={pending ? 'widget-refreshing' : undefined} />
          </button>}
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" title={t('Edit')} aria-label={t('Edit')} onClick={edit}>
            <Pencil size={16} />
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Close')} onClick={close}>
            <X size={16} />
          </button>
        </header>
        <div className="widget-detail" aria-busy={pending}>
          <WidgetCard storage={storage} widget={widget} expanded onAction={run} />
        </div>
        {(status || widget.source.kind === 'weather') && <footer>
          {status && <span title={refreshed?.toLocaleString()}>{status}</span>}
          {widget.source.kind === 'weather' && (
            <a href="https://open-meteo.com/" rel="noreferrer" target="_blank">
              {t('Weather data by Open-Meteo')}
            </a>
          )}
        </footer>}
        {(error || widget.error) && <div role="alert">{error || widget.error}</div>}
      </div>
    </dialog>
  );
}

export function WidgetShelf({host, surface, spaceId, onHeight, ask}: Props) {
  const {snapshot, reload} = useLibrary(host);
  const mini = surface === 'mini';
  const widgets = snapshot ? visibleWidgets(snapshot.library, surface, spaceId ?? snapshot.space) : [];
  const [editing, setEditing] = useState(false);
  const [active, setActive] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const dragging = editing && preview ? widgets.find(w => w.id === preview.id && w.revision === preview.revision) : undefined;
  // Project the whole layout, including the room released by a grid card or
  // reserved by a new dock row. Keep the original handle mounted for capture.
  const reorder = dragging && preview?.reorder;
  let layout = widgets;
  if (dragging && reorder) layout = movedWidgets(widgets, dragging.id, reorder.to);
  else if (dragging && preview) layout = widgets.map(w => w === dragging ? {...w, position: preview.position} : w);
  const {root, canvas} = useCanvas(!mini && widgets.length > 0, layout);
  useLayoutEffect(() => {
    if (!dragging) setPreview(undefined);
  }, [dragging]);
  const busy = useRef(false);
  // Moving between the grid and the canvas remounts a card in a different
  // portal. Keep keyboard moves continuous without stealing focus after a Tab.
  const moving = useRef<{id: string; trigger: HTMLElement} | undefined>(undefined);
  useLayoutEffect(() => {
    const focus = moving.current;
    if (!focus || pending) return;
    if (editing && !error && focus.trigger === document.activeElement) return;
    moving.current = undefined;
    if (!editing || error || !root || focus.trigger.isConnected || document.activeElement !== document.body) return;
    const resize = focus.trigger.dataset.resize;
    const selector = resize === undefined ? '.widget-layout-trigger' : `.widget-handle[data-resize="${resize}"]`;
    root.querySelector<HTMLElement>(`[data-widget-id="${CSS.escape(focus.id)}"] > ${selector}`)?.focus();
  }, [snapshot, editing, pending, error, root]);
  const current = widgets.find((w) => w.id === active);
  const height = current ? 310 : widgets.length ? 70 : 0;
  useLayoutEffect(() => {
    if (snapshot) onHeight?.(height);
  }, [height, onHeight, snapshot]);
  useLayoutEffect(() => {
    if (snapshot) rememberShelf(surface, widgets);
  }, [snapshot, surface, spaceId]);
  if (!snapshot) return <ShelfPlaceholder surface={surface} onHeight={onHeight} />;
  if (!snapshot.library.enabled) return null;
  const {api, account} = snapshot;
  const storage = {client: api, account};
  const settings = (params: string) => host.open(auxAddress('/u/' + account + '/settings/experiments/widgets' + params));
  const perform = async (job: () => Promise<unknown>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await job();
      reload();
    } catch (e) {
      setPreview(undefined);
      setError(failureText(e));
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  const move = (from: string, to: string) => perform(() => api.reorder(surface, reordered(widgets, from, to)));
  const run = (action: WidgetAction) => {
    if (!current) return;
    if (action.kind === 'refresh') void perform(() => api.refresh(current.id));
    else if (action.kind === 'routine' && action.target) void perform(() => api.runRoutine(action.target!));
    else if (action.kind === 'url') {
      const url = widgetUrl(action.target);
      if (url) host.open(url);
    } else if (action.kind === 'chat' && action.target) {
      setActive(undefined);
      ask(action.target);
    }
  };
  if (!widgets.length) return null;
  const placed = canvas ? arrange(layout, canvas) : new Map();
  const ghost = dragging && (reorder ? reorder.rect : placed.get(dragging.id));
  // Mount each card in its final parent before measuring. A docked card in
  // the grid would count as its own obstacle during the first layout.
  const floating = widgets.filter(w => root && w.position && w.position.dock !== 'below');
  const inline = widgets.filter(w => !root || !w.position || w.position.dock === 'below');
  const cell = (w: Widget) => {
    const i = widgets.indexOf(w);
    const earlier = widgets[i - 1], later = widgets[i + 1];
    const edit = () => settings('?edit=' + encodeURIComponent(w.id));
    const update = (change: Partial<WidgetSpec>) => {
      const trigger = document.activeElement;
      const crossesGrid = floating.includes(w) !== (change.position?.dock !== 'below');
      if (crossesGrid && trigger instanceof HTMLElement && trigger.closest<HTMLElement>('.widget-cell')?.dataset.widgetId === w.id)
        moving.current = {id: w.id, trigger};
      void perform(() => api.save({id: w.id, revision: w.revision, spec: {...widgetSpec(w), ...change}}));
    };
    const handle =
      canvas && root ? {
        canvas, root, widget: w, disabled: pending, onPreview: setPreview,
        onReorder: (to: string) => void move(w.id, to),
        onCommit: (position: WidgetPosition) => update({position}),
      } : undefined;
    const detached = w === dragging && !reorder;
    return (
      <div className="widget-cell" key={w.id} data-widget-id={w.id} data-size={w.size} data-dock={w.position?.dock}
        data-dragging={detached} data-placeholder={w === dragging && !!reorder?.rect}
        style={detached ? undefined : placed.get(w.id) ?? (reorder && {order: layout.indexOf(w)})}>
        <WidgetCard
          storage={storage}
          widget={w}
          compact={mini}
          onOpen={
            editing
              ? (handle ? undefined : edit)
              : () => {
                  setActive(w.id);
                  setError('');
                }
          }
        />
        {editing && (
          <>
            {handle && <Handle {...handle} edit={edit} />}
            <LayoutControl
              widget={w}
              pending={pending}
              earlier={earlier && (() => move(w.id, earlier.id))}
              later={later && (() => move(w.id, later.id))}
              update={update}
              edit={edit}
            />
            {handle && <Handle {...handle} resize />}
          </>
        )}
      </div>
    );
  };
  const foot = !mini && document.getElementById('nt-foot');
  const toolbar = !mini && <ShelfControls editing={editing} onEdit={setEditing} settings={settings} />;
  return (
    <div
      className="widget-shelf"
      data-mini={mini}
      data-arranging={editing}
      data-bottom={!mini && layout.some(w => w.position?.dock === 'bottom')}
      onKeyDown={event => {
        if (editing && event.key === 'Escape' && !(event.target as HTMLElement).closest(':popover-open')) {
          event.stopPropagation();
          setEditing(false);
        }
      }}
    >
      {inline.length > 0 && <div className="widget-grid">{inline.map(cell)}</div>}
      {!!floating.length && root && createPortal(<div className="widget-canvas">{floating.map(cell)}</div>, root)}
      {dragging && root && preview && ghost &&
        createPortal(<Ghost widget={dragging} preview={preview} rect={ghost} />, root)}
      {toolbar && (foot ? createPortal(toolbar, foot) : toolbar)}
      {error && !current && <p role="alert">{error}</p>}
      {current && (
        <Detail
          storage={storage}
          widget={current}
          error={error}
          pending={pending}
          run={run}
          close={() => setActive(undefined)}
          edit={() => settings('?edit=' + encodeURIComponent(current.id))}
        />
      )}
    </div>
  );
}
