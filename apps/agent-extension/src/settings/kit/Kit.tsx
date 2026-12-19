import {Check, ChevronLeft, CircleCheck, CircleX, TriangleAlert, type LucideIcon} from 'lucide-react';
import {Component, createElement, Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {MenuShortcut, menuShortcutAttrs, moveBetweenItems, useMenuFocus} from '../../kit/menu-keys.ts';
import {SectionMark, usePageItem} from '../shell/marks.tsx';
import type {Toaster} from '../toasts.ts';
import {t} from '../../strings/t.ts';
import {MenuToggle} from '../../kit/MenuToggle.tsx';
import {useMenuBounds} from '../../kit/use-menu-bounds.ts';
import {isElementRtl} from '../../strings/dir.ts';

export function BackLink({label, onPress}: {label: string; onPress(): void}) {
  return (
    <button type="button" className="settings-back" onClick={onPress}>
      <ChevronLeft size={14} strokeWidth={1.75} aria-hidden />
      {label}
    </button>
  );
}

export function Page({title, beside, lead, children}: {title: string; beside?: ReactNode; lead?: ReactNode; children: ReactNode}) {
  const item = usePageItem();
  return (
    <>
      <header className="settings-title">
        {item ? <SectionMark id={item} size="page" /> : null}
        <h1>{title}</h1>
        {beside}
        {lead ? <p>{lead}</p> : null}
      </header>
      <div className="settings-body">{children}</div>
    </>
  );
}

/** A block that search and the rail find by its title. A section whose heading is not shown still has one for them. */
export function Section({id, title, count, hidesHeading = false, action, children}: {id?: string; title: string; count?: number; hidesHeading?: boolean; action?: ReactNode; children: ReactNode}) {
  const heading = (
    <h2 className={hidesHeading ? 'settings-section__heading settings-section__heading--unseen' : 'settings-section__heading'}>
      {title}
      {count === undefined ? null : <span className="settings-section__count"> {count}</span>}
    </h2>
  );
  return (
    <section className="settings-section" data-settings-section={title} data-settings-id={id} aria-label={title}>
      {action ? <div className="settings-section__header">{heading}{action}</div> : heading}
      <div className="settings-groups">{children}</div>
    </section>
  );
}

export function Group({isBorderless = false, children}: {isBorderless?: boolean; children: ReactNode}) {
  return <div className={isBorderless ? 'settings-group settings-group--borderless' : 'settings-group'}>{children}</div>;
}

type RowText = {title: string; description?: string | undefined; hint?: string | undefined};

/** `hint`: more about the description, on hover. */
function Label({title, description, hint}: RowText) {
  return (
    <div className="settings-row__label">
      <span className="settings-row__title" data-settings-field={title}>
        {title}
      </span>
      {description ? <span className="settings-row__description" title={hint}>{description}</span> : null}
    </div>
  );
}

/** A row: its label, and its control at the right. `isStacked`: the control under the label at the row's full width, for
 * one that needs the room (Appearance's theme gallery and colors). */
export function Row({title, description, hint, isTopAligned = false, isStacked = false, children}: RowText & {isTopAligned?: boolean; isStacked?: boolean; children?: ReactNode}) {
  return (
    <div className={isStacked ? 'settings-row settings-row--stacked' : isTopAligned ? 'settings-row settings-row--top' : 'settings-row'}>
      <Label title={title} description={description} hint={hint} />
      {children ? <div className="settings-row__control">{children}</div> : null}
    </div>
  );
}

/** A row that is one button as a whole. */
export function PressableRow({title, description, leading, trailing, isDisabled = false, onPress}: RowText & {leading?: ReactNode; trailing?: ReactNode; isDisabled?: boolean; onPress(): void}) {
  return (
    <button type="button" className={leading ? 'settings-row settings-row--pressable settings-row--iconed' : 'settings-row settings-row--pressable'} disabled={isDisabled} onClick={onPress}>
      {leading}
      <Label title={title} description={description} />
      {trailing ? <span className="settings-row__control">{trailing}</span> : null}
    </button>
  );
}

export function Switch({label, isOn, isDisabled = false, onChange}: {label: string; isOn: boolean; isDisabled?: boolean; onChange(isOn: boolean): void}) {
  return <input type="checkbox" role="switch" className="kit-switch" aria-label={label} checked={isOn} disabled={isDisabled} onChange={event => onChange(event.target.checked)} />;
}

export type Option<Value> = {value: Value; label: string; isDisabled?: boolean; icon?: LucideIcon};

/** An option's DOM value: its own value as text, its type before it, so 1 and "1" stay apart. */
const optionKey = (value: unknown) => `${typeof value}:${String(value)}`;
const PLACEHOLDER = 'placeholder:';

/** The native select, drawn like the app (kit.css). Values may be of any type that reads as text (strings, numbers);
 * each option's DOM value is its own value, so a choice keeps its option when the list around it changes. The trigger
 * shows the chosen option through <selectedcontent>, which the browser copies only when another option element is
 * selected: an option is drawn anew (its React key) whenever its value or label changes, so the trigger never keeps a
 * label that is gone (a removed custom agent while the default moved to the one at its place, candidate 704). */
export function Select<Value>({label, value, options, placeholder, isDisabled = false, isSmall = false, onChange}: {label: string; value: Value | undefined; options: readonly Option<Value>[]; placeholder?: string; isDisabled?: boolean; isSmall?: boolean; onChange(value: Value): void}) {
  const chosen = options.find(option => option.value === value);
  return (
    <select className={isSmall ? 'kit-select kit-select--sm' : 'kit-select'} aria-label={label} value={chosen ? optionKey(chosen.value) : PLACEHOLDER} disabled={isDisabled} onChange={event => onChange(options.find(option => optionKey(option.value) === event.target.value)!.value)}>
      <button type="button">{createElement('selectedcontent')}</button>
      {chosen ? null : (
        <option key={PLACEHOLDER + (placeholder ?? '')} value={PLACEHOLDER} disabled hidden>
          {placeholder ?? ''}
        </option>
      )}
      {options.map(option => (
        <option key={`${optionKey(option.value)}\n${option.label}`} value={optionKey(option.value)} disabled={option.isDisabled}>
          {option.icon ? <option.icon size={16} strokeWidth={1.75} aria-hidden /> : null}
          <span className="kit-select__label">{option.label}</span>
        </option>
      ))}
    </select>
  );
}

export type MenuAction = {key?: string; label: string; icon?: ReactNode; shortcutKey?: string | undefined; isDestructive?: boolean; isDisabled?: boolean; isChecked?: boolean; hasDividerBefore?: boolean; onPress(): void};

/** Arrow keys, Home and End inside a radiogroup: moves selection and focus together, wrapping at the ends. */
export function moveBetweenRadios<Value>(event: KeyboardEvent<HTMLElement>, values: readonly Value[], current: Value | undefined, select: (value: Value) => void) {
  const at = values.indexOf(current as Value);
  const step = isElementRtl(event.currentTarget) ? -1 : 1;
  const to = ({ArrowUp: at - 1, ArrowLeft: at - step, ArrowDown: at + 1, ArrowRight: at + step, Home: 0, End: values.length - 1} as Record<string, number>)[event.key];
  if (to === undefined || !values.length || (event.target as Element).getAttribute('role') !== 'radio') return;
  event.preventDefault();
  const index = (to + values.length) % values.length;
  select(values[index]!);
  event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[index]?.focus();
}

/** The ghost "more" button at a row's right and its menu, aligned to the right edge. */
/** A row's menu of actions. `trigger`: the button's own class and icon where it is not a row's ⋯ (a split button's ⌄). */
/** `onOpen`: told as the menu opens, by pointer or by keyboard, for a list that is read only when it is wanted. `heading`: a
 * line above the actions (what they act on); `align: 'start'` lines the menu up with the trigger's left edge. */
export function RowMenu({label, actions, width, trigger, onOpen, heading, align = 'end'}: {label: string; actions: readonly MenuAction[]; width?: number; trigger?: {className: string; icon: ReactNode; inside?: boolean}; onOpen?(): void; heading?: ReactNode; align?: 'start' | 'end'}) {
  const menu = useId();
  const anchor = `--${menu.replace(/[^a-z0-9]/gi, '')}`;
  const [isOpen, setOpen] = useState(false);
  const menuFocus = useMenuFocus();
  const icon = trigger?.icon ?? <span className="kit-ellipsis" aria-hidden />;
  const wrapped = !trigger || trigger.inside;
  const bounds = useMenuBounds(isOpen && !!wrapped, width ?? 204, 480, 'around');
  return (
    <>
      <button ref={bounds.trigger} type="button" aria-haspopup="menu" aria-expanded={isOpen} aria-controls={menu} className={trigger?.className ?? 'kit-button kit-button--ghost kit-button--icon-sm settings-row__menu'} aria-label={label} popoverTarget={menu} style={{anchorName: anchor}} onClick={menuFocus.onClick}>
        {icon}
      </button>
      <div ref={bounds.popup} id={menu} popover="auto" data-menu-open={isOpen ? 'true' : undefined} className={align === 'end' ? 'kit-menu kit-menu--end' : 'kit-menu'} role="menu" aria-label={label} style={{positionAnchor: anchor, ...(width ? {width} : {})}} onKeyDown={moveBetweenItems} onToggle={menuFocus.onToggle} onBeforeToggle={event => (menuFocus.onBeforeToggle(event), setOpen(event.newState === 'open'), event.newState === 'open' ? onOpen?.() : undefined)}>
        {bounds.mounted && wrapped && <MenuToggle label={label} icon={icon} />}
        {(isOpen || bounds.mounted) && <div className="kit-menu__body">
          {heading ? <div className="kit-menu__label">{heading}</div> : null}
          {actions.map(action => (
            <Fragment key={action.key ?? action.label}>
              {action.hasDividerBefore ? <hr className="kit-menu__separator" /> : null}
              <button
                type="button"
                role="menuitem"
                className={action.isDestructive ? 'kit-menu__item kit-menu__item--destructive' : 'kit-menu__item'}
                disabled={action.isDisabled}
                {...menuShortcutAttrs(action.shortcutKey)}
                onClick={event => {
                  // An action closes its menu: a dialog it opens takes the focus from here.
                  const popover = event.currentTarget.closest<HTMLElement>('[popover]');
                  if (popover?.matches(':popover-open')) popover.hidePopover();
                  action.onPress();
                }}
              >
                {action.icon}
                {action.label}
                {action.isChecked ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
                <MenuShortcut shortcutKey={action.shortcutKey} />
              </button>
            </Fragment>
          ))}
        </div>}
      </div>
    </>
  );
}

/** The small badge beside a title: "experimental" and its like. */
/** A feature tile's picture: a halftone of dots (assets/extension-art) in white light on a glow tile of Aux blue. */
export function TilePicture({url, label}: {url: string | undefined; label?: string}) {
  if (!url) return null;
  const style = {'--aux-picture': `url("${url}")`} as CSSProperties;
  return label ? <span className="settings-tile__picture" style={style} role="img" aria-label={label} /> : <span className="settings-tile__picture" style={style} aria-hidden />;
}

export function Badge({children}: {children: ReactNode}) {
  return <span className="kit-badge">{children}</span>;
}

/** A page that fills the panel itself still reads as a page: the scroll area and the column. */
export function FullPage({children}: {children: ReactNode}) {
  return (
    <div className="settings__scroll">
      <div className="settings__column">{children}</div>
    </div>
  );
}

export function Spinner() {
  return <span className="kit-spinner" aria-hidden />;
}

export function Skeleton({width, height, radius}: {width: number | string; height: number; radius?: string}) {
  return <span className="kit-skeleton" style={{display: 'block', width, height, ...(radius ? {borderRadius: radius} : {})}} aria-hidden />;
}

/** The kit's empty state, in a row at least 192 high. */
export function EmptyState({icon, title, description, children}: {icon?: ReactNode; title: string; description?: string; children?: ReactNode}) {
  return (
    <div className="settings-empty">
      {icon}
      <p className="settings-empty__title">{title}</p>
      {description && <p className="settings-empty__description">{description}</p>}
      {children}
    </div>
  );
}

/** The kit's failed state, one for every page: what did not load, what the person can do, and the button that asks again. */
export function Failed({title, description = t('Please try again.'), action = t('Retry'), onRetry}: {title: string; description?: string; action?: string; onRetry(): void}) {
  return (
    <EmptyState title={title} description={description}>
      <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={onRetry}>
        {action}
      </button>
    </EmptyState>
  );
}

/** One boundary around a whole page: a part that throws while it draws leaves a plain message and Reload, not a blank
 * page. `fallback` draws them where the page has no Settings styles (the chat's own page). */
export class ErrorBoundary extends Component<{children: ReactNode; fallback?(reload: () => void): ReactNode}, {hasFailed: boolean}> {
  override state = {hasFailed: false};
  static getDerivedStateFromError = () => ({hasFailed: true});
  override componentDidCatch(error: unknown) {
    console.error(error);
  }
  override render() {
    if (!this.state.hasFailed) return this.props.children;
    const reload = () => location.reload();
    return (
      this.props.fallback?.(reload) ?? (
        <Group>
          <Failed title={t('Something went wrong')} description={t('Reload this page to try again.')} action={t('Reload')} onRetry={reload} />
        </Group>
      )
    );
  }
}

/** A modal dialog on the native element: the browser gives the focus trap and Escape. Focus goes back to where it was
 * when the dialog closes: the browser does that only for a dialog it is asked to close, and most are drawn only while
 * open and leave the page still open, so the dialog remembers its opener itself. */
const FIELDS = 'input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), select:not(:disabled)';

/** The one way a dialog says its own action failed: in the dialog, over its buttons, where a toast would be drawn in the
 * page behind the modal's backdrop. A dialog whose buttons are its footer passes `error` to Dialog; one that lays out
 * its own form puts this over the form's buttons. In a form, what was typed stays and the focus goes back to the field to
 * mend, unless it is in a field already (Return was pressed there): `field`, else the form's first. */
export function DialogError({message, field}: {message: string | undefined; field?: RefObject<HTMLElement | null>}) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const form = line.current?.closest('form');
    if (!message || (!form && !field)) return;
    const active = document.activeElement;
    if (active && line.current!.closest('dialog')?.contains(active) && active.matches(FIELDS)) return;
    (field?.current ?? form!.querySelector<HTMLElement>(FIELDS))?.focus();
  }, [message]);
  return message ? (
    <p ref={line} className="kit-dialog__error" role="alert">
      {message}
    </p>
  ) : null;
}

