import {ArrowLeft, ArrowRight, Check, Ellipsis, Pencil, Settings2, SlidersHorizontal} from 'lucide-react';
import {useId, useLayoutEffect, useRef, useState} from 'react';
import type {Widget, WidgetDock, WidgetSpec} from '../../../shared/widgets.ts';
import {useMenuBounds} from '../kit/use-menu-bounds.ts';
import {MenuToggle} from '../kit/MenuToggle.tsx';
import {RowMenu, Select} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';

type ShelfControlsProps = {
  editing: boolean;
  onEdit(edit: boolean): void;
  settings(params: string): void;
};

export function ShelfControls({editing, onEdit, settings}: ShelfControlsProps) {
  const footer = useRef<HTMLDivElement>(null);
  const wasEditing = useRef(editing);
  useLayoutEffect(() => {
    if (wasEditing.current !== editing) footer.current?.querySelector<HTMLButtonElement>('.widget-mode')?.focus({preventScroll: true});
    wasEditing.current = editing;
  }, [editing]);
  const manage = {icon: <Settings2 size={16} />, label: t('Manage widgets'), onPress: () => settings('')};
  const arrange = {icon: <SlidersHorizontal size={16} />, label: t('Arrange'), onPress: () => onEdit(true)};
  const done = {icon: <Check size={16} />, label: t('Done'), onPress: () => onEdit(false)};
  return (
    <div ref={footer} className="widget-manage" data-editing={editing} role="group" aria-label={t('Widgets')}>
      {editing ? [manage, done].map(action => (
        <button key={action.label} type="button" className={action === done ? 'widget-mode' : undefined}
          aria-label={action.label} title={action.label} onClick={action.onPress}>
          {action.icon}
        </button>
      )) : (
        <RowMenu label={t('Widgets')} trigger={{className: 'widget-mode', icon: arrange.icon, inside: true}}
          actions={[arrange, manage]} />
      )}
    </div>
  );
}

const docks = [
  {value: 'below', label: t('Below search')}, {value: 'top', label: t('Top')},
  {value: 'bottom', label: t('Bottom')}, {value: 'left', label: t('Left')},
  {value: 'right', label: t('Right')}, {value: 'free', label: t('Custom position')},
] as const;
const sizes = [
  {value: 'small', label: t('Small')}, {value: 'medium', label: t('Medium')},
  {value: 'wide', label: t('Wide')}, {value: 'large', label: t('Large')},
] as const;

type LayoutProps = {
  widget: Widget;
  pending: boolean;
  earlier?: () => void;
  later?: () => void;
  edit(): void;
  update(change: Partial<WidgetSpec>): void;
};

export function LayoutControl({widget, pending, earlier, later, edit, update}: LayoutProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const {trigger, popup, mounted} = useMenuBounds(open, 276, 480, 'around');
  const label = t('Edit {1}', widget.title);
  const dock = widget.position?.dock ?? 'below';
  function change(action: () => void) {
    popup.current?.hidePopover();
    action();
  }
  return (
    <>
      <button ref={trigger} type="button" className="widget-layout-trigger" aria-label={label}
        popoverTarget={id} aria-haspopup="dialog" aria-expanded={open}>
        <Ellipsis size={16} />
      </button>
      <div id={id} ref={popup} role="dialog" aria-label={label} className="kit-menu widget-layout" popover="auto"
        onBeforeToggle={e => {
          if (e.target !== e.currentTarget) return;
          if (e.newState === 'closed' && e.currentTarget.contains(document.activeElement)) trigger.current?.focus({preventScroll: true});
          setOpen(e.newState === 'open');
        }}
        onToggle={e => {
          if (e.target !== e.currentTarget || e.newState !== 'open') return;
          e.currentTarget.querySelector('select')?.focus({preventScroll: true});
        }}>
        {mounted && <>
          <MenuToggle label={widget.title} icon={<Ellipsis size={16} />} />
          <label>{t('Position')}
            <Select<WidgetDock> label={t('Position of {1}', widget.title)} value={dock} options={docks} isDisabled={pending} isSmall
              onChange={dock => change(() => update({position: {...widget.position, dock}}))} />
          </label>
          <label>{t('Size')}
            <Select label={t('Size of {1}', widget.title)} options={sizes} value={widget.size} isDisabled={pending} isSmall
              onChange={size => change(() => update({size, position: {...widget.position, dock, width: undefined, height: undefined}}))} />
          </label>
          <div>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => change(edit)}>
              <Pencil size={14} />{t('Edit')}
            </button>
            {(earlier || later) && <>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm"
                disabled={pending || !earlier} title={t('Move {1} earlier', widget.title)} aria-label={t('Move {1} earlier', widget.title)}
                onClick={() => earlier && change(earlier)}><ArrowLeft size={15} /></button>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm"
                disabled={pending || !later} title={t('Move {1} later', widget.title)} aria-label={t('Move {1} later', widget.title)}
                onClick={() => later && change(later)}><ArrowRight size={15} /></button>
            </>}
          </div>
        </>}
      </div>
    </>
  );
}