/** What a disabled action still needs, said where its button is: a control that can't be pressed yet says why. Shown in
 * muted text over the buttons while `reason` is set; announced politely as it changes. The live region is always there,
 * empty and taking no room while nothing is needed: a screen reader announces a region's text changing, not a region
 * that arrives already holding it. */
export function Why({reason}: {reason: string | undefined}) {
  return (
    <p className="kit-why" role="status">
      {reason}
    </p>
  );
}

/** `onClose` may answer a promise when the page closes the dialog only after a call of its own: a close the browser made
 * meanwhile is then the page's, and the dialog is shown again only if the page still keeps it open once that call ends. */
/** `why` says what the footer's disabled action still needs (Why); a failure, when there is one, is said instead. */
/** `className`: the dialog's own class beside the kit's, for one laid out as a sheet of its own (Continue in Aux). */
export function Dialog({title, description, isOpen, canDismiss = true, closesOnEscape = true, onClose, width, className, children, error, why, footer}: {title: string; description?: string; isOpen: boolean; canDismiss?: boolean; closesOnEscape?: boolean; onClose(): void | Promise<unknown>; width?: number; className?: string; children?: ReactNode; error?: string | undefined; why?: string | undefined; footer: ReactNode}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const opener = useRef<HTMLElement | null>(null);
  /** Whether the press now under way began on the backdrop: a text selection dragged past the edge ends there too. */
  const isBackdropPress = useRef(false);
  /** Counts the closes the browser made itself, so a page that keeps the dialog open has it shown again. */
  const [browserCloses, setBrowserCloses] = useState(0);
  const isBackdrop = (target: EventTarget | null, x: number, y: number) => {
    const element = dialog.current;
    if (!element || target !== element) return false;
    const {left, right, top, bottom} = element.getBoundingClientRect();
    return x < left || x >= right || y < top || y >= bottom;
  };
  /** Focus back to the opener, unless something else has taken it since. */
  const returnFocus = () => {
    const [target, active] = [opener.current, document.activeElement];
    opener.current = null;
    if (target?.isConnected && (!active || active === document.body || dialog.current?.contains(active))) target.focus();
  };
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (isOpen && !element.open) {
      const active = document.activeElement as HTMLElement | null;
      opener.current = active && typeof active.focus === 'function' ? active : null;
      element.showModal();
      // A button marked `data-autofocus` takes the focus a modal gives its first control (one that must not be the default).
      element.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
    if (!isOpen && element.open) element.close();
    if (!isOpen) returnFocus();
  }, [isOpen, browserCloses]);
  useEffect(() => () => returnFocus(), []);
  return (
    <dialog
      ref={dialog}
      className={className ? `kit-dialog kit-dialog--modal ${className}` : 'kit-dialog kit-dialog--modal'}
      style={width ? {width: `min(${width}px, calc(100% - 32px))`} : undefined}
      aria-labelledby={titleId}
      // Escape reaches only a dialog that may close on it: Chromium lets a page refuse a cancel only once per user
      // activation, so a refused second Escape would close the dialog behind the page's back.
      closedby={canDismiss && closesOnEscape ? 'closerequest' : 'none'}
      onCancel={event => {
        if (event.target !== event.currentTarget || !event.cancelable) return;
        event.preventDefault();
        onClose();
      }}
      // A cancel the page can't refuse closes the dialog itself. The page hears it here and follows; a page that still keeps
      // it open once its close has run (a close that failed) has it shown again rather than left closed while it thinks it open.
      onClose={event => {
        if (event.target !== event.currentTarget || !isOpen) return;
        const showIfKept = () => setBrowserCloses(count => count + 1);
        void Promise.resolve(onClose()).then(showIfKept, showIfKept);
      }}
      onPointerDown={event => void (isBackdropPress.current = isBackdrop(event.target, event.clientX, event.clientY))}
      onClick={event => (isBackdrop(event.target, event.clientX, event.clientY) && isBackdropPress.current && canDismiss ? onClose() : undefined)}
    >
      {isOpen ? (
        <>
          <h2 id={titleId}>{title}</h2>
          {description ? <p>{description}</p> : null}
          {children}
          <DialogError message={error} />
          <Why reason={error ? undefined : why} />
          <div className="kit-dialog__buttons">{footer}</div>
        </>
      ) : null}
    </dialog>
  );
}

/** The drag handles of a list that ↑ and ↓ reorder. React moves a row by taking it out of the page and putting it back, and
 * a focused handle taken out loses the focus, so after the list's order changes the handle last moved from the keyboard
 * takes it back, unless the focus has gone somewhere else meanwhile. Presses made before the daemon answers are answered one
 * by one, so the row is kept until a pointer is used or the focus goes to something else; a later change of order (a drag)
 * then never pulls the focus back to it. `ref(id)` goes on each handle, `moved(id)` on a key move. */
export function useMovedHandleFocus(order: readonly string[]): {ref(id: string): (element: HTMLElement | null) => void; moved(id: string): void} {
  const handles = useRef(new Map<string, HTMLElement>());
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    const forget = () => void (last.current = undefined);
    const focused = (event: FocusEvent) => (last.current !== undefined && event.target !== handles.current.get(last.current) ? forget() : undefined);
    document.addEventListener('pointerdown', forget, true);
    document.addEventListener('focusin', focused, true);
    return () => (document.removeEventListener('pointerdown', forget, true), document.removeEventListener('focusin', focused, true));
  }, []);
  useLayoutEffect(() => {
    const handle = last.current === undefined ? undefined : handles.current.get(last.current);
    if (handle && (document.activeElement === null || document.activeElement === document.body)) handle.focus();
  }, [order.join('\n')]);
  return {
    ref: id => element => void (element ? handles.current.set(id, element) : handles.current.delete(id)),
    moved: id => void (last.current = id),
  };
}

/** "Delete chat?" and its like: nothing happens until the action is pressed. */
export function Confirm({question, isDestructive = true, onAnswer}: {question: {title: string; description: string; action: string} | undefined; isDestructive?: boolean; onAnswer(isConfirmed: boolean): void}) {
  return (
    <Dialog
      title={question?.title ?? ''}
      {...(question ? {description: question.description} : {})}
      isOpen={question !== undefined}
      onClose={() => onAnswer(false)}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" onClick={() => onAnswer(false)}>
            {t('Cancel')}
          </button>
          <button type="button" className={isDestructive ? 'kit-button kit-button--destructive' : 'kit-button kit-button--default'} data-confirm onClick={() => onAnswer(true)}>
            {question?.action}
          </button>
        </>
      }
    />
  );
}

/** The modal dialog on top, when one is open. Everything outside it is inert, so the toasts move inside it. */
function useTopDialog(): HTMLDialogElement | undefined {
  const [top, setTop] = useState<HTMLDialogElement>();
  useEffect(() => {
    let open: HTMLDialogElement[] = [];
    const read = () => {
      const now = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')];
      open = [...open.filter(dialog => now.includes(dialog)), ...now.filter(dialog => !open.includes(dialog))];
      setTop(open.at(-1));
    };
    read();
    // A dialog opening or closing changes its `open`; one taken out of the page while open only leaves the tree.
    const watch = new MutationObserver(changes => (open.length || changes.some(change => change.type === 'attributes') ? read() : undefined));
    watch.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['open']});
    return () => watch.disconnect();
  }, []);
  return top;
}

/**
 * The page's toasts, above everything: a popover in the top layer, shown again whenever a toast comes so it sits over any
 * dialog, backdrop or menu opened since, and inside the open modal dialog so it can be pressed and is read out.
 */
export function Toasts({toaster}: {toaster: Toaster}) {
  const toasts = useSyncExternalStore(toaster.toasts.subscribe, toaster.toasts.get);
  const layer = useRef<HTMLDivElement>(null);
  const dialog = useTopDialog();
  useEffect(() => {
    const element = layer.current;
    // The tests' DOM has no Popover API; Chromium always does.
    if (!element?.isConnected || typeof element.showPopover !== 'function') return;
    if (element.matches(':popover-open')) element.hidePopover();
    element.showPopover();
  }, [toasts, dialog]);
  const region = (
    <div ref={layer} popover="manual" className="kit-toasts" role="region" aria-label={t('Notifications')}>
      {toasts.map(toast => (
        <div key={toast.id} className="kit-toast" data-kind={toast.kind} role={toast.kind === 'error' ? 'alert' : 'status'}>
          {toast.kind === 'success' ? <CircleCheck className="kit-toast__icon" size={16} strokeWidth={2} aria-hidden /> : toast.kind === 'error' ? <CircleX className="kit-toast__icon" size={16} strokeWidth={2} aria-hidden /> : <TriangleAlert className="kit-toast__icon" size={16} strokeWidth={2} aria-hidden />}
          <div className="kit-toast__text">
            <p className="kit-toast__title">{toast.title}</p>
            {toast.description ? <p className="kit-toast__description">{toast.description}</p> : null}
          </div>
          {toast.action ? (
            <button type="button" className="kit-button kit-button--xs kit-toast__action" onClick={() => (toast.action!.run(), toaster.dismiss(toast.id))}>
              {toast.action.label}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
  return dialog?.isConnected ? createPortal(region, dialog) : region;
}
